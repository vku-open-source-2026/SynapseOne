// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! SynapseLDS — Linked Data Service (NGSI-LD open data gateway).
//!
//! Datasources with licensed, policy-filtered NGSI-LD exports built by a
//! structural-allowlist projector (see ./projector). Postgres persistence with
//! an in-memory fallback (dev/test). Internal-service auth like the rest of the
//! platform (SYNAPSEONE_INTERNAL_SECRET + gateway-stamped principal).

mod audit;
mod licenses;
mod projector;
mod store;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{MatchedPath, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use chrono::{SecondsFormat, Utc};
use regex::Regex;
use serde_json::{json, Map, Value};
use tokio::net::TcpListener;
use unicode_normalization::UnicodeNormalization;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};

use audit::express_route;
use licenses::{find_license, is_custom_license_id, LDS_LICENSES};
use projector::{
    compile_geo_query, compile_ngsi_query, eval_geo_query, eval_ngsi_query, ingest_record,
    is_reserved_attribute_name, merge_entity_attributes, project_entity,
    project_entity_with_options, resolve_identity, validate_attribute_registry, DatasourceLike,
    GeoQuery, IngestPrincipal, ProjectionOptions, QNode, RegistryAttribute, StoredRecord,
    LDS_RESERVED_ATTRIBUTES, NGSI_LD_CORE_CONTEXT,
};
use store::{DatasourcePatch, NewDatasource, Store, StoreError, StoredDatasource};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn build_version() -> String {
    std::env::var("SYNAPSEONE_BUILD_VERSION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .unwrap_or_else(|| VERSION.to_string())
}


#[derive(Clone)]
struct Config {
    port: u16,
    is_prod: bool,
    internal_secret: String,
    cors_origins: Vec<String>,
}

#[derive(Clone)]
struct AppState {
    store: Store,
    config: Config,
    metrics: Arc<Mutex<HashMap<String, u64>>>,
    started: Instant,
}

#[derive(Clone)]
struct Principal {
    sub: String,
    org: Option<String>,
    account: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CallerKind {
    Anon,
    Principal,
    Platform,
}

#[derive(Clone)]
struct Caller {
    kind: CallerKind,
    principal: Option<Principal>,
}

fn env_u64(name: &str, fallback: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(fallback)
}

fn config_from_env() -> Config {
    Config {
        port: env_u64("PORT", 4004) as u16,
        is_prod: std::env::var("NODE_ENV").as_deref() == Ok("production"),
        internal_secret: std::env::var("SYNAPSEONE_INTERNAL_SECRET").unwrap_or_default(),
        cors_origins: std::env::var("CORS_ORIGIN")
            .unwrap_or_default()
            .split(',')
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .collect(),
    }
}

fn header(headers: &HeaderMap, name: &str) -> String {
    let legacy = if name.starts_with("x-synapseone-") {
        name.replacen("x-synapseone-", "x-synapsedx-", 1)
    } else {
        name.to_string()
    };
    headers
        .get(name)
        .or_else(|| headers.get(&legacy))
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .trim()
        .to_string()
}

fn principal_from_headers(headers: &HeaderMap) -> Option<Principal> {
    let clean = |value: String| (!value.is_empty() && value.len() <= 128).then_some(value);
    let user = header(headers, "x-synapseone-user");
    if user.len() > 128 {
        return None;
    }
    if !user.is_empty() {
        return Some(Principal {
            sub: user,
            org: clean(header(headers, "x-synapseone-org")),
            account: clean(header(headers, "x-synapseone-account")),
        });
    }
    let kind = header(headers, "x-synapseone-kind");
    let account = header(headers, "x-synapseone-account");
    let org = header(headers, "x-synapseone-org");
    if !kind.is_empty() || !account.is_empty() || !org.is_empty() {
        return Some(Principal {
            sub: if account.is_empty() {
                format!("{}:unknown", if kind.is_empty() { "principal" } else { &kind })
            } else {
                format!("apikey:{account}")
            },
            org: clean(org),
            account: clean(account),
        });
    }
    None
}

fn resolve_caller(headers: &HeaderMap) -> Caller {
    if let Some(principal) = principal_from_headers(headers) {
        return Caller {
            kind: CallerKind::Principal,
            principal: Some(principal),
        };
    }
    let anon = header(headers, "x-synapseone-anon") == "1";
    Caller {
        kind: if anon {
            CallerKind::Anon
        } else {
            CallerKind::Platform
        },
        principal: None,
    }
}

fn verify_internal(headers: &HeaderMap, secret: &str) -> bool {
    if secret.is_empty() {
        return false;
    }
    let value = header(headers, "x-synapseone-internal");
    if value.is_empty() || value.len() != secret.len() {
        return false;
    }
    value
        .as_bytes()
        .iter()
        .zip(secret.as_bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

fn json_error(status: StatusCode, code: &str, message: Option<String>) -> Response {
    let mut body = Map::new();
    body.insert("error".into(), Value::String(code.into()));
    if let Some(message) = message {
        body.insert("message".into(), Value::String(message));
    }
    (status, Json(Value::Object(body))).into_response()
}

fn clean_id(value: &str, max: usize) -> Option<String> {
    if value.is_empty() || value.len() > max || value.contains('\r') || value.contains('\n') {
        None
    } else {
        Some(value.to_string())
    }
}

fn can_access(datasource: &StoredDatasource, caller: &Caller) -> bool {
    if caller.kind == CallerKind::Platform {
        return true;
    }
    if caller.kind != CallerKind::Principal {
        return false;
    }
    let Some(principal) = &caller.principal else {
        return false;
    };
    if let Some(org_id) = &datasource.org_id {
        return principal.org.as_deref() == Some(org_id);
    }
    if let Some(account_id) = &datasource.account_id {
        return principal.account.as_deref() == Some(account_id);
    }
    false
}

fn to_api_datasource(datasource: &StoredDatasource) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), Value::String(datasource.id.clone()));
    out.insert("slug".into(), Value::String(datasource.slug.clone()));
    out.insert("name".into(), Value::String(datasource.name.clone()));
    out.insert(
        "entityType".into(),
        Value::String(datasource.entity_type.clone()),
    );
    out.insert("license".into(), Value::String(datasource.license.clone()));
    if let Some(url) = &datasource.license_url {
        out.insert("licenseUrl".into(), Value::String(url.clone()));
    }
    out.insert("contexts".into(), json!(datasource.contexts));
    out.insert(
        "defaultVisibility".into(),
        Value::String(datasource.default_visibility.clone()),
    );
    if let Some(description) = &datasource.description {
        out.insert("description".into(), Value::String(description.clone()));
    }
    if let Some(org) = &datasource.org_id {
        out.insert("orgId".into(), Value::String(org.clone()));
    }
    if let Some(account) = &datasource.account_id {
        out.insert("accountId".into(), Value::String(account.clone()));
    }
    out.insert(
        "createdAt".into(),
        Value::String(datasource.created_at.clone()),
    );
    out.insert(
        "updatedAt".into(),
        Value::String(datasource.updated_at.clone()),
    );
    Value::Object(out)
}

fn slugify(name: &str) -> String {
    let mut out = String::new();
    for c in name
        .nfd()
        .filter(|c| !matches!(*c, '\u{0300}'..='\u{036f}'))
        .flat_map(char::to_lowercase)
    {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches('-').chars().take(64).collect::<String>();
    if trimmed.is_empty() {
        "dataset".into()
    } else {
        trimmed
    }
}

fn context_url_re() -> &'static Regex {
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^https?://[^\s]{1,400}$").unwrap())
}

fn slug_re() -> &'static Regex {
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[a-z0-9][a-z0-9-]{0,63}$").unwrap())
}

fn entity_type_re() -> &'static Regex {
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$").unwrap())
}

fn clean_contexts(value: Option<&Value>) -> Result<Vec<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(items)) if items.len() <= 10 => {
            let mut out = Vec::new();
            for item in items {
                let text = match item {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                if !context_url_re().is_match(&text) {
                    return Err(format!(
                        "context URL invalid: '{}'",
                        text.chars().take(80).collect::<String>()
                    ));
                }
                out.push(text);
            }
            Ok(out)
        }
        _ => Err("contexts must be an array of ≤10 URL strings".into()),
    }
}

fn clean_license(
    id: Option<&Value>,
    url: Option<&Value>,
) -> Result<(String, Option<String>), String> {
    let license = id
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    if license.is_empty() {
        return Err("license is required (see GET /v1/lds/licenses)".into());
    }
    if let Some(builtin) = find_license(&license) {
        let custom_url = url
            .map(|value| match value {
                Value::String(text) => text.trim().to_string(),
                other => other.to_string(),
            })
            .filter(|value| !value.is_empty());
        if let Some(custom_url) = &custom_url {
            if !context_url_re().is_match(custom_url) {
                return Err("licenseUrl must be an http(s) URL".into());
            }
        }
        return Ok((
            builtin.id.to_string(),
            Some(custom_url.unwrap_or_else(|| builtin.url.to_string())),
        ));
    }
    if !is_custom_license_id(&license) {
        return Err(format!(
            "unknown license '{}' (use a built-in SPDX id or LicenseRef-<name> with licenseUrl)",
            license.chars().take(64).collect::<String>()
        ));
    }
    let custom_url = url
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        })
        .unwrap_or_default();
    if !context_url_re().is_match(&custom_url) {
        return Err("custom licenses require an http(s) licenseUrl".into());
    }
    Ok((license, Some(custom_url)))
}

async fn guard(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let path = request.uri().path();
    if !path.starts_with("/v1") && !path.starts_with("/ngsi-ld/v1") {
        return next.run(request).await;
    }
    if state.config.is_prod && !verify_internal(request.headers(), &state.config.internal_secret) {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            Some("Missing or invalid internal credential".into()),
        );
    }
    let caller = resolve_caller(request.headers());
    request.extensions_mut().insert(caller);
    next.run(request).await
}

async fn security_and_metrics(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Response {
    let hsts = std::env::var("HSTS_ENABLED").as_deref() == Ok("true");
    let incoming = header(request.headers(), "x-request-id")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '~' | '-'))
        .take(128)
        .collect::<String>();
    let request_id = if incoming.is_empty() {
        format!(
            "{:x}-{:x}",
            Utc::now().timestamp_millis(),
            Utc::now().timestamp_subsec_nanos()
        )
    } else {
        incoming
    };
    let method = request.method().as_str().to_string();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|matched| express_route(matched.as_str()))
        .unwrap_or_else(|| {
            let path = request.uri().path();
            let mut segments = path.split('/').filter(|segment| !segment.is_empty());
            let first = segments.next().unwrap_or("");
            let second = segments.next().unwrap_or("");
            let third = segments.next().unwrap_or("");
            format!("/{first}/{second}/{third}")
        });
    let mut response = next.run(request).await;
    let status = response.status().as_u16();
    let headers = response.headers_mut();
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    if hsts {
        headers.insert(
            "strict-transport-security",
            HeaderValue::from_static("max-age=31536000; includeSubDomains"),
        );
    }
    if let Ok(value) = HeaderValue::from_str(&request_id) {
        headers.insert("x-request-id", value);
    }
    if let Ok(mut metrics) = state.metrics.lock() {
        if metrics.len() < 300 {
            *metrics
                .entry(format!("{method}|{route}|{status}"))
                .or_insert(0) += 1;
        }
    }
    response
}

async fn audit_middleware(request: Request, next: Next) -> Response {
    let method = request.method().as_str().to_string();
    let path = request.uri().path().to_string();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|matched| express_route(matched.as_str()))
        .unwrap_or_else(|| path.clone());
    let mutating = matches!(method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
        && (path.starts_with("/v1") || path.starts_with("/ngsi-ld/v1"))
        && !audit::is_read_only_post(&method, &route);
    if !mutating || !audit::audit_enabled() {
        return next.run(request).await;
    }
    let headers = request.headers().clone();
    let response = next.run(request).await;
    let status = response.status().as_u16();
    let result = if status < 400 {
        "allowed"
    } else if status < 500 {
        "denied"
    } else {
        "error"
    };
    let (actor_type, actor_id, org_id, account_id) = audit::audit_actor(&headers);
    let request_id = header(&headers, "x-request-id");
    let action = audit::mutation_action("lds", &method, &route, &path);
    audit::record(audit::AuditEvent {
        actor_type,
        actor_id,
        org_id,
        account_id,
        action,
        resource: format!("lds:{route}"),
        result: result.into(),
        status_code: status,
        request_id,
        context: json!({
            "service": "lds",
            "method": method,
            "route": route,
            "params": {},
            "result": result,
        }),
    });
    response
}

