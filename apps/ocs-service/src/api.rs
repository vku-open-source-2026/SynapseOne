// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! Legacy `/v1/storage` default-bucket API, middleware and router assembly.
//! Mirrors `index.ts`: tenant attachment, internal-secret gate, CORS, audit,
//! health/metrics and binary object CRUD.

use axum::body::Body;
use axum::extract::{MatchedPath, Path, RawQuery, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Map, Value};
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, Any, CorsLayer};
use uuid::Uuid;

use crate::audit::{self, AuditEvent};
use crate::backend::{checksum_hex, ObjectMeta};
use crate::ocs::{
    create_presign_token, set_header, PresignPayload, BUCKET_MARKER, DEFAULT_BUCKET, OCS_PREFIX,
};
use crate::util::{
    backend_error, content_length_exceeds, encode_uri_component, error_response, header,
    header_opt, is_integer, js_number, js_string, media_type_or_default, parse_js_number,
    read_body_limited, read_json, resolve_tenant, verify_internal, QueryParams,
};
use crate::{AppState, QuotaOrg, Tenant};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn build_version() -> String {
    std::env::var("SYNAPSEONE_BUILD_VERSION")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .unwrap_or_else(|| VERSION.to_string())
}

fn legacy_api_error(error: crate::util::ApiError) -> Response {
    if error.code == "quota_exceeded" {
        let mut body = Map::new();
        body.insert("error".into(), Value::String(error.code));
        body.insert("message".into(), Value::String(error.message));
        if let Some(details) = error.details {
            if let Some(used) = details.get("usedBytes") { body.insert("usedBytes".into(), used.clone()); }
            if let Some(quota) = details.get("quotaBytes") { body.insert("quotaBytes".into(), quota.clone()); }
        }
        return (error.status, Json(Value::Object(body))).into_response();
    }
    error.into_response()
}

fn legacy_meta_headers(meta: &ObjectMeta) -> Vec<(String, String)> {
    let mut headers = vec![
        ("Content-Type".into(), meta.content_type.clone()),
        ("Content-Length".into(), meta.size.to_string()),
        ("ETag".into(), format!("\"{}\"", meta.etag)),
        ("x-object-key".into(), meta.key.clone()),
        ("x-object-created-at".into(), meta.created_at.clone()),
        ("x-object-updated-at".into(), meta.updated_at.clone()),
    ];
    if let Some(checksum) = &meta.checksum_sha256 {
        headers.push(("x-object-checksum-sha256".into(), checksum.clone()));
    }
    headers
}

fn apply_headers(response: &mut Response, headers: Vec<(String, String)>) {
    for (name, value) in headers {
        if let Ok(header_name) = name.parse::<axum::http::HeaderName>() {
            if let Ok(header_value) = HeaderValue::from_str(&value) {
                response.headers_mut().insert(header_name, header_value);
            }
        }
    }
}

fn error_with_fields(
    status: StatusCode,
    code: &str,
    message: Option<String>,
    fields: Map<String, Value>,
) -> Response {
    let mut body = Map::new();
    body.insert("error".into(), Value::String(code.into()));
    if let Some(message) = message {
        body.insert("message".into(), Value::String(message));
    }
    for (key, value) in fields {
        body.insert(key, value);
    }
    (status, Json(Value::Object(body))).into_response()
}

async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "service": "storage",
        "product": "SynapseOCS",
        "status": "ok",
        "version": build_version(),
        "backend": state.backend.name(),
        "capabilities": {
            "buckets": true,
            "objects": true,
            "presign": state.backend.supports_presign(),
            "multipart": state.backend.supports_multipart(),
        },
        "time": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
    }))
}

async fn metrics(State(state): State<AppState>) -> Response {
    (
        StatusCode::OK,
        [("content-type", "text/plain; version=0.0.4")],
        format!(
            "# HELP synapseone_storage_up Service up status\n\
             # TYPE synapseone_storage_up gauge\n\
             synapseone_storage_up 1\n\
             synapseone_ocs_up 1\n\
             synapseone_storage_backend{{backend=\"{}\"}} 1\n",
            state.backend.name()
        ),
    )
        .into_response()
}

