// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! IAM-backed organization storage quotas for SynapseOCS.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::http::StatusCode;
use reqwest::Client;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, OwnedMutexGuard};
use uuid::Uuid;

use crate::config::{Config, MAX_TENANT_QUOTA_BYTES};
use crate::util::ApiError;
use crate::AppState;

#[derive(Clone, Debug)]
pub struct EffectiveStorageQuota {
    pub bytes: u64,
    pub unlimited: bool,
    pub org_id: Option<String>,
    pub account_ids: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct WriteAdmission {
    pub quota: EffectiveStorageQuota,
    pub reserved_delta: Option<i64>,
}

#[derive(Clone, Debug)]
struct StorageReservation {
    allowed: bool,
    used_bytes: u64,
    quota_bytes: u64,
}

pub struct KeyMutationGuard {
    resolver: OrgQuotaResolver,
    _local: Option<OwnedMutexGuard<()>>,
    org_id: Option<String>,
    key_hash: Option<String>,
    token: String,
    released: Arc<AtomicBool>,
}

impl Drop for KeyMutationGuard {
    fn drop(&mut self) {
        if self.released.swap(true, Ordering::SeqCst) {
            return;
        }
        let resolver = self.resolver.clone();
        let org_id = self.org_id.clone();
        let key_hash = self.key_hash.clone();
        let token = self.token.clone();
        tokio::spawn(async move {
            if let (Some(org_id), Some(key_hash)) = (org_id, key_hash) {
                if let Err(error) = resolver.release_key_lock(&org_id, &key_hash, &token).await {
                    tracing::warn!("[storage] failed to release mutation lock: {error:?}");
                }
            }
        });
    }
}

#[derive(Clone)]
struct CachedQuota {
    quota: EffectiveStorageQuota,
    at: Instant,
    stale: bool,
}

#[derive(Clone)]
pub struct OrgQuotaResolver {
    client: Client,
    iam_base: String,
    internal_secret: String,
    default_bytes: u64,
    ttl: Duration,
    cache: Arc<Mutex<HashMap<String, CachedQuota>>>,
    local_locks: Arc<Mutex<HashMap<String, Arc<Mutex<()>>>>>,
}

impl OrgQuotaResolver {
    pub fn from_config(config: &Config) -> Self {
        Self::new(
            config.iam_service_url.clone(),
            config.internal_secret.clone(),
            config.tenant_quota_bytes,
            config.quota_cache_ms,
        )
    }

