// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
//! NGSI-LD projection layer — the security core of SynapseLDS.
//!
//! Three rules, enforced structurally (never by copy-then-delete):
//!   1. The serializer ONLY reads `entity.id`, `entity.type` and
//!      `attributes.*`. `_core/audit/security/storage/lineage` are never
//!      touched — new metadata fields can be added without any leak risk.
//!   2. Default deny: an attribute that is not registered in the dataset
//!      schema registry, or whose visibility is not exportable for the
//!      caller, is skipped. New dynamic fields never auto-publish.
//!   3. Reserved attribute names (id, type, @context, internalId, …) are
//!      rejected at registration time so dynamic fields can never squat
//!      on NGSI-LD identity slots.

use std::collections::HashSet;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

pub const NGSI_LD_CORE_CONTEXT: &str =
    "https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context-v1.9.jsonld";

/// Attribute names the registry refuses to store: they collide with NGSI-LD
/// identity members or platform-managed metadata. Checked case-insensitively.
pub const LDS_RESERVED_ATTRIBUTES: &[&str] = &[
    "id",
    "@id",
    "type",
    "@type",
    "context",
    "@context",
    "createdat",
    "modifiedat",
    "observedat",
    "datasetid",
    "instanceid",
    "scope",
    "internalid",
    "tenantid",
    "sourcerecordid",
    "_core",
    "ngsildid",
];

const NGSI_LD_TYPES: &[&str] = &["Property", "Relationship", "GeoProperty"];
const VISIBILITIES: &[&str] = &["public", "restricted", "internal"];
const UNSAFE_ATTRIBUTE_NAMES: &[&str] = &["__proto__", "constructor", "prototype"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegistryAttribute {
    pub name: String,
    pub ngsi_ld_type: String,
    pub visibility: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_field: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredRecord {
    pub datasource_id: String,
    pub entity_id: String,
    pub source_record_id: Option<String>,
    pub version: i64,
    #[serde(default)]
    pub core: Value,
    pub entity: Value,
    #[serde(default)]
    pub attributes: Value,
}

#[derive(Debug, Clone)]
pub struct DatasourceLike {
    pub id: String,
    pub entity_type: String,
}

#[derive(Debug, Clone, Default)]
pub struct IngestPrincipal {
    pub sub: Option<String>,
    pub org: Option<String>,
    pub account: Option<String>,
}

#[derive(Debug, Clone)]
pub struct IngestResult {
    pub record: StoredRecord,
    pub quarantined: Vec<(String, String)>,
}

#[derive(Debug)]
pub struct ValidationError {
    pub error: String,
    pub message: String,
    pub reserved: Vec<String>,
}

fn attribute_name_re() -> &'static Regex {
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_.\-]{0,127}$").unwrap())
}

pub fn is_reserved_attribute_name(name: &str) -> bool {
    if name.is_empty() {
        return true;
    }
    LDS_RESERVED_ATTRIBUTES.contains(&name.to_lowercase().as_str())
}

pub fn is_valid_attribute_name(name: &str) -> bool {
    attribute_name_re().is_match(name) && !UNSAFE_ATTRIBUTE_NAMES.contains(&name)
}

