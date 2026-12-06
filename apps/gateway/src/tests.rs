// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! Behavioural tests ported from the TypeScript gateway test suite.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{to_bytes, Bytes};
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::app::{
    canonical_policy_path, create_app, create_app_with_decider, create_app_with_state,
    exec_delegated_request_allowed, exec_delegated_scopes_allowed, platform_runner_path_allowed,
    resolve_client_ip,
};
use crate::auth::{verify_api_key_upstream, AuthService, Principal};
use crate::authz::{
    action_for, iam_principal, resource_for, verb_for_method, AuthzDecider, AuthzDecision,
    AuthzMode, BoxFuture,
};
use crate::config::{
    effective_jwt_secret, is_weak_jwt_secret, parse_trust_proxy, validate_security_config, Config,
    TrustEntry, TrustProxy,
};
use crate::headers::{propagate_principal, request_id, sanitize_request_id};
use crate::metrics::Metrics;
use crate::quotas::{consumes_workflow_execution, quota_service_for_route, QuotaService};
use crate::quotas::{
    QuotaDefaults, ServiceDefaults, DEFAULT_STORAGE_QUOTA_BYTES, MAX_STORAGE_QUOTA_BYTES,
};
use crate::rate_limit::{LimitResult, RateLimiter};
use crate::routes::{
    compile_route_path, expand_env, find_route, load_routes, parse_routes_yaml, AuthMode, RouteRule,
};
use crate::scopes::{scope_allows, scope_requirement};
use crate::usage::{feature_for_route, is_usage_excluded, UsageEvent, UsageTelemetry};

const TEST_SECRET: &str = "gateway-test-secret-0123456789abcdef";
const TEST_INTERNAL: &str = "gateway-test-internal-secret";
const TEST_ISSUER: &str = "synapseone-iam";

// ---------- servers ----------

struct TestServer {
    base: String,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn spawn(router: Router) -> TestServer {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let address = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    TestServer {
        base: format!("http://{address}"),
        handle,
    }
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap()
}

/// Send a raw HTTP/1.1 request so reqwest cannot normalize `%2e%2e`/`..`
/// before the gateway sees it. Used only for encoded-path policy tests.
async fn raw_get_status(base: &str, path: &str, token: &str) -> u16 {
    let address = base.trim_start_matches("http://").to_string();
    let mut stream = TcpStream::connect(&address).await.unwrap();
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), stream.read_to_end(&mut response))
        .await
        .expect("raw request timed out")
        .unwrap();
    let text = String::from_utf8_lossy(&response);
    text.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse().ok())
        .unwrap_or(0)
}

fn now_ts() -> i64 {
    chrono::Utc::now().timestamp()
}

fn sign(claims: Value) -> String {
    let header = Header::new(Algorithm::HS256);
    encode(
        &header,
        &claims,
        &EncodingKey::from_secret(TEST_SECRET.as_bytes()),
    )
    .unwrap()
}

fn sign_with(claims: Value, secret: &str) -> String {
    let header = Header::new(Algorithm::HS256);
    encode(
        &header,
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .unwrap()
}

fn user_claims(sub: &str, org: &str) -> Value {
    json!({
        "sub": sub,
        "org": org,
        "kind": "user",
        "scopes": ["*"],
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    })
}

fn user_token(sub: &str, org: &str) -> String {
    sign(user_claims(sub, org))
}

fn platform_admin_claims(sub: &str) -> Value {
    json!({
        "sub": sub,
        "kind": "platform-admin",
        "scopes": ["*"],
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    })
}

fn step_up_claims() -> Value {
    json!({
        "sub": "user-1",
        "kind": "platform-step-up",
        "typ": "platform_step_up",
        "aud": "synapseone-platform-step-up",
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    })
}

// ---------- mock IAM ----------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum VerifyMode {
    Ok,
    Revoked,
    PasswordChangeRequired,
    Suspended,
    Down,
    Malformed,
    MissingValid,
    ValidFalse,
}

#[derive(Clone, Debug)]
enum KeyMode {
    Valid {
        account: &'static str,
        org: &'static str,
        scopes: Vec<&'static str>,
        /// Verified IAM `user_id`; `Some` = user-bound key, `None` = account key.
        owner: Option<&'static str>,
    },
    Invalid,
    Error,
}

#[derive(Clone, Debug)]
enum AuthzMock {
    Allow(&'static str),
    Deny(&'static str),
    Error,
}

struct MockIamState {
    verify: Mutex<VerifyMode>,
    verify_org: Mutex<Option<String>>,
    verify_hits: AtomicUsize,
    key: Mutex<KeyMode>,
    key_hits: AtomicUsize,
    key_internal: Mutex<Option<String>>,
    key_body: Mutex<Option<Value>>,
    authz: Mutex<AuthzMock>,
    authz_hits: AtomicUsize,
    authz_body: Mutex<Option<Value>>,
    authz_internal: Mutex<Option<String>>,
    session_hits: AtomicUsize,
    usage_events: Mutex<Vec<Value>>,
    usage_internal: Mutex<Option<String>>,
    quota_overrides: Mutex<HashMap<String, Value>>,
    quota_unavailable: AtomicBool,
    quota_hits: AtomicUsize,
    check_unavailable: AtomicBool,
    check_result: Mutex<Option<Value>>,
    check_counts: Mutex<HashMap<String, u64>>,
    check_hits: AtomicUsize,
    check_body: Mutex<Option<Value>>,
    check_internal: Mutex<Option<String>>,
    execution_unavailable: AtomicBool,
    execution_hits: AtomicUsize,
    execution_release_hits: AtomicUsize,
    execution_body: Mutex<Option<Value>>,
    execution_hour_counts: Mutex<HashMap<String, u64>>,
    execution_leases: Mutex<HashMap<String, Vec<String>>>,
    meter: Mutex<Value>,
}

#[derive(Clone)]
struct MockIam {
    state: Arc<MockIamState>,
}

impl MockIam {
    async fn spawn() -> (TestServer, Self) {
        let state = Arc::new(MockIamState {
            verify: Mutex::new(VerifyMode::Ok),
            verify_org: Mutex::new(None),
            verify_hits: AtomicUsize::new(0),
            key: Mutex::new(KeyMode::Invalid),
            key_hits: AtomicUsize::new(0),
            key_internal: Mutex::new(None),
            key_body: Mutex::new(None),
            authz: Mutex::new(AuthzMock::Allow("policy-allow")),
            authz_hits: AtomicUsize::new(0),
            authz_body: Mutex::new(None),
            authz_internal: Mutex::new(None),
            session_hits: AtomicUsize::new(0),
            usage_events: Mutex::new(Vec::new()),
            usage_internal: Mutex::new(None),
            quota_overrides: Mutex::new(HashMap::new()),
            quota_unavailable: AtomicBool::new(false),
            quota_hits: AtomicUsize::new(0),
            check_unavailable: AtomicBool::new(false),
            check_result: Mutex::new(None),
            check_counts: Mutex::new(HashMap::new()),
            check_hits: AtomicUsize::new(0),
            check_body: Mutex::new(None),
            check_internal: Mutex::new(None),
            execution_unavailable: AtomicBool::new(false),
            execution_hits: AtomicUsize::new(0),
            execution_release_hits: AtomicUsize::new(0),
            execution_body: Mutex::new(None),
            execution_hour_counts: Mutex::new(HashMap::new()),
            execution_leases: Mutex::new(HashMap::new()),
            meter: Mutex::new(json!({
                "orgId": "",
                "tokensToday": { "ai": 0, "inference": 0 },
                "workflowExecutionsLastHour": 0,
            })),
        });
        let router = Router::new()
            .route("/v1/auth/verify", get(mock_verify))
            .route("/v1/keys/verify", post(mock_keys))
            .route("/internal/authorize", post(mock_authorize))
            .route("/v1/usage/ingest", post(mock_usage))
            .route("/internal/quotas", get(mock_quotas))
            .route("/internal/quota/check", post(mock_quota_check))
            .route(
                "/internal/workflow/execution/check",
                post(mock_execution_check),
            )
            .route(
                "/internal/workflow/execution/release",
                post(mock_execution_release),
            )
            .route("/internal/usage/meter", get(mock_meter))
            .route("/v1/platform/session", post(mock_platform_session))
            .route(
                "/v1/platform/me",
                get(|| async { Json(json!({ "me": true })) }),
            )
            .route(
                "/v1/platform/admins",
                post(|| async { Json(json!({ "created": true })) }),
            )
            .route("/health", get(mock_health))
            .route("/ready", get(mock_health))
            .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "error": "not_found" }))) })
            .with_state(state.clone());
        let server = spawn(router).await;
        (server, Self { state })
    }

    fn set_verify(&self, mode: VerifyMode) {
        *self.state.verify.lock().unwrap() = mode;
    }
    fn set_verify_org(&self, org: &str) {
        *self.state.verify_org.lock().unwrap() = Some(org.to_string());
    }

    fn verify_hits(&self) -> usize {
        self.state.verify_hits.load(Ordering::SeqCst)
    }

    fn set_key(&self, mode: KeyMode) {
        *self.state.key.lock().unwrap() = mode;
    }

    fn key_hits(&self) -> usize {
        self.state.key_hits.load(Ordering::SeqCst)
    }

    fn key_internal(&self) -> Option<String> {
        self.state.key_internal.lock().unwrap().clone()
    }

    fn key_body(&self) -> Option<Value> {
        self.state.key_body.lock().unwrap().clone()
    }

    fn set_authz(&self, mode: AuthzMock) {
        *self.state.authz.lock().unwrap() = mode;
    }

    fn authz_hits(&self) -> usize {
        self.state.authz_hits.load(Ordering::SeqCst)
    }

    fn authz_body(&self) -> Option<Value> {
        self.state.authz_body.lock().unwrap().clone()
    }

    fn authz_internal(&self) -> Option<String> {
        self.state.authz_internal.lock().unwrap().clone()
    }

    fn session_hits(&self) -> usize {
        self.state.session_hits.load(Ordering::SeqCst)
    }

    fn usage_events(&self) -> Vec<Value> {
        self.state.usage_events.lock().unwrap().clone()
    }

    fn usage_internal(&self) -> Option<String> {
        self.state.usage_internal.lock().unwrap().clone()
    }

    fn set_quota_override(&self, org: &str, service: &str, body: Value) {
        self.state
            .quota_overrides
            .lock()
            .unwrap()
            .insert(format!("{service}:{org}"), body);
    }
    fn set_quota_unavailable(&self, unavailable: bool) {
        self.state
            .quota_unavailable
            .store(unavailable, Ordering::SeqCst);
    }
    fn set_check_unavailable(&self, unavailable: bool) {
        self.state
            .check_unavailable
            .store(unavailable, Ordering::SeqCst);
    }
    fn set_check_result(&self, body: Option<Value>) {
        *self.state.check_result.lock().unwrap() = body;
    }
    fn check_body(&self) -> Option<Value> {
        self.state.check_body.lock().unwrap().clone()
    }
    fn check_internal(&self) -> Option<String> {
        self.state.check_internal.lock().unwrap().clone()
    }
    fn quota_hits(&self) -> usize {
        self.state.quota_hits.load(Ordering::SeqCst)
    }
    fn check_hits(&self) -> usize {
        self.state.check_hits.load(Ordering::SeqCst)
    }
    fn execution_hits(&self) -> usize {
        self.state.execution_hits.load(Ordering::SeqCst)
    }
    fn execution_release_hits(&self) -> usize {
        self.state.execution_release_hits.load(Ordering::SeqCst)
    }
    fn execution_body(&self) -> Option<Value> {
        self.state.execution_body.lock().unwrap().clone()
    }
    fn set_meter(&self, body: Value) {
        *self.state.meter.lock().unwrap() = body;
    }
}

fn header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string)
}

async fn mock_verify(State(state): State<Arc<MockIamState>>) -> Response {
    state.verify_hits.fetch_add(1, Ordering::SeqCst);
    match *state.verify.lock().unwrap() {
        VerifyMode::Ok => {
            let org = state.verify_org.lock().unwrap().clone();
            let mut body = json!({ "valid": true });
            if let Some(org_id) = org {
                body["org_id"] = json!(org_id);
            }
            Json(body).into_response()
        }
        VerifyMode::Revoked => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "valid": false, "error": "token_revoked" })),
        )
            .into_response(),
        VerifyMode::PasswordChangeRequired => (
            StatusCode::FORBIDDEN,
            Json(json!({ "valid": false, "error": "password_change_required" })),
        )
            .into_response(),
        VerifyMode::Suspended => (
            StatusCode::FORBIDDEN,
            Json(json!({ "valid": false, "error": "org_suspended" })),
        )
            .into_response(),
        VerifyMode::Down => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        VerifyMode::Malformed => axum::response::Response::builder()
            .status(StatusCode::OK)
            .header(axum::http::header::CONTENT_TYPE, "application/json")
            .body(axum::body::Body::from("{not-json"))
            .unwrap(),
        VerifyMode::MissingValid => Json(json!({ "type": "jwt" })).into_response(),
        VerifyMode::ValidFalse => Json(json!({ "valid": false })).into_response(),
    }
}

async fn mock_keys(
    State(state): State<Arc<MockIamState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state.key_hits.fetch_add(1, Ordering::SeqCst);
    *state.key_internal.lock().unwrap() = header_value(&headers, "x-synapseone-internal");
    *state.key_body.lock().unwrap() = serde_json::from_slice(&body).ok();
    match state.key.lock().unwrap().clone() {
        KeyMode::Valid {
            account,
            org,
            scopes,
            owner,
        } => Json(json!({
            "valid": true,
            "id": "key-1",
            "account_id": account,
            "org_id": org,
            "user_id": owner.map(Value::from).unwrap_or(Value::Null),
            "scopes": scopes,
        }))
        .into_response(),
        KeyMode::Invalid => {
            (StatusCode::UNAUTHORIZED, Json(json!({ "valid": false }))).into_response()
        }
        KeyMode::Error => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "valid": false })),
        )
            .into_response(),
    }
}

async fn mock_authorize(
    State(state): State<Arc<MockIamState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state.authz_hits.fetch_add(1, Ordering::SeqCst);
    *state.authz_internal.lock().unwrap() = header_value(&headers, "x-synapseone-internal");
    *state.authz_body.lock().unwrap() = serde_json::from_slice(&body).ok();
    match *state.authz.lock().unwrap() {
        AuthzMock::Allow(reason) => Json(json!({ "allowed": true, "reason": reason })),
        AuthzMock::Deny(reason) => Json(json!({ "allowed": false, "reason": reason })),
        AuthzMock::Error => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
    .into_response()
}

async fn mock_usage(
    State(state): State<Arc<MockIamState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    *state.usage_internal.lock().unwrap() = header_value(&headers, "x-synapseone-internal");
    if let Ok(value) = serde_json::from_slice::<Value>(&body) {
        if let Some(events) = value.get("events").and_then(Value::as_array) {
            state
                .usage_events
                .lock()
                .unwrap()
                .extend(events.iter().cloned());
        }
    }
    StatusCode::OK.into_response()
}

async fn mock_quotas(
    State(state): State<Arc<MockIamState>>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    state.quota_hits.fetch_add(1, Ordering::SeqCst);
    if state.quota_unavailable.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let org = params.get("orgId").cloned().unwrap_or_default();
    let service = params.get("service").cloned().unwrap_or_default();
    if let Some(body) = state
        .quota_overrides
        .lock()
        .unwrap()
        .get(&format!("{service}:{org}"))
    {
        return Json(body.clone()).into_response();
    }
    let (rpm, tpd, eph, concurrent, storage) = match service.as_str() {
        "ai" => (30, Some(1_000_000), None, None, None),
        "inference" => (10, Some(1_000_000), None, None, None),
        "workflow" => (120, None, Some(1_000), Some(10), None),
        "base" => (120, None, None, None, None),
        "ocs" => (120, None, None, None, Some(DEFAULT_STORAGE_QUOTA_BYTES)),
        "faststore" => (120, None, None, None, None),
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_service" })),
            )
                .into_response()
        }
    };
    Json(json!({
        "service": service,
        "orgId": org,
        "requestsPerMin": rpm,
        "requestsPer5h": if service == "inference" { 100 } else { rpm * 300 },
        "requestsPerDay": if service == "inference" { 200 } else { rpm * 1440 },
        "tokensPerDay": tpd,
        "executionsPerHour": eph,
        "concurrentExecutions": concurrent,
        "storageQuotaBytes": storage,
        "unlimited": false,
        "overridden": false,
    }))
    .into_response()
}

async fn mock_quota_check(
    State(state): State<Arc<MockIamState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    state.check_hits.fetch_add(1, Ordering::SeqCst);
    *state.check_internal.lock().unwrap() = header_value(&headers, "x-synapseone-internal");
    let parsed = serde_json::from_slice::<Value>(&body).ok();
    *state.check_body.lock().unwrap() = parsed.clone();
    if state.check_unavailable.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if let Some(result) = state.check_result.lock().unwrap().clone() {
        return Json(result).into_response();
    }
    let Some(parsed) = parsed else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let subject = parsed
        .get("subject")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let service = parsed
        .get("service")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let limit = parsed
        .pointer("/limits/minute")
        .and_then(Value::as_u64)
        .unwrap_or(100_000);
    let mut counts = state.check_counts.lock().unwrap();
    let count = counts.entry(format!("{service}:{subject}")).or_insert(0);
    *count += 1;
    let allowed = *count <= limit;
    Json(json!({
        "allowed": allowed,
        "window": "minute",
        "count": *count,
        "limit": limit,
        "retryAfterSeconds": if allowed { 0 } else { 60 },
        "resetAt": "2026-11-26T12:35:00.000Z",
    }))
    .into_response()
}