    pub fn new(iam_base: String, internal_secret: String, default_bytes: u64, quota_cache_ms: u64) -> Self {
        Self {
            client: Client::new(),
            iam_base: iam_base.trim_end_matches('/').to_string(),
            internal_secret,
            default_bytes,
            ttl: Duration::from_millis(quota_cache_ms),
            cache: Arc::new(Mutex::new(HashMap::new())),
            local_locks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn fallback(&self) -> EffectiveStorageQuota {
        EffectiveStorageQuota {
            bytes: self.default_bytes,
            unlimited: false,
            org_id: None,
            account_ids: Vec::new(),
        }
    }

    pub async fn effective_for_attribution(&self, tenant: &str, quota_org: Option<&str>) -> EffectiveStorageQuota {
        let quota_tenant = quota_org.map(|org| format!("org:{org}"));
        self.effective(quota_tenant.as_deref().unwrap_or(tenant)).await
    }

    async fn acquire_key_lock(&self, org_id: &str, key_hash: &str, token: &str) -> Result<bool, ApiError> {
        let mut request = self.client
            .post(format!("{}/internal/storage/lock/acquire", self.iam_base))
            .timeout(Duration::from_secs(2))
            .json(&serde_json::json!({
                "orgId": org_id, "keyHash": key_hash, "token": token, "ttlSeconds": 60
            }));
        if !self.internal_secret.is_empty() {
            request = request.header("x-synapseone-internal", self.internal_secret.clone());
        }
        let response = request.send().await.map_err(|_| Self::quota_unavailable())?;
        if !response.status().is_success() {
            return Err(Self::quota_unavailable());
        }
        let body: Value = response.json().await.map_err(|_| Self::quota_unavailable())?;
        body.get("acquired").and_then(Value::as_bool).ok_or_else(Self::quota_unavailable)
    }

    async fn release_key_lock(&self, org_id: &str, key_hash: &str, token: &str) -> Result<(), ApiError> {
        let mut request = self.client
            .post(format!("{}/internal/storage/lock/release", self.iam_base))
            .timeout(Duration::from_secs(2))
            .json(&serde_json::json!({ "orgId": org_id, "keyHash": key_hash, "token": token }));
        if !self.internal_secret.is_empty() {
            request = request.header("x-synapseone-internal", self.internal_secret.clone());
        }
        let response = request.send().await.map_err(|_| Self::quota_unavailable())?;
        if !response.status().is_success() {
            return Err(Self::quota_unavailable());
        }
        Ok(())
    }

    pub async fn acquire_key_mutation(
        &self,
        tenant: &str,
        quota_org: Option<&str>,
        key: &str,
    ) -> Result<KeyMutationGuard, ApiError> {
        let local_key = format!("{tenant}\0{key}");
        let local = {
            let mut locks = self.local_locks.lock().await;
            locks.entry(local_key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
        };
        let local_guard = local.lock_owned().await;
        let org_id = quota_org.map(str::to_string)
            .or_else(|| tenant.strip_prefix("org:").map(str::to_string));
        let mut key_hash = None;
        let mut token = None;
        if let Some(org_id) = &org_id {
            if self.iam_base.is_empty() {
                return Ok(KeyMutationGuard {
                    resolver: self.clone(),
                    _local: Some(local_guard),
                    org_id: None,
                    key_hash: None,
                    token: String::new(),
                    released: Arc::new(AtomicBool::new(false)),
                });
            }
            let digest = Sha256::digest(local_key.as_bytes());
            let hash = hex::encode(digest);
            let lock_token = Uuid::new_v4().to_string();
            if !self.acquire_key_lock(org_id, &hash, &lock_token).await? {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "storage_mutation_busy",
                    "another storage mutation is in progress for this object",
                ).with_details(serde_json::json!({ "retryAfterSeconds": 1 })));
            }
            key_hash = Some(hash);
            token = Some(lock_token);
        }
        Ok(KeyMutationGuard {
            resolver: self.clone(),
            _local: Some(local_guard),
            org_id,
            key_hash,
            token: token.unwrap_or_default(),
            released: Arc::new(AtomicBool::new(false)),
        })
    }

    fn quota_unavailable() -> ApiError {
        ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "quota_unavailable", "quota store unavailable")
    }

    /// Resolve the org-wide OCS quota. Account/user-scoped legacy tenants keep
    /// the deployment default. IAM outages use a cached value when available,
    /// otherwise the existing global quota, so storage remains available.
    pub async fn effective(&self, tenant: &str) -> EffectiveStorageQuota {
        let Some(org_id) = tenant.strip_prefix("org:") else {
            return self.fallback();
        };
        if org_id.is_empty() || self.iam_base.is_empty() {
            return self.fallback();
        }

        {
            let cache = self.cache.lock().await;
            if let Some(cached) = cache.get(org_id) {
                let fresh = !cached.stale && self.ttl > Duration::ZERO && cached.at.elapsed() < self.ttl;
                let negative_cache = cached.stale && cached.at.elapsed() < Duration::from_secs(5);
                if fresh || negative_cache {
                    return cached.quota.clone();
                }
            }
        }

        let encoded_org = url::form_urlencoded::byte_serialize(org_id.as_bytes()).collect::<String>();
        let url = format!(
            "{}/internal/quotas?orgId={}&service=ocs",
            self.iam_base, encoded_org
        );
        let mut request = self.client.get(url).timeout(Duration::from_secs(2));
        if !self.internal_secret.is_empty() {
            request = request.header("x-synapseone-internal", self.internal_secret.clone());
        }
        let parsed = match request.send().await {
            Ok(response) if response.status().is_success() => match response.json::<Value>().await {
                Ok(body) => parse_effective(&body, self.default_bytes),
                Err(_) => None,
            },
            _ => None,
        };
        let stale = parsed.is_none();
        let mut quota = match parsed {
            Some(quota) => quota,
            None => {
                let cache = self.cache.lock().await;
                cache
                    .get(org_id)
                    .map(|cached| cached.quota.clone())
                    .unwrap_or_else(|| self.fallback())
            }
        };
        if quota.org_id.is_none() {
            quota.org_id = Some(org_id.to_string());
        }
        self.cache.lock().await.insert(
            org_id.to_string(),
            CachedQuota { quota: quota.clone(), at: Instant::now(), stale },
        );
        quota
    }

