// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 *
 * NGSI-LD projection layer — the security core of SynapseLDS.
 *
 * Three rules, enforced structurally (never by copy-then-delete):
 *   1. The serializer ONLY reads `entity.id`, `entity.type` and
 *      `attributes.*`. `_core/audit/security/storage/lineage` are never
 *      touched — new metadata fields can be added without any leak risk.
 *      The leading underscore is a naming convention, NOT a security
 *      mechanism (see docs/specs/synapseone-lds.md).
 *   2. Default deny: an attribute that is not registered in the dataset
 *      schema registry, or whose visibility is not exportable for the
 *      caller, is skipped. New dynamic fields never auto-publish.
 *   3. Reserved attribute names (id, type, @context, internalId, …) are
 *      rejected at registration time so dynamic fields can never squat
 *      on NGSI-LD identity slots.
 */

export const NGSI_LD_CORE_CONTEXT =
  'https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context-v1.9.jsonld';

/** Attribute names the registry refuses to store: they collide with NGSI-LD
 *  identity members or platform-managed metadata. Checked case-insensitively. */
export const LDS_RESERVED_ATTRIBUTES: string[] = [
  'id',
  '@id',
  'type',
  '@type',
  'context',
  '@context',
  'createdat',
  'modifiedat',
  'observedat',
  'datasetid',
  'instanceid',
  'scope',
  'internalid',
  'tenantid',
  'sourcerecordid',
  '_core',
  'ngsildid',
];

export type NgsiLdType = 'Property' | 'Relationship' | 'GeoProperty';
export type LdsVisibility = 'public' | 'restricted' | 'internal';

export interface RegistryAttribute {
  name: string;
  ngsiLdType: NgsiLdType;
  visibility: LdsVisibility;
  description?: string;
  sourceField?: string;
}

export interface StoredRecord {
  datasourceId: string;
  entityId: string;
  sourceRecordId: string | null;
  version: number;
  /** Private platform metadata. NEVER serialized to any API response. */
  core: Record<string, any>;
  entity: { id: string; type: string };
  /** Dynamic business attributes, already in NGSI-LD shape. */
  attributes: Record<string, any>;
}

export interface DatasourceLike {
  id: string;
  entity_type: string;
}

export interface IngestPrincipal {
  sub?: string | null;
  org?: string | null;
  account?: string | null;
}

export interface IngestResult {
  record: StoredRecord;
  quarantined: Array<{ field: string; reason: string }>;
}

export function isReservedAttributeName(name: string): boolean {
  if (typeof name !== 'string' || !name) return true;
  return LDS_RESERVED_ATTRIBUTES.includes(name.toLowerCase());
}

const ATTRIBUTE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.\-]{0,127}$/;
/** Prototype-chain names: never valid attributes (not exploitable today, but
 *  rejecting them removes a whole class of object-injection surprises). */
const UNSAFE_ATTRIBUTE_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidAttributeName(name: string): boolean {
  return ATTRIBUTE_NAME_RE.test(name) && !UNSAFE_ATTRIBUTE_NAMES.has(name);
}

const NGSI_LD_TYPES: NgsiLdType[] = ['Property', 'Relationship', 'GeoProperty'];
const VISIBILITIES: LdsVisibility[] = ['public', 'restricted', 'internal'];

/** Validate + normalize a PUT /attributes registry payload.
 *  Returns an error object (with the offending names) for reserved or
 *  malformed entries — nothing is partially applied. */