async fn mock_execution_check(State(state): State<Arc<MockIamState>>, body: Bytes) -> Response {
    state.execution_hits.fetch_add(1, Ordering::SeqCst);
    let parsed = serde_json::from_slice::<Value>(&body).ok();
    *state.execution_body.lock().unwrap() = parsed.clone();
    if state.execution_unavailable.load(Ordering::SeqCst) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let Some(parsed) = parsed else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let subject = parsed
        .get("subject")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let hour_limit = parsed
        .pointer("/limits/hour")
        .and_then(Value::as_u64)
        .unwrap_or(1_000);
    let concurrent_limit = parsed
        .pointer("/limits/concurrent")
        .and_then(Value::as_u64)
        .unwrap_or(10);
    let hour_count = state
        .execution_hour_counts
        .lock()
        .unwrap()
        .get(&subject)
        .copied()
        .unwrap_or(0);
    if hour_count >= hour_limit {
        return Json(json!({
            "allowed": false, "window": "hour", "count": hour_count, "limit": hour_limit,
            "retryAfterSeconds": 60, "resetAt": "2026-11-27T13:00:00.000Z", "token": null,
        }))
        .into_response();
    }
    let concurrent_count = state
        .execution_leases
        .lock()
        .unwrap()
        .get(&subject)
        .map(Vec::len)
        .unwrap_or(0) as u64;
    if concurrent_count >= concurrent_limit {
        return Json(json!({
            "allowed": false, "window": "concurrent", "count": concurrent_count, "limit": concurrent_limit,
            "retryAfterSeconds": 60, "resetAt": null, "token": null,
        })).into_response();
    }
    let token = format!("lease-{}", state.execution_hits.load(Ordering::SeqCst));
    *state
        .execution_hour_counts
        .lock()
        .unwrap()
        .entry(subject.clone())
        .or_insert(0) += 1;
    state
        .execution_leases
        .lock()
        .unwrap()
        .entry(subject.clone())
        .or_default()
        .push(token.clone());
    Json(json!({
        "allowed": true, "window": "hour", "count": hour_count + 1, "limit": hour_limit,
        "retryAfterSeconds": 0, "resetAt": "2026-11-27T13:00:00.000Z", "token": token,
    }))
    .into_response()
}

async fn mock_execution_release(State(state): State<Arc<MockIamState>>, body: Bytes) -> Response {
    state.execution_release_hits.fetch_add(1, Ordering::SeqCst);
    let parsed = serde_json::from_slice::<Value>(&body).ok();
    let Some(parsed) = parsed else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let subject = parsed.get("subject").and_then(Value::as_str).unwrap_or("");
    let token = parsed.get("token").and_then(Value::as_str).unwrap_or("");
    let released = if let Some(leases) = state.execution_leases.lock().unwrap().get_mut(subject) {
        if let Some(index) = leases.iter().position(|value| value == token) {
            leases.remove(index);
            true
        } else {
            false
        }
    } else {
        false
    };
    Json(json!({ "released": released })).into_response()
}

async fn mock_meter(State(state): State<Arc<MockIamState>>) -> Response {
    Json(state.meter.lock().unwrap().clone()).into_response()
}

async fn mock_platform_session(State(state): State<Arc<MockIamState>>) -> Response {
    state.session_hits.fetch_add(1, Ordering::SeqCst);
    Json(json!({ "accessToken": "fake-platform-token" })).into_response()
}

async fn mock_health() -> Response {
    Json(json!({ "status": "ok", "version": "test" })).into_response()
}

// ---------- echo upstream ----------

struct UpstreamState {
    hits: AtomicUsize,
    headers: Mutex<HashMap<String, String>>,
    body: Mutex<Vec<u8>>,
    path: Mutex<String>,
    status: AtomicU16,
    delay_ms: AtomicU64,
}

struct Upstream {
    server: TestServer,
    state: Arc<UpstreamState>,
}

impl Upstream {
    async fn spawn() -> Self {
        let state = Arc::new(UpstreamState {
            hits: AtomicUsize::new(0),
            headers: Mutex::new(HashMap::new()),
            body: Mutex::new(Vec::new()),
            path: Mutex::new(String::new()),
            status: AtomicU16::new(200),
            delay_ms: AtomicU64::new(0),
        });
        let router = Router::new()
            .fallback(upstream_handler)
            .with_state(state.clone());
        Self {
            server: spawn(router).await,
            state,
        }
    }

    fn base(&self) -> &str {
        &self.server.base
    }

    fn hits(&self) -> usize {
        self.state.hits.load(Ordering::SeqCst)
    }

    fn header(&self, name: &str) -> Option<String> {
        self.state.headers.lock().unwrap().get(name).cloned()
    }

    fn body(&self) -> Vec<u8> {
        self.state.body.lock().unwrap().clone()
    }

    fn path(&self) -> String {
        self.state.path.lock().unwrap().clone()
    }

    fn set_status(&self, status: u16) {
        self.state.status.store(status, Ordering::SeqCst);
    }

    fn set_delay(&self, delay_ms: u64) {
        self.state.delay_ms.store(delay_ms, Ordering::SeqCst);
    }
}

async fn upstream_handler(State(state): State<Arc<UpstreamState>>, request: Request) -> Response {
    state.hits.fetch_add(1, Ordering::SeqCst);
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
        .unwrap_or_default();
    *state.path.lock().unwrap() = path.clone();
    {
        let mut headers = state.headers.lock().unwrap();
        headers.clear();
        for (name, value) in request.headers() {
            if let Ok(value) = value.to_str() {
                headers.insert(name.as_str().to_string(), value.to_string());
            }
        }
    }
    let body = to_bytes(request.into_body(), 16 * 1024 * 1024)
        .await
        .unwrap_or_default();
    let length = body.len();
    *state.body.lock().unwrap() = body.to_vec();
    let delay = state.state_delay();
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    let status = StatusCode::from_u16(state.state_status()).unwrap_or(StatusCode::OK);
    (
        status,
        Json(json!({
            "ok": true,
            "upstream": true,
            "path": path,
            "bytes": length,
        })),
    )
        .into_response()
}

impl UpstreamState {
    fn state_delay(&self) -> u64 {
        self.delay_ms.load(Ordering::SeqCst)
    }

    fn state_status(&self) -> u16 {
        self.status.load(Ordering::SeqCst)
    }
}

// ---------- config / routes ----------

fn test_quota_defaults() -> QuotaDefaults {
    let service = |rpm, tpd, eph, concurrent| ServiceDefaults {
        rpm,
        rp5h: rpm * 300,
        rpd: rpm * 1_440,
        tpd,
        eph,
        concurrent,
        storage_quota_bytes: None,
    };
    QuotaDefaults {
        ai: service(30, Some(1_000_000), None, None),
        inference: ServiceDefaults {
            rpm: 10,
            rp5h: 100,
            rpd: 200,
            tpd: Some(1_000_000),
            eph: None,
            concurrent: None,
            storage_quota_bytes: None,
        },
        workflow: service(120, None, Some(1_000), Some(10)),
        base: service(120, None, None, None),
        ocs: ServiceDefaults {
            rpm: 120,
            rp5h: 36_000,
            rpd: 172_800,
            tpd: None,
            eph: None,
            concurrent: None,
            storage_quota_bytes: Some(DEFAULT_STORAGE_QUOTA_BYTES),
        },
        faststore: service(120, None, None, None),
    }
}

fn test_config(iam_base: &str) -> Config {
    Config {
        version: "0.9.0".into(),
        port: 0,
        is_prod: false,
        iam_service_url: iam_base.to_string(),
        jwt_secret: TEST_SECRET.into(),
        jwt_issuers: vec!["synapseone-iam".into(), "synapsedx-iam".into()],
        internal_secret: TEST_INTERNAL.into(),
        verify_api_key: true,
        authz_mode: AuthzMode::Off,
        authz_audit_ack: String::new(),
        trust_proxy: TrustProxy::Disabled,
        proxy_timeout_ms: 30_000,
        quota_defaults: test_quota_defaults(),
        quota_cache_ttl: Duration::from_millis(30_000),
        session_cache_ttl: Duration::from_secs(30),
        authz_cache_ttl: Duration::from_millis(30_000),
        cors_origins: vec![],
        hsts: false,
        usage_enabled: false,
        ready_upstreams: vec![],
    }
}

fn route(path: &str, target: &str, auth: AuthMode) -> RouteRule {
    RouteRule::new(path, target, auth).unwrap()
}

fn with_service(mut route: RouteRule, service: &str) -> RouteRule {
    route.service = Some(service.into());
    route
}

fn with_actions(mut route: RouteRule, actions: Vec<(&str, Option<&str>, &str)>) -> RouteRule {
    route.actions = actions
        .into_iter()
        .map(|(path, method, action)| crate::authz::ActionOverride {
            method: method.map(str::to_string),
            path: path.into(),
            action: action.into(),
        })
        .collect();
    route
}

fn with_timeout(mut route: RouteRule, timeout_ms: u64) -> RouteRule {
    route.timeout_ms = Some(timeout_ms);
    route
}

fn with_edge(mut route: RouteRule, prefix: &str, admin_token_env: &str) -> RouteRule {
    route.strip_prefix = Some(prefix.into());
    route.admin_token_env = Some(admin_token_env.into());
    route
}

async fn spawn_gateway(config: Config, routes: Vec<RouteRule>) -> TestServer {
    spawn(create_app(config, routes).unwrap()).await
}

// ---------- routing tests ----------

#[test]
fn find_route_prefix_and_specificity() {
    let routes = vec![
        route("/v1/auth", "http://iam:4001", AuthMode::None),
        route("/v1/orgs", "http://iam:4001", AuthMode::Either),
        route("/v1/workflows", "http://workflow:4002", AuthMode::Either),
    ];
    assert_eq!(find_route(&routes, "/v1/orgs").unwrap().path, "/v1/orgs");
    assert_eq!(
        find_route(&routes, "/v1/auth/login").unwrap().path,
        "/v1/auth"
    );
    assert!(find_route(&routes, "/v1/organizations").is_none());
    assert!(find_route(&routes, "/nope").is_none());
    assert_eq!(
        find_route(&routes, "/v1/workflows/123/execute")
            .unwrap()
            .target,
        "http://workflow:4002"
    );
    let routes = vec![
        route("/v1/lds", "http://lds:4004", AuthMode::Either),
        route("/v1/lds/licenses", "http://lds:4004", AuthMode::None),
        route(
            "/v1/lds/datasources/*/entities/*",
            "http://lds:4004",
            AuthMode::None,
        ),
    ];
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources/abc-123/entities")
            .unwrap()
            .auth,
        AuthMode::None
    );
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources/abc-123/entities/urn%3Ax%3Ay")
            .unwrap()
            .auth,
        AuthMode::None
    );
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources/abc-123/entities/e1/extra")
            .unwrap()
            .auth,
        AuthMode::None
    );
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources/abc-123/records")
            .unwrap()
            .auth,
        AuthMode::Either
    );
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources//entities")
            .unwrap()
            .auth,
        AuthMode::Either
    );
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources/a/b/entities")
            .unwrap()
            .auth,
        AuthMode::Either
    );
    assert_eq!(
        find_route(&routes, "/v1/lds/licenses/sub").unwrap().auth,
        AuthMode::None
    );
    assert_eq!(find_route(&routes, "/v1/lds").unwrap().path, "/v1/lds");
    assert!(find_route(&routes, "/v1/ldsz").is_none());
    assert_eq!(
        find_route(&routes, "/v1/lds/licenses-extra").unwrap().path,
        "/v1/lds"
    );
    assert!(compile_route_path("/x/*//y").is_err());
    assert!(compile_route_path("x/*").is_err());
}

#[test]
fn routes_yaml_loads_and_validates() {
    let routes = load_routes().unwrap();
    assert!(routes.len() >= 42, "expected the full routes.yaml table");
    assert_eq!(
        find_route(&routes, "/v1/lds/datasources/x/entities/y")
            .unwrap()
            .auth,
        AuthMode::None
    );
    let ngsi = find_route(&routes, "/ngsi-ld/v1/entities").unwrap();
    assert_eq!(ngsi.path, "/ngsi-ld/v1");
    assert_eq!(ngsi.auth, AuthMode::None);
    assert_eq!(ngsi.service.as_deref(), Some("lds"));
    assert_eq!(
        find_route(&routes, "/ngsi-ld/v1/types").unwrap().path,
        "/ngsi-ld/v1"
    );
    assert_eq!(
        action_for(ngsi, "POST", "/ngsi-ld/v1/entityOperations/query").as_deref(),
        Some("lds:Read")
    );
    assert_eq!(
        action_for(ngsi, "POST", "/ngsi-ld/v1/entities").as_deref(),
        Some("lds:Write")
    );
    assert_eq!(
        find_route(&routes, "/v1/platform/me").unwrap().auth,
        AuthMode::Jwt
    );
    for (path, service) in [("/v1/dns", "dns"), ("/v1/tunnel", "tunnel")] {
        let tenant = find_route(&routes, path).unwrap();
        assert_eq!(tenant.auth, AuthMode::Either);
        assert_eq!(tenant.service.as_deref(), Some(service));
        assert_eq!(tenant.admin_token_env, None);
        assert_eq!(tenant.strip_prefix.as_deref(), Some(path));
    }
    for (path, url_env, default_target, token_env) in [
        (
            "/v1/platform/edge/dns",
            "SYNAPSEDNS_SERVICE_URL",
            "http://synapsedns:4014",
            "SYNAPSEDNS_ADMIN_TOKEN",
        ),
        (
            "/v1/platform/edge/tunnel",
            "SYNAPSETUNNEL_SERVICE_URL",
            "http://synapsetunnel:4015",
            "SYNAPSETUNNEL_ADMIN_TOKEN",
        ),
    ] {
        let edge = find_route(&routes, path).unwrap();
        assert_eq!(edge.auth, AuthMode::Jwt);
        assert_eq!(edge.service.as_deref(), Some("platform"));
        assert_eq!(edge.strip_prefix.as_deref(), Some(path));
        assert_eq!(edge.admin_token_env.as_deref(), Some(token_env));
        assert_eq!(
            edge.target,
            std::env::var(url_env).unwrap_or_else(|_| default_target.to_string())
        );
        let child = format!("{path}/v1/zones");
        let read_action = action_for(edge, "GET", &child).unwrap();
        let delete_action = action_for(edge, "DELETE", &child).unwrap();
        assert_eq!(read_action, "platform:Read");
        assert_eq!(delete_action, "platform:Write");
        assert!(scope_allows(
            &["platform:read".into()],
            &child,
            "GET",
            Some("platform"),
            Some(&read_action),
        ));
        assert!(scope_allows(
            &["platform:write".into()],
            &child,
            "DELETE",
            Some("platform"),
            Some(&delete_action),
        ));
        assert!(!scope_allows(
            &["platform:read".into()],
            &child,
            "DELETE",
            Some("platform"),
            Some(&delete_action),
        ));
    }
    assert_eq!(
        find_route(&routes, "/webhook").unwrap().timeout_ms,
        Some(300_000)
    );
    // `?wait=1` workflow calls may run for the full 300 s budget.
    assert_eq!(
        find_route(&routes, "/v1/workflows/x/execute")
            .unwrap()
            .timeout_ms,
        Some(300_000)
    );
    // Runner job protocols accept machine credentials only, never user JWTs.
    assert_eq!(
        find_route(&routes, "/v1/runner/jobs/x/claim").unwrap().auth,
        AuthMode::ApiKey
    );
    // Anonymous MCP is disabled at the edge; the gateway requires a credential.
    assert_eq!(find_route(&routes, "/mcp").unwrap().auth, AuthMode::Either);
    for route in &routes {
        if route.auth != AuthMode::None {
            assert!(
                route
                    .service
                    .as_deref()
                    .is_some_and(|service| !service.is_empty()),
                "route {} has no service",
                route.path
            );
        }
    }
}

#[test]
fn routes_yaml_rejects_operator_typos() {
    let unknown_auth =
        parse_routes_yaml("routes:\n  - path: /v1/x\n    target: http://x:1\n    auth: bogus\n");
    assert!(unknown_auth.unwrap_err().contains("invalid auth mode"));

    let timeout = parse_routes_yaml(
        "routes:\n  - path: /v1/x\n    target: http://x:1\n    auth: none\n    timeoutMs: 100\n",
    );
    assert!(timeout.unwrap_err().contains("invalid timeoutMs"));

    let service = parse_routes_yaml(
        "routes:\n  - path: /v1/x\n    target: http://x:1\n    auth: either\n    service: IAM\n",
    );
    assert!(service.unwrap_err().contains("invalid service"));

    let action = parse_routes_yaml(
        "routes:\n  - path: /v1/x\n    target: http://x:1\n    auth: either\n    service: iam\n    actions:\n      - { method: POST, path: /v1/x, action: bad }\n",
    );
    assert!(action.unwrap_err().contains("invalid action override"));

    let wildcard = parse_routes_yaml(
        "routes:\n  - path: /v1/x/*//y\n    target: http://x:1\n    auth: none\n",
    );
    assert!(wildcard.is_err());
}

#[test]
fn edge_route_validation_is_narrow() {
    let valid = parse_routes_yaml(
        "routes:\n  - path: /v1/platform/edge/dns\n    target: http://dns:4014\n    auth: jwt\n    service: platform\n    stripPrefix: /v1/platform/edge/dns\n    adminTokenEnv: SYNAPSEDNS_ADMIN_TOKEN\n",
    )
    .unwrap();
    assert_eq!(
        valid[0].strip_prefix.as_deref(),
        Some("/v1/platform/edge/dns")
    );
    assert_eq!(
        valid[0].admin_token_env.as_deref(),
        Some("SYNAPSEDNS_ADMIN_TOKEN")
    );

    let document = |path: &str, auth: &str, service: &str, extra: &str| {
        format!(
            "routes:\n  - path: {path}\n    target: http://edge:1\n    auth: {auth}\n    service: {service}\n{extra}"
        )
    };
    for (yaml, expected) in [
        (
            document(
                "/v1/platform/edge/dns",
                "jwt",
                "platform",
                "    stripPrefix: /v1/platform/edge/*\n    adminTokenEnv: SYNAPSEDNS_ADMIN_TOKEN\n",
            ),
            "invalid stripPrefix",
        ),
        (
            document(
                "/v1/platform/edge/dns",
                "jwt",
                "platform",
                "    stripPrefix: /v1/platform/edge/dns/zones\n    adminTokenEnv: SYNAPSEDNS_ADMIN_TOKEN\n",
            ),
            "must equal the route path or be its path-segment ancestor",
        ),
        (
            document(
                "/v1/platform/edge/dns",
                "either",
                "platform",
                "    adminTokenEnv: SYNAPSEDNS_ADMIN_TOKEN\n",
            ),
            "adminTokenEnv is only allowed",
        ),
        (
            document(
                "/v1/platform/edge/dns",
                "jwt",
                "iam",
                "    adminTokenEnv: SYNAPSEDNS_ADMIN_TOKEN\n",
            ),
            "adminTokenEnv is only allowed",
        ),
        (
            document(
                "/v1/platform-other/edge/dns",
                "jwt",
                "platform",
                "    adminTokenEnv: SYNAPSEDNS_ADMIN_TOKEN\n",
            ),
            "adminTokenEnv is only allowed",
        ),
        (
            document(
                "/v1/platform/edge/dns",
                "jwt",
                "platform",
                "    adminTokenEnv: ''\n",
            ),
            "invalid adminTokenEnv",
        ),
    ] {
        let error = parse_routes_yaml(&yaml).unwrap_err();
        assert!(error.contains(expected), "{error}");
    }
}

