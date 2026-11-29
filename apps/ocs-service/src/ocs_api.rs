// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! `/v1/ocs` HTTP handlers. The route surface mirrors `ocs.ts` exactly:
//! signed URLs, buckets, objects, copy, listing, presign and multipart.

use axum::body::Body;
use axum::extract::{Path, RawQuery, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use crate::backend::{checksum_hex, ListPage, ObjectMeta};
use crate::ocs::{
    bucket_with_stats, create_presign_token, default_bucket_meta, internal_key, marker_key,
    meta_headers, public_meta, set_header, user_key, validate_bucket_name, validate_ocs_key,
    BucketMeta, PresignPayload, BUCKET_MARKER, DEFAULT_BUCKET, OCS_PREFIX,
};
use crate::util::{
    backend_error, content_length_exceeds, decode_base64url, encode_uri_component, error_response,
    header, is_integer, js_coerce_string, js_number, js_string, js_string_or,
    media_type_or_default, now_iso, parse_js_number, read_body_limited, read_json, ApiError,
    QueryParams,
};
use crate::{AppState, QuotaOrg, Tenant};

fn bucket_not_found(bucket: &str) -> Response {
    let mut body = Map::new();
    body.insert("error".into(), Value::String("bucket_not_found".into()));
    body.insert(
        "message".into(),
        Value::String(format!("bucket '{bucket}' does not exist")),
    );
    body.insert("bucket".into(), Value::String(bucket.to_string()));
    (StatusCode::NOT_FOUND, Json(Value::Object(body))).into_response()
}

async fn list_all(
    state: &AppState,
    tenant: &str,
    prefix: &str,
) -> Result<Vec<ObjectMeta>, ApiError> {
    let mut objects = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..100 {
        let page = state
            .backend
            .list(tenant, prefix, 1000, cursor.as_deref())
            .await
            .map_err(ApiError::backend)?;
        objects.extend(page.objects);
        match page.next_cursor {
            Some(next) => cursor = Some(next),
            None => break,
        }
    }
    Ok(objects)
}

async fn read_bucket(
    state: &AppState,
    tenant: &str,
    bucket: &str,
) -> Result<Option<BucketMeta>, ApiError> {
    if bucket == DEFAULT_BUCKET {
        return Ok(Some(default_bucket_meta()));
    }
    let marker = state
        .backend
        .get(tenant, &marker_key(bucket))
        .await
        .map_err(ApiError::backend)?;
    let Some(marker) = marker else {
        return Ok(None);
    };
    let mut meta = serde_json::from_slice::<BucketMeta>(&marker.body).unwrap_or(BucketMeta {
        name: bucket.to_string(),
        created_at: marker.meta.created_at.clone(),
        updated_at: None,
        owner: None,
        quota_bytes: None,
    });
    meta.name = bucket.to_string();
    if meta.created_at.is_empty() {
        meta.created_at = marker.meta.created_at;
    }
    Ok(Some(meta))
}

async fn bucket_objects(
    state: &AppState,
    tenant: &str,
    bucket: &str,
) -> Result<Vec<ObjectMeta>, ApiError> {
    let prefix = if bucket == DEFAULT_BUCKET {
        String::new()
    } else {
        format!("{OCS_PREFIX}{bucket}/")
    };
    let all = list_all(state, tenant, &prefix).await?;
    Ok(all
        .into_iter()
        .filter(|object| {
            if bucket == DEFAULT_BUCKET {
                !object.key.starts_with(OCS_PREFIX)
            } else {
                object.key != marker_key(bucket)
            }
        })
        .collect())
}

async fn bucket_stats(
    state: &AppState,
    tenant: &str,
    bucket: &str,
) -> Result<(usize, u64), ApiError> {
    let objects = bucket_objects(state, tenant, bucket).await?;
    Ok((
        objects.len(),
        objects.iter().map(|object| object.size).sum(),
    ))
}

#[allow(clippy::result_large_err)]
async fn require_bucket(
    state: &AppState,
    tenant: &str,
    bucket: &str,
) -> Result<crate::ocs::BucketMeta, Response> {
    match read_bucket(state, tenant, bucket).await {
        Ok(Some(meta)) => Ok(meta),
        Ok(None) => Err(bucket_not_found(bucket)),
        Err(error) => Err(error.into_response()),
    }
}

fn parse_limit(query: &QueryParams) -> Result<usize, ApiError> {
    if query.first("limit").is_none() {
        return Ok(100);
    }
    let raw = query.js_string("limit");
    match parse_js_number(&raw) {
        Some(value) if is_integer(value) && (1.0..=1000.0).contains(&value) => Ok(value as usize),
        _ => Err(ApiError::backend("limit must be 1..1000")),
    }
}

fn parse_expires(value: Option<&Value>) -> Result<u64, ApiError> {
    let ttl = match value {
        None => 900.0,
        Some(value) => js_number(Some(value))
            .ok_or_else(|| ApiError::backend("expiresIn must be 1..604800"))?,
    };
    if is_integer(ttl) && (1.0..=604_800.0).contains(&ttl) {
        Ok(ttl as u64)
    } else {
        Err(ApiError::backend("expiresIn must be 1..604800"))
    }
}

fn encode_cursor(value: Option<&str>) -> Value {
    match value {
        Some(value) if !value.is_empty() => Value::String(base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            value.as_bytes(),
        )),
        _ => Value::Null,
    }
}