async fn health(State(state): State<AppState>) -> Response {
    let mut body = Map::new();
    body.insert("status".into(), Value::String("ok".into()));
    body.insert("service".into(), Value::String("lds".into()));
    body.insert("version".into(), Value::String(build_version()));
    body.insert(
        "db".into(),
        Value::String(if state.store.uses_postgres() {
            "postgres".into()
        } else {
            "memory".into()
        }),
    );
    body.insert("licenses".into(), json!(LDS_LICENSES.len()));
    body.insert(
        "reservedAttributes".into(),
        json!(LDS_RESERVED_ATTRIBUTES.len()),
    );
    if let Ok(datasources) = state.store.list_datasources().await {
        body.insert("datasources".into(), json!(datasources.len()));
    }
    body.insert(
        "time".into(),
        Value::String(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
    );
    Json(Value::Object(body)).into_response()
}

async fn metrics(State(state): State<AppState>) -> Response {
    let mut lines = vec![
        "# HELP synapseone_lds_up LDS service up.".to_string(),
        "# TYPE synapseone_lds_up gauge".to_string(),
        "synapseone_lds_up 1".to_string(),
        "# HELP synapseone_lds_process_uptime_seconds Process uptime in seconds.".to_string(),
        "# TYPE synapseone_lds_process_uptime_seconds gauge".to_string(),
        format!(
            "synapseone_lds_process_uptime_seconds {}",
            state.started.elapsed().as_secs()
        ),
        "# HELP synapseone_lds_http_requests_total HTTP requests by key = method|route|status."
            .to_string(),
        "# TYPE synapseone_lds_http_requests_total counter".to_string(),
    ];
    if let Ok(metrics) = state.metrics.lock() {
        for (key, count) in metrics.iter() {
            lines.push(format!(
                "synapseone_lds_http_requests_total{{key=\"{}\"}} {}",
                key.replace('"', ""),
                count
            ));
        }
    }
    if let Ok(datasources) = state.store.list_datasources().await {
        let mut records = 0i64;
        for datasource in &datasources {
            if let Ok((count, _)) = state.store.stats(&datasource.id).await {
                records += count;
            }
        }
        lines.push("# HELP synapseone_lds_datasources_total Datasource count.".into());
        lines.push("# TYPE synapseone_lds_datasources_total gauge".into());
        lines.push(format!(
            "synapseone_lds_datasources_total {}",
            datasources.len()
        ));
        lines.push(
            "# HELP synapseone_lds_records_total Stored records across all datasources.".into(),
        );
        lines.push("# TYPE synapseone_lds_records_total gauge".into());
        lines.push(format!("synapseone_lds_records_total {records}"));
    }
    (
        StatusCode::OK,
        [("content-type", "text/plain; charset=utf-8")],
        format!("{}\n", lines.join("\n")),
    )
        .into_response()
}

async fn licenses_route() -> Response {
    Json(LDS_LICENSES).into_response()
}

async fn list_datasources(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    if caller.kind == CallerKind::Anon {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            Some("anonymous callers may only read public exports (GET /v1/lds/licenses, GET /v1/lds/datasources/:id/entities)".into()),
        );
    }
    let mut datasources = match state.store.list_datasources().await {
        Ok(datasources) => datasources,
        Err(error) => return internal_error(error),
    };
    datasources.retain(|datasource| can_access(datasource, &caller));
    if let Some(org_id) = query.get("orgId").filter(|value| !value.is_empty()) {
        let wanted = org_id.chars().take(128).collect::<String>();
        datasources.retain(|datasource| datasource.org_id.clone().unwrap_or_default() == wanted);
    }
    if let Some(account_id) = query.get("accountId").filter(|value| !value.is_empty()) {
        let wanted = account_id.chars().take(128).collect::<String>();
        datasources
            .retain(|datasource| datasource.account_id.clone().unwrap_or_default() == wanted);
    }
    Json(Value::Array(
        datasources
            .iter()
            .map(to_api_datasource)
            .collect::<Vec<_>>(),
    ))
    .into_response()
}

async fn create_datasource(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    body: Bytes,
) -> Response {
    if caller.kind == CallerKind::Anon {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            Some("anonymous callers may only read public exports".into()),
        );
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            Some("Request body is not valid JSON".into()),
        );
    };
    let object = body.as_object().cloned().unwrap_or_default();
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if name.is_empty() || name.chars().count() > 200 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_name",
            Some("name must be 1..200 chars".into()),
        );
    }
    let entity_type = object
        .get("entityType")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if !entity_type_re().is_match(&entity_type) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_entity_type",
            Some("entityType must match [A-Za-z][A-Za-z0-9_-]{0,63}".into()),
        );
    }
    let slug = object
        .get("slug")
        .filter(|value| !matches!(value, Value::Null))
        .map(|value| match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        })
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| slugify(&name));
    if !slug_re().is_match(&slug) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_slug",
            Some("slug must match [a-z0-9][a-z0-9-]{0,63}".into()),
        );
    }
    let (license, license_url) = match clean_license(object.get("license"), object.get("licenseUrl"))
    {
        Ok(value) => value,
        Err(message) => {
            return json_error(StatusCode::BAD_REQUEST, "invalid_license", Some(message))
        }
    };
    let contexts = match clean_contexts(object.get("contexts")) {
        Ok(value) => value,
        Err(message) => {
            return json_error(StatusCode::BAD_REQUEST, "invalid_contexts", Some(message))
        }
    };
    let default_visibility = object
        .get("defaultVisibility")
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .unwrap_or_else(|| "internal".into());
    if !["public", "internal"].contains(&default_visibility.as_str()) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_visibility",
            Some("defaultVisibility must be public|internal".into()),
        );
    }
    if let Some(description) = object.get("description") {
        if !description.is_null() && description.as_str().unwrap_or("").chars().count() > 500 {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_description",
                Some("description ≤500 chars".into()),
            );
        }
    }
    let body_org = object
        .get("orgId")
        .filter(|value| !matches!(value, Value::Null))
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .filter(|value| !value.is_empty());
    let body_account = object
        .get("accountId")
        .filter(|value| !matches!(value, Value::Null))
        .map(|value| match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .filter(|value| !value.is_empty());
    let body_org = match body_org {
        Some(value) => match clean_id(&value, 128) {
            Some(value) => Some(value),
            None => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_tenant",
                    Some("orgId/accountId must be 1..128 chars".into()),
                )
            }
        },
        None => None,
    };
    let body_account = match body_account {
        Some(value) => match clean_id(&value, 128) {
            Some(value) => Some(value),
            None => {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_tenant",
                    Some("orgId/accountId must be 1..128 chars".into()),
                )
            }
        },
        None => None,
    };
    let principal = caller.principal.clone();
    let (org_id, account_id) = match &principal {
        Some(principal) if principal.org.is_some() => {
            if let Some(body_org) = &body_org {
                if Some(body_org) != principal.org.as_ref() {
                    return json_error(
                        StatusCode::FORBIDDEN,
                        "cross_tenant",
                        Some("cannot create a datasource outside your own org".into()),
                    );
                }
            }
            (
                principal.org.clone(),
                body_account.or_else(|| principal.account.clone()),
            )
        }
        Some(principal) => {
            if body_org.is_some() {
                return json_error(
                    StatusCode::FORBIDDEN,
                    "cross_tenant",
                    Some("account-scoped principals cannot create org-bound datasources".into()),
                );
            }
            if let Some(body_account) = &body_account {
                if Some(body_account) != principal.account.as_ref() {
                    return json_error(
                        StatusCode::FORBIDDEN,
                        "cross_tenant",
                        Some("cannot create a datasource outside your own account".into()),
                    );
                }
            }
            (None, principal.account.clone())
        }
        None => (body_org, body_account),
    };
    let description = object.get("description").map(|value| match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    });
    let created_by = principal.as_ref().map(|principal| principal.sub.clone());
    match state
        .store
        .create_datasource(NewDatasource {
            slug,
            name,
            entity_type,
            license,
            license_url,
            contexts,
            default_visibility,
            description: description.filter(|value| !value.is_empty()),
            org_id,
            account_id,
            created_by,
        })
        .await
    {
        Ok(datasource) => (StatusCode::CREATED, Json(to_api_datasource(&datasource))).into_response(),
        Err(error) if error.conflict => {
            json_error(StatusCode::CONFLICT, "slug_conflict", Some(error.message))
        }
        Err(error) => internal_error(error),
    }
}

async fn get_datasource(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    let Some(id) = clean_id(&id, 128) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_id", None);
    };
    if caller.kind == CallerKind::Anon {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            Some("anonymous callers may only read public exports".into()),
        );
    }
    let datasource = match state.store.get_datasource(&id).await {
        Ok(Some(datasource)) if can_access(&datasource, &caller) => datasource,
        Ok(_) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                Some("datasource not found".into()),
            )
        }
        Err(error) => return internal_error(error),
    };
    let attributes = match state.store.get_attributes(&id).await {
        Ok(attributes) => attributes,
        Err(error) => return internal_error(error),
    };
    let stats = match stats_json(&state, &datasource, &attributes).await {
        Ok(stats) => stats,
        Err(error) => return internal_error(error),
    };
    let mut body = to_api_datasource(&datasource).as_object().cloned().unwrap_or_default();
    body.insert("attributes".into(), serde_json::to_value(attributes).unwrap_or(Value::Null));
    body.insert("stats".into(), stats);
    Json(Value::Object(body)).into_response()
}

async fn patch_datasource(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let Some(id) = clean_id(&id, 128) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_id", None);
    };
    if caller.kind == CallerKind::Anon {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            Some("anonymous callers may only read public exports".into()),
        );
    }
    match state.store.get_datasource(&id).await {
        Ok(Some(datasource)) if can_access(&datasource, &caller) => {}
        Ok(_) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                Some("datasource not found".into()),
            )
        }
        Err(error) => return internal_error(error),
    }
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            Some("Request body is not valid JSON".into()),
        );
    };
    let object = body.as_object().cloned().unwrap_or_default();
    let mut patch = DatasourcePatch::default();
    if let Some(value) = object.get("name") {
        let name = match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        };
        if name.is_empty() || name.chars().count() > 200 {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_name",
                Some("name must be 1..200 chars".into()),
            );
        }
        patch.name = Some(name);
    }
    if let Some(value) = object.get("slug") {
        let slug = match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        };
        if !slug_re().is_match(&slug) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_slug",
                Some("slug must match [a-z0-9][a-z0-9-]{0,63}".into()),
            );
        }
        patch.slug = Some(slug);
    }
    if object.get("license").is_some() {
        let (license, license_url) =
            match clean_license(object.get("license"), object.get("licenseUrl")) {
                Ok(value) => value,
                Err(message) => {
                    return json_error(StatusCode::BAD_REQUEST, "invalid_license", Some(message))
                }
            };
        patch.license = Some(license);
        patch.license_url = Some(license_url);
    } else if let Some(value) = object.get("licenseUrl") {
        let url = match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        };
        if !context_url_re().is_match(&url) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_license",
                Some("licenseUrl must be an http(s) URL".into()),
            );
        }
        patch.license_url = Some(Some(url));
    }
    if let Some(value) = object.get("contexts") {
        match clean_contexts(Some(value)) {
            Ok(contexts) => patch.contexts = Some(contexts),
            Err(message) => {
                return json_error(StatusCode::BAD_REQUEST, "invalid_contexts", Some(message))
            }
        }
    }
    if let Some(value) = object.get("defaultVisibility") {
        let visibility = match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        };
        if !["public", "internal"].contains(&visibility.as_str()) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_visibility",
                Some("defaultVisibility must be public|internal".into()),
            );
        }
        patch.default_visibility = Some(visibility);
    }
    if let Some(value) = object.get("entityType") {
        let entity_type = match value {
            Value::String(text) => text.trim().to_string(),
            other => other.to_string(),
        };
        if !entity_type_re().is_match(&entity_type) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_entity_type",
                Some("entityType must match [A-Za-z][A-Za-z0-9_-]{0,63}".into()),
            );
        }
        patch.entity_type = Some(entity_type);
    }
    if let Some(value) = object.get("description") {
        let description = match value {
            Value::Null => None,
            Value::String(text) => Some(text.clone()),
            other => Some(other.to_string()),
        };
        if let Some(description) = &description {
            if description.chars().count() > 500 {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_description",
                    Some("description ≤500 chars".into()),
                );
            }
        }
        patch.description = Some(description);
    }
    let has_fields = patch.name.is_some()
        || patch.slug.is_some()
        || patch.license.is_some()
        || patch.license_url.is_some()
        || patch.contexts.is_some()
        || patch.default_visibility.is_some()
        || patch.entity_type.is_some()
        || patch.description.is_some();
    if !has_fields {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_body",
            Some("no updatable fields provided".into()),
        );
    }
    match state.store.update_datasource(&id, patch).await {
        Ok(Some(updated)) => Json(to_api_datasource(&updated)).into_response(),
        Ok(None) => json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            Some("datasource not found".into()),
        ),
        Err(error) if error.conflict => {
            json_error(StatusCode::CONFLICT, "slug_conflict", Some(error.message))
        }
        Err(error) => internal_error(error),
    }
}

async fn delete_datasource(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    let Some(id) = clean_id(&id, 128) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_id", None);
    };
    if caller.kind == CallerKind::Anon {
        return json_error(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            Some("anonymous callers may only read public exports".into()),
        );
    }
    match state.store.get_datasource(&id).await {
        Ok(Some(datasource)) if can_access(&datasource, &caller) => {}
        Ok(_) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                Some("datasource not found".into()),
            )
        }
        Err(error) => return internal_error(error),
    }
    match state.store.delete_datasource(&id).await {
        Ok(_) => Json(json!({"ok": true, "id": id})).into_response(),
        Err(error) => internal_error(error),
    }
}

async fn get_attributes(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    let datasource = match load_datasource(&state, &caller, &id).await {
        Ok(datasource) => datasource,
        Err(response) => return response,
    };
    match state.store.get_attributes(&datasource.id).await {
        Ok(attributes) => Json(serde_json::to_value(attributes).unwrap_or(Value::Null)).into_response(),
        Err(error) => internal_error(error),
    }
}