#[test]
fn expand_env_uses_env_then_default() {
    std::env::set_var("SYNAPSEONE_GATEWAY_TEST_EXPAND", "from-env");
    assert_eq!(
        expand_env("${SYNAPSEONE_GATEWAY_TEST_EXPAND:http://default}"),
        "from-env"
    );
    std::env::remove_var("SYNAPSEONE_GATEWAY_TEST_EXPAND");
    assert_eq!(
        expand_env("${SYNAPSEONE_GATEWAY_TEST_EXPAND:http://default}"),
        "http://default"
    );
    assert_eq!(
        expand_env("${SYNAPSEONE_GATEWAY_TEST_EXPAND:-http://shell-default}"),
        "http://shell-default"
    );
}

// ---------- header boundary ----------

#[test]
fn propagate_principal_anonymous_marker_and_stamping() {
    let mut headers = HeaderMap::new();
    headers.insert("x-synapseone-anon", HeaderValue::from_static("spoof"));
    propagate_principal(&mut headers, None, Some(AuthMode::None), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-anon").as_deref(),
        Some("1")
    );

    let mut headers = HeaderMap::new();
    headers.insert("x-synapseone-anon", HeaderValue::from_static("spoof"));
    propagate_principal(&mut headers, None, Some(AuthMode::Either), "");
    assert!(headers.get("x-synapseone-anon").is_none());

    let principal = Principal {
        r#type: "jwt".into(),
        kind: Some("user".into()),
        sub: Some("u1".into()),
        org: Some("o1".into()),
        scopes: vec!["a".into(), "b".into()],
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    propagate_principal(&mut headers, Some(&principal), Some(AuthMode::Either), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-user").as_deref(),
        Some("u1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-org").as_deref(),
        Some("o1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-scopes").as_deref(),
        Some("a,b")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-kind").as_deref(),
        Some("user")
    );

    let api_key = Principal {
        r#type: "apikey".into(),
        key_id: Some("key-7".into()),
        org: Some("o1".into()),
        account: Some("a1".into()),
        scopes: vec!["x".into(), "y".into()],
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    propagate_principal(&mut headers, Some(&api_key), Some(AuthMode::ApiKey), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-org").as_deref(),
        Some("o1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-account").as_deref(),
        Some("a1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-scopes").as_deref(),
        Some("x,y")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-key-id").as_deref(),
        Some("key-7")
    );
    assert_eq!(
        header_value(&headers, "x-synapsedx-key-id").as_deref(),
        Some("key-7")
    );
}

#[test]
fn platform_runner_kind_and_binding_are_stamped() {
    let principal = Principal {
        r#type: "apikey".into(),
        kind: Some("platform-runner".into()),
        runner_id: Some("runner-42".into()),
        scopes: vec!["workflow:*".into(), "queue:consume".into()],
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("x-synapseone-runner", HeaderValue::from_static("forged"));
    propagate_principal(&mut headers, Some(&principal), Some(AuthMode::Either), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-kind").as_deref(),
        Some("platform-runner")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-runner").as_deref(),
        Some("runner-42")
    );
    assert_eq!(
        header_value(&headers, "x-synapsedx-runner").as_deref(),
        Some("runner-42")
    );
    assert!(headers.get("x-synapseone-org").is_none());
    assert!(headers.get("x-synapseone-account").is_none());
}

#[test]
fn canonical_policy_path_normalizes_encoded_traversal() {
    assert_eq!(
        canonical_policy_path("/v1/base/x").as_deref(),
        Some("/v1/base/x")
    );
    assert_eq!(
        canonical_policy_path("/v1//base/./x").as_deref(),
        Some("/v1/base/x")
    );
    assert_eq!(
        canonical_policy_path("/v1/base/../iam/orgs").as_deref(),
        Some("/v1/iam/orgs")
    );
    assert_eq!(
        canonical_policy_path("/v1/base/%2e%2e/iam/orgs").as_deref(),
        Some("/v1/iam/orgs")
    );
    assert_eq!(
        canonical_policy_path("/v1/ocs/bucket/a%20b").as_deref(),
        Some("/v1/ocs/bucket/a b")
    );
    // Double encoding, bad hex, backslash, controls and escaping the root are
    // ambiguous between gateway and upstream; refuse them.
    assert_eq!(canonical_policy_path("/v1/base/%252e%252e/iam"), None);
    assert_eq!(canonical_policy_path("/v1/base/%zz"), None);
    assert_eq!(canonical_policy_path("/v1/base/..\\iam"), None);
    assert_eq!(canonical_policy_path("/v1/base/%00"), None);
    assert_eq!(canonical_policy_path("/../v1/base"), None);
    assert_eq!(canonical_policy_path("v1/base"), None);
}

#[test]
fn exec_delegated_policy_is_data_plane_only() {
    for path in [
        "/v1/base/collections",
        "/v1/search/x",
        "/v1/lds/datasources",
        "/v1/faststore/x",
        "/v1/ocs/bucket/key",
        "/v1/storage/bucket/key",
        "/v1/warehouse/datasets",
        "/v1/stream/topics/x",
        "/v1/notifications/x",
        "/v1/inference/x",
        "/v1/inference-jobs/x",
    ] {
        let canonical = canonical_policy_path(path).unwrap();
        assert!(
            exec_delegated_request_allowed("GET", path, &canonical),
            "{path}"
        );
    }
    for path in [
        "/v1/orgs",
        "/v1/accounts/a1/keys",
        "/v1/accounts/a1/credentials",
        "/v1/keys",
        "/v1/credentials",
        "/v1/users",
        "/v1/roles",
        "/v1/service-accounts",
        "/v1/policies",
        "/v1/workflows",
        "/v1/workflows/x/execute",
        "/v1/executions",
        "/v1/human-tasks",
        "/v1/workflow-runners",
        "/v1/runner/jobs/x/claim",
        "/v1/platform/runners",
        "/v1/audit",
        "/v1/usage",
        "/v1/secrets",
        "/v1/scim/tokens",
        "/v1/queue/queues",
        "/v1/queue/queues/q/purge",
        "/v1/queue/queues/q/stats",
    ] {
        let canonical = canonical_policy_path(path).unwrap();
        assert!(
            !exec_delegated_request_allowed("GET", path, &canonical),
            "{path}"
        );
    }
    let queue_publish = "/v1/queue/queues/q/messages";
    assert!(exec_delegated_request_allowed(
        "POST",
        queue_publish,
        &canonical_policy_path(queue_publish).unwrap()
    ));
    assert!(!exec_delegated_request_allowed(
        "GET",
        queue_publish,
        &canonical_policy_path(queue_publish).unwrap()
    ));
}

#[test]
fn exec_delegated_scopes_must_be_data_plane_only() {
    for scopes in [
        vec!["base:read".to_string()],
        vec!["base:*".to_string()],
        vec!["ocs:write".to_string()],
        vec!["queue:consume".to_string()],
    ] {
        assert!(exec_delegated_scopes_allowed(&scopes), "{scopes:?}");
    }
    for scopes in [
        vec!["*".to_string()],
        vec!["*:read".to_string()],
        vec![],
        vec!["iam:*".to_string()],
        vec!["workflow:*".to_string()],
        vec!["platform:admin".to_string()],
        vec!["keys:write".to_string()],
        vec!["credentials:read".to_string()],
        vec!["unknown:read".to_string()],
    ] {
        assert!(!exec_delegated_scopes_allowed(&scopes), "{scopes:?}");
    }
}

#[test]
fn exec_delegated_policy_rejects_path_normalization_bypasses() {
    for (raw, method) in [
        ("/v1/base/../iam/orgs", "GET"),
        ("/v1/base/%2e%2e/iam/orgs", "GET"),
        ("/v1/base/%252e%252e/v1/iam/orgs", "GET"),
        ("/v1/base/../workflows", "GET"),
        ("/%76%31/base", "GET"),
        ("/v1/ocs/../keys", "GET"),
        ("/v1/queue/queues/../x/messages", "POST"),
        ("/v1/queue/queues/q/%2e%2e/stats", "POST"),
    ] {
        let canonical = canonical_policy_path(raw);
        assert!(
            canonical
                .as_deref()
                .map(|value| !exec_delegated_request_allowed(method, raw, value))
                .unwrap_or(true),
            "{method} {raw}"
        );
    }
}

#[test]
fn platform_runner_paths_are_the_only_allowed_surface() {
    for path in [
        "/v1/auth/verify",
        "/v1/runner/jobs/exec-1/claim",
        "/v1/workflow-runners/runner-1/config",
        "/v1/workflow-runners/runner-1/heartbeat",
        "/v1/queue/queues/synapseone-wf-system/consume",
    ] {
        assert!(platform_runner_path_allowed(path), "{path}");
    }
    for path in [
        "/v1/workflows",
        "/v1/base/collections",
        "/v1/lds/datasources",
        "/v1/keys",
        "/v1/platform/runners",
        "/v1/workflow-runners",
        "/v1/queue",
    ] {
        assert!(!platform_runner_path_allowed(path), "{path}");
    }
}

#[test]
fn propagate_principal_strips_spoofs_and_mirrors_legacy() {
    let mut headers = HeaderMap::new();
    headers.insert("x-synapseone-user", HeaderValue::from_static("mallory"));
    headers.insert("x-synapseone-kind", HeaderValue::from_static("user"));
    headers.insert("x-synapseone-internal", HeaderValue::from_static("forged"));
    headers.insert(
        "x-synapseone-key-id",
        HeaderValue::from_static("forged-key"),
    );
    headers.insert("x-synapseone-evil", HeaderValue::from_static("1"));
    headers.insert("x-synapsedx-user", HeaderValue::from_static("mallory"));
    headers.insert("x-synapsedx-org", HeaderValue::from_static("spoofed"));
    headers.insert("x-synapsedx-evil", HeaderValue::from_static("1"));
    headers.insert("x-synapsedx-tenant", HeaderValue::from_static("acme"));
    propagate_principal(&mut headers, None, Some(AuthMode::Either), "");
    assert!(headers.get("x-synapseone-user").is_none());
    assert!(headers.get("x-synapseone-kind").is_none());
    assert!(headers.get("x-synapseone-internal").is_none());
    assert!(headers.get("x-synapseone-key-id").is_none());
    assert!(headers.get("x-synapseone-evil").is_none());
    assert!(headers.get("x-synapsedx-evil").is_none());
    assert_eq!(
        header_value(&headers, "x-synapseone-tenant").as_deref(),
        Some("acme")
    );

    let principal = Principal {
        r#type: "jwt".into(),
        sub: Some("u1".into()),
        org: Some("o1".into()),
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("x-synapsedx-user", HeaderValue::from_static("mallory"));
    headers.insert("x-synapsedx-org", HeaderValue::from_static("spoofed"));
    headers.insert("x-synapsedx-tenant", HeaderValue::from_static("acme"));
    propagate_principal(
        &mut headers,
        Some(&principal),
        Some(AuthMode::Either),
        "s3cret",
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-user").as_deref(),
        Some("u1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-org").as_deref(),
        Some("o1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-tenant").as_deref(),
        Some("acme")
    );
    assert_eq!(
        header_value(&headers, "x-synapsedx-user").as_deref(),
        Some("u1")
    );
    assert_eq!(
        header_value(&headers, "x-synapsedx-org").as_deref(),
        Some("o1")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-internal").as_deref(),
        Some("s3cret")
    );
    assert_eq!(
        header_value(&headers, "x-synapsedx-internal").as_deref(),
        Some("s3cret")
    );

    let platform = Principal {
        r#type: "jwt".into(),
        kind: Some("platform-admin".into()),
        sub: Some("u1".into()),
        scopes: vec!["platform:read".into()],
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    propagate_principal(&mut headers, Some(&platform), Some(AuthMode::Jwt), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-kind").as_deref(),
        Some("platform-admin")
    );
    assert!(headers.get("x-synapseone-org").is_none());
}

#[test]
fn propagate_principal_stamps_api_key_owner_only_for_user_bound_keys() {
    // User-bound API key: verified IAM `user_id` becomes the principal user so
    // workflow/audit see the real user, while the credential stays `kind=apikey`.
    let user_bound = Principal {
        r#type: "apikey".into(),
        org: Some("o1".into()),
        account: Some("a1".into()),
        scopes: vec!["faststore:*".into()],
        key_id: Some("k1".into()),
        owner: Some("user-42".into()),
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("x-synapseone-user", HeaderValue::from_static("mallory"));
    headers.insert("x-synapseone-kind", HeaderValue::from_static("user"));
    headers.insert("x-synapseone-org", HeaderValue::from_static("victim-org"));
    headers.insert("x-synapsedx-user", HeaderValue::from_static("mallory"));
    propagate_principal(&mut headers, Some(&user_bound), Some(AuthMode::ApiKey), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-user").as_deref(),
        Some("user-42"),
        "forged user header must be replaced by the verified key owner"
    );
    assert_eq!(
        header_value(&headers, "x-synapsedx-user").as_deref(),
        Some("user-42"),
        "the legacy mirror must carry the verified owner too"
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-org").as_deref(),
        Some("o1"),
        "forged org header must be replaced by the verified key org"
    );
    assert_eq!(
        header_value(&headers, "x-synapseone-account").as_deref(),
        Some("a1")
    );

    // Account-level key: no owner, stays a pure machine even if the client
    // forges user headers (canonical or legacy).
    let account_key = Principal {
        r#type: "apikey".into(),
        org: Some("o1".into()),
        account: Some("a1".into()),
        scopes: vec!["faststore:*".into()],
        key_id: Some("k2".into()),
        owner: None,
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("x-synapseone-user", HeaderValue::from_static("mallory"));
    headers.insert("x-synapsedx-user", HeaderValue::from_static("mallory"));
    propagate_principal(&mut headers, Some(&account_key), Some(AuthMode::ApiKey), "");
    assert_eq!(
        header_value(&headers, "x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert!(headers.get("x-synapseone-user").is_none());
    assert!(headers.get("x-synapsedx-user").is_none());

    // An empty owner (malformed IAM payload) must never stamp an empty user.
    let empty_owner = Principal {
        r#type: "apikey".into(),
        account: Some("a1".into()),
        owner: Some(String::new()),
        ..Principal::default()
    };
    let mut headers = HeaderMap::new();
    propagate_principal(&mut headers, Some(&empty_owner), Some(AuthMode::ApiKey), "");
    assert!(headers.get("x-synapseone-user").is_none());
}

#[test]
fn request_id_sanitizes_and_generates() {
    assert_eq!(sanitize_request_id(" ab c\r\n\t! "), "abc");
    let long = "a".repeat(200);
    assert_eq!(sanitize_request_id(&long).len(), 128);
    let mut headers = HeaderMap::new();
    headers.insert("x-request-id", HeaderValue::from_static("client-123"));
    assert_eq!(request_id(&headers), "client-123");
    let generated = request_id(&HeaderMap::new());
    assert!(!generated.is_empty());
    assert!(generated
        .chars()
        .all(|value| value.is_ascii_alphanumeric() || "._~-".contains(value)));
}

// ---------- scopes ----------

#[test]
fn scope_rules_match_typescript_suite() {
    assert!(scope_allows(
        &["*".into()],
        "/v1/faststore/keys/a",
        "POST",
        None,
        None
    ));
    assert!(scope_allows(
        &["*:read".into()],
        "/v1/faststore/keys/a",
        "GET",
        None,
        None
    ));
    assert!(!scope_allows(
        &["*:read".into()],
        "/v1/faststore/keys/a",
        "PUT",
        None,
        None
    ));
    assert!(scope_allows(
        &["faststore:get".into()],
        "/v1/faststore/keys/a",
        "GET",
        None,
        None
    ));
    assert!(!scope_allows(
        &["faststore:get".into()],
        "/v1/faststore/keys/a",
        "PUT",
        None,
        None
    ));
    assert!(scope_allows(
        &["faststore:*".into()],
        "/v1/faststore/keys/a",
        "PUT",
        None,
        None
    ));
    assert!(scope_allows(
        &["faststore:write".into()],
        "/v1/faststore/keys/a",
        "POST",
        None,
        None
    ));
    assert!(scope_allows(
        &["base:Read".into()],
        "/v1/base/collections",
        "GET",
        None,
        None
    ));
    assert!(!scope_allows(
        &["base:read".into()],
        "/v1/faststore/keys/a",
        "GET",
        None,
        None
    ));
    assert!(scope_allows(
        &["workflow:execute".into()],
        "/v1/workflows/w1/execute",
        "POST",
        None,
        None
    ));
    // An action override must not be satisfiable by the raw HTTP method name.
    assert!(!scope_allows(
        &["platform:post".into()],
        "/v1/platform/orgs",
        "POST",
        Some("platform"),
        Some("platform:Admin")
    ));
    assert!(scope_allows(
        &["iam:write".into()],
        "/v1/orgs/o1/accounts",
        "POST",
        None,
        None
    ));
    assert!(!scope_allows(
        &["iam:read".into()],
        "/v1/orgs/o1/accounts",
        "POST",
        None,
        None
    ));
    assert!(scope_allows(&[], "/v1/auth/login", "POST", None, None));
    assert!(scope_allows(&[], "/health", "GET", None, None));

    for (path, method) in [
        ("/v1/ocs/buckets/b/objects/k", "PUT"),
        ("/v1/notifications", "POST"),
        ("/v1/warehouse/datasets", "POST"),
        ("/v1/secrets", "POST"),
        ("/v1/scim/tokens", "POST"),
        ("/v1/human-tasks", "POST"),
        ("/v1/search/reindex", "POST"),
        ("/v1/accounts/a1/credentials", "POST"),
    ] {
        assert!(
            !scope_allows(&["*:read".into()], path, method, None, None),
            "{method} {path}"
        );
    }
    assert!(scope_allows(
        &["storage:write".into()],
        "/v1/ocs/buckets/b/objects/k",
        "PUT",
        None,
        None
    ));
    assert!(scope_allows(
        &["notifications:write".into()],
        "/v1/notifications",
        "POST",
        None,
        None
    ));
    assert!(scope_allows(
        &["warehouse:write".into()],
        "/v1/warehouse/datasets",
        "POST",
        None,
        None
    ));
    assert!(scope_allows(
        &["workflow:write".into()],
        "/v1/accounts/a1/credentials",
        "POST",
        Some("workflow"),
        Some("workflow:Write")
    ));
    assert!(!scope_allows(
        &["iam:write".into()],
        "/v1/accounts/a1/credentials",
        "POST",
        Some("workflow"),
        Some("workflow:Write")
    ));
    assert!(!scope_allows(
        &["platform:write".into()],
        "/v1/platform/admins",
        "POST",
        Some("platform"),
        Some("platform:Admin")
    ));
    assert!(scope_allows(
        &["platform:admin".into()],
        "/v1/platform/admins",
        "POST",
        Some("platform"),
        Some("platform:Admin")
    ));
    assert!(scope_allows(
        &["platform:read".into()],
        "/v1/platform/me",
        "GET",
        Some("platform"),
        Some("platform:Read")
    ));

    let requirement =
        scope_requirement("/v1/accounts/a1/credentials", "POST", Some("workflow")).unwrap();
    assert_eq!(requirement.service, "workflow");
    assert_eq!(requirement.action, "write");
    assert!(!requirement.read);
    assert!(scope_requirement("/v1/auth/login", "POST", None).is_none());
    assert!(scope_requirement("/health", "GET", None).is_none());
    assert!(scope_allows(
        &["tunnel:write".into()],
        "/v1/tunnel/routes",
        "DELETE",
        Some("tunnel"),
        Some("tunnel:Write"),
    ));
    assert!(!scope_allows(
        &["tunnel:read".into()],
        "/v1/tunnel/routes",
        "DELETE",
        Some("tunnel"),
        Some("tunnel:Write"),
    ));
    assert!(scope_allows(
        &["dns:write".into()],
        "/v1/dns/zones",
        "DELETE",
        Some("dns"),
        Some("dns:Write"),
    ));
}

// ---------- authz mapping ----------

#[test]
fn authz_actions_resources_and_principal_body() {
    assert_eq!(verb_for_method("GET"), "Read");
    assert_eq!(verb_for_method("HEAD"), "Read");
    assert_eq!(verb_for_method("DELETE"), "Delete");
    assert_eq!(verb_for_method("PUT"), "Write");
    assert_eq!(verb_for_method("PATCH"), "Write");

    let base = with_actions(
        with_service(route("/v1/base", "http://base", AuthMode::Either), "base"),
        vec![("/v1/base/collections/*/query", Some("POST"), "base:Read")],
    );
    assert_eq!(
        action_for(&base, "POST", "/v1/base/collections/users/query").as_deref(),
        Some("base:Read")
    );
    assert_eq!(
        action_for(&base, "POST", "/v1/base/collections/users/documents").as_deref(),
        Some("base:Write")
    );
    assert_eq!(
        action_for(&base, "GET", "/v1/base/collections/users/query").as_deref(),
        Some("base:Read")
    );
    assert!(action_for(
        &route("/v1/x", "http://x", AuthMode::Either),
        "GET",
        "/v1/x"
    )
    .is_none());

    let principal = Principal {
        r#type: "jwt".into(),
        sub: Some("u1".into()),
        org: Some("org-1".into()),
        ..Principal::default()
    };
    assert_eq!(
        resource_for(Some("base"), Some(&principal), "/v1/base/collections/users"),
        "arn:synapseone:org-1:-:base:collections/users"
    );
    assert_eq!(
        resource_for(Some("base"), Some(&principal), "/v1/base"),
        "arn:synapseone:org-1:-:base:"
    );
    assert_eq!(
        resource_for(Some("iam"), Some(&principal), "/v1/orgs/o1/users"),
        "arn:synapseone:org-1:-:iam:orgs/o1/users"
    );

    let key = Principal {
        r#type: "apikey".into(),
        key_id: Some("k1".into()),
        account: Some("a1".into()),
        ..Principal::default()
    };
    assert_eq!(
        iam_principal(&key),
        Some(json!({ "kind": "apikey", "keyId": "k1", "account": "a1" }))
    );
    assert_eq!(
        iam_principal(&Principal {
            r#type: "apikey".into(),
            ..Principal::default()
        }),
        None
    );
    let service_account = Principal {
        r#type: "jwt".into(),
        kind: Some("service-account".into()),
        sub: Some("s1".into()),
        scopes: vec!["x:*".into()],
        ..Principal::default()
    };
    let body = iam_principal(&service_account).unwrap();
    assert_eq!(body["kind"], "service-account");
    assert_eq!(body["scopes"], json!(["x:*"]));
    let user = Principal {
        r#type: "jwt".into(),
        sub: Some("u1".into()),
        ..Principal::default()
    };
    assert!(iam_principal(&user).unwrap().get("scopes").is_none());
}

// ---------- config / trust proxy ----------

#[test]
fn trust_proxy_and_config_guards() {
    assert!(parse_trust_proxy(Some("true"))
        .unwrap_err()
        .contains("forbidden"));
    assert_eq!(parse_trust_proxy(None).unwrap(), TrustProxy::Disabled);
    assert_eq!(parse_trust_proxy(Some("0")).unwrap(), TrustProxy::Disabled);
    assert_eq!(parse_trust_proxy(Some("1")).unwrap(), TrustProxy::Hops(1));
    assert_eq!(
        parse_trust_proxy(Some("loopback,172.16.0.0/12")).unwrap(),
        TrustProxy::List(vec![
            TrustEntry::Loopback,
            TrustEntry::Cidr("172.16.0.0".parse().unwrap(), 12)
        ])
    );
    assert!(parse_trust_proxy(Some("11")).is_err());
    assert!(parse_trust_proxy(Some("1.2.3.4/33")).is_err());
    assert!(parse_trust_proxy(Some("bogus")).is_err());

    let mut headers = HeaderMap::new();
    headers.insert(
        "x-forwarded-for",
        HeaderValue::from_static("198.51.100.99, 203.0.113.20"),
    );
    let remote = Some("127.0.0.1".parse().unwrap());
    let mut config = test_config("http://iam");
    config.trust_proxy = TrustProxy::Hops(1);
    assert_eq!(resolve_client_ip(&config, &headers, remote), "203.0.113.20");
    config.trust_proxy = TrustProxy::Disabled;
    assert_eq!(resolve_client_ip(&config, &headers, remote), "127.0.0.1");
    config.trust_proxy = parse_trust_proxy(Some("loopback,10.0.0.0/8")).unwrap();
    headers.insert(
        "x-forwarded-for",
        HeaderValue::from_static("203.0.113.5, 10.0.0.2"),
    );
    assert_eq!(resolve_client_ip(&config, &headers, remote), "203.0.113.5");

    assert!(is_weak_jwt_secret(""));
    assert!(is_weak_jwt_secret("change_me"));
    assert!(is_weak_jwt_secret("short"));
    assert!(!is_weak_jwt_secret(TEST_SECRET));
    assert!(effective_jwt_secret("", true).is_err());
    assert_eq!(
        effective_jwt_secret("", false).unwrap(),
        "change_me_super_secret_32chars_min"
    );
    assert_eq!(
        effective_jwt_secret(TEST_SECRET, true).unwrap(),
        TEST_SECRET
    );
    assert!(validate_security_config(true, false, AuthzMode::Off, false, "").is_err());
    assert!(validate_security_config(true, true, AuthzMode::Off, true, "").is_err());
    assert!(validate_security_config(true, true, AuthzMode::Audit, true, "").is_err());
    assert!(validate_security_config(
        true,
        true,
        AuthzMode::Audit,
        true,
        "owner=security;expires=2030-12-01"
    )
    .is_ok());
    assert!(validate_security_config(
        true,
        true,
        AuthzMode::Audit,
        true,
        "owner=security;expires=2030-12-01;reason=migration"
    )
    .is_ok());
    // An audit override without an owner or with a missing/malformed/past
    // expiry must fail closed: otherwise audit mode is an indefinite hole.
    assert!(
        validate_security_config(true, true, AuthzMode::Audit, true, "expires=2030-12-01").is_err()
    );
    assert!(
        validate_security_config(true, true, AuthzMode::Audit, true, "owner=security").is_err()
    );
    assert!(validate_security_config(
        true,
        true,
        AuthzMode::Audit,
        true,
        "owner=security;expires=soon"
    )
    .is_err());
    assert!(validate_security_config(
        true,
        true,
        AuthzMode::Audit,
        true,
        "owner=security;expires=2000-01-01"
    )
    .is_err());
    assert!(validate_security_config(true, true, AuthzMode::Enforce, true, "").is_ok());
    assert!(validate_security_config(false, false, AuthzMode::Off, true, "").is_ok());
    let mut prod = test_config("http://127.0.0.1:1");
    prod.is_prod = true;
    prod.verify_api_key = false;
    assert!(create_app(prod, vec![]).is_err());
}

// ---------- rate limit / usage / metrics units ----------

#[test]
fn rate_limiter_window_and_retry_after() {
    let limiter = RateLimiter::new();
    let start = std::time::Instant::now();
    assert_eq!(limiter.hit_at("a", 2, start), LimitResult::Allowed);
    assert_eq!(limiter.hit_at("a", 2, start), LimitResult::Allowed);
    match limiter.hit_at("a", 2, start) {
        LimitResult::Limited { retry_after } => assert!(retry_after >= 1),
        LimitResult::Allowed => panic!("third request should be limited"),
    }
    assert_eq!(
        limiter.hit_at("b", 2, start),
        LimitResult::Allowed,
        "buckets are per key"
    );
    assert_eq!(
        limiter.hit_at("a", 2, start + Duration::from_secs(61)),
        LimitResult::Allowed
    );
}

#[test]
fn usage_feature_mapping_and_exclusions() {
    assert_eq!(feature_for_route("/v1/auth"), "auth");
    assert_eq!(feature_for_route("/v1/orgs"), "iam");
    assert_eq!(feature_for_route("/v1/roles"), "iam");
    assert_eq!(feature_for_route("/v1/workflows"), "workflows");
    assert_eq!(feature_for_route("/v1/executions"), "workflows");
    assert_eq!(feature_for_route("/webhook"), "workflows");
    assert_eq!(feature_for_route("/v1/lds/datasources/*/entities/*"), "lds");
    assert_eq!(feature_for_route("/ngsi-ld/v1"), "lds");
    assert_eq!(feature_for_route("/ngsi-ld/v1/entities"), "lds");
    assert_eq!(feature_for_route("/v1/base"), "base");
    assert_eq!(feature_for_route("/v1/queue"), "queue");
    assert_eq!(feature_for_route("/v1/new-service"), "new-service");
    assert_eq!(feature_for_route("/"), "other");
    assert_eq!(feature_for_route("/mcp"), "other");
    assert!(is_usage_excluded("/v1/usage"));
    assert!(is_usage_excluded("/v1/usage/summary"));
    assert!(!is_usage_excluded("/v1/usagex"));
    assert!(!is_usage_excluded("/v1/workflows"));
}

#[test]
fn metrics_render_is_prometheus_compatible() {
    let metrics = Metrics::new();
    metrics.inc_request("/v1/orgs", "incoming");
    metrics.inc_authz("enforce", "allow");
    let output = metrics.render("0.7.1");
    assert!(output.contains("gateway_requests_total{route=\"/v1/orgs\",status=\"incoming\"} 1"));
    assert!(output.contains("gateway_authz_decisions_total{mode=\"enforce\",result=\"allow\"} 1"));
    assert!(output.contains("gateway_up 1"));
    assert!(output.contains("gateway_build_info{version=\"0.7.1\"} 1"));
}

fn usage_event(index: u64) -> UsageEvent {
    UsageEvent {
        created_at: "2026-01-01T00:00:00.000Z".into(),
        request_id: format!("rid-{index}"),
        feature: "iam".into(),
        route: "/v1/orgs".into(),
        method: "GET".into(),
        path: "/v1/orgs".into(),
        status: 200,
        duration_ms: 1,
        auth_kind: "user".into(),
        org_id: Some("o1".into()),
        account_id: None,
        user_id: Some("u1".into()),
        error: None,
    }
}

#[tokio::test]
async fn usage_buffers_and_flushes_to_iam() {
    let (iam, mock) = MockIam::spawn().await;
    let telemetry = UsageTelemetry::new(http(), &iam.base, "internal-usage", true);
    telemetry.enqueue(usage_event(1));
    telemetry.enqueue(usage_event(2));
    assert_eq!(telemetry.buffer_size(), 2);
    telemetry.flush_now().await;
    assert_eq!(telemetry.buffer_size(), 0);
    assert_eq!(mock.usage_events().len(), 2);
    assert_eq!(mock.usage_internal().as_deref(), Some("internal-usage"));

    let dead = UsageTelemetry::new(http(), "http://127.0.0.1:1", "", true);
    dead.enqueue(usage_event(3));
    dead.flush_now().await;
    assert_eq!(dead.buffer_size(), 1, "failed batches stay buffered");
}

// ---------- live gateway tests ----------

#[tokio::test]
async fn health_root_metrics_and_404_shapes() {
    let upstream = Upstream::spawn().await;
    let routes = vec![
        with_service(route("/v1/orgs", upstream.base(), AuthMode::Either), "iam"),
        route("/v1/keys", upstream.base(), AuthMode::Either),
    ];
    let gateway = spawn_gateway(test_config("http://127.0.0.1:1"), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/health", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let headers = response.headers().clone();
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("x-frame-options").unwrap(), "DENY");
    assert_eq!(headers.get("referrer-policy").unwrap(), "no-referrer");
    assert!(headers.get("x-powered-by").is_none());
    assert!(headers.get("x-request-id").is_some());
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["status"], "ok");
    assert_eq!(body["service"], "gateway");
    assert_eq!(body["schemaVersion"], "1");
    assert_eq!(body["dependencies"], json!([]));

    let response = client
        .get(format!("{}/no-such-route", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);
    assert!(response.headers().get("x-request-id").is_some());
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "not_found");

    // Internal service-to-service endpoints are never reachable publicly.
    let response = client
        .get(format!("{}/v1/keys/verify", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);

    let response = client
        .post(format!("{}/health", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 404);

    let response = client
        .get(format!("{}/", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["name"], "SynapseOne Gateway (Tier-1 PaaS)");
    assert!(body["routes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|route| route["path"] == "/v1/orgs"));

    // Route resolution feeds the Prometheus counter.
    let _ = client
        .get(format!("{}/v1/orgs", gateway.base))
        .send()
        .await
        .unwrap();
    let response = client
        .get(format!("{}/metrics", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert!(response
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("text/plain"));
    let body = response.text().await.unwrap();
    assert!(body.contains("gateway_requests_total{route=\"/v1/orgs\",status=\"incoming\"} 1"));
}

#[tokio::test]
async fn request_id_is_sanitized_forwarded_and_returned() {
    let upstream = Upstream::spawn().await;
    let routes = vec![route("/v1/auth", upstream.base(), AuthMode::None)];
    let gateway = spawn_gateway(test_config("http://127.0.0.1:1"), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .header("x-request-id", "client-123")
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.headers().get("x-request-id").unwrap(),
        "client-123"
    );
    assert_eq!(
        upstream.header("x-request-id").as_deref(),
        Some("client-123")
    );

    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .header("x-request-id", "bad id!!")
        .send()
        .await
        .unwrap();
    assert_eq!(response.headers().get("x-request-id").unwrap(), "badid");
}

#[tokio::test]
async fn jwt_auth_gate_and_principal_stamping() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let routes = vec![
        with_service(route("/v1/orgs", upstream.base(), AuthMode::Either), "iam"),
        route("/v1/auth", upstream.base(), AuthMode::None),
    ];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "unauthorized"
    );

    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", "Bearer not-a-jwt")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    // `either` falls through to API-key verification, using Bearer as the key.
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "invalid_api_key"
    );

    let bad_signature = sign_with(
        user_claims("u1", "o1"),
        "wrong-secret-0123456789abcdef0123456789",
    );
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {bad_signature}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);

    let wrong_issuer = sign(json!({
        "sub": "u1", "org": "o1", "iss": "evil", "exp": now_ts() + 300
    }));
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {wrong_issuer}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);

    let missing_issuer = sign(json!({
        "sub": "u1", "org": "o1", "exp": now_ts() + 300
    }));
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {missing_issuer}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);

    let expired = sign(json!({
        "sub": "u1", "org": "o1", "iss": TEST_ISSUER, "exp": now_ts() - 10
    }));
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {expired}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);

    let token = user_token("tenant-user-1", "org-1");
    let response = client
        .get(format!("{}/v1/orgs/o1/users?x=1", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .header("x-synapseone-user", "mallory")
        .header("x-synapseone-org", "spoofed")
        .header("x-synapseone-internal", "forged")
        .header("x-synapsedx-org", "legacy-spoof")
        .header("x-synapseone-tenant", "client-tenant")
        .header("x-synapseone-anon", "1")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let response_request_id = response
        .headers()
        .get("x-request-id")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert_eq!(
        upstream.header("x-synapseone-user").as_deref(),
        Some("tenant-user-1")
    );
    assert_eq!(
        upstream.header("x-synapseone-org").as_deref(),
        Some("org-1")
    );
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("user")
    );
    assert_eq!(upstream.header("x-synapseone-scopes").as_deref(), Some("*"));
    assert_eq!(
        upstream.header("x-synapseone-internal").as_deref(),
        Some(TEST_INTERNAL)
    );
    assert_eq!(
        upstream.header("x-synapsedx-user").as_deref(),
        Some("tenant-user-1")
    );
    assert_eq!(
        upstream.header("x-synapsedx-internal").as_deref(),
        Some(TEST_INTERNAL)
    );
    assert_eq!(
        upstream.header("x-synapseone-tenant").as_deref(),
        Some("client-tenant")
    );
    assert!(upstream.header("x-synapseone-anon").is_none());
    assert_eq!(
        upstream.header("x-request-id").as_deref(),
        Some(response_request_id.as_str())
    );
    assert_eq!(mock.verify_hits(), 1, "session result is cached");

    let _ = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        mock.verify_hits(),
        1,
        "second request uses the session cache"
    );

    // Service accounts are machine credentials but still introspected so a
    // revoked service account or suspended organization cannot keep using an
    // unexpired token.
    let service_account = sign(json!({
        "sub": "sa1", "kind": "service-account", "org": "org-1",
        "scopes": ["*"], "iss": TEST_ISSUER, "exp": now_ts() + 300
    }));
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {service_account}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(mock.verify_hits(), 2, "service account is introspected");

    // Revoked sessions fail closed.
    mock.set_verify(VerifyMode::Revoked);
    let revoked = user_token("tenant-user-2", "org-1");
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {revoked}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "token_revoked");
    assert!(body["message"].as_str().unwrap().contains("revoked"));

    // Mandatory password rotation is preserved as a distinct 403.
    mock.set_verify(VerifyMode::PasswordChangeRequired);
    let pending = user_token("tenant-user-pending", "org-1");
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {pending}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "password_change_required");
    assert!(body["message"].as_str().unwrap().contains("Change your password"));

    // IAM outage fails closed on protected routes.
    mock.set_verify(VerifyMode::Down);
    let down = user_token("tenant-user-3", "org-1");
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {down}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "iam_unavailable"
    );

    // A step-up token is never an access token, even on a public route.
    let step_up = sign(step_up_claims());
    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .header("authorization", format!("Bearer {step_up}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "invalid_token");
    assert!(body["message"].as_str().unwrap().contains("step-up"));
}

#[tokio::test]
async fn public_routes_optional_auth_and_anon_marker() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let routes = vec![route("/v1/auth", upstream.base(), AuthMode::None)];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(upstream.header("x-synapseone-anon").as_deref(), Some("1"));
    assert_eq!(upstream.header("x-synapsedx-anon").as_deref(), Some("1"));
    assert_eq!(
        upstream.header("x-synapseone-internal").as_deref(),
        Some(TEST_INTERNAL)
    );

    let token = user_token("u1", "o1");
    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(upstream.header("x-synapseone-user").as_deref(), Some("u1"));
    assert!(upstream.header("x-synapseone-anon").is_none());

    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .header("authorization", "Bearer garbage")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(upstream.header("x-synapseone-anon").as_deref(), Some("1"));

    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .header("x-api-key", "good-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert!(upstream.header("x-synapseone-anon").is_none());
}

#[tokio::test]
async fn api_key_verification_and_fail_closed() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let routes = vec![
        with_service(
            route("/v1/faststore", upstream.base(), AuthMode::Either),
            "faststore",
        ),
        with_service(
            route("/v1/apikey", upstream.base(), AuthMode::ApiKey),
            "faststore",
        ),
    ];
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["faststore:*"],
        owner: None,
    });
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/v1/faststore/keys/a", gateway.base))
        .header("x-api-key", "good-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert_eq!(upstream.header("x-synapseone-org").as_deref(), Some("o1"));
    assert_eq!(
        upstream.header("x-synapseone-account").as_deref(),
        Some("a1")
    );
    assert_eq!(
        upstream.header("x-synapseone-scopes").as_deref(),
        Some("faststore:*")
    );
    assert_eq!(
        upstream.header("x-synapseone-key-id").as_deref(),
        Some("key-1")
    );
    assert!(upstream.header("x-synapseone-user").is_none());
    assert_eq!(mock.key_internal().as_deref(), Some(TEST_INTERNAL));
    assert_eq!(mock.key_body().unwrap()["apiKey"], "good-key");
    assert!(mock.key_hits() >= 1);

    // API-key-only routes accept the runner's Bearer <api-key> spelling, but
    // still verify it as a machine key and stamp its immutable key id.
    let response = client
        .get(format!("{}/v1/apikey", gateway.base))
        .header("authorization", "Bearer good-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        upstream.header("x-synapseone-key-id").as_deref(),
        Some("key-1")
    );

    // A user-bound key (verified IAM `user_id`) must reach the upstream as the
    // real user with `kind=apikey` preserved, on both header spellings, and any
    // forged identity headers must be replaced.
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["faststore:*"],
        owner: Some("user-42"),
    });
    let response = client
        .get(format!("{}/v1/faststore/keys/b", gateway.base))
        .header("x-api-key", "user-bound-key")
        .header("x-synapseone-user", "mallory")
        .header("x-synapseone-kind", "user")
        .header("x-synapseone-org", "victim-org")
        .header("x-synapsedx-user", "mallory-legacy")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("apikey"),
        "a user-bound key must not become an end-user JWT"
    );
    assert_eq!(
        upstream.header("x-synapseone-user").as_deref(),
        Some("user-42")
    );
    assert_eq!(
        upstream.header("x-synapsedx-user").as_deref(),
        Some("user-42")
    );
    assert_eq!(upstream.header("x-synapseone-org").as_deref(), Some("o1"));
    assert_eq!(
        upstream.header("x-synapseone-account").as_deref(),
        Some("a1")
    );

    // Account-level key: machine semantics, forged user headers are dropped.
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["faststore:*"],
        owner: None,
    });
    let response = client
        .get(format!("{}/v1/faststore/keys/c", gateway.base))
        .header("x-api-key", "account-key")
        .header("x-synapseone-user", "mallory")
        .header("x-synapsedx-user", "mallory-legacy")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert!(upstream.header("x-synapseone-user").is_none());
    assert!(upstream.header("x-synapsedx-user").is_none());

    // MCP/CLI clients may use Bearer <api-key> on `either` routes.
    let response = client
        .get(format!("{}/v1/faststore/keys/a", gateway.base))
        .header("authorization", "Bearer good-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);

    mock.set_key(KeyMode::Invalid);
    let response = client
        .get(format!("{}/v1/faststore/keys/a", gateway.base))
        .header("x-api-key", "bad-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "invalid_api_key"
    );

    // IAM HTTP errors are treated as invalid keys (same as TS); network
    // failures are 503 iam_unavailable.
    mock.set_key(KeyMode::Error);
    let response = client
        .get(format!("{}/v1/faststore/keys/a", gateway.base))
        .header("x-api-key", "bad-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);

    let response = client
        .get(format!("{}/v1/apikey", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "missing_api_key");
    assert_eq!(body["message"], "X-API-Key required");

    // Even a valid user JWT is not a runner machine credential.
    let response = client
        .get(format!("{}/v1/apikey", gateway.base))
        .header(
            "authorization",
            format!("Bearer {}", user_token("u1", "o1")),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "invalid_api_key"
    );

    let dead_config = test_config("http://127.0.0.1:1");
    let dead_gateway = spawn_gateway(
        dead_config,
        vec![with_service(
            route("/v1/faststore", upstream.base(), AuthMode::Either),
            "faststore",
        )],
    )
    .await;
    let response = client
        .get(format!("{}/v1/faststore/keys/a", dead_gateway.base))
        .header("x-api-key", "key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "iam_unavailable"
    );
}

#[tokio::test]
async fn api_key_verification_can_be_disabled_in_dev_only() {
    let upstream = Upstream::spawn().await;
    let mut config = test_config("http://127.0.0.1:1");
    config.verify_api_key = false;
    let routes = vec![route("/v1/unverified", upstream.base(), AuthMode::ApiKey)];
    let gateway = spawn_gateway(config, routes).await;
    let response = http()
        .get(format!("{}/v1/unverified/x", gateway.base))
        .header("x-api-key", "unverified")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("apikey")
    );
    assert!(upstream.header("x-synapseone-account").is_none());
}

#[tokio::test]
async fn verify_api_key_upstream_direct() {
    let (iam, mock) = MockIam::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    let info = verify_api_key_upstream(&http(), &iam.base, "k", "s3cret")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(info.id.as_deref(), Some("key-1"));
    assert_eq!(info.account_id.as_deref(), Some("a1"));
    assert_eq!(info.org_id.as_deref(), Some("o1"));
    assert_eq!(info.user_id, None);
    assert_eq!(info.scopes, vec!["*"]);
    assert_eq!(mock.key_internal().as_deref(), Some("s3cret"));

    mock.set_key(KeyMode::Invalid);
    assert!(verify_api_key_upstream(&http(), &iam.base, "bad", "")
        .await
        .unwrap()
        .is_none());
    let error = verify_api_key_upstream(&http(), "http://127.0.0.1:1", "k", "")
        .await
        .unwrap_err();
    assert!(error.contains("iam_unreachable"));
}

#[tokio::test]
async fn session_revocation_cache_and_fail_closed() {
    let (iam, mock) = MockIam::spawn().await;
    let config = test_config(&iam.base);
    let service = AuthService::new(&config, http());
    let claims = json!({ "kind": "user", "sub": "u1" });
    assert!(service
        .validate_jwt_session("tok-active", &claims)
        .await
        .is_none());
    assert!(service
        .validate_jwt_session("tok-active", &claims)
        .await
        .is_none());
    assert_eq!(mock.verify_hits(), 1);

    mock.set_verify(VerifyMode::Revoked);
    let rejected = service
        .validate_jwt_session("tok-revoked", &claims)
        .await
        .unwrap();
    assert_eq!(rejected.status, 401);
    assert_eq!(rejected.error, "token_revoked");
    let revoked_hits = mock.verify_hits();
    assert!(service
        .validate_jwt_session("tok-revoked", &claims)
        .await
        .is_some());
    assert_eq!(
        mock.verify_hits(),
        revoked_hits,
        "negative result is cached"
    );

    mock.set_verify(VerifyMode::Down);
    let rejected = service
        .validate_jwt_session("tok-down", &claims)
        .await
        .unwrap();
    assert_eq!(rejected.status, 503);
    assert_eq!(rejected.error, "iam_unavailable");
    let down_hits = mock.verify_hits();
    assert!(service
        .validate_jwt_session("tok-down", &claims)
        .await
        .is_some());
    assert_eq!(
        mock.verify_hits(),
        down_hits,
        "IAM outage is cached briefly"
    );

    mock.set_verify(VerifyMode::Ok);
    let hits = mock.verify_hits();
    assert!(service
        .validate_jwt_session(
            "tok-sa",
            &json!({ "kind": "service-account", "sub": "sa1" })
        )
        .await
        .is_none());
    assert_eq!(mock.verify_hits(), hits + 1);

    // A suspended organization (or revoked service account) is a 403, not an
    // IAM outage, and must never be cached as a valid session.
    mock.set_verify(VerifyMode::Suspended);
    let rejected = service
        .validate_jwt_session(
            "tok-sa-suspended",
            &json!({ "kind": "service-account", "sub": "sa1" }),
        )
        .await
        .unwrap();
    assert_eq!(rejected.status, 403);
    assert_eq!(rejected.error, "org_suspended");
    let suspended_hits = mock.verify_hits();
    let rejected = service
        .validate_jwt_session(
            "tok-sa-suspended",
            &json!({ "kind": "service-account", "sub": "sa1" }),
        )
        .await
        .unwrap();
    assert_eq!(rejected.error, "org_suspended");
    assert_eq!(mock.verify_hits(), suspended_hits, "403 result is cached");
    let rejected = service
        .validate_jwt_session("tok-nosub", &json!({ "kind": "user" }))
        .await
        .unwrap();
    assert_eq!(rejected.error, "invalid_token");
    service.clear_session_cache();
}

#[tokio::test]
async fn scope_denied_for_read_only_api_key() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["faststore:get"],
        owner: None,
    });
    let routes = vec![with_service(
        route("/v1/faststore", upstream.base(), AuthMode::Either),
        "faststore",
    )];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();
    let response = client
        .get(format!("{}/v1/faststore/keys/a", gateway.base))
        .header("x-api-key", "k")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let response = client
        .put(format!("{}/v1/faststore/keys/a", gateway.base))
        .header("x-api-key", "k")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "scope_denied");
    assert!(body["message"]
        .as_str()
        .unwrap()
        .contains("PUT /v1/faststore/keys/a"));
    assert_eq!(upstream.hits(), 1);
}