    async fn aggregate_usage(
        &self,
        state: &AppState,
        tenant: &str,
        quota: &EffectiveStorageQuota,
    ) -> Result<u64, ApiError> {
        let mut namespaces = HashSet::new();
        namespaces.insert(tenant.to_string());
        if let Some(org_id) = &quota.org_id {
            namespaces.insert(format!("org:{org_id}"));
        }
        for account_id in &quota.account_ids {
            namespaces.insert(format!("account:{account_id}"));
        }
        let mut used = 0_u64;
        for namespace in namespaces {
            let (_, bytes) = state.backend.usage(&namespace).await.map_err(ApiError::backend)?;
            used = used.saturating_add(bytes);
        }
        Ok(used)
    }

    async fn reserve(
        &self,
        quota: &EffectiveStorageQuota,
        delta: i64,
        observed_used: u64,
    ) -> Result<StorageReservation, ()> {
        let Some(org_id) = quota.org_id.as_deref() else { return Err(()) };
        if self.iam_base.is_empty() {
            return Err(());
        }
        let mut request = self.client
            .post(format!("{}/internal/storage/quota/reserve", self.iam_base))
            .timeout(Duration::from_secs(2))
            .json(&serde_json::json!({ "orgId": org_id, "delta": delta, "observedUsed": observed_used }));
        if !self.internal_secret.is_empty() {
            request = request.header("x-synapseone-internal", self.internal_secret.clone());
        }
        let response = request.send().await.map_err(|_| ())?;
        if !response.status().is_success() {
            return Err(());
        }
        let body: Value = response.json().await.map_err(|_| ())?;
        if body.get("allowed").and_then(Value::as_bool) != Some(true) {
            return Ok(StorageReservation {
                allowed: false,
                used_bytes: body.get("usedBytes").and_then(Value::as_u64).unwrap_or(observed_used),
                quota_bytes: body.get("quotaBytes").and_then(Value::as_u64).unwrap_or(quota.bytes),
            });
        }
        Ok(StorageReservation {
            allowed: true,
            used_bytes: body.get("usedBytes").and_then(Value::as_u64).unwrap_or(observed_used),
            quota_bytes: body.get("quotaBytes").and_then(Value::as_u64).unwrap_or(quota.bytes),
        })
    }

    fn quota_error(used_bytes: u64, quota_bytes: u64) -> ApiError {
        ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "quota_exceeded",
            format!("tenant quota is {quota_bytes} bytes"),
        )
        .with_details(serde_json::json!({ "usedBytes": used_bytes, "quotaBytes": quota_bytes }))
    }

    pub async fn admit_write(
        &self,
        state: &AppState,
        tenant: &str,
        quota_org: Option<&str>,
        existing_size: u64,
        new_size: u64,
    ) -> Result<WriteAdmission, ApiError> {
        let quota = self.effective_for_attribution(tenant, quota_org).await;
        let used = self.aggregate_usage(state, tenant, &quota).await?;
        let delta = new_size as i64 - existing_size as i64;
        if delta == 0 {
            return Ok(WriteAdmission { quota, reserved_delta: None });
        }
        match self.reserve(&quota, delta, used).await {
            Ok(reservation) if reservation.allowed => Ok(WriteAdmission { quota, reserved_delta: Some(delta) }),
            Ok(reservation) => Err(Self::quota_error(reservation.used_bytes, reservation.quota_bytes)),
            Err(()) if self.iam_base.is_empty() => {
                let next = used.saturating_sub(existing_size).saturating_add(new_size);
                if !quota.unlimited && next > quota.bytes {
                    Err(Self::quota_error(used, quota.bytes))
                } else {
                    Ok(WriteAdmission { quota, reserved_delta: None })
                }
            }
            Err(()) => Err(Self::quota_unavailable()),
        }
    }

    pub async fn compensate_write(&self, admission: &WriteAdmission) {
        let Some(delta) = admission.reserved_delta else { return };
        if let Err(error) = self.reserve(&admission.quota, -delta, 0).await {
            tracing::warn!("[storage] failed to compensate quota reservation: {error:?}");
        }
    }

    pub async fn release_write(
        &self,
        state: &AppState,
        tenant: &str,
        quota_org: Option<&str>,
        size: u64,
    ) -> Result<(), ApiError> {
        if size == 0 {
            return Ok(());
        }
        let quota = self.effective_for_attribution(tenant, quota_org).await;
        let used = self.aggregate_usage(state, tenant, &quota).await?;
        if self.iam_base.is_empty() {
            return Ok(());
        }
        self.reserve(&quota, -(size as i64), used).await.map_err(|_| Self::quota_unavailable())?;
        Ok(())
    }