/// Validate + normalize a PUT /attributes registry payload.
pub fn validate_attribute_registry(
    input: &Value,
) -> Result<Vec<RegistryAttribute>, ValidationError> {
    let Some(items) = input.as_array() else {
        return Err(ValidationError {
            error: "invalid_attributes".into(),
            message: "attributes must be an array".into(),
            reserved: vec![],
        });
    };
    if items.len() > 200 {
        return Err(ValidationError {
            error: "invalid_attributes".into(),
            message: "attributes exceeds 200 entries".into(),
            reserved: vec![],
        });
    }
    let mut reserved = Vec::new();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in items {
        let Some(entry) = raw.as_object() else {
            return Err(ValidationError {
                error: "invalid_attributes".into(),
                message: "attributes[] entries must be objects".into(),
                reserved: vec![],
            });
        };
        let name = entry
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if !name.is_empty() && is_reserved_attribute_name(&name) {
            reserved.push(name);
            continue;
        }
        if name.is_empty() || !is_valid_attribute_name(&name) {
            return Err(ValidationError {
                error: "invalid_attribute_name".into(),
                message: format!(
                    "attribute name '{}' must match {}",
                    name.chars().take(64).collect::<String>(),
                    attribute_name_re().as_str()
                ),
                reserved: vec![],
            });
        }
        if !seen.insert(name.clone()) {
            return Err(ValidationError {
                error: "duplicate_attribute".into(),
                message: format!("duplicate attribute '{name}'"),
                reserved: vec![],
            });
        }
        let ngsi_ld_type = entry
            .get("ngsiLdType")
            .map(|value| match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .unwrap_or_else(|| "Property".into());
        if !NGSI_LD_TYPES.contains(&ngsi_ld_type.as_str()) {
            return Err(ValidationError {
                error: "invalid_attribute_type".into(),
                message: format!(
                    "attribute '{name}': ngsiLdType must be one of {}",
                    NGSI_LD_TYPES.join("|")
                ),
                reserved: vec![],
            });
        }
        let visibility = entry
            .get("visibility")
            .map(|value| match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            })
            .unwrap_or_else(|| "internal".into());
        if !VISIBILITIES.contains(&visibility.as_str()) {
            return Err(ValidationError {
                error: "invalid_visibility".into(),
                message: format!(
                    "attribute '{name}': visibility must be one of {}",
                    VISIBILITIES.join("|")
                ),
                reserved: vec![],
            });
        }
        let mut attribute = RegistryAttribute {
            name,
            ngsi_ld_type,
            visibility,
            description: None,
            source_field: None,
        };
        if let Some(description) = entry.get("description") {
            let text = match description {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            if text.chars().count() > 300 {
                return Err(ValidationError {
                    error: "invalid_attributes".into(),
                    message: format!("attribute '{}': description ≤300 chars", attribute.name),
                    reserved: vec![],
                });
            }
            attribute.description = Some(text);
        }
        if let Some(source_field) = entry.get("sourceField") {
            let text = match source_field {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            if text.is_empty() || text.chars().count() > 128 {
                return Err(ValidationError {
                    error: "invalid_attributes".into(),
                    message: format!(
                        "attribute '{}': sourceField 1..128 chars",
                        attribute.name
                    ),
                    reserved: vec![],
                });
            }
            attribute.source_field = Some(text);
        }
        out.push(attribute);
    }
    if !reserved.is_empty() {
        return Err(ValidationError {
            error: "reserved_attribute".into(),
            message: format!(
                "reserved attribute name(s) cannot be registered: {} — map them via sourceField instead",
                reserved.join(", ")
            ),
            reserved,
        });
    }
    Ok(out)
}

fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        let c = *byte as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')')
        {
            out.push(c);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn is_iri(value: &str) -> bool {
    let lower = value.to_lowercase();
    lower.starts_with("urn:") || lower.starts_with("http://") || lower.starts_with("https://")
}

fn is_valid_iri(value: &str) -> bool {
    let trimmed = value.trim();
    is_iri(trimmed)
        && trimmed.chars().count() <= 512
        && !trimmed.contains('\r')
        && !trimmed.contains('\n')
}

pub fn build_entity_id(entity_type: &str, source_record_id: &str, override_id: Option<&str>) -> String {
    if let Some(override_id) = override_id {
        let trimmed = override_id.trim();
        if is_valid_iri(trimmed) {
            return trimmed.to_string();
        }
    }
    let entity_type = entity_type
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
        .collect::<String>();
    let id = encode_component(source_record_id)
        .chars()
        .take(256)
        .collect::<String>();
    format!(
        "urn:ngsi-ld:{}:{}",
        if entity_type.is_empty() {
            "Entity"
        } else {
            &entity_type
        },
        id
    )
}

pub fn resolve_identity(
    datasource: &DatasourceLike,
    raw: &Map<String, Value>,
    previous: Option<&StoredRecord>,
) -> Result<(String, Option<String>, String), String> {
    let raw_type = raw.get("type").or_else(|| raw.get("@type"));
    let entity_type = raw_type
        .and_then(Value::as_str)
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(128).collect::<String>())
        .unwrap_or_else(|| datasource.entity_type.clone());
    let override_src = raw
        .get("ngsiLdId")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            raw.get("@id")
                .and_then(Value::as_str)
                .filter(|value| is_valid_iri(value))
                .map(|value| value.trim().to_string())
        })
        .or_else(|| {
            raw.get("id")
                .and_then(Value::as_str)
                .filter(|value| is_valid_iri(value))
                .map(|value| value.trim().to_string())
        });
    let source_record_id = match raw.get("id") {
        Some(Value::Null) | None => match raw.get("@id").and_then(Value::as_str) {
            Some(value) if !is_valid_iri(value) => Some(value.to_string()),
            _ => previous.and_then(|record| record.source_record_id.clone()),
        },
        Some(value) => Some(match value {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        }),
    };
    if source_record_id.is_none() && override_src.is_none() {
        return Err("record needs an 'id' (source id) or an explicit 'ngsiLdId'/'@id' IRI".into());
    }
    let entity_id = build_entity_id(
        &entity_type,
        source_record_id
            .as_deref()
            .or(override_src.as_deref())
            .unwrap_or(""),
        override_src.as_deref(),
    );
    Ok((entity_id, source_record_id, entity_type))
}