#[tokio::test]
async fn inference_quota_per_tenant() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o1",
        "inference",
        quota_override(
            "o1",
            "inference",
            json!({
                "requestsPerMin": 2, "requestsPer5h": 600, "requestsPerDay": 2880,
                "tokensPerDay": null, "executionsPerHour": null, "concurrentExecutions": null,
                "unlimited": false,
            }),
        ),
    );
    let mut config = test_config(&iam.base);
    config.quota_defaults.inference.rpm = 2;
    let routes = vec![with_actions(
        with_service(
            route("/v1/inference", upstream.base(), AuthMode::Either),
            "inference",
        ),
        vec![("/v1/inference/*", Some("POST"), "inference:Invoke")],
    )];
    let gateway = spawn_gateway(config, routes).await;
    let client = http();
    let hit = || {
        client
            .post(format!("{}/v1/inference/chat/completions", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
    };
    assert_eq!(hit().await.unwrap().status(), 200);
    assert_eq!(hit().await.unwrap().status(), 200);
    let limited = hit().await.unwrap();
    assert_eq!(limited.status(), 429);
    assert!(
        limited
            .headers()
            .get("retry-after")
            .unwrap()
            .to_str()
            .unwrap()
            .parse::<u64>()
            .unwrap()
            >= 1
    );
    let body: Value = limited.json().await.unwrap();
    assert_eq!(body["error"], "quota_exceeded");
    assert!(body["retryAfter"].as_u64().unwrap() >= 1);
}

#[tokio::test]
async fn unlimited_inference_quota_bypasses_shared_and_local_limits() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o1",
        "inference",
        quota_override(
            "o1",
            "inference",
            json!({
                "requestsPerMin": 1, "requestsPer5h": 1, "requestsPerDay": 1,
                "tokensPerDay": 1, "executionsPerHour": null, "concurrentExecutions": null,
                "unlimited": true,
            }),
        ),
    );
    mock.set_meter(json!({
        "orgId": "o1",
        "tokensToday": { "ai": 0, "inference": 1_000_000 },
        "workflowExecutionsLastHour": 0,
    }));
    let mut config = test_config(&iam.base);
    config.quota_defaults.inference.rpm = 1;
    let routes = vec![with_actions(
        with_service(
            route("/v1/inference", upstream.base(), AuthMode::Either),
            "inference",
        ),
        vec![("/v1/inference/*", Some("POST"), "inference:Invoke")],
    )];
    let gateway = spawn_gateway(config, routes).await;
    let client = http();
    for _ in 0..3 {
        let response = client
            .post(format!("{}/v1/inference/chat/completions", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
    }
    assert_eq!(upstream.hits(), 3);
    assert_eq!(mock.check_hits(), 0, "unlimited quota must not consume shared request windows");
}

#[tokio::test]
async fn unlimited_workflow_quota_bypasses_execution_admission() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o1",
        "workflow",
        quota_override(
            "o1",
            "workflow",
            json!({
                "requestsPerMin": 1, "requestsPer5h": 1, "requestsPerDay": 1,
                "tokensPerDay": null, "executionsPerHour": 1, "concurrentExecutions": 1,
                "unlimited": true,
            }),
        ),
    );
    let routes = vec![with_actions(
        with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        ),
        vec![("/v1/workflows/*", Some("POST"), "workflow:Execute")],
    )];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();
    for _ in 0..3 {
        let response = client
            .post(format!("{}/v1/workflows/w1/execute", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
    }
    assert_eq!(upstream.hits(), 3);
    assert_eq!(mock.execution_hits(), 0, "unlimited workflow quota must bypass execution admission");
    assert_eq!(mock.check_hits(), 0, "unlimited workflow quota must bypass request admission");
}

#[tokio::test]
async fn unavailable_quota_lookup_is_singleflight_and_negatively_cached() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1", org: "o1", scopes: vec!["*"], owner: None,
    });
    mock.set_quota_unavailable(true);
    let routes = vec![with_service(
        route("/v1/base", upstream.base(), AuthMode::Either),
        "base",
    )];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let hit = || {
        http().get(format!("{}/v1/base/collections", gateway.base))
            .header("x-api-key", "k")
            .send()
    };
    let (a, b, c, d, e) = tokio::join!(hit(), hit(), hit(), hit(), hit());
    for response in [a, b, c, d, e] {
        assert_eq!(response.unwrap().status(), 200);
    }
    assert_eq!(mock.quota_hits(), 1, "concurrent outage lookups share one IAM request");
    assert_eq!(upstream.hits(), 5);
}

