// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! SynapseLDS: datasources, attributes, records and NGSI-LD entities.

use crate::client::{query_string, segment, Client, Request};
use crate::error::Result;
use http::header::{HeaderName, HeaderValue, ACCEPT};
use http::Method;
use serde_json::{json, Value};

/// LDS service handle.
#[derive(Clone)]
pub struct LdsService {
    client: Client,
}

impl LdsService {
    pub(crate) fn new(client: Client) -> Self {
        Self { client }
    }

    fn ds_path(ds_id: &str) -> String {
        format!("/v1/lds/datasources/{}", segment(ds_id))
    }

    pub async fn list_licenses(&self) -> Result<Value> {
        self.client.get("/v1/lds/licenses").await
    }

    pub async fn list_datasources(
        &self,
        org_id: Option<&str>,
        account_id: Option<&str>,
    ) -> Result<Value> {
        let mut params = Vec::new();
        if let Some(org_id) = org_id {
            params.push(("orgId", org_id.to_string()));
        }
        if let Some(account_id) = account_id {
            params.push(("accountId", account_id.to_string()));
        }
        let path = if params.is_empty() {
            "/v1/lds/datasources".to_string()
        } else {
            format!("/v1/lds/datasources?{}", query_string(&params))
        };
        self.client.get(path).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_datasource(
        &self,
        name: &str,
        entity_type: &str,
        license: &str,
        slug: Option<&str>,
        license_url: Option<&str>,
        contexts: Option<Value>,
        default_visibility: Option<&str>,
        description: Option<&str>,
        org_id: Option<&str>,
        account_id: Option<&str>,
    ) -> Result<Value> {
        let mut body = json!({
            "name": name,
            "entityType": entity_type,
            "license": license,
        });
        if let Some(slug) = slug {
            body["slug"] = json!(slug);
        }
        if let Some(license_url) = license_url {
            body["licenseUrl"] = json!(license_url);
        }
        if let Some(contexts) = contexts {
            body["contexts"] = contexts;
        }
        if let Some(default_visibility) = default_visibility {
            body["defaultVisibility"] = json!(default_visibility);
        }
        if let Some(description) = description {
            body["description"] = json!(description);
        }
        if let Some(org_id) = org_id {
            body["orgId"] = json!(org_id);
        }
        if let Some(account_id) = account_id {
            body["accountId"] = json!(account_id);
        }
        self.client.post("/v1/lds/datasources", body).await
    }

    pub async fn get_datasource(&self, ds_id: &str) -> Result<Value> {
        self.client.get(Self::ds_path(ds_id)).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update_datasource(
        &self,
        ds_id: &str,
        name: Option<&str>,
        slug: Option<&str>,
        entity_type: Option<&str>,
        license: Option<&str>,
        license_url: Option<&str>,
        contexts: Option<Value>,
        default_visibility: Option<&str>,
        description: Option<&str>,
        org_id: Option<&str>,
        account_id: Option<&str>,
    ) -> Result<Value> {
        let mut body = serde_json::Map::new();
        if let Some(value) = name {
            body.insert("name".to_string(), json!(value));
        }
        if let Some(value) = slug {
            body.insert("slug".to_string(), json!(value));
        }
        if let Some(value) = entity_type {
            body.insert("entityType".to_string(), json!(value));
        }
        if let Some(value) = license {
            body.insert("license".to_string(), json!(value));
        }
        if let Some(value) = license_url {
            body.insert("licenseUrl".to_string(), json!(value));
        }
        if let Some(value) = contexts {
            body.insert("contexts".to_string(), value);
        }
        if let Some(value) = default_visibility {
            body.insert("defaultVisibility".to_string(), json!(value));
        }
        if let Some(value) = description {
            body.insert("description".to_string(), json!(value));
        }
        if let Some(value) = org_id {
            body.insert("orgId".to_string(), json!(value));
        }
        if let Some(value) = account_id {
            body.insert("accountId".to_string(), json!(value));
        }
        self.client
            .patch(Self::ds_path(ds_id), Value::Object(body))
            .await
    }

    pub async fn delete_datasource(&self, ds_id: &str) -> Result<Value> {
        self.client.delete(Self::ds_path(ds_id)).await
    }

    pub async fn get_datasource_attributes(&self, ds_id: &str) -> Result<Value> {
        self.client
            .get(format!("{}/attributes", Self::ds_path(ds_id)))
            .await
    }

    pub async fn set_datasource_attributes(&self, ds_id: &str, attributes: Value) -> Result<Value> {
        self.client
            .put(
                format!("{}/attributes", Self::ds_path(ds_id)),
                json!({ "attributes": attributes }),
            )
            .await
    }

    pub async fn ingest_records(&self, ds_id: &str, records: Value) -> Result<Value> {
        let body = if records.is_array() {
            json!({ "records": records })
        } else {
            records
        };
        self.client
            .post(format!("{}/records", Self::ds_path(ds_id)), body)
            .await
    }

    pub async fn list_entities(
        &self,
        ds_id: &str,
        limit: Option<u32>,
        offset: Option<u32>,
        visibility: Option<&str>,
    ) -> Result<Value> {
        let mut params = Vec::new();
        if let Some(limit) = limit {
            params.push(("limit", limit.to_string()));
        }
        if let Some(offset) = offset {
            params.push(("offset", offset.to_string()));
        }
        if let Some(visibility) = visibility {
            params.push(("visibility", visibility.to_string()));
        }
        let path = if params.is_empty() {
            format!("{}/entities", Self::ds_path(ds_id))
        } else {
            format!(
                "{}/entities?{}",
                Self::ds_path(ds_id),
                query_string(&params)
            )
        };
        self.client.get(path).await
    }

    pub async fn get_entity(&self, ds_id: &str, entity_id: &str) -> Result<Value> {
        self.client
            .get(format!(
                "{}/entities/{}",
                Self::ds_path(ds_id),
                segment(entity_id)
            ))
            .await
    }

    pub async fn get_datasource_stats(&self, ds_id: &str) -> Result<Value> {
        self.client
            .get(format!("{}/stats", Self::ds_path(ds_id)))
            .await
    }

    fn ngsi_request(
        method: Method,
        path: impl Into<String>,
        tenant: Option<&str>,
        body: Option<Value>,
        content_type: Option<&str>,
    ) -> Result<Request> {
        let mut req = Request::new(method, path)
            .header(ACCEPT, HeaderValue::from_static("application/ld+json"));
        if let Some(t) = tenant.filter(|s| !s.is_empty()) {
            let hv = HeaderValue::from_str(t)
                .map_err(|e| crate::error::Error::Config(format!("invalid NGSILD-Tenant: {e}")))?;
            req = req.header(HeaderName::from_static("ngsild-tenant"), hv);
        }
        if let Some(body) = body {
            if let Some(ct) = content_type {
                let bytes = serde_json::to_vec(&body)?;
                req = req.bytes(bytes, ct);
            } else {
                req = req.json(Some(body));
            }
        }
        Ok(req)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ngsi_list_entities(
        &self,
        tenant: Option<&str>,
        entity_type: Option<&str>,
        q: Option<&str>,
        attrs: Option<&str>,
        options: Option<&str>,
        limit: Option<u32>,
        offset: Option<u32>,
        visibility: Option<&str>,
    ) -> Result<Value> {
        let mut params = Vec::new();
        if let Some(v) = entity_type {
            params.push(("type", v.to_string()));
        }
        if let Some(v) = q {
            params.push(("q", v.to_string()));
        }
        if let Some(v) = attrs {
            params.push(("attrs", v.to_string()));
        }
        if let Some(v) = options {
            params.push(("options", v.to_string()));
        }
        if let Some(v) = limit {
            params.push(("limit", v.to_string()));
        }
        if let Some(v) = offset {
            params.push(("offset", v.to_string()));
        }
        if let Some(v) = visibility {
            params.push(("visibility", v.to_string()));
        }
        let path = if params.is_empty() {
            "/ngsi-ld/v1/entities".to_string()
        } else {
            format!("/ngsi-ld/v1/entities?{}", query_string(&params))
        };
        let req = Self::ngsi_request(Method::GET, path, tenant, None, None)?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_get_entity(&self, tenant: Option<&str>, entity_id: &str) -> Result<Value> {
        let path = format!("/ngsi-ld/v1/entities/{}", segment(entity_id));
        let req = Self::ngsi_request(Method::GET, path, tenant, None, None)?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_create_entity(&self, tenant: Option<&str>, entity: Value) -> Result<Value> {
        let req = Self::ngsi_request(
            Method::POST,
            "/ngsi-ld/v1/entities",
            tenant,
            Some(entity),
            Some("application/ld+json"),
        )?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_update_entity_attrs(
        &self,
        tenant: Option<&str>,
        entity_id: &str,
        attrs: Value,
    ) -> Result<Value> {
        let path = format!("/ngsi-ld/v1/entities/{}/attrs", segment(entity_id));
        let req = Self::ngsi_request(
            Method::PATCH,
            path,
            tenant,
            Some(attrs),
            Some("application/merge-patch+json"),
        )?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_delete_entity(&self, tenant: Option<&str>, entity_id: &str) -> Result<Value> {
        let path = format!("/ngsi-ld/v1/entities/{}", segment(entity_id));
        let req = Self::ngsi_request(Method::DELETE, path, tenant, None, None)?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_upsert_entities(
        &self,
        tenant: Option<&str>,
        entities: Value,
        replace: bool,
    ) -> Result<Value> {
        let path = if replace {
            "/ngsi-ld/v1/entityOperations/upsert?options=replace"
        } else {
            "/ngsi-ld/v1/entityOperations/upsert"
        };
        let req = Self::ngsi_request(
            Method::POST,
            path,
            tenant,
            Some(entities),
            Some("application/ld+json"),
        )?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_list_types(&self, tenant: Option<&str>, details: bool) -> Result<Value> {
        let path = if details {
            "/ngsi-ld/v1/types?details=true"
        } else {
            "/ngsi-ld/v1/types"
        };
        let req = Self::ngsi_request(Method::GET, path, tenant, None, None)?;
        Ok(self.client.send(req).await?.body)
    }

    pub async fn ngsi_list_attributes(
        &self,
        tenant: Option<&str>,
        details: bool,
    ) -> Result<Value> {
        let path = if details {
            "/ngsi-ld/v1/attributes?details=true"
        } else {
            "/ngsi-ld/v1/attributes"
        };
        let req = Self::ngsi_request(Method::GET, path, tenant, None, None)?;
        Ok(self.client.send(req).await?.body)
    }
}