async fn put_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(key): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    if content_length_exceeds(&headers, state.config.max_object_bytes) {
        return crate::util::object_too_large(state.config.max_object_bytes);
    }
    let bytes = match read_body_limited(
        body,
        state.config.max_object_bytes,
        state.config.max_object_bytes,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(response) => return response,
    };
    if bytes.is_empty() {
        return error_response(
            StatusCode::BAD_REQUEST,
            "empty_body",
            Some("object body is required".into()),
            None,
        );
    }
    if bytes.len() > state.config.max_object_bytes {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "object_too_large",
            Some(format!(
                "max object size is {} bytes",
                state.config.max_object_bytes
            )),
            None,
        );
    }
    let content_type = media_type_or_default(&headers);
    if !state.config.allowed_types.is_empty()
        && !state
            .config
            .allowed_types
            .iter()
            .any(|allowed| allowed == &content_type)
    {
        let mut fields = Map::new();
        fields.insert("allowed".into(), json!(state.config.allowed_types));
        return error_with_fields(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            Some(format!("content type '{content_type}' is not allowed")),
            fields,
        );
    }
    let provided = {
        let primary = header(&headers, "x-object-checksum-sha256").to_lowercase();
        if primary.is_empty() {
            header(&headers, "x-amz-checksum-sha256").to_lowercase()
        } else {
            primary
        }
    };
    let actual = checksum_hex(&bytes);
    if !provided.is_empty() && provided != actual {
        let mut fields = Map::new();
        fields.insert("expected".into(), Value::String(actual));
        return error_with_fields(
            StatusCode::BAD_REQUEST,
            "checksum_mismatch",
            Some("x-object-checksum-sha256 does not match the body".into()),
            fields,
        );
    }
    let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &key).await {
        Ok(guard) => guard,
        Err(error) => return legacy_api_error(error),
    };
    let existing = match state.backend.head(&tenant, &key).await {
        Ok(existing) => existing,
        Err(error) => return backend_error(error),
    };
    let existing_size = existing.as_ref().map(|meta| meta.size).unwrap_or(0);
    let admission = match state.quotas.admit_write(
        &state,
        &tenant,
        quota_org.as_deref(),
        existing_size,
        bytes.len() as u64,
    ).await {
        Ok(admission) => admission,
        Err(error) => return legacy_api_error(error),
    };
    match state
        .backend
        .put(&tenant, &key, &bytes, &content_type, Some(&actual))
        .await
    {
        Ok(meta) => {
            let status = if existing.is_some() {
                StatusCode::OK
            } else {
                StatusCode::CREATED
            };
            let mut response = (status, Json(json!({ "object": meta }))).into_response();
            set_header(&mut response, "etag", &format!("\"{}\"", meta.etag));
            response
        }
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            backend_error(error)
        }
    }
}

async fn list_objects(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = QueryParams::parse(raw.as_deref());
    let prefix = query.js_string("prefix");
    if !prefix.is_empty() {
        let trimmed = prefix.strip_suffix('/').unwrap_or(&prefix);
        if crate::ocs::validate_ocs_key(trimmed).is_some() {
            return error_response(StatusCode::BAD_REQUEST, "invalid_prefix", None, None);
        }
    }
    let limit = if query.first("limit").is_none() {
        100usize
    } else {
        let value = parse_js_number(&query.js_string("limit"));
        match value {
            Some(value) if is_integer(value) && (1.0..=1000.0).contains(&value) => value as usize,
            _ => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_limit",
                    Some("limit must be 1..1000".into()),
                    None,
                )
            }
        }
    };
    let cursor = query.single("cursor");
    let marker_suffix = format!("/{BUCKET_MARKER}");
    let mut objects = Vec::new();
    let mut scan_cursor = cursor.map(str::to_string);
    for _ in 0..100 {
        let remaining = limit.saturating_sub(objects.len()).max(1);
        let page = match state
            .backend
            .list(&tenant, &prefix, remaining, scan_cursor.as_deref())
            .await
        {
            Ok(page) => page,
            Err(error) => return backend_error(error),
        };
        let next_cursor = page.next_cursor.clone();
        for object in page.objects {
            if object.key.starts_with(OCS_PREFIX)
                || object.key == BUCKET_MARKER
                || object.key.ends_with(&marker_suffix)
            {
                continue;
            }
            objects.push(object);
        }
        if objects.len() >= limit || next_cursor.is_none() {
            return Json(json!({
                "objects": objects,
                "nextCursor": next_cursor,
            }))
            .into_response();
        }
        scan_cursor = next_cursor;
    }
    Json(json!({
        "objects": objects,
        "nextCursor": scan_cursor,
    }))
    .into_response()
}