fn decode_cursor(value: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(value) = value.filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let bytes = decode_base64url(value).ok_or_else(|| ApiError::backend("cursor is invalid"))?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn parse_range(range: &str, size: u64) -> Option<(u64, u64)> {
    let rest = range.trim().strip_prefix("bytes=")?;
    if rest.contains(',') {
        return None;
    }
    let (raw_start, raw_end) = rest.split_once('-')?;
    let (start, end) = if raw_start.is_empty() {
        let suffix = if raw_end.is_empty() {
            0
        } else {
            raw_end.parse::<u64>().ok()?
        };
        (size.saturating_sub(suffix), size.saturating_sub(1))
    } else {
        let start = raw_start.parse::<u64>().ok()?;
        let end = if raw_end.is_empty() {
            size.saturating_sub(1)
        } else {
            raw_end.parse::<u64>().ok()?.min(size.saturating_sub(1))
        };
        (start, end)
    };
    if size == 0 || start >= size || end < start {
        return None;
    }
    Some((start, end))
}

fn invalid_range(size: u64) -> Response {
    let mut response = error_response(
        StatusCode::RANGE_NOT_SATISFIABLE,
        "invalid_range",
        None,
        None,
    );
    set_header(&mut response, "content-range", &format!("bytes */{size}"));
    response
}

fn range_response(
    status: StatusCode,
    bucket: &str,
    meta: &ObjectMeta,
    body: bytes::Bytes,
    range: Option<(u64, u64)>,
) -> Response {
    let mut response = (status, body).into_response();
    for (name, value) in meta_headers(bucket, meta) {
        if let Ok(header_name) = name.parse::<axum::http::HeaderName>() {
            if let Ok(header_value) = axum::http::HeaderValue::from_str(&value) {
                response.headers_mut().insert(header_name, header_value);
            }
        }
    }
    if let Some((start, end)) = range {
        set_header(
            &mut response,
            "content-range",
            &format!("bytes {start}-{end}/{}", meta.size),
        );
        set_header(
            &mut response,
            "content-length",
            &(end - start + 1).to_string(),
        );
    }
    response
}

async fn put_object(
    state: &AppState,
    tenant: &str,
    quota_org: Option<&str>,
    bucket: &str,
    key: &str,
    body: &[u8],
    content_type: &str,
    provided_checksum: Option<&str>,
) -> Result<(ObjectMeta, bool), ApiError> {
    let actual = checksum_hex(body);
    if let Some(provided) = provided_checksum {
        if provided != actual {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "checksum_mismatch",
                "x-object-checksum-sha256 does not match the body",
            ));
        }
    }
    let target = internal_key(bucket, key);
    let _mutation = state.quotas.acquire_key_mutation(tenant, quota_org, &target).await?;
    let existing = state
        .backend
        .head(tenant, &target)
        .await
        .map_err(ApiError::backend)?;
    let existing_size = existing.as_ref().map(|meta| meta.size).unwrap_or(0);
    let admission = state.quotas.admit_write(
        state,
        tenant,
        quota_org,
        existing_size,
        body.len() as u64,
    ).await?;
    let (_, bucket_bytes) = match bucket_stats(state, tenant, bucket).await {
        Ok(stats) => stats,
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            return Err(error);
        }
    };
    let bucket_meta = match read_bucket(state, tenant, bucket).await {
        Ok(meta) => meta,
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            return Err(error);
        }
    };
    if !admission.quota.unlimited {
        if let Some(quota_bytes) = bucket_meta
            .and_then(|meta| meta.quota_bytes)
            .filter(|quota| *quota > 0)
        {
            let bucket_next = bucket_bytes
                .saturating_sub(existing_size)
                .saturating_add(body.len() as u64);
            if bucket_next > quota_bytes {
                state.quotas.compensate_write(&admission).await;
                return Err(ApiError::new(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "bucket_quota_exceeded",
                    format!("bucket quota is {quota_bytes} bytes"),
                )
                .with_details(json!({
                    "usedBytes": bucket_bytes,
                    "quotaBytes": quota_bytes,
                })));
            }
        }
    }
    let meta = match state.backend.put(tenant, &target, body, content_type, Some(&actual)).await {
        Ok(meta) => meta,
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            return Err(ApiError::backend(error));
        }
    };
    Ok((meta, existing.is_none()))
}

fn ensure_allowed_type(state: &AppState, content_type: &str) -> Result<(), ApiError> {
    if !state.config.allowed_types.is_empty()
        && !state
            .config
            .allowed_types
            .iter()
            .any(|allowed| allowed == content_type)
    {
        return Err(ApiError::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
            format!("content type '{content_type}' is not allowed"),
        ));
    }
    Ok(())
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/ocs/signed",
            get(signed_get)
                .head(signed_head)
                .put(signed_put)
                .delete(signed_delete),
        )
        .route("/v1/ocs/buckets", get(list_buckets).post(create_bucket))
        .route(
            "/v1/ocs/buckets/{bucket}",
            get(get_bucket).head(head_bucket).delete(delete_bucket),
        )
        .route("/v1/ocs/buckets/{bucket}/stats", get(bucket_stats_handler))
        .route("/v1/ocs/buckets/{bucket}/objects", get(list_objects))
        .route("/v1/ocs/buckets/{bucket}/objects/copy", post(copy_object))
        .route(
            "/v1/ocs/buckets/{bucket}/objects/{*key}",
            get(get_object)
                .head(head_object)
                .put(put_object_handler)
                .delete(delete_object),
        )
        .route("/v1/ocs/buckets/{bucket}/presign", post(presign_object))
        .route("/v1/ocs/buckets/{bucket}/uploads", post(create_multipart))
        .route(
            "/v1/ocs/buckets/{bucket}/uploads/{id}/parts/{part}",
            axum::routing::put(upload_part),
        )
        .route(
            "/v1/ocs/buckets/{bucket}/uploads/{id}/complete",
            post(complete_multipart),
        )
        .route(
            "/v1/ocs/buckets/{bucket}/uploads/{id}",
            axum::routing::delete(abort_multipart),
        )
}