export function validateAttributeRegistry(
  input: unknown,
): { ok: true; value: RegistryAttribute[] } | { ok: false; error: string; message: string; reserved?: string[] } {
  if (!Array.isArray(input)) {
    return { ok: false, error: 'invalid_attributes', message: 'attributes must be an array' };
  }
  if (input.length > 200) {
    return { ok: false, error: 'invalid_attributes', message: 'attributes exceeds 200 entries' };
  }
  const reserved: string[] = [];
  const seen = new Set<string>();
  const out: RegistryAttribute[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'invalid_attributes', message: 'attributes[] entries must be objects' };
    }
    const a = raw as any;
    const name = typeof a.name === 'string' ? a.name : '';
    // Reserved names are reported as such (even '@id','@type' which would
    // otherwise look like malformed names) so stewards get the right hint.
    if (name && isReservedAttributeName(name)) {
      reserved.push(name);
      continue;
    }
    if (!name || !isValidAttributeName(name)) {
      return {
        ok: false,
        error: 'invalid_attribute_name',
        message: `attribute name '${String(name).slice(0, 64)}' must match ${ATTRIBUTE_NAME_RE.source}`,
      };
    }
    if (seen.has(name)) {
      return { ok: false, error: 'duplicate_attribute', message: `duplicate attribute '${name}'` };
    }
    seen.add(name);
    const ngsiLdType = a.ngsiLdType === undefined ? 'Property' : String(a.ngsiLdType);
    if (!NGSI_LD_TYPES.includes(ngsiLdType as NgsiLdType)) {
      return {
        ok: false,
        error: 'invalid_attribute_type',
        message: `attribute '${name}': ngsiLdType must be one of ${NGSI_LD_TYPES.join('|')}`,
      };
    }
    // Default deny: unstated visibility becomes the most private bucket.
    const visibility = a.visibility === undefined ? 'internal' : String(a.visibility);
    if (!VISIBILITIES.includes(visibility as LdsVisibility)) {
      return {
        ok: false,
        error: 'invalid_visibility',
        message: `attribute '${name}': visibility must be one of ${VISIBILITIES.join('|')}`,
      };
    }
    const entry: RegistryAttribute = { name, ngsiLdType: ngsiLdType as NgsiLdType, visibility: visibility as LdsVisibility };
    if (a.description !== undefined) {
      const d = String(a.description);
      if (d.length > 300) {
        return { ok: false, error: 'invalid_attributes', message: `attribute '${name}': description ≤300 chars` };
      }
      entry.description = d;
    }
    if (a.sourceField !== undefined) {
      const s = String(a.sourceField);
      if (!s || s.length > 128) {
        return { ok: false, error: 'invalid_attributes', message: `attribute '${name}': sourceField 1..128 chars` };
      }
      entry.sourceField = s;
    }
    out.push(entry);
  }
  if (reserved.length) {
    return {
      ok: false,
      error: 'reserved_attribute',
      message: `reserved attribute name(s) cannot be registered: ${reserved.join(', ')} — map them via sourceField instead`,
      reserved,
    };
  }
  return { ok: true, value: out };
}

function isValidIri(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^(urn:|https?:\/\/)/i.test(trimmed) && trimmed.length <= 512 && !/[\r\n]/.test(trimmed);
}

/** NGSI-LD entity ids must be URIs. Source records keep their own id in
 *  `_core.sourceRecordId`; the public id is derived (or explicitly provided
 *  as a urn:/http(s) IRI by the connector). */
export function buildEntityId(entityType: string, sourceRecordId: string, override?: string): string {
  if (isValidIri(override)) {
    return override.trim();
  }
  const type = String(entityType || 'Entity').replace(/[^A-Za-z0-9_-]/g, '');
  const id = encodeURIComponent(String(sourceRecordId ?? '')).slice(0, 256);
  return `urn:ngsi-ld:${type || 'Entity'}:${id}`;
}

const IDENTITY_KEYS = new Set(['id', '@id', 'type', '@type', '@context', 'ngsildid', 'sourceid']);

/** Convert one dynamic field value into an NGSI-LD attribute object.
 *  Values that already carry a valid NGSI-LD `type` pass through untouched
 *  (round-trip safe); plain values become Property/Relationship/GeoProperty
 *  according to the registry definition. */