async fn put_attributes(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let datasource = match load_datasource(&state, &caller, &id).await {
        Ok(datasource) => datasource,
        Err(response) => return response,
    };
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            Some("Request body is not valid JSON".into()),
        );
    };
    let attributes = body.get("attributes").cloned().unwrap_or(Value::Null);
    let with_defaults = if let Some(items) = attributes.as_array() {
        Value::Array(
            items
                .iter()
                .map(|item| {
                    let Some(object) = item.as_object() else {
                        return item.clone();
                    };
                    if object.get("visibility").is_some() {
                        return item.clone();
                    }
                    let mut object = object.clone();
                    object.insert(
                        "visibility".into(),
                        Value::String(if datasource.default_visibility == "public" {
                            "public".into()
                        } else {
                            "internal".into()
                        }),
                    );
                    Value::Object(object)
                })
                .collect(),
        )
    } else {
        attributes
    };
    let validated = match validate_attribute_registry(&with_defaults) {
        Ok(attributes) => attributes,
        Err(error) => {
            let mut body = Map::new();
            body.insert("error".into(), Value::String(error.error));
            body.insert("message".into(), Value::String(error.message));
            if !error.reserved.is_empty() {
                body.insert("reserved".into(), json!(error.reserved));
            }
            return (StatusCode::BAD_REQUEST, Json(Value::Object(body))).into_response();
        }
    };
    match state.store.replace_attributes(&datasource.id, validated).await {
        Ok(saved) => Json(serde_json::to_value(saved).unwrap_or(Value::Null)).into_response(),
        Err(error) => internal_error(error),
    }
}

async fn ingest_records(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
    body: Bytes,
) -> Response {
    let datasource = match load_datasource(&state, &caller, &id).await {
        Ok(datasource) => datasource,
        Err(response) => return response,
    };
    let Ok(body) = serde_json::from_slice::<Value>(&body) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_json",
            Some("Request body is not valid JSON".into()),
        );
    };
    let records: Vec<Value> = match body.as_object() {
        Some(object) if object.contains_key("records") => object
            .get("records")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        Some(object)
            if object.len() == 1
                && object
                    .get("record")
                    .map(Value::is_object)
                    .unwrap_or(false) =>
        {
            vec![object.get("record").cloned().unwrap()]
        }
        _ => vec![body.clone()],
    };
    if records.is_empty() || records.len() > 1000 {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_records",
            Some("1..1000 records per call".into()),
        );
    }
    let principal = caller.principal.as_ref().map(|principal| IngestPrincipal {
        sub: Some(principal.sub.clone()),
        org: principal.org.clone(),
        account: principal.account.clone(),
    });
    let registry = match state.store.get_attributes(&datasource.id).await {
        Ok(registry) => registry,
        Err(error) => return internal_error(error),
    };
    let like = DatasourceLike {
        id: datasource.id.clone(),
        entity_type: datasource.entity_type.clone(),
    };
    let mut entities = Vec::new();
    let mut quarantined: Vec<Value> = Vec::new();
    let mut created = 0usize;
    let mut updated = 0usize;
    for (index, raw) in records.iter().enumerate() {
        let result: Result<(), String> = async {
            let Some(object) = raw.as_object() else {
                return Err("record must be a JSON object".to_string());
            };
            if serde_json::to_string(raw).map(|text| text.len()).unwrap_or(0) > 256 * 1024 {
                return Err("record exceeds 256KB".to_string());
            }
            let previous = match resolve_identity(&like, object, None) {
                Ok((entity_id, _, _)) => state
                    .store
                    .get_record(&datasource.id, &entity_id)
                    .await
                    .map_err(|error| error.message)?,
                Err(_) => None,
            };
            let ingested = ingest_record(&like, &registry, object, principal.as_ref(), previous.as_ref())?;
            let (saved, was_created) = state
                .store
                .upsert_record(ingested.record.clone())
                .await
                .map_err(|error| error.message)?;
            if was_created {
                created += 1;
            } else {
                updated += 1;
            }
            for (field, reason) in ingested.quarantined {
                let mut item = json!({ "field": field, "reason": reason });
                if let Some(source) = &saved.source_record_id {
                    item["record"] = Value::String(source.chars().take(64).collect());
                }
                quarantined.push(item);
            }
            entities.push(json!({
                "entityId": saved.entity_id,
                "sourceRecordId": saved.source_record_id,
                "version": saved.version,
            }));
            Ok(())
        }
        .await;
        if let Err(error) = result {
            quarantined.push(json!({
                "field": format!("records[{index}]"),
                "reason": error.chars().take(200).collect::<String>(),
            }));
        }
    }
    let ingested = created + updated;
    let status = if ingested > 0 {
        StatusCode::CREATED
    } else {
        StatusCode::BAD_REQUEST
    };
    (
        status,
        Json(json!({
            "ingested": ingested,
            "created": created,
            "updated": updated,
            "quarantined": quarantined,
            "entities": entities,
        })),
    )
        .into_response()
}

const EXPOSE_HEADERS: &str = "Link, NGSILD-Results-Count, NGSILD-Tenant, Location, X-LDS-License, X-LDS-Total, X-LDS-Datasource, X-LDS-Context";

fn parse_accept_q(accept: &str, mime: &str) -> Option<f64> {
    let mut best: Option<f64> = None;
    for part in accept.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let mut segments = part.split(';').map(str::trim);
        let Some(raw_type) = segments.next() else {
            continue;
        };
        if !raw_type.eq_ignore_ascii_case(mime) {
            continue;
        }
        let mut q = 1.0_f64;
        for param in segments {
            if let Some(val) = param.strip_prefix("q=").or_else(|| param.strip_prefix("Q=")) {
                if let Ok(parsed) = val.parse::<f64>() {
                    if parsed.is_finite() {
                        q = parsed;
                    }
                }
            }
        }
        if best.map(|b| q > b).unwrap_or(true) {
            best = Some(q);
        }
    }
    best
}

fn negotiate_ngsi_ld(headers: &HeaderMap, is_standard_route: bool) -> (&'static str, bool) {
    let accept = headers
        .get("accept")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    let q_ld = parse_accept_q(accept, "application/ld+json");
    let q_json = parse_accept_q(accept, "application/json");
    if is_standard_route {
        if let Some(qj) = q_json {
            if qj > 0.0 && q_ld.map(|ql| qj > ql).unwrap_or(true) {
                return ("application/json; charset=utf-8", false);
            }
        }
        return ("application/ld+json; charset=utf-8", true);
    }
    if let Some(ql) = q_ld {
        if ql > 0.0 && q_json.map(|qj| ql >= qj).unwrap_or(true) {
            return ("application/ld+json; charset=utf-8", true);
        }
    }
    ("application/json; charset=utf-8", true)
}

fn build_link_header(license_url: Option<&str>) -> String {
    let mut links = Vec::new();
    if let Some(url) = license_url {
        links.push(format!("<{url}>; rel=\"license\""));
    }
    links.push(format!(
        "<{NGSI_LD_CORE_CONTEXT}>; rel=\"http://www.w3.org/ns/json-ld#context\"; type=\"application/ld+json\""
    ));
    links.join(", ")
}

fn problem_error(status: StatusCode, detail: &str, code: &str) -> Response {
    let (type_uri, title) = match status {
        StatusCode::BAD_REQUEST => (
            "https://uri.etsi.org/ngsi-ld/errors/BadRequestData",
            "Bad Request Data",
        ),
        StatusCode::UNAUTHORIZED => (
            "https://uri.etsi.org/ngsi-ld/errors/OperationNotSupported",
            "Unauthorized",
        ),
        StatusCode::NOT_FOUND => (
            "https://uri.etsi.org/ngsi-ld/errors/ResourceNotFound",
            "Resource Not Found",
        ),
        StatusCode::CONFLICT => (
            "https://uri.etsi.org/ngsi-ld/errors/AlreadyExists",
            "Already Exists",
        ),
        StatusCode::UNSUPPORTED_MEDIA_TYPE => (
            "https://uri.etsi.org/ngsi-ld/errors/UnsupportedMediaType",
            "Unsupported Media Type",
        ),
        _ => (
            "https://uri.etsi.org/ngsi-ld/errors/InternalError",
            "Internal Error",
        ),
    };
    let mut resp = (
        status,
        Json(json!({
            "type": type_uri,
            "title": title,
            "detail": detail,
            "status": status.as_u16(),
            "error": code,
        })),
    )
        .into_response();
    resp.headers_mut().insert(
        "content-type",
        HeaderValue::from_static("application/problem+json; charset=utf-8"),
    );
    resp
}

async fn export_entities(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path((id, entity_id)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    export_entities_inner(state, caller, req_headers, id, Some(entity_id), query).await
}

async fn export_entities_list(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    export_entities_inner(state, caller, req_headers, id, None, query).await
}

async fn export_entities_inner(
    state: AppState,
    caller: Caller,
    req_headers: HeaderMap,
    id: String,
    entity_id: Option<String>,
    query: HashMap<String, String>,
) -> Response {
    if caller.kind == CallerKind::Anon && entity_id.is_some() {
        // GET is allowed for anonymous callers; nothing to reject here.
    }
    let Some(id) = clean_id(&id, 128) else {
        return json_error(StatusCode::BAD_REQUEST, "invalid_id", None);
    };
    let datasource = match state.store.get_datasource(&id).await {
        Ok(Some(datasource)) => datasource,
        Ok(None) => {
            return json_error(
                StatusCode::NOT_FOUND,
                "not_found",
                Some("datasource not found".into()),
            )
        }
        Err(error) => return internal_error(error),
    };
    if caller.kind == CallerKind::Principal && !can_access(&datasource, &caller) {
        return json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            Some("datasource not found".into()),
        );
    }
    let visibility = query
        .get("visibility")
        .cloned()
        .unwrap_or_else(|| "public".into());
    if !["public", "restricted"].contains(&visibility.as_str()) {
        return json_error(
            StatusCode::BAD_REQUEST,
            "invalid_visibility",
            Some("visibility must be public|restricted".into()),
        );
    }
    if visibility == "restricted" {
        let tenanted = caller.kind == CallerKind::Platform
            || caller
                .principal
                .as_ref()
                .is_some_and(|principal| {
                    (principal.org.is_some()
                        && datasource.org_id.is_some()
                        && principal.org == datasource.org_id)
                        || (principal.account.is_some()
                            && datasource.account_id.is_some()
                            && principal.account == datasource.account_id)
                });
        if !tenanted {
            return if caller.kind == CallerKind::Anon {
                json_error(
                    StatusCode::UNAUTHORIZED,
                    "auth_required",
                    Some("restricted visibility requires an authenticated caller inside the datasource tenant".into()),
                )
            } else {
                json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    Some("datasource not found".into()),
                )
            };
        }
    }
    let registry = match state.store.get_attributes(&datasource.id).await {
        Ok(registry) => registry,
        Err(error) => return internal_error(error),
    };
    // License metadata rides in HTTP headers (Link rel="license" + X-LDS-License);
    // @context holds strictly JSON-LD contexts so strict JSON-LD processors expand cleanly.
    let context_urls = datasource.contexts.clone();
    let (content_type, _) = negotiate_ngsi_ld(&req_headers, false);
    let mode = if visibility == "restricted" {
        "restricted"
    } else {
        "public"
    };
    let mut response = if let Some(entity_id) = entity_id {
        let Some(entity_id) = clean_id(&entity_id, 512) else {
            return json_error(StatusCode::BAD_REQUEST, "invalid_entity_id", None);
        };
        match state.store.get_record(&datasource.id, &entity_id).await {
            Ok(Some(record)) => {
                Json(project_entity(&record, &registry, &context_urls, mode)).into_response()
            }
            Ok(None) => {
                return json_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    Some("entity not found".into()),
                )
            }
            Err(error) => return internal_error(error),
        }
    } else {
        if let Some(raw_limit) = query.get("limit") {
            if !raw_limit.chars().all(|c| c.is_ascii_digit())
                || raw_limit.is_empty()
                || raw_limit.len() > 4
            {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_limit",
                    Some("limit must be an integer 1..500".into()),
                );
            }
        }
        let limit = query
            .get("limit")
            .and_then(|value| value.parse::<i64>().ok())
            .unwrap_or(100);
        if !(1..=500).contains(&limit) {
            return json_error(
                StatusCode::BAD_REQUEST,
                "invalid_limit",
                Some("limit must be an integer 1..500".into()),
            );
        }
        if let Some(raw_offset) = query.get("offset") {
            if !raw_offset.chars().all(|c| c.is_ascii_digit())
                || raw_offset.is_empty()
                || raw_offset.len() > 9
            {
                return json_error(
                    StatusCode::BAD_REQUEST,
                    "invalid_offset",
                    Some("offset must be an integer >= 0".into()),
                );
            }
        }
        let offset = query
            .get("offset")
            .and_then(|value| value.parse::<i64>().ok())
            .unwrap_or(0);
        let (items, total) = match state.store.list_records(&datasource.id, limit, offset).await {
            Ok(value) => value,
            Err(error) => return internal_error(error),
        };
        let entities = items
            .iter()
            .map(|record| project_entity(record, &registry, &context_urls, mode))
            .collect::<Vec<_>>();
        let mut response = Json(Value::Array(entities)).into_response();
        let total_val = HeaderValue::from_str(&total.to_string()).unwrap();
        response.headers_mut().insert("x-lds-total", total_val.clone());
        response.headers_mut().insert("ngsild-results-count", total_val);
        response
    };
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&build_link_header(datasource.license_url.as_deref())) {
        headers.insert("link", value);
    }
    if let Ok(value) = HeaderValue::from_str(&datasource.license) {
        headers.insert("x-lds-license", value);
    }
    if let Ok(value) = HeaderValue::from_str(&datasource.slug) {
        headers.insert("x-lds-datasource", value);
    }
    headers.insert(
        "x-lds-context",
        HeaderValue::from_static(NGSI_LD_CORE_CONTEXT),
    );
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    headers.insert("content-type", HeaderValue::from_static(content_type));
    headers.insert(
        "cache-control",
        HeaderValue::from_static(if mode == "restricted" {
            "private, no-store"
        } else {
            "public, max-age=60"
        }),
    );
    response
}