pub fn to_ngsi_ld_attribute(
    name: &str,
    value: &Value,
    def: Option<&RegistryAttribute>,
) -> Result<Value, String> {
    if let Some(object) = value.as_object() {
        if let Some(Value::String(kind)) = object.get("type") {
            if NGSI_LD_TYPES.contains(&kind.as_str()) {
                return Ok(value.clone());
            }
        }
    }
    let kind = def
        .map(|attribute| attribute.ngsi_ld_type.as_str())
        .unwrap_or("Property");
    match kind {
        "Relationship" => {
            let object = match value {
                Value::String(text) => text.clone(),
                Value::Object(map) => map
                    .get("object")
                    .or_else(|| map.get("id"))
                    .map(|value| match value {
                        Value::String(text) => text.clone(),
                        other => other.to_string(),
                    })
                    .unwrap_or_default(),
                other => other.to_string(),
            };
            if object.is_empty() {
                return Err(format!(
                    "attribute '{name}': Relationship needs a non-empty object IRI"
                ));
            }
            Ok(json!({ "type": "Relationship", "object": object }))
        }
        "GeoProperty" => {
            if !value.is_object() {
                return Err(format!(
                    "attribute '{name}': GeoProperty needs a GeoJSON object"
                ));
            }
            Ok(json!({ "type": "GeoProperty", "value": value }))
        }
        _ => Ok(json!({ "type": "Property", "value": value })),
    }
}

const IDENTITY_KEYS: &[&str] = &["id", "@id", "type", "@type", "@context", "ngsildid", "sourceid"];

/// Map one raw connector record into the split storage model:
///   _core (private) + entity (public identity) + attributes (dynamic).
pub fn ingest_record(
    datasource: &DatasourceLike,
    registry: &[RegistryAttribute],
    raw: &Map<String, Value>,
    principal: Option<&IngestPrincipal>,
    previous: Option<&StoredRecord>,
) -> Result<IngestResult, String> {
    let mut quarantined = Vec::new();
    let (entity_id, source_record_id, entity_type) =
        resolve_identity(datasource, raw, previous)?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let mut attributes = Map::new();
    for (key, value) in raw {
        let lower = key.to_lowercase();
        if IDENTITY_KEYS.contains(&lower.as_str()) {
            continue;
        }
        if is_reserved_attribute_name(key) {
            quarantined.push((
                key.clone(),
                "reserved name — platform metadata cannot be set by records".to_string(),
            ));
            continue;
        }
        if !is_valid_attribute_name(key) {
            quarantined.push((key.clone(), "invalid attribute name".to_string()));
            continue;
        }
        let def = registry
            .iter()
            .find(|attribute| attribute.name == *key || attribute.source_field.as_deref() == Some(key));
        match to_ngsi_ld_attribute(key, value, def) {
            Ok(attribute) => {
                let output_name = def.map(|attribute| attribute.name.clone()).unwrap_or_else(|| key.clone());
                attributes.insert(output_name, attribute);
            }
            Err(error) => quarantined.push((key.clone(), error.chars().take(200).collect())),
        }
    }
    let previous_core = previous.map(|record| &record.core);
    let mut core = Map::new();
    if let Some(internal_id) = previous_core.and_then(|core| core.get("internalId")) {
        core.insert("internalId".into(), internal_id.clone());
    }
    core.insert(
        "tenantId".into(),
        principal
            .and_then(|principal| principal.org.clone())
            .map(Value::String)
            .or_else(|| previous_core.and_then(|core| core.get("tenantId")).cloned())
            .unwrap_or(Value::Null),
    );
    core.insert(
        "accountId".into(),
        principal
            .and_then(|principal| principal.account.clone())
            .map(Value::String)
            .or_else(|| previous_core.and_then(|core| core.get("accountId")).cloned())
            .unwrap_or(Value::Null),
    );
    core.insert("datasourceId".into(), Value::String(datasource.id.clone()));
    core.insert(
        "sourceRecordId".into(),
        source_record_id
            .clone()
            .map(Value::String)
            .unwrap_or(Value::Null),
    );
    let version = previous.map(|record| record.version).unwrap_or(0) + 1;
    core.insert("version".into(), json!(version));
    core.insert(
        "ingestedBy".into(),
        principal
            .and_then(|principal| principal.sub.clone())
            .map(Value::String)
            .or_else(|| previous_core.and_then(|core| core.get("ingestedBy")).cloned())
            .unwrap_or(Value::Null),
    );
    core.insert(
        "createdAt".into(),
        previous_core
            .and_then(|core| core.get("createdAt"))
            .cloned()
            .unwrap_or_else(|| Value::String(now.clone())),
    );
    core.insert("updatedAt".into(), Value::String(now));
    Ok(IngestResult {
        record: StoredRecord {
            datasource_id: datasource.id.clone(),
            entity_id: entity_id.clone(),
            source_record_id,
            version,
            core: Value::Object(core),
            entity: json!({ "id": entity_id, "type": entity_type }),
            attributes: Value::Object(attributes),
        },
        quarantined,
    })
}

pub type ProjectionMode = &'static str;

#[derive(Debug, Clone)]
pub struct ProjectionOptions<'a> {
    pub registry: &'a [RegistryAttribute],
    pub context_urls: &'a [String],
    pub mode: ProjectionMode,
    pub include_context: bool,
    pub attrs: Option<&'a [String]>,
    pub key_values: bool,
    pub sys_attrs: bool,
}

fn to_key_value(attribute: &Value) -> Value {
    let Some(obj) = attribute.as_object() else {
        return attribute.clone();
    };
    match obj.get("type").and_then(Value::as_str) {
        Some("Relationship") => obj.get("object").cloned().unwrap_or(Value::Null),
        Some("Property") | Some("GeoProperty") => {
            obj.get("value").cloned().unwrap_or(Value::Null)
        }
        _ => attribute.clone(),
    }
}