export function toNgsiLdAttribute(name: string, value: any, def?: RegistryAttribute): any {
  if (value && typeof value === 'object' && !Array.isArray(value) && NGSI_LD_TYPES.includes(value.type)) {
    return value;
  }
  const kind = def?.ngsiLdType || 'Property';
  if (kind === 'Relationship') {
    const object = typeof value === 'string' ? value : value && typeof value === 'object' ? String(value.object ?? value.id ?? '') : String(value ?? '');
    if (!object) throw new Error(`attribute '${name}': Relationship needs a non-empty object IRI`);
    return { type: 'Relationship', object };
  }
  if (kind === 'GeoProperty') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`attribute '${name}': GeoProperty needs a GeoJSON object`);
    }
    return { type: 'GeoProperty', value };
  }
  return { type: 'Property', value };
}

/** Resolve the public identity (entity IRI + source id + type) for a raw
 *  record against its datasource. Single source of truth shared by ingest
 *  and the record-upsert path so lookups always agree. */
export function resolveIdentity(
  datasource: DatasourceLike,
  raw: Record<string, any>,
  previous?: StoredRecord | null,
): { entityId: string; sourceRecordId: string | null; entityType: string } {
  const rawType = raw.type ?? raw['@type'];
  const entityType = typeof rawType === 'string' && rawType.trim() ? rawType.trim().slice(0, 128) : datasource.entity_type;
  const overrideSrc =
    typeof raw.ngsiLdId === 'string'
      ? raw.ngsiLdId
      : isValidIri(raw['@id'])
        ? raw['@id'].trim()
        : isValidIri(raw.id)
          ? raw.id.trim()
          : undefined;
  const sourceRecordId =
    raw.id !== undefined && raw.id !== null
      ? String(raw.id)
      : typeof raw['@id'] === 'string' && !isValidIri(raw['@id'])
        ? String(raw['@id'])
        : previous?.sourceRecordId ?? null;
  if (!sourceRecordId && !overrideSrc) {
    throw new Error("record needs an 'id' (source id) or an explicit 'ngsiLdId'/'@id' IRI");
  }
  return { entityId: buildEntityId(entityType, sourceRecordId ?? overrideSrc!, overrideSrc), sourceRecordId, entityType };
}

/**
 * Map one raw connector record into the split storage model:
 *   _core (private) + entity (public identity) + attributes (dynamic).
 *
 * - reserved field names are quarantined (never silently promoted),
 * - unregistered fields are stored anyway (business data is not lost) but
 *   default-deny keeps them out of exports until a steward registers them,
 * - identity fields never become attributes (no id-squatting).
 */
export function ingestRecord(
  datasource: DatasourceLike,
  registry: RegistryAttribute[],
  raw: Record<string, any>,
  principal: IngestPrincipal | null,
  previous?: StoredRecord | null,
): IngestResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('record must be a JSON object');
  }
  const quarantined: Array<{ field: string; reason: string }> = [];
  const { entityId, sourceRecordId, entityType } = resolveIdentity(datasource, raw, previous);
  const now = new Date().toISOString();
  // Null-prototype map: assigning a dynamic key can never touch Object.prototype.
  const attributes: Record<string, any> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    if (IDENTITY_KEYS.has(lower)) continue; // identity is handled above, never an attribute
    if (isReservedAttributeName(key)) {
      quarantined.push({ field: key, reason: 'reserved name — platform metadata cannot be set by records' });
      continue;
    }
    if (!isValidAttributeName(key)) {
      quarantined.push({ field: key, reason: 'invalid attribute name' });
      continue;
    }
    const def = registry.find((a) => a.name === key || a.sourceField === key);
    try {
      attributes[def ? def.name : key] = toNgsiLdAttribute(key, value, def);
    } catch (e: any) {
      quarantined.push({ field: key, reason: String(e?.message || e).slice(0, 200) });
    }
  }
  const core: Record<string, any> = {
    internalId: previous?.core?.internalId ?? undefined,
    tenantId: principal?.org ?? previous?.core?.tenantId ?? null,
    accountId: principal?.account ?? previous?.core?.accountId ?? null,
    datasourceId: datasource.id,
    sourceRecordId: sourceRecordId ?? null,
    version: (previous?.version ?? 0) + 1,
    ingestedBy: principal?.sub ?? previous?.core?.ingestedBy ?? null,
    createdAt: previous?.core?.createdAt ?? now,
    updatedAt: now,
  };
  return {
    record: {
      datasourceId: datasource.id,
      entityId,
      sourceRecordId: sourceRecordId ?? null,
      version: core.version,
      core,
      entity: { id: entityId, type: entityType },
      attributes,
    },
    quarantined,
  };
}