async fn datasource_stats(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    Path(id): Path<String>,
) -> Response {
    let datasource = match load_datasource(&state, &caller, &id).await {
        Ok(datasource) => datasource,
        Err(response) => return response,
    };
    let attributes = match state.store.get_attributes(&datasource.id).await {
        Ok(attributes) => attributes,
        Err(error) => return internal_error(error),
    };
    match stats_json(&state, &datasource, &attributes).await {
        Ok(stats) => {
            let mut body = Map::new();
            body.insert("id".into(), Value::String(datasource.id));
            body.insert("slug".into(), Value::String(datasource.slug));
            if let Value::Object(stats) = stats {
                for (key, value) in stats {
                    body.insert(key, value);
                }
            }
            Json(Value::Object(body)).into_response()
        }
        Err(error) => internal_error(error),
    }
}

async fn stats_json(
    state: &AppState,
    datasource: &StoredDatasource,
    attributes: &[RegistryAttribute],
) -> Result<Value, StoreError> {
    let (records, last_ingest) = state.store.stats(&datasource.id).await?;
    let mut public = 0u64;
    let mut restricted = 0u64;
    let mut internal = 0u64;
    for attribute in attributes {
        match attribute.visibility.as_str() {
            "public" => public += 1,
            "restricted" => restricted += 1,
            _ => internal += 1,
        }
    }
    Ok(json!({
        "records": records,
        "attributes": {
            "public": public,
            "restricted": restricted,
            "internal": internal,
        },
        "lastIngestAt": last_ingest,
    }))
}

async fn load_datasource(
    state: &AppState,
    caller: &Caller,
    id: &str,
) -> Result<StoredDatasource, Response> {
    let Some(id) = clean_id(id, 128) else {
        return Err(json_error(StatusCode::BAD_REQUEST, "invalid_id", None));
    };
    if caller.kind == CallerKind::Anon {
        return Err(json_error(
            StatusCode::UNAUTHORIZED,
            "auth_required",
            Some("anonymous callers may only read public exports (GET /v1/lds/licenses, GET /v1/lds/datasources/:id/entities)".into()),
        ));
    }
    match state.store.get_datasource(&id).await {
        Ok(Some(datasource)) if can_access(&datasource, caller) => Ok(datasource),
        Ok(_) => Err(json_error(
            StatusCode::NOT_FOUND,
            "not_found",
            Some("datasource not found".into()),
        )),
        Err(error) => Err(internal_error(error)),
    }
}

fn internal_error(error: StoreError) -> Response {
    tracing::error!("[lds] store error: {}", error.message);
    json_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        Some("unexpected error".into()),
    )
}

async fn not_found(request: Request) -> Response {
    if request.uri().path().starts_with("/ngsi-ld/v1") {
        problem_error(StatusCode::NOT_FOUND, "NGSI-LD endpoint not found", "not_found")
    } else {
        json_error(StatusCode::NOT_FOUND, "not_found", None)
    }
}

// ---------- ETSI NGSI-LD v1 API façade ----------

fn percent_encode_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let c = *byte as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn extract_tenant_param(
    headers: &HeaderMap,
    query: &HashMap<String, String>,
) -> Result<Option<String>, Response> {
    let raw_hdr = headers
        .get("ngsild-tenant")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    let raw_q = query.get("datasource").map(String::as_str).unwrap_or("").trim();
    let chosen = if !raw_hdr.is_empty() { raw_hdr } else { raw_q };
    if chosen.is_empty() {
        return Ok(None);
    }
    match clean_id(chosen, 128) {
        Some(v) => Ok(Some(v)),
        None => Err(problem_error(
            StatusCode::BAD_REQUEST,
            "NGSILD-Tenant must be 1..128 chars",
            "invalid_tenant",
        )),
    }
}

async fn resolve_datasources_for_read(
    state: &AppState,
    caller: &Caller,
    tenant: Option<&str>,
) -> Result<Vec<StoredDatasource>, Response> {
    let allow = |d: &StoredDatasource| {
        caller.kind == CallerKind::Platform
            || caller.kind == CallerKind::Anon
            || can_access(d, caller)
    };
    if let Some(t) = tenant {
        if let Ok(Some(by_id)) = state.store.get_datasource(t).await {
            if allow(&by_id) {
                return Ok(vec![by_id]);
            }
            return Err(problem_error(
                StatusCode::NOT_FOUND,
                &format!("datasource '{t}' not found"),
                "not_found",
            ));
        }
        let mut by_slug: Vec<StoredDatasource> = state
            .store
            .find_datasources_by_slug(t)
            .await
            .map_err(internal_error)?
            .into_iter()
            .filter(allow)
            .collect();
        return match by_slug.len() {
            0 => Err(problem_error(
                StatusCode::NOT_FOUND,
                &format!("datasource '{t}' not found"),
                "not_found",
            )),
            1 => Ok(vec![by_slug.remove(0)]),
            _ => Err(problem_error(
                StatusCode::BAD_REQUEST,
                &format!("ambiguous NGSILD-Tenant slug '{t}'; specify datasource UUID"),
                "ambiguous_tenant",
            )),
        };
    }
    let all = state.store.list_datasources().await.map_err(internal_error)?;
    Ok(all.into_iter().filter(allow).collect())
}

async fn resolve_datasource_for_write(
    state: &AppState,
    caller: &Caller,
    tenant: Option<&str>,
    entity_type: Option<&str>,
) -> Result<StoredDatasource, Response> {
    if caller.kind == CallerKind::Anon {
        return Err(problem_error(
            StatusCode::UNAUTHORIZED,
            "anonymous callers may only read public exports",
            "auth_required",
        ));
    }
    let allow = |d: &StoredDatasource| caller.kind == CallerKind::Platform || can_access(d, caller);
    if let Some(t) = tenant {
        if let Ok(Some(by_id)) = state.store.get_datasource(t).await {
            if allow(&by_id) {
                return Ok(by_id);
            }
            return Err(problem_error(
                StatusCode::NOT_FOUND,
                &format!("datasource '{t}' not found"),
                "not_found",
            ));
        }
        let mut by_slug: Vec<StoredDatasource> = state
            .store
            .find_datasources_by_slug(t)
            .await
            .map_err(internal_error)?
            .into_iter()
            .filter(allow)
            .collect();
        return match by_slug.len() {
            0 => Err(problem_error(
                StatusCode::NOT_FOUND,
                &format!("datasource '{t}' not found"),
                "not_found",
            )),
            1 => Ok(by_slug.remove(0)),
            _ => Err(problem_error(
                StatusCode::BAD_REQUEST,
                &format!("ambiguous NGSILD-Tenant slug '{t}'; specify datasource UUID"),
                "ambiguous_tenant",
            )),
        };
    }
    let Some(et) = entity_type.map(str::trim).filter(|s| !s.is_empty()) else {
        return Err(problem_error(
            StatusCode::BAD_REQUEST,
            "NGSILD-Tenant header or entity type is required to select a datasource",
            "missing_tenant",
        ));
    };
    let all = state.store.list_datasources().await.map_err(internal_error)?;
    let mut matches: Vec<StoredDatasource> = all
        .into_iter()
        .filter(|d| allow(d) && d.entity_type == et)
        .collect();
    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 => Err(problem_error(
            StatusCode::BAD_REQUEST,
            &format!("no accessible datasource found for entity type '{et}'; specify NGSILD-Tenant"),
            "missing_tenant",
        )),
        _ => Err(problem_error(
            StatusCode::BAD_REQUEST,
            &format!("multiple datasources match entity type '{et}'; specify NGSILD-Tenant"),
            "ambiguous_tenant",
        )),
    }
}

async fn resolve_entity_for_write(
    state: &AppState,
    caller: &Caller,
    tenant: Option<&str>,
    entity_id: &str,
) -> Result<(StoredDatasource, StoredRecord), Response> {
    if caller.kind == CallerKind::Anon {
        return Err(problem_error(
            StatusCode::UNAUTHORIZED,
            "anonymous callers may only read public exports",
            "auth_required",
        ));
    }
    let datasources = resolve_datasources_for_read(state, caller, tenant).await?;
    let mut found = Vec::new();
    for ds in datasources {
        if let Some(rec) = state
            .store
            .get_record(&ds.id, entity_id)
            .await
            .map_err(internal_error)?
        {
            found.push((ds, rec));
        }
    }
    match found.len() {
        0 => Err(problem_error(
            StatusCode::NOT_FOUND,
            &format!("entity '{entity_id}' not found"),
            "not_found",
        )),
        1 => Ok(found.remove(0)),
        _ => Err(problem_error(
            StatusCode::BAD_REQUEST,
            &format!("entity '{entity_id}' exists in multiple datasources; specify NGSILD-Tenant"),
            "ambiguous_entity",
        )),
    }
}

fn parse_csv(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

fn resolve_visibility_for_datasources(
    caller: &Caller,
    raw_vis: Option<&str>,
    datasources: &[StoredDatasource],
) -> Result<&'static str, Response> {
    let vis = raw_vis.filter(|s| !s.is_empty()).unwrap_or("public");
    if !matches!(vis, "public" | "restricted") {
        return Err(problem_error(
            StatusCode::BAD_REQUEST,
            "visibility must be public|restricted",
            "invalid_visibility",
        ));
    }
    if vis == "restricted" {
        if caller.kind == CallerKind::Anon {
            return Err(problem_error(
                StatusCode::UNAUTHORIZED,
                "restricted visibility requires an authenticated caller inside the datasource tenant",
                "auth_required",
            ));
        }
        if caller.kind == CallerKind::Principal {
            let p = caller.principal.as_ref();
            let ok = datasources.iter().all(|ds| {
                p.is_some_and(|principal| {
                    (principal.org.is_some()
                        && ds.org_id.is_some()
                        && principal.org == ds.org_id)
                        || (principal.account.is_some()
                            && ds.account_id.is_some()
                            && principal.account == ds.account_id)
                })
            });
            if !ok {
                return Err(problem_error(
                    StatusCode::NOT_FOUND,
                    "datasource not found",
                    "not_found",
                ));
            }
        }
        return Ok("restricted");
    }
    Ok("public")
}

struct ParsedEntityQuery {
    limit: usize,
    offset: usize,
    types: Vec<String>,
    ids: Vec<String>,
    id_patterns: Vec<Regex>,
    attrs: Vec<String>,
    key_values: bool,
    sys_attrs: bool,
    q_node: Option<QNode>,
    geo_query: Option<GeoQuery>,
    visibility: Option<String>,
}

fn json_str_or_csv(val: Option<&Value>) -> Vec<String> {
    match val {
        Some(Value::String(s)) => parse_csv(Some(s)),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect(),
        _ => vec![],
    }
}