fn dedupe_contexts(extra: &[String]) -> Vec<Value> {
    let mut out = vec![Value::String(NGSI_LD_CORE_CONTEXT.to_string())];
    let mut seen = HashSet::new();
    seen.insert(NGSI_LD_CORE_CONTEXT.to_string());
    for raw in extra {
        let trimmed = raw.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
            continue;
        }
        out.push(Value::String(trimmed.to_string()));
    }
    out
}

/// STRUCTURAL ALLOWLIST — the only function allowed to turn a stored record
/// into an API payload. It builds a fresh object from entity + registry-
/// approved attributes and never reads `_core` (or any other region except
/// explicitly requested sysAttrs timestamps).
pub fn project_entity_with_options(record: &StoredRecord, opts: &ProjectionOptions<'_>) -> Value {
    let restricted = opts.mode == "restricted";
    let mut out = Map::new();
    let entity_id = record
        .entity
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(&record.entity_id);
    let entity_type = record
        .entity
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("");
    out.insert("id".into(), Value::String(entity_id.to_string()));
    out.insert("type".into(), Value::String(entity_type.to_string()));
    if opts.sys_attrs {
        if let Some(created) = record.core.get("createdAt").and_then(Value::as_str) {
            out.insert("createdAt".into(), Value::String(created.to_string()));
        }
        if let Some(updated) = record.core.get("updatedAt").and_then(Value::as_str) {
            out.insert("modifiedAt".into(), Value::String(updated.to_string()));
        }
    }
    let attr_filter: Option<HashSet<&str>> = opts
        .attrs
        .filter(|list| !list.is_empty())
        .map(|list| list.iter().map(String::as_str).collect());
    if let Some(attributes) = record.attributes.as_object() {
        for (name, attribute) in attributes {
            if is_reserved_attribute_name(name) {
                continue;
            }
            if let Some(filter) = &attr_filter {
                if !filter.contains(name.as_str()) {
                    continue;
                }
            }
            let Some(def) = opts.registry.iter().find(|entry| entry.name == *name) else {
                continue;
            };
            let allowed = if restricted {
                matches!(def.visibility.as_str(), "public" | "restricted")
            } else {
                def.visibility == "public"
            };
            if allowed {
                let val = if opts.key_values {
                    to_key_value(attribute)
                } else {
                    attribute.clone()
                };
                out.insert(name.clone(), val);
            }
        }
    }
    if opts.include_context {
        out.insert("@context".into(), Value::Array(dedupe_contexts(opts.context_urls)));
    }
    Value::Object(out)
}

/// STRUCTURAL ALLOWLIST — default NGSI-LD projection with `@context`.
pub fn project_entity(
    record: &StoredRecord,
    registry: &[RegistryAttribute],
    context_urls: &[String],
    mode: ProjectionMode,
) -> Value {
    project_entity_with_options(
        record,
        &ProjectionOptions {
            registry,
            context_urls,
            mode,
            include_context: true,
            attrs: None,
            key_values: false,
            sys_attrs: false,
        },
    )
}