async fn get_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path(key): Path<String>,
) -> Response {
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    match state.backend.get(&tenant, &key).await {
        Ok(Some(object)) => {
            let mut response = StatusCode::OK.into_response();
            apply_headers(&mut response, legacy_meta_headers(&object.meta));
            *response.body_mut() = Body::from(object.body);
            response
        }
        Ok(None) => error_response(StatusCode::NOT_FOUND, "not_found", None, None),
        Err(error) => backend_error(error),
    }
}

async fn head_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path(key): Path<String>,
) -> Response {
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    match state.backend.head(&tenant, &key).await {
        Ok(Some(meta)) => {
            let mut response = StatusCode::OK.into_response();
            apply_headers(&mut response, legacy_meta_headers(&meta));
            response
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::BAD_GATEWAY.into_response(),
    }
}

async fn delete_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(key): Path<String>,
) -> Response {
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &key).await {
        Ok(guard) => guard,
        Err(error) => return legacy_api_error(error),
    };
    let size = match state.backend.head(&tenant, &key).await {
        Ok(Some(meta)) => meta.size,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "not_found", None, None),
        Err(error) => return backend_error(error),
    };
    if let Err(error) = state.quotas.release_write(&state, &tenant, quota_org.as_deref(), size).await {
        return legacy_api_error(error);
    }
    match state.backend.delete(&tenant, &key).await {
        Ok(true) => Json(json!({ "ok": true, "key": key })).into_response(),
        Ok(false) => {
            state.quotas.compensate_release(&tenant, quota_org.as_deref(), size).await;
            error_response(StatusCode::NOT_FOUND, "not_found", None, None)
        }
        Err(error) => {
            state.quotas.compensate_release(&tenant, quota_org.as_deref(), size).await;
            backend_error(error)
        }
    }
}

async fn presign(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let key = js_string(body.get("key"));
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let verb = {
        let method = js_string(body.get("method"));
        if method.is_empty() {
            "GET".to_string()
        } else {
            method.to_uppercase()
        }
    };
    if !matches!(verb.as_str(), "GET" | "PUT" | "DELETE" | "HEAD") {
        return error_response(StatusCode::BAD_REQUEST, "invalid_method", None, None);
    }
    let ttl = match body.get("expiresIn") {
        None => 900.0,
        Some(value) => match js_number(Some(value)) {
            Some(value) => value,
            None => {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_expires_in",
                    Some("expiresIn must be 1..604800".into()),
                    None,
                )
            }
        },
    };
    if !is_integer(ttl) || !(1.0..=604_800.0).contains(&ttl) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_expires_in",
            Some("expiresIn must be 1..604800".into()),
            None,
        );
    }
    let ttl = ttl as u64;
    if !state.backend.supports_presign() {
        let mut body = Map::new();
        body.insert("error".into(), Value::String("presign_unsupported".into()));
        body.insert(
            "message".into(),
            Value::String("presigned URLs require the S3 backend".into()),
        );
        body.insert("backend".into(), Value::String(state.backend.name().into()));
        return (StatusCode::NOT_IMPLEMENTED, Json(Value::Object(body))).into_response();
    }
    // Never hand out a direct S3 URL: it would expose the internal storage
    // hostname and bypass OCS size/content-type checks. Route every legacy
    // presigned operation through the OCS HMAC-signed endpoint, including
    // PUT, so `signed_put` applies the same policy as a normal upload.
    let payload = PresignPayload {
        quota_org: quota_org.or_else(|| tenant.strip_prefix("org:").map(str::to_string)),
        tenant,
        bucket: DEFAULT_BUCKET.into(),
        key: key.clone(),
        method: verb.clone(),
        exp: chrono::Utc::now().timestamp() + ttl as i64,
        nonce: Uuid::new_v4().to_string(),
    };
    let token = create_presign_token(&payload, &state.config.presign_secret);
    Json(json!({
        "url": format!(
            "{}/v1/ocs/signed?token={}",
            state.config.public_base_url,
            encode_uri_component(&token)
        ),
        "method": verb,
        "expiresIn": ttl,
    }))
    .into_response()
}