fn parse_entity_query_args(
    query: &HashMap<String, String>,
    body: Option<&Map<String, Value>>,
) -> Result<ParsedEntityQuery, Response> {
    let str_param = |key: &str| -> Option<String> {
        if let Some(v) = body.and_then(|b| b.get(key)) {
            if let Some(s) = v.as_str() {
                return Some(s.to_string());
            }
            if let Some(n) = v.as_i64() {
                return Some(n.to_string());
            }
        }
        query.get(key).cloned()
    };
    let raw_limit = str_param("limit");
    if let Some(ref rl) = raw_limit {
        if rl.is_empty() || rl.len() > 4 || !rl.chars().all(|c| c.is_ascii_digit()) {
            return Err(problem_error(
                StatusCode::BAD_REQUEST,
                "limit must be an integer 1..500",
                "invalid_limit",
            ));
        }
    }
    let limit = raw_limit
        .as_deref()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(100);
    if !(1..=500).contains(&limit) {
        return Err(problem_error(
            StatusCode::BAD_REQUEST,
            "limit must be an integer 1..500",
            "invalid_limit",
        ));
    }
    let raw_offset = str_param("offset");
    if let Some(ref ro) = raw_offset {
        if ro.is_empty() || ro.len() > 9 || !ro.chars().all(|c| c.is_ascii_digit()) {
            return Err(problem_error(
                StatusCode::BAD_REQUEST,
                "offset must be an integer >= 0",
                "invalid_offset",
            ));
        }
    }
    let offset = raw_offset
        .as_deref()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);

    let mut types = parse_csv(query.get("type").map(String::as_str));
    let mut ids = parse_csv(query.get("id").map(String::as_str));
    let mut raw_id_patterns: Vec<String> = query
        .get("idPattern")
        .filter(|s| !s.is_empty())
        .cloned()
        .into_iter()
        .collect();
    if let Some(b) = body {
        if let Some(Value::Array(entities)) = b.get("entities") {
            types.clear();
            ids.clear();
            raw_id_patterns.clear();
            for item in entities {
                if let Some(obj) = item.as_object() {
                    if let Some(t) = obj.get("type").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            types.push(t.trim().to_string());
                        }
                    }
                    if let Some(id) = obj.get("id").and_then(Value::as_str) {
                        if !id.trim().is_empty() {
                            ids.push(id.trim().to_string());
                        }
                    }
                    if let Some(pat) = obj.get("idPattern").and_then(Value::as_str) {
                        if !pat.is_empty() {
                            raw_id_patterns.push(pat.to_string());
                        }
                    }
                }
            }
        } else {
            let bt = json_str_or_csv(b.get("type"));
            if !bt.is_empty() {
                types = bt;
            }
            let bi = json_str_or_csv(b.get("id"));
            if !bi.is_empty() {
                ids = bi;
            }
            if let Some(pat) = b.get("idPattern").and_then(Value::as_str) {
                if !pat.is_empty() {
                    raw_id_patterns = vec![pat.to_string()];
                }
            }
        }
    }
    let mut id_patterns = Vec::with_capacity(raw_id_patterns.len());
    for pat in raw_id_patterns {
        if pat.len() > 256 {
            return Err(problem_error(
                StatusCode::BAD_REQUEST,
                "idPattern exceeds 256 chars",
                "invalid_id_pattern",
            ));
        }
        let re = Regex::new(&pat).map_err(|_| {
            problem_error(
                StatusCode::BAD_REQUEST,
                &format!("invalid idPattern '{pat}'"),
                "invalid_id_pattern",
            )
        })?;
        id_patterns.push(re);
    }

    let mut attrs = parse_csv(query.get("attrs").map(String::as_str));
    if let Some(b) = body {
        let ba = json_str_or_csv(b.get("attrs"));
        if !ba.is_empty() {
            attrs = ba;
        }
    }
    let mut options = parse_csv(query.get("options").map(String::as_str));
    if let Some(b) = body {
        let bo = json_str_or_csv(b.get("options"));
        if !bo.is_empty() {
            options = bo;
        }
    }
    let format = str_param("format").unwrap_or_default();
    let key_values = options.iter().any(|o| o == "keyValues")
        || format == "keyValues"
        || format == "simplified";
    let sys_attrs = options.iter().any(|o| o == "sysAttrs");

    let q_node = if let Some(q_str) = str_param("q").map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(compile_ngsi_query(&q_str).map_err(|e| {
            problem_error(StatusCode::BAD_REQUEST, &e, "invalid_query")
        })?)
    } else {
        None
    };

    let geo_map = body.and_then(|b| b.get("geoQ")).and_then(Value::as_object);
    let geo_str = |k: &str| -> String {
        geo_map
            .and_then(|g| g.get(k))
            .or_else(|| body.and_then(|b| b.get(k)))
            .map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            })
            .or_else(|| query.get(k).cloned())
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let georel = geo_str("georel");
    let geometry = geo_str("geometry");
    let coordinates = geo_str("coordinates");
    let geoproperty = geo_str("geoproperty");
    let geo_query = if !georel.is_empty() || !geometry.is_empty() || !coordinates.is_empty() {
        if georel.is_empty() || geometry.is_empty() || coordinates.is_empty() {
            return Err(problem_error(
                StatusCode::BAD_REQUEST,
                "georel, geometry and coordinates must all be provided together",
                "invalid_geo_query",
            ));
        }
        Some(
            compile_geo_query(
                &georel,
                &geometry,
                &coordinates,
                (!geoproperty.is_empty()).then_some(geoproperty.as_str()),
            )
            .map_err(|e| problem_error(StatusCode::BAD_REQUEST, &e, "invalid_geo_query"))?,
        )
    } else {
        None
    };

    Ok(ParsedEntityQuery {
        limit,
        offset,
        types,
        ids,
        id_patterns,
        attrs,
        key_values,
        sys_attrs,
        q_node,
        geo_query,
        visibility: str_param("visibility"),
    })
}

async fn handle_ngsi_query_entities(
    state: AppState,
    caller: Caller,
    req_headers: HeaderMap,
    query: HashMap<String, String>,
    body_override: Option<Map<String, Value>>,
) -> Response {
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let parsed = match parse_entity_query_args(&query, body_override.as_ref()) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let datasources = match resolve_datasources_for_read(&state, &caller, tenant.as_deref()).await {
        Ok(ds) => ds,
        Err(resp) => return resp,
    };
    let vis_mode = match resolve_visibility_for_datasources(
        &caller,
        parsed.visibility.as_deref(),
        &datasources,
    ) {
        Ok(m) => m,
        Err(resp) => return resp,
    };
    let (content_type, include_context) = negotiate_ngsi_ld(&req_headers, true);
    let mut matches: Vec<(StoredDatasource, Vec<RegistryAttribute>, StoredRecord)> = Vec::new();
    for ds in &datasources {
        let registry = match state.store.get_attributes(&ds.id).await {
            Ok(r) => r,
            Err(e) => return internal_error(e),
        };
        let recs = match state.store.list_all_records(&ds.id).await {
            Ok(r) => r,
            Err(e) => return internal_error(e),
        };
        for rec in recs {
            let et = rec
                .entity
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !parsed.types.is_empty() && !parsed.types.iter().any(|t| t == et) {
                continue;
            }
            if !parsed.ids.is_empty() && !parsed.ids.iter().any(|id| id == &rec.entity_id) {
                continue;
            }
            if !parsed.id_patterns.is_empty()
                && !parsed
                    .id_patterns
                    .iter()
                    .any(|re| re.is_match(&rec.entity_id))
            {
                continue;
            }
            if parsed.q_node.is_some() || parsed.geo_query.is_some() {
                let eval_view = project_entity_with_options(
                    &rec,
                    &ProjectionOptions {
                        registry: &registry,
                        context_urls: &[],
                        mode: vis_mode,
                        include_context: false,
                        attrs: None,
                        key_values: false,
                        sys_attrs: parsed.sys_attrs,
                    },
                );
                if let Some(q_node) = &parsed.q_node {
                    if !eval_ngsi_query(&eval_view, q_node) {
                        continue;
                    }
                }
                if let Some(geo_q) = &parsed.geo_query {
                    if !eval_geo_query(&eval_view, geo_q) {
                        continue;
                    }
                }
            }
            matches.push((ds.clone(), registry.clone(), rec));
        }
    }
    matches.sort_by(|a, b| {
        a.2.entity_id
            .cmp(&b.2.entity_id)
            .then_with(|| a.0.id.cmp(&b.0.id))
    });
    let total = matches.len();
    let payload: Vec<Value> = matches
        .into_iter()
        .skip(parsed.offset)
        .take(parsed.limit)
        .map(|(ds, registry, rec)| {
            project_entity_with_options(
                &rec,
                &ProjectionOptions {
                    registry: &registry,
                    context_urls: &ds.contexts,
                    mode: vis_mode,
                    include_context,
                    attrs: Some(&parsed.attrs),
                    key_values: parsed.key_values,
                    sys_attrs: parsed.sys_attrs,
                },
            )
        })
        .collect();
    let single_ds = if datasources.len() == 1 {
        Some(&datasources[0])
    } else {
        None
    };
    let mut response = Json(Value::Array(payload)).into_response();
    let headers = response.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&build_link_header(
        single_ds.and_then(|d| d.license_url.as_deref()),
    )) {
        headers.insert("link", v);
    }
    headers.insert(
        "ngsild-results-count",
        HeaderValue::from_str(&total.to_string()).unwrap(),
    );
    if let Some(ds) = single_ds {
        if let Ok(v) = HeaderValue::from_str(&ds.license) {
            headers.insert("x-lds-license", v);
        }
        if let Ok(v) = HeaderValue::from_str(&ds.slug) {
            headers.insert("x-lds-datasource", v);
        }
    }
    headers.insert(
        "x-lds-context",
        HeaderValue::from_static(NGSI_LD_CORE_CONTEXT),
    );
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    headers.insert(
        "cache-control",
        HeaderValue::from_static(if vis_mode == "restricted" {
            "private, no-store"
        } else {
            "public, max-age=60"
        }),
    );
    headers.insert("content-type", HeaderValue::from_static(content_type));
    response
}

async fn ngsi_list_entities(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    handle_ngsi_query_entities(state, caller, req_headers, query, None).await
}

async fn ngsi_post_query(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let parsed_body = if body.is_empty() {
        Map::new()
    } else {
        let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&body) else {
            return problem_error(
                StatusCode::BAD_REQUEST,
                "query payload must be a JSON object",
                "invalid_body",
            );
        };
        map
    };
    handle_ngsi_query_entities(state, caller, req_headers, query, Some(parsed_body)).await
}

async fn ngsi_get_entity(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(entity_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(entity_id) = clean_id(&entity_id, 512) else {
        return problem_error(StatusCode::BAD_REQUEST, "invalid entityId", "invalid_entity_id");
    };
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let datasources = match resolve_datasources_for_read(&state, &caller, tenant.as_deref()).await {
        Ok(ds) => ds,
        Err(resp) => return resp,
    };
    let mut found = Vec::new();
    for ds in datasources {
        match state.store.get_record(&ds.id, &entity_id).await {
            Ok(Some(rec)) => found.push((ds, rec)),
            Ok(None) => {}
            Err(e) => return internal_error(e),
        }
    }
    let (ds, record) = match found.len() {
        0 => {
            return problem_error(
                StatusCode::NOT_FOUND,
                &format!("entity '{entity_id}' not found"),
                "not_found",
            )
        }
        1 => found.remove(0),
        _ => {
            return problem_error(
                StatusCode::BAD_REQUEST,
                &format!("entity '{entity_id}' exists in multiple datasources; specify NGSILD-Tenant"),
                "ambiguous_entity",
            )
        }
    };
    let vis_mode = match resolve_visibility_for_datasources(
        &caller,
        query.get("visibility").map(String::as_str),
        std::slice::from_ref(&ds),
    ) {
        Ok(m) => m,
        Err(resp) => return resp,
    };
    let registry = match state.store.get_attributes(&ds.id).await {
        Ok(r) => r,
        Err(e) => return internal_error(e),
    };
    let options = parse_csv(query.get("options").map(String::as_str));
    let format = query.get("format").map(String::as_str).unwrap_or("");
    let key_values = options.iter().any(|o| o == "keyValues")
        || format == "keyValues"
        || format == "simplified";
    let sys_attrs = options.iter().any(|o| o == "sysAttrs");
    let attrs = parse_csv(query.get("attrs").map(String::as_str));
    let (content_type, include_context) = negotiate_ngsi_ld(&req_headers, true);
    let projected = project_entity_with_options(
        &record,
        &ProjectionOptions {
            registry: &registry,
            context_urls: &ds.contexts,
            mode: vis_mode,
            include_context,
            attrs: Some(&attrs),
            key_values,
            sys_attrs,
        },
    );
    let mut response = Json(projected).into_response();
    let headers = response.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&build_link_header(ds.license_url.as_deref())) {
        headers.insert("link", v);
    }
    if let Ok(v) = HeaderValue::from_str(&ds.license) {
        headers.insert("x-lds-license", v);
    }
    if let Ok(v) = HeaderValue::from_str(&ds.slug) {
        headers.insert("x-lds-datasource", v);
    }
    headers.insert(
        "x-lds-context",
        HeaderValue::from_static(NGSI_LD_CORE_CONTEXT),
    );
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    headers.insert(
        "cache-control",
        HeaderValue::from_static(if vis_mode == "restricted" {
            "private, no-store"
        } else {
            "public, max-age=60"
        }),
    );
    headers.insert("content-type", HeaderValue::from_static(content_type));
    response
}

fn ingest_principal_from_caller(caller: &Caller) -> Option<IngestPrincipal> {
    caller.principal.as_ref().map(|p| IngestPrincipal {
        sub: Some(p.sub.clone()),
        org: p.org.clone(),
        account: p.account.clone(),
    })
}

async fn ngsi_create_entity(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let Ok(Value::Object(raw)) = serde_json::from_slice::<Value>(&body) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "entity must be a JSON object",
            "invalid_body",
        );
    };
    if body.len() > 256 * 1024 {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "entity exceeds 256KB",
            "payload_too_large",
        );
    }
    let entity_type = raw
        .get("type")
        .or_else(|| raw.get("@type"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let Some(entity_type) = entity_type else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "entity requires a non-empty type",
            "invalid_entity_type",
        );
    };
    if !raw.contains_key("id") && !raw.contains_key("@id") && !raw.contains_key("ngsiLdId") {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "entity requires an id",
            "invalid_entity_id",
        );
    }
    let ds = match resolve_datasource_for_write(
        &state,
        &caller,
        tenant.as_deref(),
        Some(&entity_type),
    )
    .await
    {
        Ok(d) => d,
        Err(resp) => return resp,
    };
    let like = DatasourceLike {
        id: ds.id.clone(),
        entity_type: ds.entity_type.clone(),
    };
    let (entity_id, _, _) = match resolve_identity(&like, &raw, None) {
        Ok(ident) => ident,
        Err(msg) => return problem_error(StatusCode::BAD_REQUEST, &msg, "invalid_entity_id"),
    };
    match state.store.get_record(&ds.id, &entity_id).await {
        Ok(Some(_)) => {
            return problem_error(
                StatusCode::CONFLICT,
                &format!("entity '{entity_id}' already exists"),
                "already_exists",
            )
        }
        Ok(None) => {}
        Err(e) => return internal_error(e),
    }
    let registry = match state.store.get_attributes(&ds.id).await {
        Ok(r) => r,
        Err(e) => return internal_error(e),
    };
    let principal = ingest_principal_from_caller(&caller);
    let ingested = match ingest_record(&like, &registry, &raw, principal.as_ref(), None) {
        Ok(r) => r,
        Err(msg) => return problem_error(StatusCode::BAD_REQUEST, &msg, "invalid_body"),
    };
    let (saved, _) = match state.store.upsert_record(ingested.record).await {
        Ok(r) => r,
        Err(e) => return internal_error(e),
    };
    let mut resp = StatusCode::CREATED.into_response();
    if let Ok(loc) = HeaderValue::from_str(&format!(
        "/ngsi-ld/v1/entities/{}",
        percent_encode_segment(&saved.entity_id)
    )) {
        resp.headers_mut().insert("location", loc);
    }
    resp.headers_mut().insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    resp
}