#[test]
fn quota_service_routing_matches_typescript_reference() {
    assert_eq!(
        quota_service_for_route("/v1/ai/agent"),
        Some(QuotaService::Ai)
    );
    assert_eq!(
        quota_service_for_route("/v1/inference/chat/completions"),
        Some(QuotaService::Inference)
    );
    assert_eq!(
        quota_service_for_route("/v1/workflows/w1/test-run"),
        Some(QuotaService::Workflow)
    );
    assert_eq!(
        quota_service_for_route("/mcp"),
        Some(QuotaService::Workflow)
    );
    assert!(!consumes_workflow_execution("POST", "/mcp"));
    assert_eq!(
        quota_service_for_route("/v1/base/collections"),
        Some(QuotaService::Base)
    );
    assert_eq!(
        quota_service_for_route("/v1/search"),
        Some(QuotaService::Base)
    );
    assert_eq!(quota_service_for_route("/v1/ocs/signed"), None);
    assert_eq!(
        quota_service_for_route("/v1/storage"),
        Some(QuotaService::Ocs)
    );
    assert_eq!(
        quota_service_for_route("/v1/faststore/keys"),
        Some(QuotaService::Faststore)
    );
    assert!(consumes_workflow_execution(
        "POST",
        "/v1/workflows/w1/execute"
    ));
    assert!(consumes_workflow_execution(
        "POST",
        "/v1/workflows/w1/test-run"
    ));
    assert!(consumes_workflow_execution(
        "POST",
        "/v1/workflows/test-run"
    ));
    assert!(consumes_workflow_execution("POST", "/v1/inference-jobs"));
    assert!(!consumes_workflow_execution(
        "POST",
        "/v1/inference-jobs/j1/complete"
    ));
    assert!(!consumes_workflow_execution(
        "GET",
        "/v1/workflows/w1/execute"
    ));
}