/// Merge/append NGSI-LD attributes onto an existing stored record while
/// preserving `_core` identity/timestamps and quarantining reserved names.
pub fn merge_entity_attributes(
    existing: &StoredRecord,
    registry: &[RegistryAttribute],
    patch: &Map<String, Value>,
    principal: Option<&IngestPrincipal>,
    no_overwrite: bool,
    delete_null: bool,
) -> IngestResult {
    let mut quarantined = Vec::new();
    let mut attributes = existing.attributes.as_object().cloned().unwrap_or_default();
    for (key, value) in patch {
        let lower = key.to_lowercase();
        if IDENTITY_KEYS.contains(&lower.as_str()) {
            continue;
        }
        if is_reserved_attribute_name(key) {
            quarantined.push((
                key.clone(),
                "reserved name — platform metadata cannot be set by records".to_string(),
            ));
            continue;
        }
        if !is_valid_attribute_name(key) {
            quarantined.push((key.clone(), "invalid attribute name".to_string()));
            continue;
        }
        let def = registry
            .iter()
            .find(|attribute| attribute.name == *key || attribute.source_field.as_deref() == Some(key));
        let target_name = def
            .map(|attribute| attribute.name.clone())
            .unwrap_or_else(|| key.clone());
        if delete_null && value.is_null() {
            attributes.remove(&target_name);
            continue;
        }
        if no_overwrite && attributes.contains_key(&target_name) {
            continue;
        }
        match to_ngsi_ld_attribute(key, value, def) {
            Ok(attribute) => {
                attributes.insert(target_name, attribute);
            }
            Err(error) => quarantined.push((key.clone(), error.chars().take(200).collect())),
        }
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let version = existing.version + 1;
    let mut core = existing.core.as_object().cloned().unwrap_or_default();
    core.insert("version".into(), json!(version));
    if let Some(sub) = principal.and_then(|p| p.sub.clone()) {
        core.insert("ingestedBy".into(), Value::String(sub));
    }
    core.insert("updatedAt".into(), Value::String(now));
    IngestResult {
        record: StoredRecord {
            datasource_id: existing.datasource_id.clone(),
            entity_id: existing.entity_id.clone(),
            source_record_id: existing.source_record_id.clone(),
            version,
            core: Value::Object(core),
            entity: existing.entity.clone(),
            attributes: Value::Object(attributes),
        },
        quarantined,
    }
}

// ---------- NGSI-LD query (`q`) & geo-query evaluators ----------
// Always evaluated strictly against the visibility-filtered projected entity.

#[derive(Debug, Clone)]
pub enum QNode {
    And(Box<QNode>, Box<QNode>),
    Or(Box<QNode>, Box<QNode>),
    Cmp {
        path: String,
        op: String,
        rhs: Vec<String>,
    },
    Exists {
        path: String,
    },
}

fn tokenize_q(q: &str) -> Result<Vec<String>, String> {
    let chars: Vec<char> = q.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        if matches!(ch, '(' | ')' | ';' | '|') {
            tokens.push(ch.to_string());
            i += 1;
            continue;
        }
        let mut buf = String::new();
        while i < chars.len() {
            let c = chars[i];
            if matches!(c, '(' | ')' | ';' | '|') {
                break;
            }
            if c == '"' || c == '\'' {
                let quote = c;
                buf.push(quote);
                i += 1;
                let mut closed = false;
                while i < chars.len() {
                    let qc = chars[i];
                    if qc == '\\' && i + 1 < chars.len() {
                        buf.push(chars[i + 1]);
                        i += 2;
                        continue;
                    }
                    if qc == quote {
                        buf.push(quote);
                        i += 1;
                        closed = true;
                        break;
                    }
                    buf.push(qc);
                    i += 1;
                }
                if !closed {
                    return Err("unterminated string in q".into());
                }
                continue;
            }
            buf.push(c);
            i += 1;
        }
        let trimmed = buf.trim().to_string();
        if !trimmed.is_empty() {
            tokens.push(trimmed);
        }
    }
    Ok(tokens)
}

fn split_rhs_list(raw: &str) -> Vec<String> {
    let mut items = Vec::new();
    let mut cur = String::new();
    let mut in_quote: Option<char> = None;
    for c in raw.chars() {
        if let Some(q) = in_quote {
            if c == q {
                in_quote = None;
            }
            cur.push(c);
        } else if c == '"' || c == '\'' {
            in_quote = Some(c);
            cur.push(c);
        } else if c == ',' {
            let t = cur.trim().to_string();
            if !t.is_empty() {
                items.push(t);
            }
            cur.clear();
        } else {
            cur.push(c);
        }
    }
    let t = cur.trim().to_string();
    if !t.is_empty() {
        items.push(t);
    }
    items
}

fn cmp_re() -> &'static Regex {
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^([A-Za-z_][A-Za-z0-9_.\[\]-]*?)(==|!=|>=|<=|!~=|~=|>|<)(.+)$").unwrap()
    })
}

fn exists_re() -> &'static Regex {
    use std::sync::OnceLock;
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_.\[\]-]*$").unwrap())
}

pub fn compile_ngsi_query(q: &str) -> Result<QNode, String> {
    let tokens = tokenize_q(q)?;
    if tokens.is_empty() {
        return Err("empty q filter".into());
    }
    let mut pos = 0usize;

    fn parse_or(tokens: &[String], pos: &mut usize) -> Result<QNode, String> {
        let mut node = parse_and(tokens, pos)?;
        while *pos < tokens.len() && tokens[*pos] == "|" {
            *pos += 1;
            let right = parse_and(tokens, pos)?;
            node = QNode::Or(Box::new(node), Box::new(right));
        }
        Ok(node)
    }

    fn parse_and(tokens: &[String], pos: &mut usize) -> Result<QNode, String> {
        let mut node = parse_primary(tokens, pos)?;
        while *pos < tokens.len() && tokens[*pos] == ";" {
            *pos += 1;
            let right = parse_primary(tokens, pos)?;
            node = QNode::And(Box::new(node), Box::new(right));
        }
        Ok(node)
    }

    fn parse_primary(tokens: &[String], pos: &mut usize) -> Result<QNode, String> {
        if *pos >= tokens.len() {
            return Err("unexpected end of q".into());
        }
        let tok = &tokens[*pos];
        if tok == "(" {
            *pos += 1;
            let inner = parse_or(tokens, pos)?;
            if tokens.get(*pos).map(String::as_str) != Some(")") {
                return Err("unclosed parenthesis in q".into());
            }
            *pos += 1;
            return Ok(inner);
        }
        if matches!(tok.as_str(), ")" | ";" | "|") {
            return Err(format!("unexpected token '{tok}' in q"));
        }
        *pos += 1;
        if let Some(cap) = cmp_re().captures(tok) {
            let path = cap[1].trim().to_string();
            let op = cap[2].to_string();
            let rhs = split_rhs_list(cap[3].trim());
            if path.is_empty() || rhs.is_empty() {
                return Err("invalid comparison in q".into());
            }
            if op == "~=" || op == "!~=" {
                for item in &rhs {
                    let pat = unquote_scalar(item);
                    Regex::new(&pat).map_err(|_| "invalid regex in q".to_string())?;
                }
            }
            return Ok(QNode::Cmp { path, op, rhs });
        }
        if exists_re().is_match(tok) {
            return Ok(QNode::Exists { path: tok.clone() });
        }
        Err(format!("invalid q term '{tok}'"))
    }

    let root = parse_or(&tokens, &mut pos)?;
    if pos < tokens.len() {
        return Err(format!("unexpected trailing token '{}' in q", tokens[pos]));
    }
    Ok(root)
}