    pub async fn compensate_release(&self, tenant: &str, quota_org: Option<&str>, size: u64) {
        if size == 0 { return; }
        let quota = self.effective_for_attribution(tenant, quota_org).await;
        if let Err(error) = self.reserve(&quota, size as i64, 0).await {
            tracing::warn!("[storage] failed to compensate delete release: {error:?}");
        }
    }
}

fn parse_effective(body: &Value, default_bytes: u64) -> Option<EffectiveStorageQuota> {
    if body.get("service").and_then(Value::as_str) != Some("ocs") {
        return None;
    }
    let unlimited = body.get("unlimited").and_then(Value::as_bool) == Some(true);
    let bytes = body
        .get("storageQuotaBytes")
        .and_then(Value::as_u64)
        .filter(|value| (1024..=MAX_TENANT_QUOTA_BYTES).contains(value))
        .unwrap_or(default_bytes);
    let account_ids = body
        .get("storageAccountIds")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    Some(EffectiveStorageQuota { bytes, unlimited, org_id: None, account_ids })
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::matchers::{method, query_param};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn resolves_org_override_and_unlimited_from_iam() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(query_param("orgId", "org-1"))
            .and(query_param("service", "ocs"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "service": "ocs", "storageQuotaBytes": 2_684_354_560_u64, "unlimited": false,
                "storageAccountIds": ["acc-1", "acc-2"]
            })))
            .mount(&server)
            .await;
        let resolver = OrgQuotaResolver::new(server.uri(), String::new(), 5_368_709_120, 30_000);
        let quota = resolver.effective("org:org-1").await;
        assert_eq!(quota.bytes, 2_684_354_560);
        assert!(!quota.unlimited);
        assert_eq!(quota.account_ids, vec!["acc-1".to_string(), "acc-2".to_string()]);

        Mock::given(method("GET"))
            .and(query_param("orgId", "org-2"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "service": "ocs", "storageQuotaBytes": 5_368_709_120_u64, "unlimited": true
            })))
            .mount(&server)
            .await;
        let quota = resolver.effective("org:org-2").await;
        assert!(quota.unlimited);
    }

    #[tokio::test]
    async fn aggregates_org_and_account_namespaces_without_merging_storage() {
        let dir = tempfile::tempdir().unwrap();
        let backend = crate::Backend::Fs(crate::FileBackend::new(dir.path()).unwrap());
        let config = Config::for_test();
        let resolver = OrgQuotaResolver::new(String::new(), String::new(), 5_368_709_120, 30_000);
        let state = AppState { backend, config, quotas: resolver.clone() };
        state.backend.put("org:org-1", "a", b"1234567890", "application/octet-stream", None).await.unwrap();
        state.backend.put("account:acc-1", "b", b"12345678901234567890", "application/octet-stream", None).await.unwrap();
        state.backend.put("account:acc-2", "c", b"123456789012345678901234567890", "application/octet-stream", None).await.unwrap();
        let quota = EffectiveStorageQuota {
            bytes: 5_368_709_120,
            unlimited: false,
            org_id: Some("org-1".into()),
            account_ids: vec!["acc-1".into(), "acc-2".into()],
        };
        assert_eq!(resolver.aggregate_usage(&state, "account:acc-1", &quota).await.unwrap(), 60);
    }

    #[tokio::test]
    async fn iam_outages_are_negatively_cached() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .respond_with(ResponseTemplate::new(503))
            .mount(&server)
            .await;
        let resolver = OrgQuotaResolver::new(server.uri(), String::new(), 5_368_709_120, 30_000);
        assert_eq!(resolver.effective("org:missing").await.bytes, 5_368_709_120);
        assert_eq!(resolver.effective("org:missing").await.bytes, 5_368_709_120);
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn account_tenants_and_iam_outages_keep_the_global_default() {
        let server = MockServer::start().await;
        let resolver = OrgQuotaResolver::new(server.uri(), String::new(), 5_368_709_120, 30_000);
        assert_eq!(resolver.effective("account:acc-1").await.bytes, 5_368_709_120);
        assert_eq!(resolver.effective("org:missing").await.bytes, 5_368_709_120);
    }
}