// ---------- shared IAM/Valkey quota admission ----------

fn quota_override(org: &str, service: &str, body: Value) -> Value {
    let mut full = body;
    full["service"] = Value::from(service);
    full["orgId"] = Value::from(org);
    full["overridden"] = Value::from(true);
    full
}

#[tokio::test]
async fn ai_quota_override_uses_shared_minute_admission() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o1",
        "ai",
        quota_override(
            "o1",
            "ai",
            json!({
                "requestsPerMin": 2,
                "requestsPer5h": 600,
                "requestsPerDay": 2880,
                "tokensPerDay": null,
                "executionsPerHour": null,
                "concurrentExecutions": null,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/ai", upstream.base(), AuthMode::Either),
            "ai",
        )],
    )
    .await;
    let hit = || {
        http()
            .post(format!("{}/v1/ai/agent", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
    };
    assert_eq!(hit().await.unwrap().status(), 200);
    assert_eq!(hit().await.unwrap().status(), 200);
    let limited = hit().await.unwrap();
    assert_eq!(limited.status(), 429);
    assert_eq!(limited.headers().get("retry-after").unwrap(), "60");
    let body: Value = limited.json().await.unwrap();
    assert_eq!(body["window"], "minute");
    assert_eq!(body["limit"], 2);
    assert_eq!(upstream.hits(), 2);
    let check = mock.check_body().unwrap();
    assert_eq!(check["subject"], "org:o1");
    assert_eq!(check["limits"]["fiveHour"], 600);
    assert_eq!(check["limits"]["day"], 2880);
    assert_eq!(mock.check_internal().as_deref(), Some(TEST_INTERNAL));
}

#[tokio::test]
async fn data_service_routes_use_independent_shared_request_quotas() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    for service in ["base", "ocs", "faststore"] {
        mock.set_quota_override(
            "o1",
            service,
            quota_override(
                "o1",
                service,
                json!({
                    "requestsPerMin": if service == "base" { 2 } else { 1 },
                    "requestsPer5h": 600,
                    "requestsPerDay": 2_880,
                    "tokensPerDay": null,
                    "executionsPerHour": null,
                    "concurrentExecutions": null,
                    "storageQuotaBytes": if service == "ocs" { json!(MAX_STORAGE_QUOTA_BYTES) } else { Value::Null },
                    "unlimited": false,
                }),
            ),
        );
    }
    let routes = vec![
        with_service(route("/v1/base", upstream.base(), AuthMode::Either), "base"),
        with_service(
            route("/v1/search", upstream.base(), AuthMode::Either),
            "base",
        ),
        with_service(route("/v1/ocs", upstream.base(), AuthMode::Either), "ocs"),
        with_service(
            route("/v1/ocs/signed", upstream.base(), AuthMode::Either),
            "ocs",
        ),
        with_service(
            route("/v1/storage", upstream.base(), AuthMode::Either),
            "ocs",
        ),
        with_service(
            route("/v1/faststore", upstream.base(), AuthMode::Either),
            "faststore",
        ),
    ];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let hit = |path: &str| {
        http()
            .get(format!("{}{path}", gateway.base))
            .header("x-api-key", "k")
            .send()
    };
    assert_eq!(hit("/v1/base/collections").await.unwrap().status(), 200);
    assert_eq!(hit("/v1/search").await.unwrap().status(), 200);
    let base_limited = hit("/v1/base/collections").await.unwrap();
    assert_eq!(base_limited.status(), 429);
    let base_body: Value = base_limited.json().await.unwrap();
    assert_eq!(base_body["service"], "base");

    assert_eq!(hit("/v1/ocs/buckets").await.unwrap().status(), 200);
    for path in ["/v1/ocs/buckets", "/v1/storage/objects"] {
        let limited = hit(path).await.unwrap();
        assert_eq!(limited.status(), 429, "shared OCS quota: {path}");
        let body: Value = limited.json().await.unwrap();
        assert_eq!(body["service"], "ocs");
    }
    assert_eq!(hit("/v1/ocs/signed").await.unwrap().status(), 200, "signed URLs use OCS byte quota, not unrelated gateway principal quota");
    assert_eq!(hit("/v1/faststore/keys").await.unwrap().status(), 200);
    let faststore_limited = hit("/v1/faststore/keys").await.unwrap();
    assert_eq!(faststore_limited.status(), 429);
    let faststore_body: Value = faststore_limited.json().await.unwrap();
    assert_eq!(faststore_body["service"], "faststore");
    assert_eq!(upstream.hits(), 5);
    assert_eq!(mock.check_hits(), 8);
    assert_eq!(
        mock.quota_hits(),
        3,
        "one cached effective quota per service"
    );
}

#[tokio::test]
async fn unlimited_ocs_quota_with_storage_override_bypasses_request_admission() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o1",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o1",
        "ocs",
        quota_override(
            "o1",
            "ocs",
            json!({
                "requestsPerMin": 1,
                "requestsPer5h": 1,
                "requestsPerDay": 1,
                "tokensPerDay": null,
                "executionsPerHour": null,
                "concurrentExecutions": null,
                "storageQuotaBytes": MAX_STORAGE_QUOTA_BYTES,
                "unlimited": true,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/ocs", upstream.base(), AuthMode::Either),
            "ocs",
        )],
    )
    .await;
    for _ in 0..3 {
        let response = http()
            .get(format!("{}/v1/ocs/buckets", gateway.base))
            .header("x-api-key", "k")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
    }
    assert_eq!(upstream.hits(), 3);
    assert_eq!(
        mock.check_hits(),
        0,
        "unlimited OCS quota must not consume request windows"
    );
}

#[tokio::test]
async fn five_hour_and_day_denials_return_binding_window_and_retry_after() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o5",
        scopes: vec!["*"],
        owner: None,
    });
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/inference", upstream.base(), AuthMode::Either),
            "inference",
        )],
    )
    .await;
    for (window, retry) in [("fiveHour", 1234), ("day", 4321)] {
        mock.set_check_result(Some(json!({
            "allowed": false, "window": window, "count": 100, "limit": 100,
            "retryAfterSeconds": retry, "resetAt": "2026-11-27T00:00:00.000Z",
        })));
        let response = http()
            .post(format!("{}/v1/inference/chat/completions", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 429);
        assert_eq!(
            response
                .headers()
                .get("retry-after")
                .unwrap()
                .to_str()
                .unwrap(),
            retry.to_string()
        );
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["window"], window);
        assert_eq!(body["retryAfterSeconds"], retry);
        assert_eq!(body["resetAt"], "2026-11-27T00:00:00.000Z");
    }
    assert_eq!(upstream.hits(), 0);
}

#[tokio::test]
async fn iam_and_valkey_outages_fall_back_to_local_minute_limiter() {
    for valkey_outage in [false, true] {
        let (iam, mock) = MockIam::spawn().await;
        let upstream = Upstream::spawn().await;
        mock.set_key(KeyMode::Valid {
            account: "a1",
            org: "o6",
            scopes: vec!["*"],
            owner: None,
        });
        if valkey_outage {
            mock.set_quota_override("o6", "ai", quota_override("o6", "ai", json!({
                "requestsPerMin": 2, "requestsPer5h": 600, "requestsPerDay": 2880,
                "tokensPerDay": null, "executionsPerHour": null, "concurrentExecutions": null,
                "unlimited": false,
            })));
            mock.set_check_unavailable(true);
        } else {
            mock.set_quota_unavailable(true);
        }
        let mut config = test_config(&iam.base);
        config.quota_defaults.ai.rpm = 2;
        let gateway = spawn_gateway(
            config,
            vec![with_service(
                route("/v1/ai", upstream.base(), AuthMode::Either),
                "ai",
            )],
        )
        .await;
        let hit = || {
            http()
                .post(format!("{}/v1/ai/agent", gateway.base))
                .header("x-api-key", "k")
                .json(&json!({}))
                .send()
        };
        assert_eq!(hit().await.unwrap().status(), 200);
        assert_eq!(hit().await.unwrap().status(), 200);
        let limited = hit().await.unwrap();
        assert_eq!(limited.status(), 429);
        let body: Value = limited.json().await.unwrap();
        assert_eq!(body["window"], "minute");
        assert_eq!(body["limit"], 2);
        assert_eq!(upstream.hits(), 2);
    }
}

#[tokio::test]
async fn policy_denied_and_authz_unavailable_requests_do_not_consume_quota() {
    for unavailable in [false, true] {
        let (iam, mock) = MockIam::spawn().await;
        let upstream = Upstream::spawn().await;
        mock.set_key(KeyMode::Valid {
            account: "a1",
            org: "o-authz",
            scopes: vec!["*"],
            owner: None,
        });
        mock.set_authz(if unavailable {
            AuthzMock::Error
        } else {
            AuthzMock::Deny("policy-deny")
        });
        let mut config = test_config(&iam.base);
        config.authz_mode = AuthzMode::Enforce;
        let gateway = spawn_gateway(
            config,
            vec![with_service(
                route("/v1/ai", upstream.base(), AuthMode::Either),
                "ai",
            )],
        )
        .await;
        let response = http()
            .post(format!("{}/v1/ai/agent", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.status(),
            if unavailable {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::FORBIDDEN
            }
        );
        assert_eq!(
            mock.quota_hits(),
            0,
            "effective lookup must wait for authorization"
        );
        assert_eq!(
            mock.check_hits(),
            0,
            "denied request must not increment shared counters"
        );
        assert_eq!(upstream.hits(), 0);
    }
}

#[tokio::test]
async fn service_account_jwt_resolves_owning_org_for_quota_attribution() {
    let (iam, mock) = MockIam::spawn().await;
    mock.set_verify_org("o-sa");
    let upstream = Upstream::spawn().await;
    mock.set_quota_override(
        "o-sa",
        "ai",
        quota_override(
            "o-sa",
            "ai",
            json!({
                "requestsPerMin": 1, "requestsPer5h": 300, "requestsPerDay": 1440,
                "tokensPerDay": null, "executionsPerHour": null, "concurrentExecutions": null,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/ai", upstream.base(), AuthMode::Either),
            "ai",
        )],
    )
    .await;
    let token = sign(json!({
        "sub": "sa1", "kind": "service-account", "account": "a1", "scopes": ["*"],
        "iss": TEST_ISSUER, "exp": now_ts() + 300,
    }));
    let hit = || {
        http()
            .post(format!("{}/v1/ai/agent", gateway.base))
            .bearer_auth(&token)
            .json(&json!({}))
            .send()
    };
    assert_eq!(hit().await.unwrap().status(), 200);
    assert_eq!(hit().await.unwrap().status(), 429);
    assert!(mock.quota_hits() >= 1);
    assert_eq!(mock.check_body().unwrap()["subject"], "org:o-sa");
    assert_eq!(
        upstream.header("x-synapseone-account").as_deref(),
        Some("a1")
    );
    assert_eq!(
        upstream.header("x-synapseone-org"),
        None,
        "attribution must not widen service-account authorization"
    );
    assert_eq!(
        upstream.header("x-synapseone-quota-org").as_deref(),
        Some("o-sa")
    );
}

#[tokio::test]
async fn service_account_quota_attribution_works_with_zero_session_cache_ttl() {
    let (iam, mock) = MockIam::spawn().await;
    mock.set_verify_org("o-sa");
    let upstream = Upstream::spawn().await;
    mock.set_quota_override(
        "o-sa",
        "ai",
        quota_override(
            "o-sa",
            "ai",
            json!({
                "requestsPerMin": 1, "requestsPer5h": 300, "requestsPerDay": 1440,
                "tokensPerDay": null, "executionsPerHour": null, "concurrentExecutions": null,
            }),
        ),
    );
    let mut config = test_config(&iam.base);
    config.session_cache_ttl = Duration::ZERO;
    let gateway = spawn_gateway(
        config,
        vec![with_service(
            route("/v1/ai", upstream.base(), AuthMode::Either),
            "ai",
        )],
    )
    .await;
    let token = sign(json!({
        "sub": "sa1", "kind": "service-account", "account": "a1", "scopes": ["*"],
        "iss": TEST_ISSUER, "exp": now_ts() + 300,
    }));
    let hit = || {
        http()
            .post(format!("{}/v1/ai/agent", gateway.base))
            .bearer_auth(&token)
            .json(&json!({}))
            .send()
    };
    assert_eq!(hit().await.unwrap().status(), 200);
    assert_eq!(hit().await.unwrap().status(), 429);
    assert_eq!(mock.check_body().unwrap()["subject"], "org:o-sa");
    assert_eq!(upstream.header("x-synapseone-org"), None);
    assert_eq!(
        upstream.header("x-synapseone-quota-org").as_deref(),
        Some("o-sa")
    );
}

#[tokio::test]
async fn mcp_batch_is_request_metered_without_buffering() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o-mcp",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o-mcp",
        "workflow",
        quota_override(
            "o-mcp",
            "workflow",
            json!({
                "requestsPerMin": 1, "requestsPer5h": 300, "requestsPerDay": 1440,
                "tokensPerDay": null, "executionsPerHour": null, "concurrentExecutions": null,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/mcp", upstream.base(), AuthMode::Either),
            "workflow",
        )],
    )
    .await;
    let batch = json!([
        { "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "one" } },
        { "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": "two" } },
    ]);
    let send = || {
        http()
            .post(format!("{}/mcp", gateway.base))
            .header("x-api-key", "k")
            .json(&batch)
            .send()
    };
    assert_eq!(send().await.unwrap().status(), 200);
    assert_eq!(
        upstream.body(),
        serde_json::to_vec(&batch).unwrap(),
        "gateway must forward the batch body unchanged"
    );
    let limited = send().await.unwrap();
    assert_eq!(limited.status(), 429);
    let body: Value = limited.json().await.unwrap();
    assert_eq!(body["window"], "minute");
    assert_eq!(upstream.hits(), 1);
}

async fn admit_mcp_execution(iam: &TestServer, subject: &str, hour: u64, concurrent: u64) -> Value {
    http()
        .post(format!("{}/internal/workflow/execution/check", iam.base))
        .json(&json!({ "subject": subject, "limits": { "hour": hour, "concurrent": concurrent } }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn release_mcp_execution(iam: &TestServer, subject: &str, token: &str) -> Value {
    http()
        .post(format!("{}/internal/workflow/execution/release", iam.base))
        .json(&json!({ "subject": subject, "token": token }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

#[tokio::test]
async fn workflow_execution_lease_releases_after_proxy_response() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    upstream.set_delay(400);
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o7",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o7",
        "workflow",
        quota_override(
            "o7",
            "workflow",
            json!({
                "requestsPerMin": 100, "requestsPer5h": 30000, "requestsPerDay": 144000,
                "tokensPerDay": null, "executionsPerHour": null, "concurrentExecutions": 1,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        )],
    )
    .await;
    let execute = || {
        http()
            .post(format!("{}/v1/workflows/w1/execute", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
    };
    let (first, second) = tokio::join!(execute(), execute());
    let mut statuses = [first.unwrap().status(), second.unwrap().status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::TOO_MANY_REQUESTS]);
    assert_eq!(
        mock.check_hits(),
        1,
        "concurrency denial must not consume request quota"
    );
    assert_eq!(mock.execution_body().unwrap()["subject"], "org:o7");
    assert_eq!(mock.execution_body().unwrap()["limits"]["concurrent"], 1);
    assert_eq!(execute().await.unwrap().status(), 200);
    assert_eq!(mock.check_hits(), 2);
    assert_eq!(mock.execution_release_hits(), 2);
}

#[tokio::test]
async fn mcp_and_normal_executions_share_the_hour_budget() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o-mixed",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o-mixed",
        "workflow",
        quota_override(
            "o-mixed",
            "workflow",
            json!({
                "requestsPerMin": 100, "requestsPer5h": 30000, "requestsPerDay": 144000,
                "tokensPerDay": null, "executionsPerHour": 2, "concurrentExecutions": 10,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        )],
    )
    .await;

    // This is the same IAM admission workflow-service makes for an MCP tools/call.
    let mcp = admit_mcp_execution(&iam, "org:o-mixed", 2, 10).await;
    assert_eq!(mcp["allowed"], true);
    assert_eq!(mcp["count"], 1);
    let execute = || {
        http()
            .post(format!("{}/v1/workflows/w1/execute", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
    };
    assert_eq!(
        execute().await.unwrap().status(),
        200,
        "one MCP plus one normal execution reaches the shared cap"
    );
    let denied = execute().await.unwrap();
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    let body: Value = denied.json().await.unwrap();
    assert_eq!(body["window"], "hour");
    assert_eq!(body["limit"], 2);
    assert_eq!(upstream.hits(), 1);
    assert_eq!(
        mock.check_hits(),
        1,
        "the denied third execution must not consume request quota"
    );
    assert_eq!(mock.execution_hits(), 3);
}

#[tokio::test]
async fn mcp_and_normal_executions_share_the_concurrency_budget() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o-mixed",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_override(
        "o-mixed",
        "workflow",
        quota_override(
            "o-mixed",
            "workflow",
            json!({
                "requestsPerMin": 100, "requestsPer5h": 30000, "requestsPerDay": 144000,
                "tokensPerDay": null, "executionsPerHour": 100, "concurrentExecutions": 1,
            }),
        ),
    );
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        )],
    )
    .await;

    let mcp = admit_mcp_execution(&iam, "org:o-mixed", 100, 1).await;
    assert_eq!(mcp["allowed"], true);
    let execute = || {
        http()
            .post(format!("{}/v1/workflows/w1/execute", gateway.base))
            .header("x-api-key", "k")
            .json(&json!({}))
            .send()
    };
    let denied = execute().await.unwrap();
    assert_eq!(denied.status(), StatusCode::TOO_MANY_REQUESTS);
    let body: Value = denied.json().await.unwrap();
    assert_eq!(body["window"], "concurrent");
    assert_eq!(upstream.hits(), 0);
    assert_eq!(
        mock.check_hits(),
        0,
        "mixed-path concurrency denial must not consume request quota"
    );

    let released = release_mcp_execution(&iam, "org:o-mixed", mcp["token"].as_str().unwrap()).await;
    assert_eq!(released["released"], true);
    assert_eq!(execute().await.unwrap().status(), 200);
    assert_eq!(upstream.hits(), 1);
    assert_eq!(mock.execution_release_hits(), 2);
}

#[tokio::test]
async fn normal_execution_fails_closed_when_shared_execution_quota_is_unavailable() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o7",
        scopes: vec!["*"],
        owner: None,
    });
    mock.state
        .execution_unavailable
        .store(true, Ordering::SeqCst);
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        )],
    )
    .await;
    let response = http()
        .post(format!("{}/v1/workflows/w1/execute", gateway.base))
        .header("x-api-key", "k")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(upstream.hits(), 0);
    assert_eq!(mock.check_hits(), 0);
}