async fn create_multipart(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let key = js_string(body.get("key"));
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let content_type = {
        let value = js_string(body.get("contentType"));
        if value.is_empty() {
            "application/octet-stream".into()
        } else {
            value.split(';').next().unwrap_or("").trim().to_lowercase()
        }
    };
    if !state.config.allowed_types.is_empty()
        && !state
            .config
            .allowed_types
            .iter()
            .any(|allowed| allowed == &content_type)
    {
        return error_response(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            None,
            None,
        );
    }
    match state
        .backend
        .create_multipart(&tenant, &key, &content_type)
        .await
    {
        Ok(upload_id) => (
            StatusCode::CREATED,
            Json(json!({
                "uploadId": upload_id,
                "key": key,
                "contentType": content_type,
            })),
        )
            .into_response(),
        Err(error) => backend_error(error),
    }
}

async fn upload_part(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path((upload_id, part)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let valid_upload_id = !upload_id.is_empty()
        && upload_id.len() <= 128
        && upload_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-');
    if !valid_upload_id {
        return error_response(StatusCode::BAD_REQUEST, "invalid_upload_id", None, None);
    }
    let part_number = match parse_js_number(&part) {
        Some(value) if is_integer(value) && (1.0..=10_000.0).contains(&value) => value as u64,
        _ => return error_response(StatusCode::BAD_REQUEST, "invalid_part_number", None, None),
    };
    let query = QueryParams::parse(raw.as_deref());
    let key = query.js_string("key");
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    if content_length_exceeds(&headers, state.config.max_object_bytes) {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "part_too_large", None, None);
    }
    let bytes = match read_body_limited(
        body,
        state.config.max_object_bytes,
        state.config.max_object_bytes,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(response) => return response,
    };
    if bytes.is_empty() {
        return error_response(StatusCode::BAD_REQUEST, "empty_body", None, None);
    }
    if bytes.len() > state.config.max_object_bytes {
        return error_response(StatusCode::PAYLOAD_TOO_LARGE, "part_too_large", None, None);
    }
    match state
        .backend
        .upload_part(&tenant, &upload_id, &key, part_number, &bytes)
        .await
    {
        Ok(etag) => Json(json!({
            "partNumber": part_number,
            "etag": etag,
            "size": bytes.len(),
        }))
        .into_response(),
        Err(error) => backend_error(error),
    }
}

