// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC

export const API_VERSION = 'synapseone.space/v1';
export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_RESOURCES = 500;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const COLLECTIONS = '/v1/base/databases/default/collections';

const resources = {
  BaseCollection: { path: COLLECTIONS, fields: ['description', 'mapping'] },
  Queue: { path: '/v1/queue/queues', fields: ['maxAttempts', 'visibilityTimeoutSeconds'] },
  StreamTopic: { path: '/v1/stream/topics', fields: ['maxLen', 'minId', 'retentionMs'] },
};
export const RESOURCE_KINDS = Object.freeze(Object.keys(resources));

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
function requireKeys(value, keys, label) {
  if (!isObject(value)) throw new Error(`${label} must be an object`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`${label} contains unsupported field "${key}"`);
  }
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function normalizeMapping(mapping, label) {
  requireKeys(mapping, ['additional', 'fields'], label);
  if (!isObject(mapping.fields) || Object.keys(mapping.fields).length > 100) {
    throw new Error(`${label}.fields must be an object with at most 100 fields`);
  }
  if (Object.hasOwn(mapping, 'additional') && typeof mapping.additional !== 'boolean') {
    throw new Error(`${label}.additional must be a boolean`);
  }
  const paths = new Set();
  const fields = Object.entries(mapping.fields).map(([name, field]) => {
    const entry = `${label}.fields.${name}`;
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) || name.trim() !== name) {
      throw new Error(`${entry} has an invalid field name`);
    }
    requireKeys(field, ['path', 'type', 'required', 'dimension', 'metric'], entry);
    const segments = typeof field.path === 'string' ? field.path.split('.') : [];
    if (!segments.length || segments.length > 16 || segments.some((part) =>
      !/^[A-Za-z0-9_$-]{1,64}$/.test(part) || part.trim() !== part ||
      ['__proto__', 'prototype', 'constructor'].includes(part))) {
      throw new Error(`${entry}.path is invalid`);
    }
    if (paths.has(field.path)) throw new Error(`${entry}.path is duplicated`);
    paths.add(field.path);
    if (Object.hasOwn(field, 'type') && !['string', 'number', 'boolean', 'date', 'array', 'object', 'vector', 'any'].includes(field.type)) {
      throw new Error(`${entry}.type is invalid`);
    }
    if (Object.hasOwn(field, 'required') && typeof field.required !== 'boolean') {
      throw new Error(`${entry}.required must be a boolean`);
    }
    if (Object.hasOwn(field, 'dimension')) integer(field.dimension, 1, 4096, `${entry}.dimension`);
    if (Object.hasOwn(field, 'metric') && !['cosine', 'l2', 'ip'].includes(field.metric)) {
      throw new Error(`${entry}.metric is invalid`);
    }
    return [name, field];
  });
  return { additional: mapping.additional ?? false, fields: Object.fromEntries(fields) };
}

function normalizeSpec(kind, spec, label) {
  const { fields } = resources[kind];
  requireKeys(spec, fields, label);
  const result = {};
  for (const field of fields) {
    if (!Object.hasOwn(spec, field)) continue;
    const value = spec[field];
    const fieldLabel = `${label}.${field}`;
    if (field === 'mapping') {
      result.mapping = normalizeMapping(value, fieldLabel);
    } else if (field === 'description') {
      if (value !== null && (typeof value !== 'string' || [...value].length > 500)) {
        throw new Error(`${fieldLabel} must be null or a string up to 500 characters`);
      }
      result.description = value;
    } else if (field === 'minId') {
      if (typeof value !== 'string' || !value) throw new Error(`${fieldLabel} must be a nonempty string`);
      result.minId = value;
    } else {
      const bounds = field === 'maxAttempts' ? [1, 100] : field === 'visibilityTimeoutSeconds'
        ? [1, 3600] : [0, Number.MAX_SAFE_INTEGER];
      result[field] = integer(value, ...bounds, fieldLabel);
    }
  }
  return result;
}