#[tokio::test]
async fn normal_execution_fails_closed_when_effective_execution_quota_is_unavailable() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    mock.set_key(KeyMode::Valid {
        account: "a1",
        org: "o7",
        scopes: vec!["*"],
        owner: None,
    });
    mock.set_quota_unavailable(true);
    let gateway = spawn_gateway(
        test_config(&iam.base),
        vec![with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        )],
    )
    .await;
    let response = http()
        .post(format!("{}/v1/workflows/w1/execute", gateway.base))
        .header("x-api-key", "k")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(upstream.hits(), 0);
    assert_eq!(
        mock.execution_hits(),
        0,
        "defaults must not bypass an unavailable org override lookup"
    );
    assert_eq!(mock.check_hits(), 0);
}

#[tokio::test]
async fn proxy_timeout_and_upstream_error_shapes() {
    let upstream = Upstream::spawn().await;
    let mut timeout_route = route("/v1/slow", upstream.base(), AuthMode::None);
    timeout_route = with_timeout(timeout_route, 1_000);
    let routes = vec![
        route("/v1/down", "http://127.0.0.1:1", AuthMode::None),
        timeout_route,
    ];
    let gateway = spawn_gateway(test_config("http://127.0.0.1:1"), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/v1/down", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 502);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "bad_gateway");
    assert_eq!(body["message"], "upstream unavailable");

    upstream.set_delay(2_000);
    let response = client
        .get(format!("{}/v1/slow", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 504);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "gateway_timeout");
}

#[tokio::test]
async fn proxy_streams_body_paths_queries_and_strips_hop_headers() {
    let upstream = Upstream::spawn().await;
    let routes = vec![route("/v1/echo", upstream.base(), AuthMode::None)];
    let gateway = spawn_gateway(test_config("http://127.0.0.1:1"), routes).await;
    let client = http();

    let payload = vec![b'a'; 256 * 1024];
    let response = client
        .post(format!("{}/v1/echo/items?q=1&x=2", gateway.base))
        .header("content-type", "application/octet-stream")
        .header("connection", "x-remove-me")
        .header("x-remove-me", "1")
        .header("te", "trailers")
        .header("proxy-authorization", "secret")
        .body(payload.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["bytes"], 256 * 1024);
    assert_eq!(upstream.body(), payload);
    assert_eq!(upstream.path(), "/v1/echo/items?q=1&x=2");
    assert!(upstream.header("x-remove-me").is_none());
    assert!(upstream.header("te").is_none());
    assert!(upstream.header("proxy-authorization").is_none());
    assert!(upstream.header("connection").is_none());
    assert!(upstream.header("x-request-id").is_some());

    upstream.set_status(418);
    let response = client
        .get(format!("{}/v1/echo/teapot", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 418);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["ok"], true);

    // No global JSON parser: malformed JSON is forwarded byte-for-byte.
    upstream.set_status(200);
    let raw = br#"{"broken": "#.to_vec();
    let response = client
        .post(format!("{}/v1/echo/raw", gateway.base))
        .header("content-type", "application/json")
        .body(raw.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(upstream.body(), raw);
}

#[tokio::test]
async fn edge_proxy_rewrites_query_replaces_credentials_and_requires_platform_admin() {
    let (iam, _mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let env_name = "SYNAPSEONE_GATEWAY_TEST_DNS_ADMIN_TOKEN";
    let previous = std::env::var_os(env_name);
    std::env::set_var(env_name, "dns-server-admin-token");
    let edge = with_edge(
        with_service(
            route("/v1/platform/edge/dns", upstream.base(), AuthMode::Jwt),
            "platform",
        ),
        "/v1/platform/edge/dns",
        env_name,
    );
    let gateway = spawn_gateway(test_config(&iam.base), vec![edge]).await;
    let client = http();

    let tenant = user_token("tenant-edge-user", "org-1");
    let response = client
        .get(format!("{}/v1/platform/edge/dns/zones", gateway.base))
        .header("authorization", format!("Bearer {tenant}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "platform_admin_required"
    );
    assert_eq!(
        upstream.hits(),
        0,
        "tenant JWTs must never reach an edge service"
    );

    let response = client
        .get(format!("{}/v1/platform/edge/dns/zones", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        upstream.hits(),
        0,
        "anonymous callers must never reach an edge service"
    );

    let admin = sign(platform_admin_claims("admin-edge-user"));
    let response = client
        .get(format!(
            "{}/v1/platform/edge/dns/zones/example.com?type=TXT&value=a%2Fb&type=MX",
            gateway.base
        ))
        .header("authorization", format!("Bearer {admin}"))
        .header("x-api-key", "caller-api-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(upstream.hits(), 1);
    assert_eq!(
        upstream.path(),
        "/zones/example.com?type=TXT&value=a%2Fb&type=MX"
    );
    assert_eq!(
        upstream.header("authorization").as_deref(),
        Some("Bearer dns-server-admin-token")
    );
    assert!(upstream.header("x-api-key").is_none());
    assert_eq!(
        upstream.header("x-synapseone-kind").as_deref(),
        Some("platform-admin")
    );

    let response = client
        .get(format!("{}/v1/platform/edge/dns?dryRun=1", gateway.base))
        .header("authorization", format!("Bearer {admin}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(upstream.path(), "/?dryRun=1");

    match previous {
        Some(value) => std::env::set_var(env_name, value),
        None => std::env::remove_var(env_name),
    }
}

#[tokio::test]
async fn edge_proxy_fails_closed_when_admin_token_is_missing_or_blank() {
    let (iam, _mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let env_name = "SYNAPSEONE_GATEWAY_TEST_MISSING_EDGE_ADMIN_TOKEN";
    let previous = std::env::var_os(env_name);
    std::env::remove_var(env_name);
    let edge = with_edge(
        with_service(
            route("/v1/platform/edge/tunnel", upstream.base(), AuthMode::Jwt),
            "platform",
        ),
        "/v1/platform/edge/tunnel",
        env_name,
    );
    let gateway = spawn_gateway(test_config(&iam.base), vec![edge]).await;
    let client = http();
    let admin = sign(platform_admin_claims("admin-edge-user"));

    for value in [None, Some("   ")] {
        if let Some(value) = value {
            std::env::set_var(env_name, value);
        }
        let response = client
            .get(format!("{}/v1/platform/edge/tunnel/status", gateway.base))
            .header("authorization", format!("Bearer {admin}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["error"], "edge_not_configured");
        assert_eq!(
            upstream.hits(),
            0,
            "unconfigured edge routes must fail closed"
        );
    }

    match previous {
        Some(value) => std::env::set_var(env_name, value),
        None => std::env::remove_var(env_name),
    }
}

#[tokio::test]
async fn platform_session_and_platform_admin_rules() {
    let (iam, mock) = MockIam::spawn().await;
    let routes = vec![
        with_actions(
            with_service(route("/v1/platform", &iam.base, AuthMode::Jwt), "platform"),
            vec![
                ("/v1/platform/session", Some("POST"), "platform:Read"),
                ("/v1/platform/admins", Some("POST"), "platform:Admin"),
            ],
        ),
        with_service(route("/v1/orgs", &iam.base, AuthMode::Either), "iam"),
    ];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();

    let response = client
        .get(format!("{}/v1/platform/me", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "unauthorized"
    );
    let response = client
        .get(format!("{}/v1/platform/me", gateway.base))
        .header("authorization", "Bearer garbage")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "invalid_token"
    );

    let tenant = user_token("tenant-user-1", "org-1");
    let response = client
        .post(format!("{}/v1/platform/session", gateway.base))
        .header("authorization", format!("Bearer {tenant}"))
        .json(&json!({ "code": "000000" }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.json::<Value>().await.unwrap()["accessToken"],
        "fake-platform-token"
    );
    assert_eq!(mock.session_hits(), 1);

    let response = client
        .get(format!("{}/v1/platform/me", gateway.base))
        .header("authorization", format!("Bearer {tenant}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "platform_admin_required"
    );

    let admin = sign(platform_admin_claims("admin-1"));
    let response = client
        .get(format!("{}/v1/platform/me", gateway.base))
        .header("authorization", format!("Bearer {admin}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<Value>().await.unwrap()["me"], true);

    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {admin}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "platform_token_tenant_forbidden"
    );

    let step_up = sign(step_up_claims());
    let response = client
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {step_up}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 401);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "invalid_token"
    );
}

#[tokio::test]
async fn jwt_accepts_both_rebrand_issuers() {
    let (iam, _mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let routes = vec![with_service(
        route("/v1/orgs", upstream.base(), AuthMode::Either),
        "iam",
    )];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let token = sign(json!({
        "sub": "u1",
        "org": "o1",
        "kind": "user",
        "scopes": ["*"],
        "iss": "synapsedx-iam",
        "exp": now_ts() + 300,
    }));
    let response = http()
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(upstream.header("x-synapseone-user").as_deref(), Some("u1"));
}

#[tokio::test]
async fn auth_edge_limit_exempts_verify_hot_path() {
    let (iam, _mock) = MockIam::spawn().await;
    let routes = vec![route("/v1/auth", &iam.base, AuthMode::None)];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();
    for index in 0..120 {
        let response = client
            .get(format!("{}/v1/auth/login", gateway.base))
            .send()
            .await
            .unwrap();
        assert_ne!(response.status(), 429, "request {index}");
    }
    let response = client
        .get(format!("{}/v1/auth/login", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "rate_limited"
    );
    // Tier-2 calls /v1/auth/verify on every request; it must not share the
    // brute-force bucket.
    let response = client
        .get(format!("{}/v1/auth/verify", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
}

#[tokio::test]
async fn platform_edge_limit_and_exact_path_exemption() {
    let (iam, _mock) = MockIam::spawn().await;
    let routes = vec![with_service(
        route("/v1/platform", &iam.base, AuthMode::Jwt),
        "platform",
    )];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();
    let admin = sign(platform_admin_claims("admin-rate"));
    for index in 0..120 {
        let response = client
            .get(format!("{}/v1/platform/foo", gateway.base))
            .header("authorization", format!("Bearer {admin}"))
            .send()
            .await
            .unwrap();
        assert_ne!(response.status(), 429, "request {index}");
    }
    let response = client
        .get(format!("{}/v1/platform/foo", gateway.base))
        .header("authorization", format!("Bearer {admin}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    // Express mounts the limiter on '/v1/platform/', not the exact path.
    let response = client
        .get(format!("{}/v1/platform", gateway.base))
        .header("authorization", format!("Bearer {admin}"))
        .send()
        .await
        .unwrap();
    assert_ne!(response.status(), 429);
}

#[tokio::test]
async fn platform_admin_action_override_is_enforced() {
    let (iam, _mock) = MockIam::spawn().await;
    let routes = vec![with_actions(
        with_service(route("/v1/platform", &iam.base, AuthMode::Jwt), "platform"),
        vec![
            ("/v1/platform/session", Some("POST"), "platform:Read"),
            ("/v1/platform/admins", Some("POST"), "platform:Admin"),
        ],
    )];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();

    let writer = sign(json!({
        "sub": "admin-writer",
        "kind": "platform-admin",
        "scopes": ["platform:write"],
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    }));
    let response = client
        .post(format!("{}/v1/platform/admins", gateway.base))
        .header("authorization", format!("Bearer {writer}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "scope_denied"
    );

    let admin = sign(json!({
        "sub": "admin-owner",
        "kind": "platform-admin",
        "scopes": ["platform:admin"],
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    }));
    let response = client
        .post(format!("{}/v1/platform/admins", gateway.base))
        .header("authorization", format!("Bearer {admin}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.json::<Value>().await.unwrap()["created"], true);
}

// ---------- authz service integration ----------

struct StaticDecider {
    decision: Mutex<Result<AuthzDecision, String>>,
    calls: AtomicUsize,
}

impl StaticDecider {
    fn new(decision: Result<AuthzDecision, String>) -> Arc<Self> {
        Arc::new(Self {
            decision: Mutex::new(decision),
            calls: AtomicUsize::new(0),
        })
    }
}

impl AuthzDecider for StaticDecider {
    fn decide<'a>(
        &'a self,
        _principal: Value,
        _action: String,
        _resource: String,
    ) -> BoxFuture<'a, Result<AuthzDecision, String>> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.decision.lock().unwrap().clone()
        })
    }
}

#[tokio::test]
async fn authz_audit_enforce_and_cache() {
    let (iam, _mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let base_route = with_service(route("/v1/base", upstream.base(), AuthMode::Either), "base");
    let token = user_token("u1", "o1");

    let deny = StaticDecider::new(Ok(AuthzDecision {
        allowed: false,
        reason: "implicit-deny".into(),
    }));
    let mut audit_config = test_config(&iam.base);
    audit_config.authz_mode = AuthzMode::Audit;
    let audit_gateway = spawn(
        create_app_with_decider(audit_config, vec![base_route.clone()], deny.clone()).unwrap(),
    )
    .await;
    let response = http()
        .post(format!(
            "{}/v1/base/collections/c/documents",
            audit_gateway.base
        ))
        .header("authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let header = response
        .headers()
        .get("x-synapseone-authz")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();
    assert!(header.contains("would-deny; action=base:Write"));
    assert_eq!(deny.calls.load(Ordering::SeqCst), 1);

    let enforce_decider = StaticDecider::new(Ok(AuthzDecision {
        allowed: false,
        reason: "implicit-deny".into(),
    }));
    let mut enforce_config = test_config(&iam.base);
    enforce_config.authz_mode = AuthzMode::Enforce;
    let enforce_gateway = spawn(
        create_app_with_decider(enforce_config, vec![base_route.clone()], enforce_decider).unwrap(),
    )
    .await;
    let response = http()
        .post(format!(
            "{}/v1/base/collections/c/documents",
            enforce_gateway.base
        ))
        .header("authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "access_denied");
    assert_eq!(body["action"], "base:Write");
    assert_eq!(
        body["resource"],
        "arn:synapseone:o1:-:base:collections/c/documents"
    );

    let allow = StaticDecider::new(Ok(AuthzDecision {
        allowed: true,
        reason: "policy-allow".into(),
    }));
    let mut cache_config = test_config(&iam.base);
    cache_config.authz_mode = AuthzMode::Enforce;
    let cache_gateway = spawn(
        create_app_with_decider(cache_config, vec![base_route.clone()], allow.clone()).unwrap(),
    )
    .await;
    for _ in 0..2 {
        let response = http()
            .get(format!(
                "{}/v1/base/collections/c/documents",
                cache_gateway.base
            ))
            .header("authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
    }
    assert_eq!(allow.calls.load(Ordering::SeqCst), 1);
    let other = user_token("u2", "o1");
    let response = http()
        .get(format!(
            "{}/v1/base/collections/c/documents",
            cache_gateway.base
        ))
        .header("authorization", format!("Bearer {other}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(allow.calls.load(Ordering::SeqCst), 2);

    let broken = StaticDecider::new(Err("down".into()));
    let mut error_config = test_config(&iam.base);
    error_config.authz_mode = AuthzMode::Enforce;
    let error_gateway =
        spawn(create_app_with_decider(error_config, vec![base_route.clone()], broken).unwrap())
            .await;
    let response = http()
        .get(format!(
            "{}/v1/base/collections/c/documents",
            error_gateway.base
        ))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "authz_unavailable"
    );

    let audit_broken = StaticDecider::new(Err("down".into()));
    let mut audit_error_config = test_config(&iam.base);
    audit_error_config.authz_mode = AuthzMode::Audit;
    let audit_error_gateway = spawn(
        create_app_with_decider(audit_error_config, vec![base_route.clone()], audit_broken)
            .unwrap(),
    )
    .await;
    let response = http()
        .get(format!(
            "{}/v1/base/collections/c/documents",
            audit_error_gateway.base
        ))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200, "audit fails open when IAM is down");

    let skipped = StaticDecider::new(Err("should not run".into()));
    let mut skip_config = test_config(&iam.base);
    skip_config.authz_mode = AuthzMode::Enforce;
    let skip_routes = vec![
        route("/v1/auth", upstream.base(), AuthMode::None),
        route("/v1/noservice", upstream.base(), AuthMode::Either),
    ];
    let skip_gateway =
        spawn(create_app_with_decider(skip_config, skip_routes, skipped.clone()).unwrap()).await;
    let response = http()
        .get(format!("{}/v1/auth/login", skip_gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let response = http()
        .get(format!("{}/v1/noservice", skip_gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(skipped.calls.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn authz_calls_iam_with_action_resource_and_secret() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let mut config = test_config(&iam.base);
    config.authz_mode = AuthzMode::Enforce;
    let routes = vec![with_actions(
        with_service(route("/v1/base", upstream.base(), AuthMode::Either), "base"),
        vec![("/v1/base/collections/*/query", Some("POST"), "base:Read")],
    )];
    let gateway = spawn_gateway(config, routes).await;
    let token = user_token("u1", "org-1");
    let response = http()
        .post(format!("{}/v1/base/collections/users/query", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body = mock.authz_body().unwrap();
    assert_eq!(body["action"], "base:Read");
    assert_eq!(
        body["resource"],
        "arn:synapseone:org-1:-:base:collections/users/query"
    );
    assert_eq!(body["principal"]["sub"], "u1");
    assert_eq!(body["principal"]["kind"], "user");
    assert_eq!(mock.authz_internal().as_deref(), Some(TEST_INTERNAL));
    assert_eq!(mock.authz_hits(), 1);
}

#[tokio::test]
async fn authz_iam_deny_and_unavailable() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let base_route = with_service(route("/v1/base", upstream.base(), AuthMode::Either), "base");
    let mut config = test_config(&iam.base);
    config.authz_mode = AuthzMode::Enforce;
    let gateway = spawn_gateway(config, vec![base_route.clone()]).await;
    mock.set_authz(AuthzMock::Deny("implicit-deny"));
    let token = user_token("u-deny", "o1");
    let response = http()
        .post(format!("{}/v1/base/collections/c/documents", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 403);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "access_denied");
    assert_eq!(body["reason"], "implicit-deny");

    let mut error_config = test_config(&iam.base);
    error_config.authz_mode = AuthzMode::Enforce;
    let error_gateway = spawn_gateway(error_config, vec![base_route]).await;
    mock.set_authz(AuthzMock::Error);
    let token = user_token("u-error", "o1");
    let response = http()
        .get(format!(
            "{}/v1/base/collections/c/documents",
            error_gateway.base
        ))
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "authz_unavailable"
    );
    assert!(mock.authz_hits() >= 2);
}

#[tokio::test]
async fn usage_event_records_authenticated_request() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let mut config = test_config(&iam.base);
    config.usage_enabled = true;
    let routes = vec![with_service(
        route("/v1/orgs", upstream.base(), AuthMode::Either),
        "iam",
    )];
    let (router, state) = create_app_with_state(config, routes).unwrap();
    let gateway = spawn(router).await;
    let token = user_token("usage-user", "usage-org");
    let response = http()
        .get(format!("{}/v1/orgs", gateway.base))
        .header("authorization", format!("Bearer {token}"))
        .header("x-request-id", "rid-usage")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let _: Value = response.json().await.unwrap();
    state.usage.flush_now().await;
    let events = mock.usage_events();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["requestId"], "rid-usage");
    assert_eq!(events[0]["feature"], "iam");
    assert_eq!(events[0]["route"], "/v1/orgs");
    assert_eq!(events[0]["method"], "GET");
    assert_eq!(events[0]["path"], "/v1/orgs");
    assert_eq!(events[0]["status"], 200);
    assert_eq!(events[0]["authKind"], "user");
    assert_eq!(events[0]["orgId"], "usage-org");
    assert_eq!(events[0]["userId"], "usage-user");
    assert_eq!(events[0]["error"], Value::Null);
    assert_eq!(mock.usage_internal().as_deref(), Some(TEST_INTERNAL));
}

#[tokio::test]
async fn rate_limit_uses_trusted_forwarded_client_ip() {
    let mut config = test_config("http://127.0.0.1:1");
    config.ready_upstreams = vec![];
    config.trust_proxy = parse_trust_proxy(Some("1")).unwrap();
    let gateway = spawn_gateway(config, vec![]).await;
    let client = http();

    for index in 0..31 {
        let response = client
            .get(format!("{}/ready", gateway.base))
            .header("x-forwarded-for", "203.0.113.10")
            .send()
            .await
            .unwrap();
        if index < 30 {
            assert_eq!(response.status(), 200, "request {index}");
        } else {
            assert_eq!(response.status(), 429);
        }
    }
    // Another real client has an independent bucket.
    let response = client
        .get(format!("{}/ready", gateway.base))
        .header("x-forwarded-for", "203.0.113.20")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    // A spoofed left-most entry cannot poison the real client's bucket; the
    // trusted hop is the right-most X-Forwarded-For value.
    let response = client
        .get(format!("{}/ready", gateway.base))
        .header("x-forwarded-for", "198.51.100.99, 203.0.113.20")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
}

// ---------- readiness / CORS ----------

#[tokio::test]
async fn ready_probes_versions_and_reports_degraded() {
    let (iam, _mock) = MockIam::spawn().await;
    let mut config = test_config(&iam.base);
    config.ready_upstreams = vec![crate::config::ReadyUpstream {
        name: "iam".into(),
        url: iam.base.clone(),
        required: true,
    }];
    let routes = vec![route("/v1/auth", &iam.base, AuthMode::None)];
    let gateway = spawn_gateway(config, routes).await;
    let response = http()
        .get(format!("{}/ready", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["status"], "ready");
    assert_eq!(body["upstreams"][0]["name"], "iam");
    assert_eq!(body["upstreams"][0]["version"], "test");
    assert_eq!(body["upstreams"][0]["status"], 200);

    let mut degraded_config = test_config(&iam.base);
    degraded_config.ready_upstreams = vec![
        crate::config::ReadyUpstream {
            name: "iam".into(),
            url: iam.base.clone(),
            required: true,
        },
        crate::config::ReadyUpstream {
            name: "dead".into(),
            url: "http://127.0.0.1:1".into(),
            required: true,
        },
    ];
    let degraded = spawn_gateway(
        degraded_config,
        vec![route("/v1/auth", &iam.base, AuthMode::None)],
    )
    .await;
    let response = http()
        .get(format!("{}/ready", degraded.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["status"], "degraded");
    assert_eq!(body["upstreams"][1]["error"], "unreachable");

    // Optional upstreams are reported but do not take the gateway out of rotation.
    let mut optional_config = test_config(&iam.base);
    optional_config.ready_upstreams = vec![
        crate::config::ReadyUpstream {
            name: "iam".into(),
            url: iam.base.clone(),
            required: true,
        },
        crate::config::ReadyUpstream {
            name: "optional".into(),
            url: "http://127.0.0.1:1".into(),
            required: false,
        },
    ];
    let optional = spawn_gateway(
        optional_config,
        vec![route("/v1/auth", &iam.base, AuthMode::None)],
    )
    .await;
    let response = http()
        .get(format!("{}/ready", optional.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["status"], "ready");
    assert_eq!(body["optionalDegraded"], true);
}

#[tokio::test]
async fn ready_reports_unreachable_lakehouse_as_optional_degradation() {
    let (iam, _mock) = MockIam::spawn().await;
    let mut config = test_config(&iam.base);
    config.ready_upstreams = vec![
        crate::config::ReadyUpstream {
            name: "iam".into(),
            url: iam.base.clone(),
            required: true,
        },
        crate::config::ReadyUpstream {
            name: "lakehouse".into(),
            url: "http://127.0.0.1:1".into(),
            required: false,
        },
    ];
    let gateway = spawn_gateway(config, vec![route("/v1/auth", &iam.base, AuthMode::None)]).await;
    let response = http()
        .get(format!("{}/ready", gateway.base))
        .send()
        .await
        .unwrap();
    // A failed optional dependency is visible, but does not take the gateway
    // out of rotation. Critical readiness semantics are unchanged.
    assert_eq!(response.status(), 200);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["status"], "ready");
    assert_eq!(body["criticalOk"], true);
    assert_eq!(body["optionalDegraded"], true);
    let lakehouse = body["upstreams"]
        .as_array()
        .unwrap()
        .iter()
        .find(|upstream| upstream["name"] == "lakehouse")
        .expect("Lakehouse probe must be reported");
    assert_eq!(lakehouse["ok"], false);
    assert_eq!(lakehouse["required"], false);
    assert_eq!(lakehouse["error"], "unreachable");
}

#[tokio::test]
async fn ready_rate_limit_is_thirty_per_minute() {
    let mut config = test_config("http://127.0.0.1:1");
    config.ready_upstreams = vec![];
    let gateway = spawn_gateway(config, vec![]).await;
    let client = http();
    for index in 0..30 {
        let response = client
            .get(format!("{}/ready", gateway.base))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200, "request {index}");
    }
    let response = client
        .get(format!("{}/ready", gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 429);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "rate_limited"
    );
}

#[tokio::test]
async fn cors_allowed_origins_and_preflight() {
    let mut config = test_config("http://127.0.0.1:1");
    config.cors_origins = vec!["https://console.example".into()];
    let gateway = spawn_gateway(config, vec![]).await;
    let client = http();
    let response = client
        .get(format!("{}/health", gateway.base))
        .header("origin", "https://console.example")
        .send()
        .await
        .unwrap();
    assert_eq!(
        response
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "https://console.example"
    );
    let response = client
        .get(format!("{}/health", gateway.base))
        .header("origin", "https://evil.example")
        .send()
        .await
        .unwrap();
    assert!(response
        .headers()
        .get("access-control-allow-origin")
        .is_none());

    let response = client
        .request(
            reqwest::Method::OPTIONS,
            format!("{}/v1/orgs", gateway.base),
        )
        .header("origin", "https://console.example")
        .header("access-control-request-method", "POST")
        .header("access-control-request-headers", "authorization,x-api-key")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 204);
    assert_eq!(
        response
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "https://console.example"
    );
    assert_eq!(
        response
            .headers()
            .get("access-control-allow-headers")
            .unwrap(),
        "authorization,x-api-key"
    );
    assert_eq!(
        response.headers().get("x-content-type-options").unwrap(),
        "nosniff"
    );

    let default_gateway = spawn_gateway(test_config("http://127.0.0.1:1"), vec![]).await;
    let response = http()
        .get(format!("{}/health", default_gateway.base))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response
            .headers()
            .get("access-control-allow-origin")
            .unwrap(),
        "*"
    );
}

#[tokio::test]
async fn exec_delegated_grants_are_data_plane_only_and_checked_every_request() {
    let (iam, mock) = MockIam::spawn().await;
    let upstream = Upstream::spawn().await;
    let routes = vec![
        with_service(route("/v1/base", upstream.base(), AuthMode::Either), "base"),
        with_service(
            route("/v1/ocs", upstream.base(), AuthMode::Either),
            "storage",
        ),
        with_service(
            route("/v1/queue", upstream.base(), AuthMode::Either),
            "queue",
        ),
        with_service(route("/v1/keys", upstream.base(), AuthMode::Either), "iam"),
        with_service(
            route("/v1/accounts", upstream.base(), AuthMode::Either),
            "iam",
        ),
        with_service(
            route("/v1/platform", upstream.base(), AuthMode::Jwt),
            "platform",
        ),
        with_service(
            route("/v1/runner", upstream.base(), AuthMode::Either),
            "workflow",
        ),
        with_service(
            route("/v1/credentials", upstream.base(), AuthMode::Either),
            "workflow",
        ),
        with_service(
            route("/v1/workflows", upstream.base(), AuthMode::Either),
            "workflow",
        ),
    ];
    let gateway = spawn_gateway(test_config(&iam.base), routes).await;
    let client = http();
    let token = sign(json!({
        "sub": "user-1",
        "org": "org-1",
        "account": "acc-1",
        "kind": "exec-delegated",
        "scopes": ["base:read", "storage:read", "queue:write"],
        "jti": "11111111-1111-4111-8111-111111111111",
        "exec": "exec-1",
        "runner": "runner-1",
        "instance": "instance-1",
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    }));

    // Allowed data-plane: forwarded, and IAM is asked on every request (no
    // session-cache reuse for grants).
    let first = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    assert_eq!(upstream.hits(), 1);
    assert_eq!(mock.verify_hits(), 1);
    let second = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(upstream.hits(), 2);
    assert_eq!(
        mock.verify_hits(),
        2,
        "grant must be verified on every request"
    );

    // Completion/release/runner revocation flips IAM to 401; the next request
    // must not reach the upstream.
    mock.set_verify(VerifyMode::Revoked);
    let revoked = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(revoked.status(), StatusCode::UNAUTHORIZED);
    let revoked_body: Value = revoked.json().await.unwrap();
    assert_eq!(revoked_body["error"], "execution_grant_inactive");
    assert_eq!(upstream.hits(), 2);
    mock.set_verify(VerifyMode::Ok);

    // A 200 from IAM is not enough: `valid:true` must be explicit. Malformed
    // JSON, a missing `valid`, or `valid:false` all fail closed.
    for (mode, error) in [
        (VerifyMode::Malformed, "execution_grant_invalid"),
        (VerifyMode::MissingValid, "execution_grant_invalid"),
        (VerifyMode::ValidFalse, "execution_grant_inactive"),
    ] {
        mock.set_verify(mode);
        let rejected = client
            .get(format!("{}/v1/base/collections", gateway.base))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(rejected.status(), StatusCode::UNAUTHORIZED, "{error}");
        let body: Value = rejected.json().await.unwrap();
        assert_eq!(body["error"], error);
        assert_eq!(upstream.hits(), 2);
    }
    mock.set_verify(VerifyMode::Ok);

    // Control-plane routes are denied before any IAM/upstream traffic.
    let hits_before = upstream.hits();
    let verify_before = mock.verify_hits();
    for path in [
        "/v1/keys",
        "/v1/credentials",
        "/v1/workflows",
        "/v1/accounts/a1/keys",
        "/v1/runner/jobs/exec-1/claim",
    ] {
        let response = client
            .get(format!("{}{}", gateway.base, path))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
        let body: Value = response.json().await.unwrap();
        assert_eq!(body["error"], "execution_scope_forbidden", "{path}");
    }
    let platform = client
        .get(format!("{}/v1/platform/runners", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(platform.status(), StatusCode::FORBIDDEN);
    assert_eq!(upstream.hits(), hits_before);
    assert_eq!(
        mock.verify_hits(),
        verify_before,
        "denied paths need no grant check"
    );

    // Encoded/traversal spellings that route to a data-plane prefix are denied.
    for path in [
        "/v1/base/../keys",
        "/v1/base/%2e%2e/keys",
        "/v1/base/%252e%252e/keys",
    ] {
        let response = client
            .get(format!("{}{}", gateway.base, path))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{path}");
    }
    // reqwest/undici normalize `%2e%2e` before sending; use a raw socket so
    // the gateway policy itself sees the encoded traversal. A normalized
    // unknown path (/v1/v1/...) is a 404 before auth and is not asserted as a
    // policy 403.
    let hits_before_raw = upstream.hits();
    for path in ["/v1/base/%2e%2e/v1/workflows", "/v1/base/%2e%2e/iam/orgs"] {
        let status = raw_get_status(&gateway.base, path, &token).await;
        assert_eq!(status, 403, "{path}");
        assert_eq!(upstream.hits(), hits_before_raw, "{path}");
    }

    // A legitimate encoded object key stays allowed.
    let object = client
        .get(format!("{}/v1/ocs/bucket/a%20b", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(object.status(), StatusCode::OK);
    assert_eq!(upstream.path(), "/v1/ocs/bucket/a%20b");

    // Queue message ops are allowed; queue admin is not.
    let queue = client
        .post(format!("{}/v1/queue/queues/q/messages", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(queue.status(), StatusCode::OK);
    let purge = client
        .post(format!("{}/v1/queue/queues/q/purge", gateway.base))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(purge.status(), StatusCode::FORBIDDEN);

    // A token claiming the kind without grant bindings is invalid.
    let unbound = sign(json!({
        "sub": "user-1",
        "org": "org-1",
        "kind": "exec-delegated",
        "scopes": ["base:read"],
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    }));
    let response = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&unbound)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // Universal/control-plane scopes are refused even on a data-plane path.
    for scopes in [json!(["iam:*"]), json!(["workflow:*"])] {
        let broad = sign(json!({
            "sub": "user-1",
            "org": "org-1",
            "kind": "exec-delegated",
            "scopes": scopes,
            "jti": "11111111-1111-4111-8111-111111111111",
            "exec": "exec-1",
            "runner": "runner-1",
            "instance": "instance-1",
            "iss": TEST_ISSUER,
            "exp": now_ts() + 300,
        }));
        let denied = client
            .get(format!("{}/v1/base/collections", gateway.base))
            .bearer_auth(&broad)
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN);
        let body: Value = denied.json().await.unwrap();
        assert_eq!(body["error"], "execution_scope_forbidden");
    }
    // A universal scope is never accepted for an execution grant, even on a
    // data-plane path; workflow-service must derive concrete scopes.
    let universal = sign(json!({
        "sub": "user-1", "org": "org-1", "kind": "exec-delegated",
        "scopes": ["*"], "jti": "11111111-1111-4111-8111-111111111111",
        "exec": "exec-1", "runner": "runner-1", "instance": "instance-1",
        "iss": TEST_ISSUER, "exp": now_ts() + 300,
    }));
    let data = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&universal)
        .send()
        .await
        .unwrap();
    assert_eq!(data.status(), StatusCode::FORBIDDEN);
    let data_body: Value = data.json().await.unwrap();
    assert_eq!(data_body["error"], "execution_scope_forbidden");

    // Legacy 1-hour platform-runner delegations (kind=delegated with only
    // act.sub=platform-runner:<id>) are retired even if IAM still considers
    // the user session valid. Ordinary delegated sessions keep working.
    let legacy = sign(json!({
        "sub": "user-1",
        "org": "org-1",
        "kind": "delegated",
        "scopes": ["*"],
        "act": { "sub": "platform-runner:runner-1" },
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    }));
    let legacy_response = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&legacy)
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_response.status(), StatusCode::UNAUTHORIZED);
    let legacy_body: Value = legacy_response.json().await.unwrap();
    assert_eq!(legacy_body["error"], "execution_grant_legacy_forbidden");

    let ordinary = sign(json!({
        "sub": "user-1",
        "org": "org-1",
        "kind": "delegated",
        "scopes": ["*"],
        "act": { "sub": "service-account:sa-1" },
        "iss": TEST_ISSUER,
        "exp": now_ts() + 300,
    }));
    let ordinary_response = client
        .get(format!("{}/v1/base/collections", gateway.base))
        .bearer_auth(&ordinary)
        .send()
        .await
        .unwrap();
    assert_eq!(ordinary_response.status(), StatusCode::OK);
}