async fn handle_entity_attrs_write(
    state: AppState,
    caller: Caller,
    req_headers: HeaderMap,
    entity_id: String,
    query: HashMap<String, String>,
    body: Bytes,
    delete_null: bool,
) -> Response {
    let Some(entity_id) = clean_id(&entity_id, 512) else {
        return problem_error(StatusCode::BAD_REQUEST, "invalid entityId", "invalid_entity_id");
    };
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let Ok(Value::Object(patch)) = serde_json::from_slice::<Value>(&body) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "attributes payload must be a JSON object",
            "invalid_body",
        );
    };
    let (ds, existing) =
        match resolve_entity_for_write(&state, &caller, tenant.as_deref(), &entity_id).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let registry = match state.store.get_attributes(&ds.id).await {
        Ok(r) => r,
        Err(e) => return internal_error(e),
    };
    let no_overwrite =
        !delete_null && parse_csv(query.get("options").map(String::as_str)).iter().any(|o| o == "noOverwrite");
    let principal = ingest_principal_from_caller(&caller);
    let merged = merge_entity_attributes(
        &existing,
        &registry,
        &patch,
        principal.as_ref(),
        no_overwrite,
        delete_null,
    );
    if let Err(e) = state.store.upsert_record(merged.record).await {
        return internal_error(e);
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn ngsi_append_entity_attrs(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(entity_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    handle_entity_attrs_write(state, caller, req_headers, entity_id, query, body, false).await
}

async fn ngsi_patch_entity_attrs(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(entity_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    handle_entity_attrs_write(state, caller, req_headers, entity_id, query, body, true).await
}

async fn ngsi_delete_entity(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(entity_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(entity_id) = clean_id(&entity_id, 512) else {
        return problem_error(StatusCode::BAD_REQUEST, "invalid entityId", "invalid_entity_id");
    };
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let (ds, _) =
        match resolve_entity_for_write(&state, &caller, tenant.as_deref(), &entity_id).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    if let Err(e) = state.store.delete_record(&ds.id, &entity_id).await {
        return internal_error(e);
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn ngsi_delete_entity_attr(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path((entity_id, attr_name)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(entity_id) = clean_id(&entity_id, 512) else {
        return problem_error(StatusCode::BAD_REQUEST, "invalid entityId", "invalid_id");
    };
    let Some(attr_name) = clean_id(&attr_name, 128) else {
        return problem_error(StatusCode::BAD_REQUEST, "invalid attrName", "invalid_id");
    };
    if is_reserved_attribute_name(&attr_name) {
        return problem_error(
            StatusCode::BAD_REQUEST,
            &format!("cannot delete reserved attribute '{attr_name}'"),
            "reserved_attribute",
        );
    }
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let (ds, existing) =
        match resolve_entity_for_write(&state, &caller, tenant.as_deref(), &entity_id).await {
            Ok(v) => v,
            Err(resp) => return resp,
        };
    let mut attrs = existing.attributes.as_object().cloned().unwrap_or_default();
    if attrs.remove(&attr_name).is_none() {
        return problem_error(
            StatusCode::NOT_FOUND,
            &format!("attribute '{attr_name}' not found on entity '{entity_id}'"),
            "not_found",
        );
    }
    let next_version = existing.version + 1;
    let mut core = existing.core.as_object().cloned().unwrap_or_default();
    core.insert("version".into(), json!(next_version));
    core.insert(
        "updatedAt".into(),
        Value::String(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)),
    );
    if let Some(sub) = caller.principal.as_ref().map(|p| p.sub.clone()) {
        core.insert("ingestedBy".into(), Value::String(sub));
    }
    let updated = StoredRecord {
        datasource_id: ds.id,
        entity_id,
        source_record_id: existing.source_record_id,
        version: next_version,
        core: Value::Object(core),
        entity: existing.entity,
        attributes: Value::Object(attrs),
    };
    if let Err(e) = state.store.upsert_record(updated).await {
        return internal_error(e);
    }
    StatusCode::NO_CONTENT.into_response()
}

async fn ngsi_batch_upsert(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    if caller.kind == CallerKind::Anon {
        return problem_error(
            StatusCode::UNAUTHORIZED,
            "anonymous callers may only read public exports",
            "auth_required",
        );
    }
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&body) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entities",
            "invalid_records",
        );
    };
    if items.is_empty() || items.len() > 1000 {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entities",
            "invalid_records",
        );
    }
    let replace_mode = parse_csv(query.get("options").map(String::as_str))
        .iter()
        .any(|o| o == "replace");
    let principal = ingest_principal_from_caller(&caller);
    let mut created_ids = Vec::new();
    let mut updated_ids = Vec::new();
    let mut errors = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let Some(raw) = item.as_object() else {
            errors.push(json!({
                "entityId": format!("items[{idx}]"),
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "entity must be a JSON object" }
            }));
            continue;
        };
        let entity_type = raw
            .get("type")
            .or_else(|| raw.get("@type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let ds = match resolve_datasource_for_write(&state, &caller, tenant.as_deref(), entity_type).await {
            Ok(d) => d,
            Err(_) => {
                let eid = raw.get("id").and_then(Value::as_str).unwrap_or("unknown");
                errors.push(json!({
                    "entityId": eid,
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "unable to resolve target datasource" }
                }));
                continue;
            }
        };
        let like = DatasourceLike {
            id: ds.id.clone(),
            entity_type: ds.entity_type.clone(),
        };
        let (entity_id, _, _) = match resolve_identity(&like, raw, None) {
            Ok(ident) => ident,
            Err(msg) => {
                errors.push(json!({
                    "entityId": raw.get("id").and_then(Value::as_str).unwrap_or("unknown"),
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": msg }
                }));
                continue;
            }
        };
        let registry = match state.store.get_attributes(&ds.id).await {
            Ok(r) => r,
            Err(e) => return internal_error(e),
        };
        let existing = match state.store.get_record(&ds.id, &entity_id).await {
            Ok(r) => r,
            Err(e) => return internal_error(e),
        };
        let next_rec = if let Some(prev) = existing.as_ref().filter(|_| !replace_mode) {
            merge_entity_attributes(prev, &registry, raw, principal.as_ref(), false, false).record
        } else {
            match ingest_record(&like, &registry, raw, principal.as_ref(), existing.as_ref()) {
                Ok(res) => res.record,
                Err(msg) => {
                    errors.push(json!({
                        "entityId": entity_id,
                        "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": msg }
                    }));
                    continue;
                }
            }
        };
        match state.store.upsert_record(next_rec).await {
            Ok((saved, created)) => {
                if created {
                    created_ids.push(saved.entity_id);
                } else {
                    updated_ids.push(saved.entity_id);
                }
            }
            Err(e) => {
                errors.push(json!({
                    "entityId": entity_id,
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/InternalError", "title": "Internal Error", "detail": e.message }
                }));
            }
        }
    }
    if errors.is_empty() && updated_ids.is_empty() {
        return (StatusCode::CREATED, Json(json!(created_ids))).into_response();
    }
    if errors.is_empty() && created_ids.is_empty() {
        return StatusCode::NO_CONTENT.into_response();
    }
    let mut success = created_ids;
    success.extend(updated_ids);
    (
        StatusCode::MULTI_STATUS,
        Json(json!({ "success": success, "errors": errors })),
    )
        .into_response()
}

async fn ngsi_batch_create(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    if caller.kind == CallerKind::Anon {
        return problem_error(
            StatusCode::UNAUTHORIZED,
            "anonymous callers may only read public exports",
            "auth_required",
        );
    }
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&body) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entities",
            "invalid_records",
        );
    };
    if items.is_empty() || items.len() > 1000 {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entities",
            "invalid_records",
        );
    }
    let principal = ingest_principal_from_caller(&caller);
    let mut created_ids = Vec::new();
    let mut errors = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let Some(raw) = item.as_object() else {
            errors.push(json!({
                "entityId": format!("items[{idx}]"),
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "entity must be a JSON object" }
            }));
            continue;
        };
        let entity_type = raw
            .get("type")
            .or_else(|| raw.get("@type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let ds = match resolve_datasource_for_write(&state, &caller, tenant.as_deref(), entity_type).await {
            Ok(d) => d,
            Err(_) => {
                errors.push(json!({
                    "entityId": raw.get("id").and_then(Value::as_str).unwrap_or("unknown"),
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "unable to resolve target datasource" }
                }));
                continue;
            }
        };
        let like = DatasourceLike {
            id: ds.id.clone(),
            entity_type: ds.entity_type.clone(),
        };
        let (entity_id, _, _) = match resolve_identity(&like, raw, None) {
            Ok(ident) => ident,
            Err(msg) => {
                errors.push(json!({
                    "entityId": raw.get("id").and_then(Value::as_str).unwrap_or("unknown"),
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": msg }
                }));
                continue;
            }
        };
        if state
            .store
            .get_record(&ds.id, &entity_id)
            .await
            .ok()
            .flatten()
            .is_some()
        {
            errors.push(json!({
                "entityId": entity_id,
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/AlreadyExists", "title": "Already Exists", "detail": format!("entity '{entity_id}' already exists") }
            }));
            continue;
        }
        let registry = match state.store.get_attributes(&ds.id).await {
            Ok(r) => r,
            Err(e) => return internal_error(e),
        };
        let ingested = match ingest_record(&like, &registry, raw, principal.as_ref(), None) {
            Ok(r) => r,
            Err(msg) => {
                errors.push(json!({
                    "entityId": entity_id,
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": msg }
                }));
                continue;
            }
        };
        match state.store.upsert_record(ingested.record).await {
            Ok((saved, _)) => created_ids.push(saved.entity_id),
            Err(e) => errors.push(json!({
                "entityId": entity_id,
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/InternalError", "title": "Internal Error", "detail": e.message }
            })),
        }
    }
    if errors.is_empty() {
        (StatusCode::CREATED, Json(json!(created_ids))).into_response()
    } else {
        (
            StatusCode::MULTI_STATUS,
            Json(json!({ "success": created_ids, "errors": errors })),
        )
            .into_response()
    }
}

async fn ngsi_batch_update(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    if caller.kind == CallerKind::Anon {
        return problem_error(
            StatusCode::UNAUTHORIZED,
            "anonymous callers may only read public exports",
            "auth_required",
        );
    }
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&body) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entities",
            "invalid_records",
        );
    };
    if items.is_empty() || items.len() > 1000 {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entities",
            "invalid_records",
        );
    }
    let no_overwrite = parse_csv(query.get("options").map(String::as_str))
        .iter()
        .any(|o| o == "noOverwrite");
    let principal = ingest_principal_from_caller(&caller);
    let mut updated_ids = Vec::new();
    let mut errors = Vec::new();
    for (idx, item) in items.iter().enumerate() {
        let Some(raw) = item.as_object() else {
            errors.push(json!({
                "entityId": format!("items[{idx}]"),
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "entity must be a JSON object with string id" }
            }));
            continue;
        };
        let Some(eid) = raw.get("id").and_then(Value::as_str) else {
            errors.push(json!({
                "entityId": format!("items[{idx}]"),
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "entity must have string id" }
            }));
            continue;
        };
        let (ds, existing) = match resolve_entity_for_write(&state, &caller, tenant.as_deref(), eid).await {
            Ok(v) => v,
            Err(_) => {
                errors.push(json!({
                    "entityId": eid,
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/ResourceNotFound", "title": "Resource Not Found", "detail": format!("entity '{eid}' not found") }
                }));
                continue;
            }
        };
        let registry = match state.store.get_attributes(&ds.id).await {
            Ok(r) => r,
            Err(e) => return internal_error(e),
        };
        let merged = merge_entity_attributes(&existing, &registry, raw, principal.as_ref(), no_overwrite, false);
        match state.store.upsert_record(merged.record).await {
            Ok(_) => updated_ids.push(existing.entity_id),
            Err(e) => errors.push(json!({
                "entityId": eid,
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/InternalError", "title": "Internal Error", "detail": e.message }
            })),
        }
    }
    if errors.is_empty() {
        StatusCode::NO_CONTENT.into_response()
    } else {
        (
            StatusCode::MULTI_STATUS,
            Json(json!({ "success": updated_ids, "errors": errors })),
        )
            .into_response()
    }
}

async fn ngsi_batch_delete(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
    body: Bytes,
) -> Response {
    if caller.kind == CallerKind::Anon {
        return problem_error(
            StatusCode::UNAUTHORIZED,
            "anonymous callers may only read public exports",
            "auth_required",
        );
    }
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let Ok(Value::Array(items)) = serde_json::from_slice::<Value>(&body) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entity IDs",
            "invalid_records",
        );
    };
    if items.is_empty() || items.len() > 1000 {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "body must be a non-empty array of 1..1000 entity IDs",
            "invalid_records",
        );
    }
    let mut deleted_ids = Vec::new();
    let mut errors = Vec::new();
    for item in items {
        let Some(eid) = item.as_str().and_then(|s| clean_id(s, 512)) else {
            errors.push(json!({
                "entityId": item.to_string(),
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/BadRequestData", "title": "Bad Request Data", "detail": "entityId must be a valid string" }
            }));
            continue;
        };
        let (ds, _) = match resolve_entity_for_write(&state, &caller, tenant.as_deref(), &eid).await {
            Ok(v) => v,
            Err(_) => {
                errors.push(json!({
                    "entityId": eid,
                    "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/ResourceNotFound", "title": "Resource Not Found", "detail": format!("entity '{eid}' not found") }
                }));
                continue;
            }
        };
        if let Err(e) = state.store.delete_record(&ds.id, &eid).await {
            errors.push(json!({
                "entityId": eid,
                "error": { "type": "https://uri.etsi.org/ngsi-ld/errors/InternalError", "title": "Internal Error", "detail": e.message }
            }));
            continue;
        }
        deleted_ids.push(eid);
    }
    if errors.is_empty() {
        StatusCode::NO_CONTENT.into_response()
    } else {
        (
            StatusCode::MULTI_STATUS,
            Json(json!({ "success": deleted_ids, "errors": errors })),
        )
            .into_response()
    }
}