export type ProjectionMode = 'public' | 'restricted';

export interface ProjectEntityOptions {
  registry: RegistryAttribute[];
  contextUrls?: string[];
  mode?: ProjectionMode;
  includeContext?: boolean;
  attrs?: string[];
  keyValues?: boolean;
  sysAttrs?: boolean;
}

function toKeyValue(attribute: any): any {
  if (!attribute || typeof attribute !== 'object') return attribute;
  if (attribute.type === 'Relationship') return attribute.object;
  if (attribute.type === 'Property' || attribute.type === 'GeoProperty') return attribute.value;
  return attribute;
}

function dedupeContexts(extra?: string[]): string[] {
  const out: string[] = [NGSI_LD_CORE_CONTEXT];
  const seen = new Set<string>(out);
  for (const raw of extra || []) {
    const s = String(raw || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** STRUCTURAL ALLOWLIST — the only function allowed to turn a stored record
 *  into an API payload. It builds a fresh object from entity + registry-
 *  approved attributes and never reads `_core` (or any other region except
 *  explicitly requested sysAttrs timestamps). */
export function projectEntity(
  record: StoredRecord,
  opts: ProjectEntityOptions,
): any {
  const mode: ProjectionMode = opts.mode === 'restricted' ? 'restricted' : 'public';
  const allowedVisibility = mode === 'restricted' ? new Set(['public', 'restricted']) : new Set(['public']);
  const attrFilter = opts.attrs && opts.attrs.length ? new Set(opts.attrs) : null;
  const out: any = {
    id: record.entity.id,
    type: record.entity.type,
  };
  if (opts.sysAttrs) {
    if (record.core?.createdAt) out.createdAt = record.core.createdAt;
    if (record.core?.updatedAt) out.modifiedAt = record.core.updatedAt;
  }
  for (const [name, attribute] of Object.entries(record.attributes || {})) {
    if (isReservedAttributeName(name)) continue; // belt & braces: reserved never project
    if (attrFilter && !attrFilter.has(name)) continue;
    const def = opts.registry.find((a) => a.name === name);
    if (!def) continue; // default deny — unregistered field
    if (!allowedVisibility.has(def.visibility)) continue; // policy filter
    out[name] = opts.keyValues ? toKeyValue(attribute) : attribute;
  }
  if (opts.includeContext !== false) {
    out['@context'] = dedupeContexts(opts.contextUrls);
  }
  return out;
}

/** Merge/append NGSI-LD attributes onto an existing stored record while
 *  preserving `_core` identity/timestamps and quarantining reserved names. */
export function mergeEntityAttributes(
  existing: StoredRecord,
  registry: RegistryAttribute[],
  patch: Record<string, any>,
  principal: IngestPrincipal | null,
  opts: { noOverwrite?: boolean; deleteNull?: boolean } = {},
): IngestResult {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('attributes patch must be a JSON object');
  }
  const quarantined: Array<{ field: string; reason: string }> = [];
  const attributes: Record<string, any> = Object.create(null);
  for (const [k, v] of Object.entries(existing.attributes || {})) {
    attributes[k] = v;
  }
  for (const [key, value] of Object.entries(patch)) {
    const lower = key.toLowerCase();
    if (IDENTITY_KEYS.has(lower)) continue;
    if (isReservedAttributeName(key)) {
      quarantined.push({ field: key, reason: 'reserved name — platform metadata cannot be set by records' });
      continue;
    }
    if (!isValidAttributeName(key)) {
      quarantined.push({ field: key, reason: 'invalid attribute name' });
      continue;
    }
    const def = registry.find((a) => a.name === key || a.sourceField === key);
    const targetName = def ? def.name : key;
    if (opts.deleteNull && value === null) {
      delete attributes[targetName];
      continue;
    }
    if (opts.noOverwrite && targetName in attributes) {
      continue;
    }
    try {
      attributes[targetName] = toNgsiLdAttribute(key, value, def);
    } catch (e: any) {
      quarantined.push({ field: key, reason: String(e?.message || e).slice(0, 200) });
    }
  }
  const now = new Date().toISOString();
  const nextVersion = (existing.version || 0) + 1;
  const core: Record<string, any> = {
    ...(existing.core || {}),
    version: nextVersion,
    ingestedBy: principal?.sub ?? existing.core?.ingestedBy ?? null,
    updatedAt: now,
  };
  return {
    record: {
      datasourceId: existing.datasourceId,
      entityId: existing.entityId,
      sourceRecordId: existing.sourceRecordId,
      version: nextVersion,
      core,
      entity: { ...existing.entity },
      attributes,
    },
    quarantined,
  };
}

// ---------- NGSI-LD query (`q`) & geo-query evaluators ----------
// Always evaluated strictly against the visibility-filtered projected entity.

type QNode =
  | { kind: 'and'; left: QNode; right: QNode }
  | { kind: 'or'; left: QNode; right: QNode }
  | { kind: 'cmp'; path: string; op: string; rhs: string[] }
  | { kind: 'exists'; path: string };

function tokenizeQ(q: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < q.length) {
    const ch = q[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(' || ch === ')' || ch === ';' || ch === '|') {
      tokens.push(ch);
      i++;
      continue;
    }
    let buf = '';
    while (i < q.length) {
      const c = q[i];
      if (c === '(' || c === ')' || c === ';' || c === '|') break;
      if (c === '"' || c === "'") {
        const quote = c;
        buf += quote;
        i++;
        let closed = false;
        while (i < q.length) {
          const qc = q[i];
          if (qc === '\\' && i + 1 < q.length) {
            buf += q[i + 1];
            i += 2;
            continue;
          }
          if (qc === quote) {
            buf += quote;
            i++;
            closed = true;
            break;
          }
          buf += qc;
          i++;
        }
        if (!closed) throw new Error('unterminated string in q');
        continue;
      }
      buf += c;
      i++;
    }
    if (buf.trim()) tokens.push(buf.trim());
  }
  return tokens;
}

function splitRhsList(raw: string): string[] {
  const items: string[] = [];
  let cur = '';
  let inQuote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inQuote) {
      if (c === inQuote) {
        inQuote = null;
      }
      cur += c;
    } else if (c === '"' || c === "'") {
      inQuote = c;
      cur += c;
    } else if (c === ',') {
      items.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  if (cur.trim() || items.length > 0) items.push(cur.trim());
  return items.filter((s) => s.length > 0);
}

function parseQExpr(raw: string): QNode {
  const tokens = tokenizeQ(raw);
  if (!tokens.length) throw new Error('empty q filter');
  let pos = 0;

  function parseOr(): QNode {
    let node = parseAnd();
    while (pos < tokens.length && tokens[pos] === '|') {
      pos++;
      node = { kind: 'or', left: node, right: parseAnd() };
    }
    return node;
  }

  function parseAnd(): QNode {
    let node = parsePrimary();
    while (pos < tokens.length && tokens[pos] === ';') {
      pos++;
      node = { kind: 'and', left: node, right: parsePrimary() };
    }
    return node;
  }

  function parsePrimary(): QNode {
    if (pos >= tokens.length) throw new Error('unexpected end of q');
    const tok = tokens[pos];
    if (tok === '(') {
      pos++;
      const inner = parseOr();
      if (tokens[pos] !== ')') throw new Error('unclosed parenthesis in q');
      pos++;
      return inner;
    }
    if (tok === ')' || tok === ';' || tok === '|') {
      throw new Error(`unexpected token '${tok}' in q`);
    }
    pos++;
    const m = /^([A-Za-z_][A-Za-z0-9_.\-\[\]]*?)(==|!=|>=|<=|~=|!~=|==|>|<)(.+)$/.exec(tok);
    if (m) {
      const path = m[1].trim();
      const op = m[2];
      const rhs = splitRhsList(m[3].trim());
      if (!path || !rhs.length) throw new Error('invalid comparison in q');
      return { kind: 'cmp', path, op, rhs };
    }
    if (/^[A-Za-z_][A-Za-z0-9_.\-\[\]]*$/.test(tok)) {
      return { kind: 'exists', path: tok };
    }
    throw new Error(`invalid q term '${tok}'`);
  }

  const root = parseOr();
  if (pos < tokens.length) throw new Error(`unexpected trailing token '${tokens[pos]}' in q`);
  return root;
}

function parseQScalar(raw: string): string | number | boolean {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function resolveEntityPath(entity: Record<string, any>, path: string): any {
  const parts = path.split('.').filter(Boolean);
  if (!parts.length) return undefined;
  let cur: any = entity[parts[0]];
  if (cur === undefined) return undefined;
  if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
    if (cur.type === 'Property' || cur.type === 'GeoProperty') {
      if (parts.length > 1 && ['observedAt', 'unitCode', 'datasetId', 'instanceId'].includes(parts[1])) {
        cur = cur[parts[1]];
        for (let i = 2; i < parts.length; i++) cur = cur?.[parts[i]];
        return cur;
      }
      cur = cur.value;
    } else if (cur.type === 'Relationship') {
      if (parts.length > 1 && ['observedAt', 'datasetId', 'instanceId'].includes(parts[1])) {
        cur = cur[parts[1]];
        for (let i = 2; i < parts.length; i++) cur = cur?.[parts[i]];
        return cur;
      }
      cur = cur.object;
    }
  }
  for (let i = 1; i < parts.length; i++) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[parts[i]];
  }
  return cur;
}