async fn signed_get(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let query = QueryParams::parse(raw.as_deref());
    let payload = match crate::ocs::verify_presign_token(
        &query.js_string("token"),
        "GET",
        &state.config.presign_secret,
    ) {
        Ok(payload) => payload,
        Err(error) => return error.into_response(),
    };
    match read_bucket(&state, &payload.tenant, &payload.bucket).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "bucket_not_found", None, None),
        Err(error) => return error.into_response(),
    }
    if let Some(error) = validate_ocs_key(&payload.key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let target = internal_key(&payload.bucket, &payload.key);
    let range_header = header(&headers, "range");
    if range_header.is_empty() {
        let object = match state.backend.get(&payload.tenant, &target).await {
            Ok(Some(object)) => object,
            Ok(None) => {
                return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None)
            }
            Err(error) => return backend_error(error),
        };
        return range_response(
            StatusCode::OK,
            &payload.bucket,
            &object.meta,
            object.body,
            None,
        );
    }
    // Parse the range against metadata and read only the requested bytes;
    // never materialize the whole object for a ranged GET.
    let meta = match state.backend.head(&payload.tenant, &target).await {
        Ok(Some(meta)) => meta,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    let Some((start, end)) = parse_range(&range_header, meta.size) else {
        return invalid_range(meta.size);
    };
    let object = match state
        .backend
        .get_range(&payload.tenant, &target, start, end)
        .await
    {
        Ok(Some(object)) => object,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    let end = start
        .saturating_add(object.body.len().saturating_sub(1) as u64)
        .min(object.meta.size.saturating_sub(1));
    range_response(
        StatusCode::PARTIAL_CONTENT,
        &payload.bucket,
        &object.meta,
        object.body,
        Some((start, end)),
    )
}

async fn signed_head(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let query = QueryParams::parse(raw.as_deref());
    let payload = match crate::ocs::verify_presign_token(
        &query.js_string("token"),
        "HEAD",
        &state.config.presign_secret,
    ) {
        Ok(payload) => payload,
        Err(error) => return error.into_response(),
    };
    match read_bucket(&state, &payload.tenant, &payload.bucket).await {
        Ok(Some(_)) => {}
        Ok(None) => return StatusCode::NOT_FOUND.into_response(),
        Err(error) => return error.into_response(),
    }
    if let Some(error) = validate_ocs_key(&payload.key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    match state
        .backend
        .head(
            &payload.tenant,
            &internal_key(&payload.bucket, &payload.key),
        )
        .await
    {
        Ok(Some(meta)) => {
            let mut response = StatusCode::OK.into_response();
            for (name, value) in meta_headers(&payload.bucket, &meta) {
                if let Ok(header_name) = name.parse::<axum::http::HeaderName>() {
                    if let Ok(header_value) = axum::http::HeaderValue::from_str(&value) {
                        response.headers_mut().insert(header_name, header_value);
                    }
                }
            }
            response
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => error.into_response(),
    }
}

async fn signed_put(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    // Authenticate and authorize the token before touching the body: an
    // invalid/expired/method-mismatched token must not cause any buffering.
    let query = QueryParams::parse(raw.as_deref());
    let payload = match crate::ocs::verify_presign_token(
        &query.js_string("token"),
        "PUT",
        &state.config.presign_secret,
    ) {
        Ok(payload) => payload,
        Err(error) => return error.into_response(),
    };
    match read_bucket(&state, &payload.tenant, &payload.bucket).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "bucket_not_found", None, None),
        Err(error) => return error.into_response(),
    }
    if let Some(error) = validate_ocs_key(&payload.key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let content_type = media_type_or_default(&headers);
    if let Err(error) = ensure_allowed_type(&state, &content_type) {
        return error.into_response();
    }
    if content_length_exceeds(&headers, state.config.max_object_bytes) {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "object_too_large",
            None,
            None,
        );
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
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "object_too_large",
            None,
            None,
        );
    }
    let checksum = header(&headers, "x-object-checksum-sha256").to_lowercase();
    let result = put_object(
        &state,
        &payload.tenant,
        payload.quota_org.as_deref(),
        &payload.bucket,
        &payload.key,
        &bytes,
        &content_type,
        if checksum.is_empty() {
            None
        } else {
            Some(checksum.as_str())
        },
    )
    .await;
    match result {
        Ok((meta, created)) => {
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            let mut response = (
                status,
                Json(json!({
                    "bucket": payload.bucket,
                    "object": public_meta(&payload.bucket, &meta),
                })),
            )
                .into_response();
            set_header(&mut response, "etag", &format!("\"{}\"", meta.etag));
            response
        }
        Err(error) => error.into_response(),
    }
}