async fn complete_multipart(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(upload_id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let key = js_string(body.get("key"));
    if let Some(error) = crate::ocs::validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let parts = match body.get("parts") {
        Some(Value::Array(parts)) if !parts.is_empty() && parts.len() <= 10_000 => parts,
        _ => {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_parts",
                Some("parts must contain 1..10000 entries".into()),
                None,
            )
        }
    };
    let mut clean = Vec::new();
    for part in parts {
        let number = js_number(part.get("partNumber"));
        let etag = js_string(part.get("etag"));
        let Some(number) = number.filter(|value| is_integer(*value) && *value >= 1.0) else {
            return error_response(StatusCode::BAD_REQUEST, "invalid_parts", None, None);
        };
        if etag.is_empty() {
            return error_response(StatusCode::BAD_REQUEST, "invalid_parts", None, None);
        }
        clean.push((number as u64, etag));
    }
    // Quota gate (#97): the legacy router enforces the tenant quota on PUT;
    // the same check applies to the assembled multipart object, computed
    // from the stored part sizes before assembling.
    let part_sizes = match state.backend.part_sizes(&tenant, &upload_id, &key).await {
        Ok(sizes) => sizes,
        Err(error) => return backend_error(error),
    };
    let mut final_size: u64 = 0;
    for (number, _) in &clean {
        let Some((_, size)) = part_sizes.iter().find(|(stored, _)| stored == number) else {
            return error_response(
                StatusCode::BAD_REQUEST,
                "invalid_parts",
                Some(format!("part {number} was not uploaded")),
                None,
            );
        };
        final_size = final_size.saturating_add(*size);
    }
    let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &key).await {
        Ok(guard) => guard,
        Err(error) => return legacy_api_error(error),
    };
    let existing = match state.backend.head(&tenant, &key).await {
        Ok(existing) => existing,
        Err(error) => return backend_error(error),
    };
    let existing_size = existing.as_ref().map(|meta| meta.size).unwrap_or(0);
    let admission = match state.quotas.admit_write(
        &state,
        &tenant,
        quota_org.as_deref(),
        existing_size,
        final_size,
    ).await {
        Ok(admission) => admission,
        Err(error) => {
            if error.code == "quota_exceeded" {
                if let Err(abort_error) = state.backend.abort_multipart(&tenant, &upload_id, &key).await {
                    tracing::warn!("[storage] abort of quota-exceeding upload {upload_id} failed: {abort_error}");
                }
            }
            return legacy_api_error(error);
        }
    };
    match state
        .backend
        .complete_multipart(&tenant, &upload_id, &key, &clean)
        .await
    {
        Ok(meta) => (StatusCode::CREATED, Json(json!({ "object": meta }))).into_response(),
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            backend_error(error)
        }
    }
}

async fn abort_multipart(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path(upload_id): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = QueryParams::parse(raw.as_deref());
    let key = query.js_string("key");
    // The legacy abort route historically allowed an empty key (the fs
    // backend does not need it, and older S3 clients passed it optionally).
    // Any supplied key must still respect the reserved namespace.
    if !key.is_empty() {
        if let Some(error) = crate::ocs::validate_ocs_key(&key) {
            return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
        }
    }
    match state
        .backend
        .abort_multipart(&tenant, &upload_id, &key)
        .await
    {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => backend_error(error),
    }
}

async fn not_found() -> Response {
    error_response(StatusCode::NOT_FOUND, "not_found", None, None)
}

fn is_guarded_path(path: &str) -> bool {
    path == "/v1/storage"
        || path.starts_with("/v1/storage/")
        || path == "/v1/ocs"
        || path.starts_with("/v1/ocs/")
}

async fn tenant_guard(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    let path = request.uri().path().to_string();
    if !is_guarded_path(&path) {
        return next.run(request).await;
    }
    // HMAC-signed public URLs carry their own tenant/bucket/key scope.
    if path == "/v1/ocs/signed" {
        return next.run(request).await;
    }
    if state.config.is_prod && !verify_internal(request.headers(), &state.config.internal_secret) {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            Some("Missing or invalid internal secret".into()),
            None,
        );
    }
    let tenant = resolve_tenant(request.headers(), request.uri().query());
    let Some(tenant) = tenant else {
        return error_response(
            StatusCode::UNAUTHORIZED,
            "tenant_required",
            Some("Authenticated principal or x-synapseone-tenant required".into()),
            None,
        );
    };
    let quota_org = header_opt(request.headers(), "x-synapseone-quota-org")
        .or_else(|| header_opt(request.headers(), "x-synapseone-owner-org"))
        .or_else(|| header_opt(request.headers(), "x-synapseone-org"));
    request.extensions_mut().insert(Tenant(tenant));
    request.extensions_mut().insert(QuotaOrg(quota_org));
    next.run(request).await
}

async fn request_id_middleware(mut request: Request, next: Next) -> Response {
    let incoming = header(request.headers(), "x-request-id");
    let request_id = if incoming.is_empty() {
        Uuid::new_v4().to_string()
    } else {
        incoming
    };
    if let Ok(value) = HeaderValue::from_str(&request_id) {
        request.headers_mut().insert("x-request-id", value);
    }
    let mut response = next.run(request).await;
    if let Ok(value) = HeaderValue::from_str(&request_id) {
        response.headers_mut().insert("x-request-id", value);
    }
    response
}

async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    response
}