fn unquote_scalar(raw: &str) -> String {
    let s = raw.trim();
    if (s.starts_with('"') && s.ends_with('"') && s.len() >= 2)
        || (s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2)
    {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

enum QScalar {
    Bool(bool),
    Num(f64),
    Str(String),
}

fn parse_q_scalar(raw: &str) -> QScalar {
    let s = raw.trim();
    if (s.starts_with('"') && s.ends_with('"') && s.len() >= 2)
        || (s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2)
    {
        return QScalar::Str(s[1..s.len() - 1].to_string());
    }
    if s == "true" {
        return QScalar::Bool(true);
    }
    if s == "false" {
        return QScalar::Bool(false);
    }
    if let Ok(n) = s.parse::<f64>() {
        if n.is_finite() {
            return QScalar::Num(n);
        }
    }
    QScalar::Str(s.to_string())
}

fn resolve_entity_path<'a>(entity: &'a Map<String, Value>, path: &str) -> Option<&'a Value> {
    let parts: Vec<&str> = path.split('.').filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    let mut cur = entity.get(parts[0])?;
    if let Some(obj) = cur.as_object() {
        match obj.get("type").and_then(Value::as_str) {
            Some("Property") | Some("GeoProperty") => {
                if parts.len() > 1
                    && matches!(
                        parts[1],
                        "observedAt" | "unitCode" | "datasetId" | "instanceId"
                    )
                {
                    cur = obj.get(parts[1])?;
                    for part in &parts[2..] {
                        cur = cur.as_object()?.get(*part)?;
                    }
                    return Some(cur);
                }
                cur = obj.get("value")?;
            }
            Some("Relationship") => {
                if parts.len() > 1
                    && matches!(parts[1], "observedAt" | "datasetId" | "instanceId")
                {
                    cur = obj.get(parts[1])?;
                    for part in &parts[2..] {
                        cur = cur.as_object()?.get(*part)?;
                    }
                    return Some(cur);
                }
                cur = obj.get("object")?;
            }
            _ => {}
        }
    }
    for part in &parts[1..] {
        cur = cur.as_object()?.get(*part)?;
    }
    Some(cur)
}

fn value_as_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        other => other.to_string(),
    }
}

fn scalar_matches_eq(actual: &Value, expected: &QScalar) -> bool {
    match (actual, expected) {
        (Value::Bool(a), QScalar::Bool(b)) => a == b,
        (Value::Number(a), QScalar::Num(b)) => a.as_f64() == Some(*b),
        (Value::String(a), QScalar::Str(b)) => a == b,
        (Value::Array(items), _) => items.iter().any(|item| scalar_matches_eq(item, expected)),
        _ => {
            let a = value_as_string(actual);
            let b = match expected {
                QScalar::Bool(v) => v.to_string(),
                QScalar::Num(v) => v.to_string(),
                QScalar::Str(v) => v.clone(),
            };
            a == b
        }
    }
}

fn compare_scalar(actual: &Value, op: &str, rhs_raw: &str) -> bool {
    if actual.is_null() {
        return false;
    }
    let expected = parse_q_scalar(rhs_raw);
    if op == "~=" || op == "!~=" {
        let pat = unquote_scalar(rhs_raw);
        let matched = Regex::new(&pat)
            .map(|re| re.is_match(&value_as_string(actual)))
            .unwrap_or(false);
        return if op == "~=" { matched } else { !matched };
    }
    if op == "==" {
        return scalar_matches_eq(actual, &expected);
    }
    if op == "!=" {
        return !scalar_matches_eq(actual, &expected);
    }
    if let (Some(a), QScalar::Num(b)) = (actual.as_f64(), &expected) {
        return match op {
            ">" => a > *b,
            ">=" => a >= *b,
            "<" => a < *b,
            "<=" => a <= *b,
            _ => false,
        };
    }
    let a = value_as_string(actual);
    let b = match &expected {
        QScalar::Bool(v) => v.to_string(),
        QScalar::Num(v) => v.to_string(),
        QScalar::Str(v) => v.clone(),
    };
    match op {
        ">" => a > b,
        ">=" => a >= b,
        "<" => a < b,
        "<=" => a <= b,
        _ => false,
    }
}