const identity = ({ kind, name }) => `${kind}/${name}`;
const byIdentity = (a, b) => {
  const left = identity(a);
  const right = identity(b);
  return left < right ? -1 : left > right ? 1 : 0;
};
const sortedJson = (value) => JSON.stringify(value, (_key, item) =>
  isObject(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);

export function parseManifest(text) {
  if (new TextEncoder().encode(text).length > MAX_MANIFEST_BYTES) throw new Error('Platform manifest exceeds 2 MiB');
  let manifest;
  try {
    manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Platform manifest must contain valid JSON');
  }
  return validateManifest(manifest);
}

function validateManifest(manifest) {
  requireKeys(manifest, ['apiVersion', 'resources'], 'Manifest');
  if (manifest.apiVersion !== API_VERSION) throw new Error(`apiVersion must be "${API_VERSION}"`);
  if (!Array.isArray(manifest.resources) || manifest.resources.length > MAX_RESOURCES) {
    throw new Error(`resources must be an array with at most ${MAX_RESOURCES} entries`);
  }
  const seen = new Set();
  const entries = manifest.resources.map((resource, index) => {
    const label = `resources[${index}]`;
    requireKeys(resource, ['kind', 'name', 'spec'], label);
    const { kind, name, spec } = resource;
    if (!RESOURCE_KINDS.includes(kind)) throw new Error(`${label}.kind is unsupported`);
    if (typeof name !== 'string' || !NAME.test(name) || name.trim() !== name) {
      throw new Error(`${label}.name must match ${NAME}`);
    }
    const key = identity(resource);
    if (seen.has(key)) throw new Error(`Duplicate resource ${key}`);
    seen.add(key);
    return { kind, name, spec: normalizeSpec(kind, spec, key) };
  });
  return { apiVersion: API_VERSION, resources: entries.sort(byIdentity) };
}

function baseScope(verified) {
  const jwt = verified?.type === 'jwt';
  const org = jwt ? (verified.claims?.kind === 'service-account' ? undefined : verified.claims?.org) : verified?.org_id;
  const account = jwt ? verified.claims?.account : verified?.account_id;
  if (verified?.valid !== true || !(org || account)) {
    throw new Error('BaseCollection requires an organization or account credential');
  }
  return { org, account };
}

async function listBase(request) {
  const scope = baseScope(await request('GET', '/v1/auth/verify'));
  let items;
  try {
    items = await request('GET', COLLECTIONS);
  } catch (error) {
    const data = error.data ?? error.body;
    if (error.status === 404 && (data?.error === 'database_not_found' || data?.error?.code === 'database_not_found' || data?.code === 'database_not_found')) return [];
    throw error;
  }
  if (Array.isArray(items) && items.some((item) =>
    (item.orgId ?? null) !== (scope.org ?? null)
    || (item.accountId && item.accountId !== scope.account)
    || (!scope.org && !item.accountId))) {
    throw new Error('The default database belongs to another account. Select the intended account before managing collections.');
  }
  return items;
}

async function listResources(request, kinds, prefix = '') {
  const entries = [];
  for (const kind of kinds) {
    const response = kind === 'BaseCollection'
      ? await listBase(request)
      : await request('GET', resources[kind].path);
    const items = kind === 'StreamTopic' ? response?.topics : response;
    if (!Array.isArray(items)) throw new Error(`Unexpected ${kind} list response`);
    for (const item of items) {
      if (typeof item?.name !== 'string') throw new Error(`Unexpected ${kind} in list response`);
      if (!item.name.startsWith(prefix)) continue;
      const spec = Object.fromEntries(resources[kind].fields.filter((field) => Object.hasOwn(item, field))
        .map((field) => [field, item[field]]));
      if (kind === 'BaseCollection') {
        spec.description ??= null;
        spec.mapping ??= { additional: false, fields: {} };
      }
      entries.push({ kind, name: item.name, spec });
    }
  }
  return entries;
}

export async function exportManifest(request, kinds = RESOURCE_KINDS, prefix = '') {
  if (kinds.length === 0 || new Set(kinds).size !== kinds.length || kinds.some((kind) => !RESOURCE_KINDS.includes(kind))) {
    throw new Error(`Select at least one unique resource kind: ${RESOURCE_KINDS.join(', ')}`);
  }
  const manifest = validateManifest({ apiVersion: API_VERSION, resources: await listResources(request, kinds, prefix) });
  const text = JSON.stringify(manifest, null, 2) + '\n';
  if (new TextEncoder().encode(text).length > MAX_MANIFEST_BYTES) throw new Error('Export exceeds 2 MiB. Narrow the resource kinds or name prefix.');
  return text;
}

export async function planManifest(request, manifest) {
  const desired = validateManifest(manifest).resources;
  const kinds = [...new Set(desired.map((entry) => entry.kind))];
  const current = new Map((await listResources(request, kinds)).map((entry) => [identity(entry), entry.spec]));
  return desired.map(({ kind, name, spec }) => {
    const existing = current.get(identity({ kind, name }));
    if (!existing) return { action: 'create', kind, name, after: spec };
    const changes = Object.entries(spec).filter(([field, value]) => sortedJson(existing[field]) !== sortedJson(value));
    return {
      action: changes.length ? 'update' : 'unchanged',
      kind,
      name,
      before: Object.fromEntries(changes.map(([field]) => [field, existing[field] ?? null])),
      after: Object.fromEntries(changes),
    };
  });
}

export async function applyManifest(request, manifest, reviewedPlan) {
  const plan = await planManifest(request, manifest);
  if (reviewedPlan && sortedJson(reviewedPlan) !== sortedJson(plan)) {
    throw new Error('The plan changed. Preview the manifest again before applying.');
  }
  let applied = 0;
  for (const { action, kind, name, after } of plan) {
    if (action === 'unchanged') continue;
    const { path } = resources[kind];
    const resourcePath = `${path}/${encodeURIComponent(name)}`;
    try {
      if (kind !== 'BaseCollection') await request('PUT', resourcePath, after);
      else if (action === 'create') await request('POST', path, { name, ...after });
      else await request('PATCH', resourcePath, after);
      applied += 1;
    } catch (error) {
      throw new Error(`${action} ${identity({ kind, name })} failed after ${applied} successful changes. Re-run the plan before retrying. ${error.message}`, { cause: error });
    }
  }
  return plan;
}