function compareScalar(actual: any, op: string, rhsRaw: string): boolean {
  if (actual === undefined || actual === null) return false;
  const expected = parseQScalar(rhsRaw);
  if (op === '~=' || op === '!~=') {
    let matched = false;
    try {
      const re = new RegExp(String(expected));
      matched = re.test(String(actual));
    } catch {
      throw new Error('invalid regex in q');
    }
    return op === '~=' ? matched : !matched;
  }
  if (op === '==') {
    if (Array.isArray(actual)) return actual.some((item) => item === expected || String(item) === String(expected));
    return actual === expected || String(actual) === String(expected);
  }
  if (op === '!=') {
    if (Array.isArray(actual)) return !actual.some((item) => item === expected || String(item) === String(expected));
    return actual !== expected && String(actual) !== String(expected);
  }
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (op === '>') return actual > expected;
    if (op === '>=') return actual >= expected;
    if (op === '<') return actual < expected;
    if (op === '<=') return actual <= expected;
  }
  const aStr = String(actual);
  const bStr = String(expected);
  if (op === '>') return aStr > bStr;
  if (op === '>=') return aStr >= bStr;
  if (op === '<') return aStr < bStr;
  if (op === '<=') return aStr <= bStr;
  return false;
}

function evalQ(entity: Record<string, any>, node: QNode): boolean {
  if (node.kind === 'and') return evalQ(entity, node.left) && evalQ(entity, node.right);
  if (node.kind === 'or') return evalQ(entity, node.left) || evalQ(entity, node.right);
  const actual = resolveEntityPath(entity, node.path);
  if (node.kind === 'exists') return actual !== undefined && actual !== null;
  if (node.op === '!=') {
    return actual !== undefined && node.rhs.every((r) => compareScalar(actual, '!=', r));
  }
  return node.rhs.some((r) => compareScalar(actual, node.op, r));
}