async fn signed_delete(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let query = QueryParams::parse(raw.as_deref());
    let payload = match crate::ocs::verify_presign_token(
        &query.js_string("token"),
        "DELETE",
        &state.config.presign_secret,
    ) {
        Ok(payload) => payload,
        Err(error) => return error.into_response(),
    };
    match read_bucket(&state, &payload.tenant, &payload.bucket).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "bucket_not_found", None, None),
        Err(error) => return error.into_response(),
    }
    if let Some(error) = validate_ocs_key(&payload.key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let target = internal_key(&payload.bucket, &payload.key);
    let _mutation = match state.quotas.acquire_key_mutation(&payload.tenant, payload.quota_org.as_deref(), &target).await {
        Ok(guard) => guard,
        Err(error) => return error.into_response(),
    };
    let size = match state.backend.head(&payload.tenant, &target).await {
        Ok(Some(meta)) => meta.size,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    if let Err(error) = state.quotas.release_write(&state, &payload.tenant, payload.quota_org.as_deref(), size).await {
        return error.into_response();
    }
    match state.backend.delete(&payload.tenant, &target).await {
        Ok(true) => Json(json!({ "ok": true, "bucket": payload.bucket, "key": payload.key })).into_response(),
        Ok(false) => {
            state.quotas.compensate_release(&payload.tenant, payload.quota_org.as_deref(), size).await;
            error_response(StatusCode::NOT_FOUND, "object_not_found", None, None)
        }
        Err(error) => {
            state.quotas.compensate_release(&payload.tenant, payload.quota_org.as_deref(), size).await;
            backend_error(error)
        }
    }
}

async fn list_buckets(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    RawQuery(raw): RawQuery,
) -> Response {
    let query = QueryParams::parse(raw.as_deref());
    let markers = match list_all(&state, &tenant, OCS_PREFIX).await {
        Ok(markers) => markers,
        Err(error) => return error.into_response(),
    };
    let mut names = std::collections::BTreeSet::new();
    names.insert(DEFAULT_BUCKET.to_string());
    let suffix = format!("/{BUCKET_MARKER}");
    for marker in markers {
        let Some(name) = marker.key.strip_suffix(&suffix) else {
            continue;
        };
        if let Some(name) = name.strip_prefix(OCS_PREFIX) {
            if !name.is_empty() && !name.contains('/') {
                names.insert(name.to_string());
            }
        }
    }
    let with_stats = query.js_string("withStats") == "1";
    let mut buckets = Vec::new();
    for name in names {
        let Some(meta) = (match read_bucket(&state, &tenant, &name).await {
            Ok(meta) => meta,
            Err(error) => return error.into_response(),
        }) else {
            continue;
        };
        if with_stats {
            let (objects, bytes) = match bucket_stats(&state, &tenant, &name).await {
                Ok(stats) => stats,
                Err(error) => return error.into_response(),
            };
            buckets.push(bucket_with_stats(&meta, objects, bytes));
        } else {
            buckets.push(serde_json::to_value(&meta).unwrap_or_else(|_| json!({})));
        }
    }
    Json(json!({ "buckets": buckets, "total": buckets.len() })).into_response()
}

async fn create_bucket(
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
    let name = js_string(body.get("name")).trim().to_lowercase();
    if let Some(error) = validate_bucket_name(&name) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_bucket_name",
            Some(error),
            None,
        );
    }
    if name == DEFAULT_BUCKET {
        return error_response(
            StatusCode::CONFLICT,
            "bucket_exists",
            Some("the default bucket is managed by the platform".into()),
            None,
        );
    }
    let marker = marker_key(&name);
    let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &marker).await {
        Ok(guard) => guard,
        Err(error) => return error.into_response(),
    };
    match read_bucket(&state, &tenant, &name).await {
        Ok(Some(_)) => {
            return error_response(
                StatusCode::CONFLICT,
                "bucket_exists",
                Some(format!("bucket '{name}' already exists")),
                None,
            )
        }
        Ok(None) => {}
        Err(error) => return error.into_response(),
    }
    let quota = match body.get("quotaBytes") {
        None => None,
        Some(value) => {
            let Some(number) = js_number(Some(value)) else {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_quota",
                    Some("quotaBytes must be an integer between 1024 and 1 TiB".into()),
                    None,
                );
            };
            if !is_integer(number) || !(1024.0..=1024.0_f64.powi(4)).contains(&number) {
                return error_response(
                    StatusCode::BAD_REQUEST,
                    "invalid_quota",
                    Some("quotaBytes must be an integer between 1024 and 1 TiB".into()),
                    None,
                );
            }
            Some(number as u64)
        }
    };
    let owner = header(&headers, "x-synapseone-user");
    let meta = crate::ocs::BucketMeta {
        name: name.clone(),
        created_at: now_iso(),
        updated_at: None,
        owner: (!owner.is_empty()).then_some(owner),
        quota_bytes: quota,
    };
    let marker_body = serde_json::to_vec(&meta).unwrap_or_default();
    let admission = match state.quotas.admit_write(
        &state,
        &tenant,
        quota_org.as_deref(),
        0,
        marker_body.len() as u64,
    ).await {
        Ok(admission) => admission,
        Err(error) => return error.into_response(),
    };
    if let Err(error) = state
        .backend
        .put(&tenant, &marker, &marker_body, "application/json", None)
        .await
    {
        state.quotas.compensate_write(&admission).await;
        return backend_error(error);
    }
    let (objects, bytes) = match bucket_stats(&state, &tenant, &name).await {
        Ok(stats) => stats,
        Err(error) => return error.into_response(),
    };
    (
        StatusCode::CREATED,
        Json(json!({ "bucket": bucket_with_stats(&meta, objects, bytes) })),
    )
        .into_response()
}

async fn get_bucket(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(bucket): Path<String>,
) -> Response {
    let meta = match require_bucket(&state, &tenant, &bucket).await {
        Ok(meta) => meta,
        Err(response) => return response,
    };
    let (objects, bytes) = match bucket_stats(&state, &tenant, &bucket).await {
        Ok(stats) => stats,
        Err(error) => return error.into_response(),
    };
    let quota = state.quotas.effective_for_attribution(&tenant, quota_org.as_deref()).await;
    let mut bucket_value = bucket_with_stats(&meta, objects, bytes);
    if let Value::Object(map) = &mut bucket_value {
        map.insert("tenantQuotaUnlimited".into(), json!(quota.unlimited));
    }
    let mut response = Json(json!({ "bucket": bucket_value })).into_response();
    set_header(&mut response, "cache-control", "no-store");
    set_header(&mut response, "x-ocs-bucket", &bucket);
    set_header(
        &mut response,
        "x-ocs-quota-bytes",
        &if quota.unlimited {
            quota.bytes
        } else {
            meta.quota_bytes.filter(|value| *value > 0).unwrap_or(quota.bytes)
        }
        .to_string(),
    );
    if quota.unlimited {
        set_header(&mut response, "x-ocs-tenant-quota-unlimited", "true");
    }
    response
}

async fn head_bucket(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(bucket): Path<String>,
) -> Response {
    match read_bucket(&state, &tenant, &bucket).await {
        Ok(Some(meta)) => {
            let quota = state.quotas.effective_for_attribution(&tenant, quota_org.as_deref()).await;
            let mut response = StatusCode::OK.into_response();
            set_header(&mut response, "x-ocs-bucket", &bucket);
            set_header(
                &mut response,
                "x-ocs-quota-bytes",
                &if quota.unlimited {
                    quota.bytes
                } else {
                    meta.quota_bytes.filter(|value| *value > 0).unwrap_or(quota.bytes)
                }
                .to_string(),
            );
            if quota.unlimited {
                set_header(&mut response, "x-ocs-tenant-quota-unlimited", "true");
            }
            response
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::BAD_GATEWAY.into_response(),
    }
}

async fn bucket_stats_handler(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(bucket): Path<String>,
) -> Response {
    let meta = match read_bucket(&state, &tenant, &bucket).await {
        Ok(Some(meta)) => meta,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "bucket_not_found", None, None),
        Err(error) => return error.into_response(),
    };
    let (objects, bytes) = match bucket_stats(&state, &tenant, &bucket).await {
        Ok(stats) => stats,
        Err(error) => return error.into_response(),
    };
    let quota = state.quotas.effective_for_attribution(&tenant, quota_org.as_deref()).await;
    Json(json!({
        "bucket": bucket,
        "objects": objects,
        "bytes": bytes,
        "quotaBytes": if quota.unlimited {
            quota.bytes
        } else {
            meta.quota_bytes.filter(|value| *value > 0).unwrap_or(quota.bytes)
        },
        "tenantQuotaUnlimited": quota.unlimited,
    }))
    .into_response()
}