struct AttrDiscoveryInfo {
    attribute_types: BTreeSet<String>,
    type_names: BTreeSet<String>,
    count: usize,
}

struct DiscoverySummary {
    type_counts: BTreeMap<String, usize>,
    type_attr_names: BTreeMap<String, BTreeSet<String>>,
    attr_info: BTreeMap<String, AttrDiscoveryInfo>,
}

async fn collect_discovery(
    state: &AppState,
    caller: &Caller,
    tenant: Option<&str>,
    raw_vis: Option<&str>,
) -> Result<DiscoverySummary, Response> {
    let datasources = resolve_datasources_for_read(state, caller, tenant).await?;
    let vis_mode = resolve_visibility_for_datasources(caller, raw_vis, &datasources)?;
    let restricted = vis_mode == "restricted";
    let mut type_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut type_attr_names: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut attr_info: BTreeMap<String, AttrDiscoveryInfo> = BTreeMap::new();
    for ds in datasources {
        let registry = state
            .store
            .get_attributes(&ds.id)
            .await
            .map_err(internal_error)?;
        let allowed_attrs: Vec<RegistryAttribute> = registry
            .into_iter()
            .filter(|a| {
                if restricted {
                    matches!(a.visibility.as_str(), "public" | "restricted")
                } else {
                    a.visibility == "public"
                }
            })
            .collect();
        let recs = state
            .store
            .list_all_records(&ds.id)
            .await
            .map_err(internal_error)?;
        if recs.is_empty() {
            type_counts.entry(ds.entity_type.clone()).or_insert(0);
            let set = type_attr_names.entry(ds.entity_type.clone()).or_default();
            for a in &allowed_attrs {
                set.insert(a.name.clone());
                let entry = attr_info.entry(a.name.clone()).or_insert_with(|| AttrDiscoveryInfo {
                    attribute_types: BTreeSet::new(),
                    type_names: BTreeSet::new(),
                    count: 0,
                });
                entry.attribute_types.insert(a.ngsi_ld_type.clone());
                entry.type_names.insert(ds.entity_type.clone());
            }
            continue;
        }
        for rec in recs {
            let et = rec
                .entity
                .get("type")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .unwrap_or(&ds.entity_type)
                .to_string();
            *type_counts.entry(et.clone()).or_insert(0) += 1;
            let set = type_attr_names.entry(et.clone()).or_default();
            if let Some(map) = rec.attributes.as_object() {
                for a in &allowed_attrs {
                    if map.contains_key(&a.name) {
                        set.insert(a.name.clone());
                        let entry =
                            attr_info
                                .entry(a.name.clone())
                                .or_insert_with(|| AttrDiscoveryInfo {
                                    attribute_types: BTreeSet::new(),
                                    type_names: BTreeSet::new(),
                                    count: 0,
                                });
                        entry.attribute_types.insert(a.ngsi_ld_type.clone());
                        entry.type_names.insert(et.clone());
                        entry.count += 1;
                    }
                }
            }
        }
    }
    Ok(DiscoverySummary {
        type_counts,
        type_attr_names,
        attr_info,
    })
}

fn ngsi_json_response(body: Value, content_type: &'static str) -> Response {
    let mut resp = Json(body).into_response();
    let headers = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&build_link_header(None)) {
        headers.insert("link", v);
    }
    headers.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(EXPOSE_HEADERS),
    );
    headers.insert("content-type", HeaderValue::from_static(content_type));
    resp
}