pub fn eval_ngsi_query(entity: &Value, node: &QNode) -> bool {
    let Some(map) = entity.as_object() else {
        return false;
    };
    match node {
        QNode::And(l, r) => eval_ngsi_query(entity, l) && eval_ngsi_query(entity, r),
        QNode::Or(l, r) => eval_ngsi_query(entity, l) || eval_ngsi_query(entity, r),
        QNode::Exists { path } => resolve_entity_path(map, path).is_some_and(|v| !v.is_null()),
        QNode::Cmp { path, op, rhs } => {
            let Some(actual) = resolve_entity_path(map, path) else {
                return false;
            };
            if op == "!=" {
                rhs.iter().all(|r| compare_scalar(actual, "!=", r))
            } else {
                rhs.iter().any(|r| compare_scalar(actual, op, r))
            }
        }
    }
}

#[derive(Debug, Clone)]
pub enum GeoQuery {
    Near {
        geoproperty: String,
        target: (f64, f64),
        max_distance: Option<f64>,
        min_distance: Option<f64>,
    },
    Polygon {
        geoproperty: String,
        ring: Vec<(f64, f64)>,
        disjoint: bool,
    },
}

fn haversine_meters(lon1: f64, lat1: f64, lon2: f64, lat2: f64) -> f64 {
    let r = 6_371_000.0_f64;
    let d_lat = (lat2 - lat1).to_radians();
    let d_lon = (lon2 - lon1).to_radians();
    let a = (d_lat / 2.0).sin().powi(2)
        + lat1.to_radians().cos() * lat2.to_radians().cos() * (d_lon / 2.0).sin().powi(2);
    2.0 * r * a.sqrt().atan2((1.0 - a).sqrt())
}