async fn delete_bucket(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(bucket): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    if bucket == DEFAULT_BUCKET {
        return error_response(
            StatusCode::FORBIDDEN,
            "default_bucket_protected",
            Some("the default bucket cannot be deleted".into()),
            None,
        );
    }
    match read_bucket(&state, &tenant, &bucket).await {
        Ok(Some(_)) => {}
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "bucket_not_found", None, None),
        Err(error) => return error.into_response(),
    }
    let objects = match bucket_objects(&state, &tenant, &bucket).await {
        Ok(objects) => objects,
        Err(error) => return error.into_response(),
    };
    let query = QueryParams::parse(raw.as_deref());
    let force = query.js_string("force") == "true";
    if !objects.is_empty() && !force {
        let mut body = Map::new();
        body.insert("error".into(), Value::String("bucket_not_empty".into()));
        body.insert(
            "message".into(),
            Value::String(format!(
                "bucket '{bucket}' still has {} object(s); pass ?force=true to delete them",
                objects.len()
            )),
        );
        body.insert("objects".into(), json!(objects.len()));
        return (StatusCode::CONFLICT, Json(Value::Object(body))).into_response();
    }
    for object in &objects {
        let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &object.key).await {
            Ok(guard) => guard,
            Err(error) => return error.into_response(),
        };
        // The listing may predate an overwrite or delete; re-read the size while
        // holding the mutation lock so accounting matches the bytes we delete.
        let size = match state.backend.head(&tenant, &object.key).await {
            Ok(Some(meta)) => meta.size,
            Ok(None) => continue,
            Err(error) => return backend_error(error),
        };
        if let Err(error) = state.quotas.release_write(&state, &tenant, quota_org.as_deref(), size).await {
            return error.into_response();
        }
        match state.backend.delete(&tenant, &object.key).await {
            Ok(true) => {}
            Ok(false) => {
                // A concurrent mutation removed the key after our head call;
                // restore the bytes we just released.
                state.quotas.compensate_release(&tenant, quota_org.as_deref(), size).await;
            }
            Err(error) => {
                state.quotas.compensate_release(&tenant, quota_org.as_deref(), size).await;
                return backend_error(error);
            }
        }
    }
    let marker = marker_key(&bucket);
    let _marker_mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &marker).await {
        Ok(guard) => guard,
        Err(error) => return error.into_response(),
    };
    let marker_size = state.backend.head(&tenant, &marker).await.ok().flatten().map(|meta| meta.size).unwrap_or(0);
    if let Err(error) = state.quotas.release_write(&state, &tenant, quota_org.as_deref(), marker_size).await {
        return error.into_response();
    }
    match state.backend.delete(&tenant, &marker).await {
        Ok(true) => {}
        Ok(false) => {
            state.quotas.compensate_release(&tenant, quota_org.as_deref(), marker_size).await;
        }
        Err(error) => {
            state.quotas.compensate_release(&tenant, quota_org.as_deref(), marker_size).await;
            return backend_error(error);
        }
    }
    Json(json!({
        "ok": true,
        "bucket": bucket,
        "deletedObjects": objects.len(),
    }))
    .into_response()
}

async fn list_objects(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path(bucket): Path<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    let query = QueryParams::parse(raw.as_deref());
    let prefix = query.js_string("prefix");
    if !prefix.is_empty() {
        let trimmed = prefix.strip_suffix('/').unwrap_or(&prefix);
        if let Some(error) = validate_ocs_key(trimmed) {
            return error_response(StatusCode::BAD_REQUEST, "invalid_prefix", Some(error), None);
        }
    }
    let delimiter = query.js_string("delimiter");
    if delimiter.chars().count() > 1 {
        return error_response(StatusCode::BAD_REQUEST, "invalid_delimiter", None, None);
    }
    let limit = match parse_limit(&query) {
        Ok(limit) => limit,
        Err(error) => return error.into_response(),
    };
    let cursor = match decode_cursor(query.single("cursor")) {
        Ok(cursor) => cursor,
        Err(error) => return error.into_response(),
    };
    let internal_prefix = if bucket == DEFAULT_BUCKET {
        prefix.clone()
    } else {
        format!("{OCS_PREFIX}{bucket}/{prefix}")
    };
    let page = match state
        .backend
        .list(&tenant, &internal_prefix, limit, cursor.as_deref())
        .await
    {
        Ok(page) => page,
        Err(error) => return backend_error(error),
    };
    let ListPage {
        objects: page_objects,
        next_cursor,
    } = page;
    let marker = marker_key(&bucket);
    let mut objects = Vec::new();
    let mut common_prefixes = std::collections::BTreeSet::new();
    for object in page_objects {
        if object.key == marker || (bucket == DEFAULT_BUCKET && object.key.starts_with(OCS_PREFIX))
        {
            continue;
        }
        let key = user_key(&bucket, &object.key);
        if !delimiter.is_empty() && key.len() >= prefix.len() {
            if let Some(relative) = key[prefix.len()..].find(&delimiter) {
                let index = prefix.len() + relative;
                common_prefixes.insert(key[..index + delimiter.len()].to_string());
                continue;
            }
        }
        objects.push(public_meta(&bucket, &object));
    }
    let mut body = Map::new();
    body.insert("bucket".into(), Value::String(bucket));
    body.insert("prefix".into(), Value::String(prefix));
    if !delimiter.is_empty() {
        body.insert("delimiter".into(), Value::String(delimiter));
    }
    body.insert("objects".into(), Value::Array(objects));
    body.insert(
        "commonPrefixes".into(),
        Value::Array(common_prefixes.into_iter().map(Value::String).collect()),
    );
    body.insert("nextCursor".into(), encode_cursor(next_cursor.as_deref()));
    Json(Value::Object(body)).into_response()
}

async fn copy_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    let source_bucket = js_string_or(body.get("sourceBucket"), &bucket);
    if let Err(response) = require_bucket(&state, &tenant, &source_bucket).await {
        return response;
    }
    let source_key = js_string(body.get("sourceKey"));
    let destination_key = js_string(body.get("destinationKey"));
    if let Some(error) = validate_ocs_key(&source_key) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_source_key",
            Some(error),
            None,
        );
    }
    if let Some(error) = validate_ocs_key(&destination_key) {
        return error_response(
            StatusCode::BAD_REQUEST,
            "invalid_destination_key",
            Some(error),
            None,
        );
    }
    let source = match state
        .backend
        .get(&tenant, &internal_key(&source_bucket, &source_key))
        .await
    {
        Ok(Some(source)) => source,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "source_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    let content_type = match body.get("contentType") {
        None => source.meta.content_type.clone(),
        Some(value) => js_coerce_string(Some(value))
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_lowercase(),
    };
    if let Err(error) = ensure_allowed_type(&state, &content_type) {
        return error.into_response();
    }
    let checksum = checksum_hex(&source.body);
    match put_object(
        &state,
        &tenant,
        quota_org.as_deref(),
        &bucket,
        &destination_key,
        &source.body,
        &content_type,
        Some(&checksum),
    )
    .await
    {
        Ok((meta, created)) => {
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (
                status,
                Json(json!({
                    "bucket": bucket,
                    "object": public_meta(&bucket, &meta),
                    "source": { "bucket": source_bucket, "key": source_key },
                })),
            )
                .into_response()
        }
        Err(error) => error.into_response(),
    }
}