async fn ngsi_list_types(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let summary = match collect_discovery(
        &state,
        &caller,
        tenant.as_deref(),
        query.get("visibility").map(String::as_str),
    )
    .await
    {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let (content_type, include_context) = negotiate_ngsi_ld(&req_headers, true);
    let details = query.get("details").map(String::as_str) == Some("true");
    if details {
        let list: Vec<Value> = summary
            .type_counts
            .keys()
            .map(|t| {
                let attrs: Vec<String> = summary
                    .type_attr_names
                    .get(t)
                    .map(|s| s.iter().cloned().collect())
                    .unwrap_or_default();
                let mut obj = Map::new();
                obj.insert("id".into(), Value::String(t.clone()));
                obj.insert("type".into(), Value::String("EntityType".into()));
                obj.insert("typeName".into(), Value::String(t.clone()));
                obj.insert("attributeNames".into(), json!(attrs));
                if include_context {
                    obj.insert("@context".into(), json!([NGSI_LD_CORE_CONTEXT]));
                }
                Value::Object(obj)
            })
            .collect();
        return ngsi_json_response(Value::Array(list), content_type);
    }
    let type_list: Vec<String> = summary.type_counts.keys().cloned().collect();
    let mut obj = Map::new();
    obj.insert(
        "id".into(),
        Value::String("urn:ngsi-ld:EntityTypeList:default".into()),
    );
    obj.insert("type".into(), Value::String("EntityTypeList".into()));
    obj.insert("typeList".into(), json!(type_list));
    if include_context {
        obj.insert("@context".into(), json!([NGSI_LD_CORE_CONTEXT]));
    }
    ngsi_json_response(Value::Object(obj), content_type)
}

async fn ngsi_get_type(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(type_name): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(type_name) = clean_id(&type_name, 128) else {
        return problem_error(StatusCode::BAD_REQUEST, "invalid type", "invalid_entity_type");
    };
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let summary = match collect_discovery(
        &state,
        &caller,
        tenant.as_deref(),
        query.get("visibility").map(String::as_str),
    )
    .await
    {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let Some(&count) = summary.type_counts.get(&type_name) else {
        return problem_error(
            StatusCode::NOT_FOUND,
            &format!("entity type '{type_name}' not found"),
            "not_found",
        );
    };
    let (content_type, include_context) = negotiate_ngsi_ld(&req_headers, true);
    let attr_details: Vec<Value> = summary
        .type_attr_names
        .get(&type_name)
        .map(|names| {
            names
                .iter()
                .map(|name| {
                    let types: Vec<String> = summary
                        .attr_info
                        .get(name)
                        .map(|i| i.attribute_types.iter().cloned().collect())
                        .unwrap_or_else(|| vec!["Property".into()]);
                    json!({
                        "id": name,
                        "type": "Attribute",
                        "attributeName": name,
                        "attributeTypes": types,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut obj = Map::new();
    obj.insert("id".into(), Value::String(type_name.clone()));
    obj.insert("type".into(), Value::String("EntityTypeInfo".into()));
    obj.insert("typeName".into(), Value::String(type_name));
    obj.insert("entityCount".into(), json!(count));
    obj.insert("attributeDetails".into(), Value::Array(attr_details));
    if include_context {
        obj.insert("@context".into(), json!([NGSI_LD_CORE_CONTEXT]));
    }
    ngsi_json_response(Value::Object(obj), content_type)
}

async fn ngsi_list_attributes(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let summary = match collect_discovery(
        &state,
        &caller,
        tenant.as_deref(),
        query.get("visibility").map(String::as_str),
    )
    .await
    {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let (content_type, include_context) = negotiate_ngsi_ld(&req_headers, true);
    let details = query.get("details").map(String::as_str) == Some("true");
    if details {
        let list: Vec<Value> = summary
            .attr_info
            .iter()
            .map(|(name, info)| {
                let mut obj = Map::new();
                obj.insert("id".into(), Value::String(name.clone()));
                obj.insert("type".into(), Value::String("Attribute".into()));
                obj.insert("attributeName".into(), Value::String(name.clone()));
                obj.insert(
                    "attributeTypes".into(),
                    json!(info.attribute_types.iter().cloned().collect::<Vec<_>>()),
                );
                obj.insert(
                    "typeNames".into(),
                    json!(info.type_names.iter().cloned().collect::<Vec<_>>()),
                );
                if include_context {
                    obj.insert("@context".into(), json!([NGSI_LD_CORE_CONTEXT]));
                }
                Value::Object(obj)
            })
            .collect();
        return ngsi_json_response(Value::Array(list), content_type);
    }
    let names: Vec<String> = summary.attr_info.keys().cloned().collect();
    let mut obj = Map::new();
    obj.insert(
        "id".into(),
        Value::String("urn:ngsi-ld:AttributeList:default".into()),
    );
    obj.insert("type".into(), Value::String("AttributeList".into()));
    obj.insert("attributeList".into(), json!(names));
    if include_context {
        obj.insert("@context".into(), json!([NGSI_LD_CORE_CONTEXT]));
    }
    ngsi_json_response(Value::Object(obj), content_type)
}

async fn ngsi_get_attribute(
    State(state): State<AppState>,
    Extension(caller): Extension<Caller>,
    req_headers: HeaderMap,
    Path(attr_name): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(attr_name) = clean_id(&attr_name, 128) else {
        return problem_error(
            StatusCode::BAD_REQUEST,
            "invalid attribute name",
            "invalid_attribute_name",
        );
    };
    let tenant = match extract_tenant_param(&req_headers, &query) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let summary = match collect_discovery(
        &state,
        &caller,
        tenant.as_deref(),
        query.get("visibility").map(String::as_str),
    )
    .await
    {
        Ok(s) => s,
        Err(resp) => return resp,
    };
    let Some(info) = summary.attr_info.get(&attr_name) else {
        return problem_error(
            StatusCode::NOT_FOUND,
            &format!("attribute '{attr_name}' not found"),
            "not_found",
        );
    };
    let (content_type, include_context) = negotiate_ngsi_ld(&req_headers, true);
    let mut obj = Map::new();
    obj.insert("id".into(), Value::String(attr_name.clone()));
    obj.insert("type".into(), Value::String("Attribute".into()));
    obj.insert("attributeName".into(), Value::String(attr_name));
    obj.insert("attributeCount".into(), json!(info.count));
    obj.insert(
        "attributeTypes".into(),
        json!(info.attribute_types.iter().cloned().collect::<Vec<_>>()),
    );
    obj.insert(
        "typeNames".into(),
        json!(info.type_names.iter().cloned().collect::<Vec<_>>()),
    );
    if include_context {
        obj.insert("@context".into(), json!([NGSI_LD_CORE_CONTEXT]));
    }
    ngsi_json_response(Value::Object(obj), content_type)
}

fn build_app(state: AppState) -> Router {
    let cors = if state.config.cors_origins.is_empty() {
        if state.config.is_prod {
            None
        } else {
            Some(CorsLayer::new().allow_origin(Any))
        }
    } else {
        let origins = state
            .config
            .cors_origins
            .iter()
            .filter_map(|origin| origin.parse().ok())
            .collect::<Vec<_>>();
        Some(
            CorsLayer::new()
                .allow_origin(AllowOrigin::list(origins))
                .allow_methods(Any)
                .allow_headers(Any),
        )
    };
    let mut app = Router::new()
        .route("/health", get(health))
        .route("/metrics", get(metrics))
        .route("/v1/lds/licenses", get(licenses_route))
        .route(
            "/v1/lds/datasources",
            get(list_datasources).post(create_datasource),
        )
        .route(
            "/v1/lds/datasources/{id}",
            get(get_datasource)
                .patch(patch_datasource)
                .delete(delete_datasource),
        )
        .route(
            "/v1/lds/datasources/{id}/attributes",
            get(get_attributes).put(put_attributes),
        )
        .route(
            "/v1/lds/datasources/{id}/records",
            post(ingest_records),
        )
        .route(
            "/v1/lds/datasources/{id}/entities",
            get(export_entities_list),
        )
        .route(
            "/v1/lds/datasources/{id}/entities/{entityId}",
            get(export_entities),
        )
        .route("/v1/lds/datasources/{id}/stats", get(datasource_stats))
        // ETSI NGSI-LD v1 API façade (with trailing-slash aliases for strict clients)
        .route(
            "/ngsi-ld/v1/entities",
            get(ngsi_list_entities).post(ngsi_create_entity),
        )
        .route(
            "/ngsi-ld/v1/entities/",
            get(ngsi_list_entities).post(ngsi_create_entity),
        )
        .route(
            "/ngsi-ld/v1/entities/{entityId}",
            get(ngsi_get_entity).delete(ngsi_delete_entity),
        )
        .route(
            "/ngsi-ld/v1/entities/{entityId}/attrs",
            post(ngsi_append_entity_attrs).patch(ngsi_patch_entity_attrs),
        )
        .route(
            "/ngsi-ld/v1/entities/{entityId}/attrs/{attrName}",
            delete(ngsi_delete_entity_attr),
        )
        .route("/ngsi-ld/v1/entityOperations/upsert", post(ngsi_batch_upsert))
        .route("/ngsi-ld/v1/entityOperations/upsert/", post(ngsi_batch_upsert))
        .route("/ngsi-ld/v1/entityOperations/create", post(ngsi_batch_create))
        .route("/ngsi-ld/v1/entityOperations/create/", post(ngsi_batch_create))
        .route("/ngsi-ld/v1/entityOperations/update", post(ngsi_batch_update))
        .route("/ngsi-ld/v1/entityOperations/update/", post(ngsi_batch_update))
        .route("/ngsi-ld/v1/entityOperations/delete", post(ngsi_batch_delete))
        .route("/ngsi-ld/v1/entityOperations/delete/", post(ngsi_batch_delete))
        .route("/ngsi-ld/v1/entityOperations/query", post(ngsi_post_query))
        .route("/ngsi-ld/v1/entityOperations/query/", post(ngsi_post_query))
        .route("/ngsi-ld/v1/types", get(ngsi_list_types))
        .route("/ngsi-ld/v1/types/", get(ngsi_list_types))
        .route("/ngsi-ld/v1/types/{type}", get(ngsi_get_type))
        .route("/ngsi-ld/v1/attributes", get(ngsi_list_attributes))
        .route("/ngsi-ld/v1/attributes/", get(ngsi_list_attributes))
        .route("/ngsi-ld/v1/attributes/{attrName}", get(ngsi_get_attribute))
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .layer(middleware::from_fn(audit_middleware))
        .layer(middleware::from_fn_with_state(state.clone(), security_and_metrics))
        .layer(axum::extract::DefaultBodyLimit::max(2 * 1024 * 1024))
        .with_state(state);
    if let Some(cors) = cors {
        app = app.layer(cors);
    }
    app
}

async fn check_health(port: u16) -> bool {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::net::TcpStream::connect(("127.0.0.1", port)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    if stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buffer = String::new();
    if stream.read_to_string(&mut buffer).is_err() {
        return false;
    }
    buffer.starts_with("HTTP/1.1 200") || buffer.starts_with("HTTP/1.0 200")
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info".into()),
        )
        .init();
    let config = config_from_env();
    if std::env::args().any(|arg| arg == "--healthcheck") {
        std::process::exit(if check_health(config.port).await { 0 } else { 1 });
    }
    if config.is_prod {
        if config.internal_secret.is_empty() {
            eprintln!("[lds] SYNAPSEONE_INTERNAL_SECRET must be set in production");
            std::process::exit(1);
        }
        if std::env::var("DATABASE_URL").unwrap_or_default().trim().is_empty() {
            eprintln!("[lds] DATABASE_URL must be set in production (in-memory fallback would split-brain)");
            std::process::exit(1);
        }
    }
    if config.internal_secret.is_empty() {
        tracing::warn!(
            "[lds][security] SYNAPSEONE_INTERNAL_SECRET not set — service-to-service auth disabled (dev default)."
        );
    }
    let database_url = std::env::var("DATABASE_URL").unwrap_or_default();
    let store = Store::connect(Some(&database_url)).await?;
    let state = AppState {
        store: store.clone(),
        config: config.clone(),
        metrics: Arc::new(Mutex::new(HashMap::new())),
        started: Instant::now(),
    };
    let app = build_app(state);
    let listener = TcpListener::bind(("0.0.0.0", config.port)).await?;
    tracing::info!(
        "[lds] SynapseLDS listening on :{} (db={})",
        config.port,
        if store.uses_postgres() {
            "postgres"
        } else {
            "memory"
        }
    );
    let audit_task = tokio::spawn(async {
        let mut interval = tokio::time::interval(Duration::from_secs(5));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            audit::flush_now().await;
        }
    });
    let result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await;
    audit_task.abort();
    result?;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut terminate = signal(SignalKind::terminate()).expect("sigterm handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use tower::ServiceExt;

    async fn state() -> AppState {
        AppState {
            store: Store::connect(None).await.unwrap(),
            config: Config {
                port: 0,
                is_prod: false,
                internal_secret: String::new(),
                cors_origins: vec![],
            },
            metrics: Arc::new(Mutex::new(HashMap::new())),
            started: Instant::now(),
        }
    }


    async fn send(
        app: Router,
        method: &str,
        uri: &str,
        body: Option<Value>,
        org: &str,
    ) -> (StatusCode, HeaderMap, Value) {
        let builder = HttpRequest::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json")
            .header("x-synapseone-user", "user-1")
            .header("x-synapseone-org", org);
        let request = builder
            .body(Body::from(
                body.map(|value| serde_json::to_vec(&value).unwrap())
                    .unwrap_or_default(),
            ))
            .unwrap();
        let response = app.oneshot(request).await.unwrap();
        let status = response.status();
        let headers = response.headers().clone();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, headers, json)
    }

    async fn create(app: Router) -> (String, Value) {
        let (status, _, body) = send(
            app,
            "POST",
            "/v1/lds/datasources",
            Some(json!({
                "name": "Business Registry",
                "entityType": "Organization",
                "license": "CC-BY-4.0",
            })),
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        (body["id"].as_str().unwrap().to_string(), body)
    }

    #[tokio::test]
    async fn datasource_lifecycle_and_licenses() {
        let app = build_app(state().await);
        let (status, _, body) = send(app.clone(), "GET", "/v1/lds/licenses", None, "org-a").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body.as_array().unwrap().len(), 6);

        let (id, body) = create(app.clone()).await;
        assert_eq!(body["licenseUrl"], "https://creativecommons.org/licenses/by/4.0/");
        let (status, _, fetched) = send(
            app.clone(),
            "GET",
            &format!("/v1/lds/datasources/{id}"),
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(fetched["id"], id);

        let (status, _, _) = send(
            app.clone(),
            "PATCH",
            &format!("/v1/lds/datasources/{id}"),
            Some(json!({"license": "ODbL-1.0"})),
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);

        let (status, _, _) = send(
            app,
            "DELETE",
            &format!("/v1/lds/datasources/{id}"),
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn attribute_registry_default_deny_and_reserved() {
        let app = build_app(state().await);
        let (id, _) = create(app.clone()).await;
        let (status, _, body) = send(
            app.clone(),
            "PUT",
            &format!("/v1/lds/datasources/{id}/attributes"),
            Some(json!({"attributes": [{"name": "name", "ngsiLdType": "Property", "visibility": "public"}]})),
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body[0]["name"], "name");

        let (status, _, body) = send(
            app,
            "PUT",
            &format!("/v1/lds/datasources/{id}/attributes"),
            Some(json!({"attributes": [{"name": "id"}]})),
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "reserved_attribute");
    }

    #[tokio::test]
    async fn ingest_and_public_export_filters_unregistered() {
        let app = build_app(state().await);
        let (id, _) = create(app.clone()).await;
        send(
            app.clone(),
            "PUT",
            &format!("/v1/lds/datasources/{id}/attributes"),
            Some(json!({
                "attributes": [
                    {"name": "name", "ngsiLdType": "Property", "visibility": "public"},
                    {"name": "ownerEmail", "sourceField": "email", "visibility": "restricted"},
                    {"name": "secret", "visibility": "internal"}
                ]
            })),
            "org-a",
        )
        .await;
        let (status, _, body) = send(
            app.clone(),
            "POST",
            &format!("/v1/lds/datasources/{id}/records"),
            Some(json!({"id": "55001", "name": "ACME", "email": "ops@acme.test", "secret": "hidden", "unregistered": "nope", "_core": {"x": 1}})),
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["created"], 1);
        assert!(body["quarantined"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["field"] == "_core"));

        let (status, headers, entities) = send(
            app.clone(),
            "GET",
            &format!("/v1/lds/datasources/{id}/entities"),
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(entities.as_array().unwrap().len(), 1);
        assert_eq!(entities[0]["name"]["value"], "ACME");
        assert!(entities[0].get("ownerEmail").is_none());
        assert!(entities[0].get("secret").is_none());
        assert!(entities[0].get("unregistered").is_none());
        assert_eq!(headers["x-lds-license"], "CC-BY-4.0");

        let (status, _, restricted) = send(
            app,
            "GET",
            &format!("/v1/lds/datasources/{id}/entities?visibility=restricted"),
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(restricted[0]["ownerEmail"]["value"], "ops@acme.test");
        assert!(restricted[0].get("secret").is_none());
    }

    #[tokio::test]
    async fn tenant_isolation_hides_datasources() {
        let app = build_app(state().await);
        let (id, _) = create(app.clone()).await;
        let (status, _, body) = send(
            app.clone(),
            "GET",
            &format!("/v1/lds/datasources/{id}"),
            None,
            "org-b",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["error"], "not_found");
        let (_, _, list) = send(app, "GET", "/v1/lds/datasources", None, "org-b").await;
        assert!(list.as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn pagination_validation() {
        let app = build_app(state().await);
        let (id, _) = create(app.clone()).await;
        let (status, _, body) = send(
            app,
            "GET",
            &format!("/v1/lds/datasources/{id}/entities?limit=0"),
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "invalid_limit");
    }

    #[tokio::test]
    async fn ngsi_ld_v1_facade_crud_query_and_context_compatibility() {
        let app = build_app(state().await);
        let (id, ds_body) = create(app.clone()).await;
        let slug = ds_body["slug"].as_str().unwrap().to_string();
        send(
            app.clone(),
            "PUT",
            &format!("/v1/lds/datasources/{id}/attributes"),
            Some(json!({
                "attributes": [
                    {"name": "name", "ngsiLdType": "Property", "visibility": "public"},
                    {"name": "score", "ngsiLdType": "Property", "visibility": "public"},
                    {"name": "location", "ngsiLdType": "GeoProperty", "visibility": "public"},
                    {"name": "secret", "ngsiLdType": "Property", "visibility": "internal"}
                ]
            })),
            "org-a",
        )
        .await;

        // Create via POST /ngsi-ld/v1/entities with NGSILD-Tenant slug
        let create_req = HttpRequest::builder()
            .method("POST")
            .uri("/ngsi-ld/v1/entities")
            .header("content-type", "application/ld+json")
            .header("ngsild-tenant", &slug)
            .header("x-synapseone-user", "user-1")
            .header("x-synapseone-org", "org-a")
            .body(Body::from(
                serde_json::to_vec(&json!({
                    "id": "urn:ngsi-ld:Organization:acme-1",
                    "type": "Organization",
                    "name": {"type": "Property", "value": "ACME"},
                    "score": {"type": "Property", "value": 95},
                    "location": {"type": "GeoProperty", "value": {"type": "Point", "coordinates": [105.83, 21.03]}},
                    "secret": {"type": "Property", "value": "classified"}
                }))
                .unwrap(),
            ))
            .unwrap();
        let resp = app.clone().oneshot(create_req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(
            resp.headers()["location"],
            "/ngsi-ld/v1/entities/urn%3Angsi-ld%3AOrganization%3Aacme-1"
        );

        // Read via /ngsi-ld/v1/entities with q + geo + keyValues
        let (status, headers, list) = send(
            app.clone(),
            "GET",
            "/ngsi-ld/v1/entities?type=Organization&q=score%3E%3D90&georel=near;maxDistance==5000&geometry=Point&coordinates=%5B105.83,21.03%5D&options=keyValues",
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers["ngsild-results-count"], "1");
        assert!(headers["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/ld+json"));
        assert_eq!(list[0]["id"], "urn:ngsi-ld:Organization:acme-1");
        assert_eq!(list[0]["name"], "ACME");
        assert!(list[0].get("secret").is_none());
        let ctx = list[0]["@context"].as_array().unwrap();
        assert_eq!(ctx[0], NGSI_LD_CORE_CONTEXT);
        assert!(!ctx.iter().any(|c| c.as_str().unwrap_or("").contains("creativecommons.org")));

        // Accept: application/json omits inline @context and supplies it via Link header
        let json_req = HttpRequest::builder()
            .method("GET")
            .uri("/ngsi-ld/v1/entities/urn%3Angsi-ld%3AOrganization%3Aacme-1")
            .header("accept", "application/json")
            .header("x-synapseone-anon", "1")
            .body(Body::empty())
            .unwrap();
        let json_resp = app.clone().oneshot(json_req).await.unwrap();
        assert_eq!(json_resp.status(), StatusCode::OK);
        assert!(json_resp.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/json"));
        assert!(json_resp.headers()["link"]
            .to_str()
            .unwrap()
            .contains("http://www.w3.org/ns/json-ld#context"));
        let bytes = axum::body::to_bytes(json_resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let entity: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(entity.get("@context").is_none());

        // Anonymous write is blocked with 401 RFC 7807 problem+json
        let anon_write = HttpRequest::builder()
            .method("POST")
            .uri("/ngsi-ld/v1/entities")
            .header("content-type", "application/ld+json")
            .header("x-synapseone-anon", "1")
            .body(Body::from(b"{\"id\":\"urn:ngsi-ld:Organization:x\",\"type\":\"Organization\"}".to_vec()))
            .unwrap();
        let anon_resp = app.clone().oneshot(anon_write).await.unwrap();
        assert_eq!(anon_resp.status(), StatusCode::UNAUTHORIZED);
        assert!(anon_resp.headers()["content-type"]
            .to_str()
            .unwrap()
            .starts_with("application/problem+json"));

        // Types & Attributes discovery
        let (status, _, types) = send(app.clone(), "GET", "/ngsi-ld/v1/types", None, "org-a").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(types["type"], "EntityTypeList");
        assert!(types["typeList"]
            .as_array()
            .unwrap()
            .contains(&json!("Organization")));

        // Delete entity
        let (status, _, _) = send(
            app.clone(),
            "DELETE",
            "/ngsi-ld/v1/entities/urn%3Angsi-ld%3AOrganization%3Aacme-1",
            None,
            "org-a",
        )
        .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    }
}