fn point_in_ring(lon: f64, lat: f64, ring: &[(f64, f64)]) -> bool {
    let mut inside = false;
    if ring.is_empty() {
        return false;
    }
    let mut j = ring.len() - 1;
    for (i, &(xi, yi)) in ring.iter().enumerate() {
        let (xj, yj) = ring[j];
        let intersect = (yi > lat) != (yj > lat)
            && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-18) + xi;
        if intersect {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn extract_point(geo_attr: Option<&Value>) -> Option<(f64, f64)> {
    let attr = geo_attr?;
    let val = if attr.get("type").and_then(Value::as_str) == Some("GeoProperty") {
        attr.get("value")?
    } else {
        attr
    };
    if val.get("type").and_then(Value::as_str) != Some("Point") {
        return None;
    }
    let coords = val.get("coordinates")?.as_array()?;
    if coords.len() < 2 {
        return None;
    }
    let lon = coords[0].as_f64()?;
    let lat = coords[1].as_f64()?;
    (lon.is_finite() && lat.is_finite()).then_some((lon, lat))
}

pub fn compile_geo_query(
    georel: &str,
    geometry: &str,
    coordinates: &str,
    geoproperty: Option<&str>,
) -> Result<GeoQuery, String> {
    let coords: Value =
        serde_json::from_str(coordinates).map_err(|_| "coordinates must be valid JSON".to_string())?;
    let prop = geoproperty
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("location")
        .to_string();
    let rel_parts: Vec<&str> = georel
        .split(';')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let rel_op = *rel_parts
        .first()
        .ok_or_else(|| "georel is required".to_string())?;
    if rel_op == "near" {
        if geometry.trim() != "Point" {
            return Err("near georel requires geometry=Point and [lon,lat] coordinates".into());
        }
        let arr = coords
            .as_array()
            .filter(|a| a.len() >= 2)
            .ok_or_else(|| "near georel requires [lon,lat] coordinates".to_string())?;
        let lon = arr[0]
            .as_f64()
            .filter(|v| v.is_finite())
            .ok_or_else(|| "invalid longitude".to_string())?;
        let lat = arr[1]
            .as_f64()
            .filter(|v| v.is_finite())
            .ok_or_else(|| "invalid latitude".to_string())?;
        let mut max_distance = None;
        let mut min_distance = None;
        for modifier in &rel_parts[1..] {
            if let Some(rest) = modifier
                .strip_prefix("maxDistance==")
                .or_else(|| modifier.strip_prefix("maxDistance:"))
            {
                let d: f64 = rest
                    .parse()
                    .map_err(|_| format!("invalid near modifier '{modifier}'"))?;
                max_distance = Some(d);
            } else if let Some(rest) = modifier
                .strip_prefix("minDistance==")
                .or_else(|| modifier.strip_prefix("minDistance:"))
            {
                let d: f64 = rest
                    .parse()
                    .map_err(|_| format!("invalid near modifier '{modifier}'"))?;
                min_distance = Some(d);
            } else {
                return Err(format!("invalid near modifier '{modifier}'"));
            }
        }
        if max_distance.is_none() && min_distance.is_none() {
            return Err("near georel requires maxDistance or minDistance".into());
        }
        return Ok(GeoQuery::Near {
            geoproperty: prop,
            target: (lon, lat),
            max_distance,
            min_distance,
        });
    }
    if matches!(
        rel_op,
        "within" | "intersects" | "contains" | "disjoint" | "equals"
    ) {
        if geometry.trim() != "Polygon" {
            return Err(format!(
                "{rel_op} georel requires geometry=Polygon with linear ring coordinates"
            ));
        }
        let rings = coords
            .as_array()
            .and_then(|outer| outer.first())
            .and_then(Value::as_array)
            .filter(|ring| ring.len() >= 3)
            .ok_or_else(|| "invalid polygon coordinates".to_string())?;
        let mut ring = Vec::with_capacity(rings.len());
        for pt in rings {
            let pair = pt
                .as_array()
                .filter(|a| a.len() >= 2)
                .ok_or_else(|| "invalid polygon point".to_string())?;
            let lon = pair[0]
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or_else(|| "invalid polygon coordinate".to_string())?;
            let lat = pair[1]
                .as_f64()
                .filter(|v| v.is_finite())
                .ok_or_else(|| "invalid polygon coordinate".to_string())?;
            ring.push((lon, lat));
        }
        return Ok(GeoQuery::Polygon {
            geoproperty: prop,
            ring,
            disjoint: rel_op == "disjoint",
        });
    }
    Err(format!("unsupported georel '{rel_op}'"))
}

pub fn eval_geo_query(entity: &Value, query: &GeoQuery) -> bool {
    let Some(map) = entity.as_object() else {
        return false;
    };
    match query {
        GeoQuery::Near {
            geoproperty,
            target,
            max_distance,
            min_distance,
        } => {
            let Some((lon, lat)) = extract_point(map.get(geoproperty)) else {
                return false;
            };
            let dist = haversine_meters(lon, lat, target.0, target.1);
            if let Some(max_d) = max_distance {
                if dist > *max_d {
                    return false;
                }
            }
            if let Some(min_d) = min_distance {
                if dist < *min_d {
                    return false;
                }
            }
            true
        }
        GeoQuery::Polygon {
            geoproperty,
            ring,
            disjoint,
        } => {
            let Some((lon, lat)) = extract_point(map.get(geoproperty)) else {
                return false;
            };
            let inside = point_in_ring(lon, lat, ring);
            if *disjoint {
                !inside
            } else {
                inside
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Vec<RegistryAttribute> {
        vec![
            RegistryAttribute {
                name: "name".into(),
                ngsi_ld_type: "Property".into(),
                visibility: "public".into(),
                description: None,
                source_field: None,
            },
            RegistryAttribute {
                name: "ownerEmail".into(),
                ngsi_ld_type: "Property".into(),
                visibility: "restricted".into(),
                description: None,
                source_field: Some("email".into()),
            },
            RegistryAttribute {
                name: "secret".into(),
                ngsi_ld_type: "Property".into(),
                visibility: "internal".into(),
                description: None,
                source_field: None,
            },
        ]
    }

    #[test]
    fn reserved_names_are_rejected() {
        let error = validate_attribute_registry(&json!([{"name": "id"}])).unwrap_err();
        assert_eq!(error.error, "reserved_attribute");
        assert_eq!(error.reserved, vec!["id"]);
    }

    #[test]
    fn projection_is_default_deny_and_never_leaks_core() {
        let record = StoredRecord {
            datasource_id: "ds1".into(),
            entity_id: "urn:ngsi-ld:Organization:1".into(),
            source_record_id: Some("1".into()),
            version: 1,
            core: json!({"internalId": "secret-internal", "tenantId": "org:a"}),
            entity: json!({"id": "urn:ngsi-ld:Organization:1", "type": "Organization"}),
            attributes: json!({
                "name": {"type": "Property", "value": "ACME"},
                "ownerEmail": {"type": "Property", "value": "ops@acme.test"},
                "secret": {"type": "Property", "value": "hidden"},
                "unregistered": {"type": "Property", "value": "nope"},
            }),
        };
        let public = project_entity(&record, &registry(), &[], "public");
        assert_eq!(public["name"]["value"], "ACME");
        assert!(public.get("ownerEmail").is_none());
        assert!(public.get("secret").is_none());
        assert!(public.get("unregistered").is_none());
        assert!(!public.to_string().contains("secret-internal"));
        let restricted = project_entity(&record, &registry(), &["https://ctx.example/".into()], "restricted");
        assert_eq!(restricted["ownerEmail"]["value"], "ops@acme.test");
        assert!(restricted.get("secret").is_none());
    }

    #[test]
    fn identity_derives_a_urn_and_keeps_source_id() {
        let datasource = DatasourceLike {
            id: "ds1".into(),
            entity_type: "Organization".into(),
        };
        let mut raw = Map::new();
        raw.insert("id".into(), json!("55001"));
        raw.insert("name".into(), json!("ACME"));
        let (entity_id, source_id, entity_type) =
            resolve_identity(&datasource, &raw, None).unwrap();
        assert_eq!(entity_id, "urn:ngsi-ld:Organization:55001");
        assert_eq!(source_id.as_deref(), Some("55001"));
        assert_eq!(entity_type, "Organization");
    }
}