/** Compile an NGSI-LD `q` filter expression into a predicate over projected entities. */
export function compileNgsiQuery(q: string): (entity: Record<string, any>) => boolean {
  const ast = parseQExpr(q);
  return (entity: Record<string, any>) => evalQ(entity, ast);
}

/** Evaluate an NGSI-LD `q` filter string against one projected entity. */
export function matchesNgsiQuery(entity: Record<string, any>, q: string): boolean {
  return compileNgsiQuery(q)(entity);
}

export interface GeoQueryParams {
  georel: string;
  geometry: string;
  coordinates: string;
  geoproperty?: string;
}

function haversineMeters(lon1: number, lat1: number, lon2: number, lat2: number): number {
  const R = 6371000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function extractPoint(geoAttr: any): [number, number] | null {
  const val = geoAttr?.type === 'GeoProperty' ? geoAttr.value : geoAttr;
  if (!val || typeof val !== 'object' || val.type !== 'Point' || !Array.isArray(val.coordinates) || val.coordinates.length < 2) {
    return null;
  }
  const lon = Number(val.coordinates[0]);
  const lat = Number(val.coordinates[1]);
  return Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : null;
}

/** Compile NGSI-LD geo-query parameters into a predicate over projected entities. */
export function compileGeoQuery(params: GeoQueryParams): (entity: Record<string, any>) => boolean {
  const georel = String(params.georel || '').trim();
  const geometry = String(params.geometry || '').trim();
  const prop = String(params.geoproperty || 'location').trim() || 'location';
  let coords: any;
  try {
    coords = JSON.parse(String(params.coordinates || ''));
  } catch {
    throw new Error('coordinates must be valid JSON');
  }
  const relParts = georel.split(';').map((s) => s.trim()).filter(Boolean);
  const relOp = relParts[0];
  if (relOp === 'near') {
    if (geometry !== 'Point' || !Array.isArray(coords) || coords.length < 2 || !Number.isFinite(Number(coords[0])) || !Number.isFinite(Number(coords[1]))) {
      throw new Error('near georel requires geometry=Point and [lon,lat] coordinates');
    }
    const targetLon = Number(coords[0]);
    const targetLat = Number(coords[1]);
    let maxDist: number | null = null;
    let minDist: number | null = null;
    for (const mod of relParts.slice(1)) {
      const m = /^(maxDistance|minDistance)(?:==|:)(\d+(?:\.\d+)?)$/.exec(mod);
      if (!m) throw new Error(`invalid near modifier '${mod}'`);
      if (m[1] === 'maxDistance') maxDist = Number(m[2]);
      else minDist = Number(m[2]);
    }
    if (maxDist === null && minDist === null) {
      throw new Error('near georel requires maxDistance or minDistance');
    }
    return (entity: Record<string, any>) => {
      const pt = extractPoint(entity[prop]);
      if (!pt) return false;
      const d = haversineMeters(pt[0], pt[1], targetLon, targetLat);
      if (maxDist !== null && d > maxDist) return false;
      if (minDist !== null && d < minDist) return false;
      return true;
    };
  }
  if (relOp === 'within' || relOp === 'intersects' || relOp === 'contains' || relOp === 'disjoint' || relOp === 'equals') {
    if (geometry !== 'Polygon' || !Array.isArray(coords) || !Array.isArray(coords[0]) || coords[0].length < 3) {
      throw new Error(`${relOp} georel requires geometry=Polygon with linear ring coordinates`);
    }
    const ring: number[][] = coords[0].map((c: any) => [Number(c[0]), Number(c[1])]);
    if (ring.some((p) => !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) {
      throw new Error('invalid polygon coordinates');
    }
    return (entity: Record<string, any>) => {
      const pt = extractPoint(entity[prop]);
      if (!pt) return false;
      const inside = pointInRing(pt[0], pt[1], ring);
      return relOp === 'disjoint' ? !inside : inside;
    };
  }
  throw new Error(`unsupported georel '${relOp}'`);
}

export function matchesGeoQuery(entity: Record<string, any>, params: GeoQueryParams): boolean {
  return compileGeoQuery(params)(entity);
}