async fn put_object_handler(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path((bucket, key)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    if let Some(error) = validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    if content_length_exceeds(&headers, state.config.max_object_bytes) {
        return error_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "object_too_large",
            None,
            None,
        );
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
    if let Err(error) = ensure_allowed_type(&state, &content_type) {
        return error.into_response();
    }
    let checksum = {
        let primary = header(&headers, "x-object-checksum-sha256").to_lowercase();
        if primary.is_empty() {
            header(&headers, "x-amz-checksum-sha256").to_lowercase()
        } else {
            primary
        }
    };
    match put_object(
        &state,
        &tenant,
        quota_org.as_deref(),
        &bucket,
        &key,
        &bytes,
        &content_type,
        if checksum.is_empty() {
            None
        } else {
            Some(checksum.as_str())
        },
    )
    .await
    {
        Ok((meta, created)) => {
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            let mut response = (
                status,
                Json(json!({ "bucket": bucket, "object": public_meta(&bucket, &meta) })),
            )
                .into_response();
            set_header(&mut response, "etag", &format!("\"{}\"", meta.etag));
            response
        }
        Err(error) => error.into_response(),
    }
}

async fn get_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path((bucket, key)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    if let Some(error) = validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let target = internal_key(&bucket, &key);
    let meta = match state.backend.head(&tenant, &target).await {
        Ok(Some(meta)) => meta,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    let etag = format!("\"{}\"", meta.etag);
    let if_none_match = header(&headers, "if-none-match");
    if !if_none_match.is_empty()
        && (if_none_match == "*"
            || if_none_match
                .split(',')
                .map(str::trim)
                .any(|value| value == etag))
    {
        return StatusCode::NOT_MODIFIED.into_response();
    }
    let if_match = header(&headers, "if-match");
    if !if_match.is_empty()
        && if_match != "*"
        && !if_match
            .split(',')
            .map(str::trim)
            .any(|value| value == etag)
    {
        return error_response(
            StatusCode::PRECONDITION_FAILED,
            "precondition_failed",
            None,
            None,
        );
    }
    let range_header = header(&headers, "range");
    if range_header.is_empty() {
        let object = match state.backend.get(&tenant, &target).await {
            Ok(Some(object)) => object,
            Ok(None) => {
                return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None)
            }
            Err(error) => return backend_error(error),
        };
        return range_response(StatusCode::OK, &bucket, &object.meta, object.body, None);
    }
    let Some((start, end)) = parse_range(&range_header, meta.size) else {
        return invalid_range(meta.size);
    };
    let object = match state.backend.get_range(&tenant, &target, start, end).await {
        Ok(Some(object)) => object,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    let end = start
        .saturating_add(object.body.len().saturating_sub(1) as u64)
        .min(object.meta.size.saturating_sub(1));
    range_response(
        StatusCode::PARTIAL_CONTENT,
        &bucket,
        &object.meta,
        object.body,
        Some((start, end)),
    )
}

async fn head_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path((bucket, key)): Path<(String, String)>,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    if let Some(error) = validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    match state
        .backend
        .head(&tenant, &internal_key(&bucket, &key))
        .await
    {
        Ok(Some(meta)) => {
            let mut response = StatusCode::OK.into_response();
            for (name, value) in meta_headers(&bucket, &meta) {
                if let Ok(header_name) = name.parse::<axum::http::HeaderName>() {
                    if let Ok(header_value) = axum::http::HeaderValue::from_str(&value) {
                        response.headers_mut().insert(header_name, header_value);
                    }
                }
            }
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
    Path((bucket, key)): Path<(String, String)>,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    if let Some(error) = validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let target = internal_key(&bucket, &key);
    let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &target).await {
        Ok(guard) => guard,
        Err(error) => return error.into_response(),
    };
    let size = match state.backend.head(&tenant, &target).await {
        Ok(Some(meta)) => meta.size,
        Ok(None) => return error_response(StatusCode::NOT_FOUND, "object_not_found", None, None),
        Err(error) => return backend_error(error),
    };
    if let Err(error) = state.quotas.release_write(&state, &tenant, quota_org.as_deref(), size).await {
        return error.into_response();
    }
    match state.backend.delete(&tenant, &target).await {
        Ok(true) => Json(json!({ "ok": true, "bucket": bucket, "key": key })).into_response(),
        Ok(false) => {
            state.quotas.compensate_release(&tenant, quota_org.as_deref(), size).await;
            error_response(StatusCode::NOT_FOUND, "object_not_found", None, None)
        }
        Err(error) => {
            state.quotas.compensate_release(&tenant, quota_org.as_deref(), size).await;
            backend_error(error)
        }
    }
}

async fn presign_object(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Extension(QuotaOrg(quota_org)): Extension<QuotaOrg>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    let key = js_string(body.get("key"));
    if let Some(error) = validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    let method = {
        let method = js_string(body.get("method"));
        if method.is_empty() {
            "GET".to_string()
        } else {
            method.to_uppercase()
        }
    };
    if !matches!(method.as_str(), "GET" | "PUT" | "DELETE" | "HEAD") {
        return error_response(StatusCode::BAD_REQUEST, "invalid_method", None, None);
    }
    let expires_in = match parse_expires(body.get("expiresIn")) {
        Ok(expires_in) => expires_in,
        Err(error) => return error.into_response(),
    };
    let payload = PresignPayload {
        quota_org: quota_org.or_else(|| tenant.strip_prefix("org:").map(str::to_string)),
        tenant,
        bucket: bucket.clone(),
        key: key.clone(),
        method: method.clone(),
        exp: chrono::Utc::now().timestamp() + expires_in as i64,
        nonce: Uuid::new_v4().to_string(),
    };
    let token = create_presign_token(&payload, &state.config.presign_secret);
    Json(json!({
        "url": format!(
            "{}/v1/ocs/signed?token={}",
            state.config.public_base_url,
            encode_uri_component(&token)
        ),
        "bucket": bucket,
        "key": key,
        "method": method,
        "expiresIn": expires_in,
    }))
    .into_response()
}

async fn create_multipart(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path(bucket): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    let key = js_string(body.get("key"));
    if let Some(error) = validate_ocs_key(&key) {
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
    if let Err(error) = ensure_allowed_type(&state, &content_type) {
        return error.into_response();
    }
    match state
        .backend
        .create_multipart(&tenant, &internal_key(&bucket, &key), &content_type)
        .await
    {
        Ok(upload_id) => (
            StatusCode::CREATED,
            Json(json!({
                "uploadId": upload_id,
                "bucket": bucket,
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
    Path((bucket, upload_id, part)): Path<(String, String, String)>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
    body: Body,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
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
    if let Some(error) = validate_ocs_key(&key) {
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
        .upload_part(
            &tenant,
            &upload_id,
            &internal_key(&bucket, &key),
            part_number,
            &bytes,
        )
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
    Path((bucket, upload_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let body = match read_json(&headers, body, state.config.max_object_bytes).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    let bucket_meta = match require_bucket(&state, &tenant, &bucket).await {
        Ok(meta) => Some(meta),
        Err(response) => return response,
    };
    let key = js_string(body.get("key"));
    if let Some(error) = validate_ocs_key(&key) {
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
    // Quota gate (#97): parts are capped individually at max_object_bytes,
    // but up to 10,000 of them are accepted — their SUM was never checked.
    // Compute the final object size from the stored part metadata and run
    // the same tenant/bucket checks as the PUT path, before assembling.
    let target = internal_key(&bucket, &key);
    let part_sizes = match state.backend.part_sizes(&tenant, &upload_id, &target).await {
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
    let _mutation = match state.quotas.acquire_key_mutation(&tenant, quota_org.as_deref(), &target).await {
        Ok(guard) => guard,
        Err(error) => return error.into_response(),
    };
    let existing = match state.backend.head(&tenant, &target).await {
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
                if let Err(abort_error) = state.backend.abort_multipart(&tenant, &upload_id, &target).await {
                    tracing::warn!("[storage] abort of tenant-quota-exceeding upload {upload_id} failed: {abort_error}");
                }
            }
            return error.into_response();
        }
    };
    let (_, bucket_bytes) = match bucket_stats(&state, &tenant, &bucket).await {
        Ok(stats) => stats,
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            return error.into_response();
        }
    };
    if !admission.quota.unlimited {
        if let Some(quota_bytes) = bucket_meta
            .and_then(|meta| meta.quota_bytes)
            .filter(|quota| *quota > 0)
        {
            let bucket_next = bucket_bytes
                .saturating_sub(existing_size)
                .saturating_add(final_size);
            if bucket_next > quota_bytes {
                state.quotas.compensate_write(&admission).await;
                if let Err(error) = state.backend.abort_multipart(&tenant, &upload_id, &target).await {
                    tracing::warn!("[storage] abort of bucket-quota-exceeding upload {upload_id} failed: {error}");
                }
                return error_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "bucket_quota_exceeded",
                    Some(format!("bucket quota is {quota_bytes} bytes")),
                    Some(json!({ "usedBytes": bucket_bytes, "quotaBytes": quota_bytes })),
                );
            }
        }
    }
    match state
        .backend
        .complete_multipart(&tenant, &upload_id, &target, &clean)
        .await
    {
        Ok(meta) => (
            StatusCode::CREATED,
            Json(json!({
                "bucket": bucket,
                "object": public_meta(&bucket, &meta),
            })),
        )
            .into_response(),
        Err(error) => {
            state.quotas.compensate_write(&admission).await;
            backend_error(error)
        }
    }
}

async fn abort_multipart(
    State(state): State<AppState>,
    Extension(Tenant(tenant)): Extension<Tenant>,
    Path((bucket, upload_id)): Path<(String, String)>,
    RawQuery(raw): RawQuery,
) -> Response {
    if let Err(response) = require_bucket(&state, &tenant, &bucket).await {
        return response;
    }
    let query = QueryParams::parse(raw.as_deref());
    let key = query.js_string("key");
    if let Some(error) = validate_ocs_key(&key) {
        return error_response(StatusCode::BAD_REQUEST, "invalid_key", Some(error), None);
    }
    match state
        .backend
        .abort_multipart(&tenant, &upload_id, &internal_key(&bucket, &key))
        .await
    {
        Ok(()) => Json(json!({ "ok": true })).into_response(),
        Err(error) => backend_error(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backend::{Backend, FileBackend};
    use crate::config::Config;
    use axum::body::Body;
    use axum::http::Request as HttpRequest;
    use tower::ServiceExt;

    fn quota_app(tenant_quota_bytes: u64) -> (axum::Router, Backend, tempfile::TempDir) {
        let dir = tempfile::tempdir().expect("temp dir");
        let backend = Backend::Fs(FileBackend::new(dir.path()).expect("fs backend"));
        let mut config = Config::for_test();
        config.tenant_quota_bytes = tenant_quota_bytes;
        (crate::api::build_app(backend.clone(), config), backend, dir)
    }

    async fn call(
        app: &axum::Router,
        method: &str,
        uri: &str,
        body: Vec<u8>,
        content_type: &str,
    ) -> (StatusCode, Value) {
        let request = HttpRequest::builder()
            .method(method)
            .uri(uri)
            .header("x-synapseone-org", "org-qa")
            .header("content-type", content_type)
            .body(Body::from(body))
            .unwrap();
        let response = app.clone().oneshot(request).await.expect("oneshot");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap_or_default();
        let json: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, json)
    }

    async fn json_call(
        app: &axum::Router,
        method: &str,
        uri: &str,
        body: Value,
    ) -> (StatusCode, Value) {
        call(
            app,
            method,
            uri,
            serde_json::to_vec(&body).unwrap(),
            "application/json",
        )
        .await
    }

    /// Create an upload, push the given parts, and return
    /// (upload_id, validated parts for the complete call).
    async fn upload_parts(
        app: &axum::Router,
        bucket: &str,
        key: &str,
        parts: &[&[u8]],
    ) -> (String, Vec<(u64, String)>) {
        let (status, body) = json_call(
            app,
            "POST",
            &format!("/v1/ocs/buckets/{bucket}/uploads"),
            json!({ "key": key, "contentType": "application/octet-stream" }),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "create upload failed: {body}");
        let upload_id = body["uploadId"].as_str().unwrap().to_string();
        let mut clean = Vec::new();
        for (index, part) in parts.iter().enumerate() {
            let part_number = index as u64 + 1;
            let (status, body) = call(
                app,
                "PUT",
                &format!(
                    "/v1/ocs/buckets/{bucket}/uploads/{upload_id}/parts/{part_number}?key={key}"
                ),
                part.to_vec(),
                "application/octet-stream",
            )
            .await;
            assert_eq!(status, StatusCode::OK, "upload part failed: {body}");
            clean.push((part_number, body["etag"].as_str().unwrap().to_string()));
        }
        (upload_id, clean)
    }

    async fn complete_upload(
        app: &axum::Router,
        bucket: &str,
        key: &str,
        upload_id: &str,
        clean: Vec<(u64, String)>,
    ) -> (StatusCode, Value) {
        let parts: Vec<Value> = clean
            .into_iter()
            .map(|(number, etag)| json!({ "partNumber": number, "etag": etag }))
            .collect();
        json_call(
            app,
            "POST",
            &format!("/v1/ocs/buckets/{bucket}/uploads/{upload_id}/complete"),
            json!({ "key": key, "parts": parts }),
        )
        .await
    }

    #[tokio::test]
    async fn multipart_complete_rejects_tenant_quota_overflow() {
        let (app, backend, _dir) = quota_app(100);
        // 60 + 60 bytes across two parts: each part passes the per-part
        // limit, but the assembled object exceeds the 100-byte tenant quota.
        let (upload_id, clean) =
            upload_parts(&app, "default", "big.bin", &[&[7u8; 60], &[7u8; 60]]).await;
        let (status, body) = complete_upload(&app, "default", "big.bin", &upload_id, clean).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
        assert_eq!(body["error"], "quota_exceeded");
        assert_eq!(body["details"]["quotaBytes"], json!(100));
        // The rejected upload is aborted: parts are gone and no object exists.
        assert!(backend
            .part_sizes("org:org-qa", &upload_id, "default/big.bin")
            .await
            .is_err());
        let (status, _) = call(
            &app,
            "GET",
            "/v1/ocs/buckets/default/objects/big.bin",
            Vec::new(),
            "application/octet-stream",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn multipart_complete_rejects_bucket_quota_overflow() {
        // Tenant quota is generous; the bucket's own quota is the binding one.
        let (app, backend, _dir) = quota_app(1024 * 1024);
        let (status, body) = json_call(
            &app,
            "POST",
            "/v1/ocs/buckets",
            json!({ "name": "tiny", "quotaBytes": 1024 }),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "create bucket failed: {body}");
        let (upload_id, clean) =
            upload_parts(&app, "tiny", "video.bin", &[&[7u8; 600], &[7u8; 600]]).await;
        let (status, body) = complete_upload(&app, "tiny", "video.bin", &upload_id, clean).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
        assert_eq!(body["error"], "bucket_quota_exceeded");
        assert_eq!(body["details"]["quotaBytes"], json!(1024));
        assert!(backend
            .part_sizes("org:org-qa", &upload_id, "tiny/video.bin")
            .await
            .is_err());
        let (status, _) = call(
            &app,
            "GET",
            "/v1/ocs/buckets/tiny/objects/video.bin",
            Vec::new(),
            "application/octet-stream",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn multipart_complete_under_quota_still_succeeds() {
        let (app, backend, _dir) = quota_app(1024);
        let (upload_id, clean) =
            upload_parts(&app, "default", "small.bin", &[&[1u8; 10], &[2u8; 20]]).await;
        let (status, body) = complete_upload(&app, "default", "small.bin", &upload_id, clean).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert_eq!(body["object"]["size"], json!(30));
        // Parts are consumed by a successful complete.
        assert!(backend
            .part_sizes("org:org-qa", &upload_id, "default/small.bin")
            .await
            .is_err());
        let (status, _) = call(
            &app,
            "GET",
            "/v1/ocs/buckets/default/objects/small.bin",
            Vec::new(),
            "application/octet-stream",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn corrupt_object_metadata_is_a_backend_error_not_a_missing_object() {
        // A filesystem or corruption problem must surface as 502
        // backend_error, not masquerade as a clean 404 (#100).
        let (app, backend, _dir) = quota_app(1024 * 1024);
        let Backend::Fs(fs) = &backend else {
            unreachable!("quota_app builds the fs backend");
        };
        let meta_path = fs
            .root()
            .join("meta")
            .join(crate::backend::tenant_segment("org:org-qa"))
            .join(format!("{}.json", checksum_hex(b"corrupt.bin")));
        tokio::fs::create_dir_all(meta_path.parent().unwrap())
            .await
            .expect("meta dir");
        tokio::fs::write(&meta_path, b"{not valid json")
            .await
            .expect("corrupt meta");

        let (status, _) = call(
            &app,
            "HEAD",
            "/v1/ocs/buckets/default/objects/corrupt.bin",
            Vec::new(),
            "application/octet-stream",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        let (status, body) = call(
            &app,
            "GET",
            "/v1/ocs/buckets/default/objects/corrupt.bin",
            Vec::new(),
            "application/octet-stream",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert_eq!(body["error"], "backend_error");
        assert!(
            body["message"]
                .as_str()
                .is_some_and(|message| message.contains("corrupt metadata")),
            "{body}"
        );
    }

    #[tokio::test]
    async fn missing_object_metadata_still_reads_as_not_found() {
        // Only a genuinely absent object answers 404.
        let (app, _backend, _dir) = quota_app(1024 * 1024);
        let (status, body) = call(
            &app,
            "GET",
            "/v1/ocs/buckets/default/objects/never-written.bin",
            Vec::new(),
            "application/octet-stream",
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    }
}