/// HTTP HEAD responses never carry a body; hyper enforces this on the wire,
/// but tests and in-process routers see the handler response directly.
async fn head_body_middleware(request: Request, next: Next) -> Response {
    let is_head = request.method() == Method::HEAD;
    let mut response = next.run(request).await;
    if is_head {
        *response.body_mut() = Body::empty();
    }
    response
}

/// Express' CORS middleware answers preflights with `204 No Content`; the
/// tower-http layer defaults to `200 OK`.
async fn cors_preflight_status(request: Request, next: Next) -> Response {
    let is_preflight = request.method() == Method::OPTIONS
        && request.headers().contains_key(header::ORIGIN)
        && request
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD);
    let mut response = next.run(request).await;
    if is_preflight && response.status() == StatusCode::OK {
        *response.status_mut() = StatusCode::NO_CONTENT;
    }
    response
}

async fn audit_middleware(request: Request, next: Next) -> Response {
    let method = request.method().as_str().to_string();
    let path = request.uri().path().to_string();
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|matched| matched.as_str().to_string())
        .unwrap_or_else(|| path.clone());
    let mutating = matches!(method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
        && path.starts_with("/v1")
        && audit::audit_enabled();
    if !mutating {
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
    let express = audit::express_route(&route);
    audit::record(AuditEvent {
        actor_type,
        actor_id,
        org_id,
        account_id,
        action: audit::mutation_action("storage", &method, &express, &path),
        resource: format!("storage:{route}"),
        result: result.into(),
        status_code: status,
        request_id: header(&headers, "x-request-id"),
        context: json!({
            "service": "storage",
            "method": method,
            "route": route,
            "result": result,
        }),
    });
    response
}

pub fn build_app(backend: crate::backend::Backend, config: crate::config::Config) -> Router {
    if config.is_prod {
        assert!(
            !config.internal_secret.is_empty(),
            "[storage] SYNAPSEONE_INTERNAL_SECRET must be set in production."
        );
        assert!(
            !config.cors_origins.is_empty(),
            "[storage] CORS_ORIGIN must be set in production."
        );
    }
    let quotas = crate::quota::OrgQuotaResolver::from_config(&config);
    let state = AppState { backend, config, quotas };
    let methods = AllowMethods::list([
        Method::GET,
        Method::HEAD,
        Method::PUT,
        Method::PATCH,
        Method::POST,
        Method::DELETE,
    ]);
    let cors = if state.config.cors_origins.is_empty() {
        CorsLayer::new()
            .allow_origin(Any)
            .allow_methods(methods.clone())
            .allow_headers(AllowHeaders::mirror_request())
    } else {
        let origins = state
            .config
            .cors_origins
            .iter()
            .filter_map(|origin| origin.parse().ok())
            .collect::<Vec<_>>();
        CorsLayer::new()
            .allow_origin(AllowOrigin::list(origins))
            .allow_methods(methods)
            .allow_headers(AllowHeaders::mirror_request())
    };
    let api = Router::new()
        .route("/health", get(health))
        .route("/metrics", get(metrics))
        .route(
            "/v1/storage/objects/{*key}",
            axum::routing::put(put_object)
                .get(get_object)
                .head(head_object)
                .delete(delete_object),
        )
        .route("/v1/storage/objects", get(list_objects))
        .route("/v1/storage/presign", post(presign))
        .route("/v1/storage/uploads", post(create_multipart))
        .route(
            "/v1/storage/uploads/{id}/parts/{part}",
            axum::routing::put(upload_part),
        )
        .route(
            "/v1/storage/uploads/{id}/complete",
            post(complete_multipart),
        )
        .route(
            "/v1/storage/uploads/{id}",
            axum::routing::delete(abort_multipart),
        )
        .merge(crate::ocs_api::routes());

    api.fallback(not_found)
        .method_not_allowed_fallback(not_found)
        .layer(middleware::from_fn_with_state(state.clone(), tenant_guard))
        .layer(middleware::from_fn(audit_middleware))
        .layer(middleware::from_fn(request_id_middleware))
        .layer(middleware::from_fn(head_body_middleware))
        .layer(middleware::from_fn(security_headers))
        .layer(cors)
        .layer(middleware::from_fn(cors_preflight_status))
        .with_state(state)
}
