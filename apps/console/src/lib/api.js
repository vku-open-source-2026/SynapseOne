// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
// synapseone API client (fetch-based, mirrors @synapseone/sdk). Apache-2.0.
export function baseUrl() {
  if (typeof window !== 'undefined' && window.SYNAPSEONE_CONFIG?.BASE_URL) {
    return String(window.SYNAPSEONE_CONFIG.BASE_URL).replace(/\/$/, '');
  }
  return (import.meta.env?.VITE_SYNAPSEONE_BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
}

/**
 * Session hook wired by AuthProvider (auth.jsx). Lets req() silently rotate an
 * expired access token (single retry) and drop the session when the refresh
 * itself is dead — without touching every page. Null-safe when unwired (tests).
 */
export const authStore = {
  get: () => null,
  set: () => {},
  clear: () => {},
};

export class SynapseOneError extends Error {
  constructor(status, path, body) {
    super(`synapseone ${status} ${path}: ${typeof body === 'string' ? body : JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

/**
 * Single-flight rotation: parallel 401s share ONE refresh call. Without this,
 * two concurrent rotations with the same single-use refresh token would race —
 * the loser gets invalid_refresh and would wipe the winner's fresh session.
 */
let refreshInflight = null;
function rotateOnce() {
  if (!refreshInflight) {
    const rt = authStore.get()?.refreshToken;
    if (!rt) return Promise.resolve(null);
    refreshInflight = req('/v1/auth/refresh', { method: 'POST', body: { refreshToken: rt } })
      .then((rotated) => {
        authStore.set({
          token: rotated.accessToken,
          refreshToken: rotated.refreshToken,
          ...(typeof rotated.mustChangePassword === 'boolean' ? { mustChangePassword: rotated.mustChangePassword } : {}),
        });
        return rotated;
      })
      .catch(() => {
        // Only drop the session if nobody rotated since (a parallel winner may
        // have already stored a fresh pair — don't wipe it with a stale failure).
        if (authStore.get()?.refreshToken === rt) authStore.clear();
        return null;
      })
      .finally(() => {
        refreshInflight = null;
      });
  }
  return refreshInflight;
}

async function req(path, { method = 'GET', body, token, apiKey, headers: extraHeaders, _retried, retryAuth = true } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (apiKey) headers['X-API-Key'] = apiKey;
  const sameOriginOidc = path.startsWith('/v1/auth/oidc/')
    && typeof window !== 'undefined'
    && window.SYNAPSEONE_CONFIG?.OIDC_SAME_ORIGIN === true;
  let r;
  try {
    r = await fetch(`${sameOriginOidc ? '' : baseUrl()}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`synapseone network ${path}: ${e.message || e}`);
  }
  // Silent refresh: expired access token + live refresh token → rotate once,
  // persist via the store, and retry the original call. Never loops (one retry).
  // Credential challenges also return 401 for wrong passwords/MFA codes.
  // Replaying them would consume two lockout attempts for one user action.
  // /v1/auth/me and /v1/auth/verify remain eligible for session rotation.
  // Cross-tab race: refresh tokens are single-use, so a sibling tab may have
  // already rotated while this call was in flight. The store reads localStorage
  // (shared across tabs) — if it already holds a newer access token, retry with
  // it instead of burning a rotation; if our rotation lost to a sibling's,
  // pick up the winner's token instead of logging the user out.
  const NO_RETRY = new Set([
    '/v1/auth/login', '/v1/auth/refresh', '/v1/auth/logout',
    '/v1/auth/logout-all', '/v1/auth/oidc/callback',
    '/v1/auth/contexts/switch', '/v1/platform/session', '/v1/auth/mfa/verify',
  ]);
  if (r.status === 401 && retryAuth && !_retried && token && !NO_RETRY.has(path.split(/[?#]/, 1)[0])) {
    const stored = authStore.get()?.token;
    if (stored && stored !== token) {
      return req(path, { method, body, token: stored, apiKey, headers: extraHeaders, _retried: true });
    }
    const rotated = await rotateOnce();
    if (rotated) {
      return req(path, { method, body, token: rotated.accessToken, apiKey, headers: extraHeaders, _retried: true });
    }
    const winner = authStore.get()?.token;
    if (winner && winner !== token) {
      return req(path, { method, body, token: winner, apiKey, headers: extraHeaders, _retried: true });
    }
  }
  const text = await r.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (r.status === 403 && data?.error === 'password_change_required') {
    authStore.set({ mustChangePassword: true });
  }
  if (!r.ok) throw new SynapseOneError(r.status, path, data);
  return data;
}

const get = (path, auth) => req(path, { ...auth });
const post = (path, body, auth) => req(path, { method: 'POST', body, ...auth });
const put = (path, body, auth) => req(path, { method: 'PUT', body, ...auth });
const patch = (path, body, auth) => req(path, { method: 'PATCH', body, ...auth });
const del = (path, auth) => req(path, { method: 'DELETE', ...auth });
// Generic call through the session-aware client (silent refresh on 401).
// Pages that fetch() directly bypass token rotation — use this instead.
const call = (method, path, body, auth) => req(path, { method, body, ...auth });
const pageQs = (params = {}) => {
  const q = new URLSearchParams({ paged: '1' });
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== '') q.set(k, String(v));
  }
  return `?${q.toString()}`;
};
// Plain query string for endpoints that do not use the paged envelope.
const qs = (params = {}) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v) !== '') q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : '';
};

async function uploadBinary(path, body, contentType, auth) {
  const headers = { 'Content-Type': contentType || 'application/octet-stream' };
  const token = auth?.token || authStore.get()?.token;
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`${baseUrl()}${path}`, { method: 'PUT', headers, body });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) throw new SynapseOneError(response.status, path, data);
  return data;
}

function ocsObjectPath(bucket, key) {
  const encodedBucket = encodeURIComponent(bucket);
  const encodedKey = String(key || '').split('/').map((part) => encodeURIComponent(part)).join('/');
  return `/v1/ocs/buckets/${encodedBucket}/objects/${encodedKey}`;
}

function baseCollectionsPath(db) {
  return db
    ? `/v1/base/databases/${encodeURIComponent(db)}/collections`
    : '/v1/base/collections';
}

function baseCollectionPath(col, db) {
  return db
    ? `${baseCollectionsPath(db)}/${encodeURIComponent(col)}`
    : `/v1/base/collections/${encodeURIComponent(col)}`;
}

export const api = {
  call,
  login: (email, orgSlug, password) => post('/v1/auth/login', {
    email,
    orgSlug,
    ...(typeof password === 'string' && password.length ? { password } : {}),
  }),
  verifyMfa: (mfaToken, code, recoveryCode) => post('/v1/auth/mfa/verify', code ? { mfaToken, code } : { mfaToken, recoveryCode }),
  acceptInvite: (token, password, displayName) => post('/v1/auth/invite/accept', {
    token,
    password,
    ...(displayName ? { displayName } : {}),
  }),
  mfaStatus: (auth) => get('/v1/auth/mfa', auth),
  mfaSetup: (auth) => post('/v1/auth/mfa/totp/setup', {}, auth),
  mfaEnable: (code, auth) => post('/v1/auth/mfa/totp/enable', { code }, auth),
  mfaRecoveryCodes: (code, auth) => post('/v1/auth/mfa/recovery-codes', { code }, auth),
  mfaDisable: (body, auth) => post('/v1/auth/mfa/disable', body, auth),
  resetUserMfa: (userId, auth) => del(`/v1/users/${encodeURIComponent(userId)}/mfa`, auth),
  unlockUser: (userId, auth) => post(`/v1/users/${encodeURIComponent(userId)}/unlock`, {}, auth),
  oidcStart: (orgSlug) => get(`/v1/auth/oidc/start${orgSlug ? `?org=${encodeURIComponent(orgSlug)}` : ''}`),
  oidcCallback: (code, state) => post('/v1/auth/oidc/callback', { code, state }),
  oidcConfig: () => get('/v1/auth/oidc/config'),
  refresh: (refreshToken) => post('/v1/auth/refresh', { refreshToken }),
  logoutAll: (refreshToken) => post('/v1/auth/logout-all', { refreshToken }),
  logoutServer: (refreshToken) =>
    post('/v1/auth/logout', { refreshToken }).catch(() => ({ ok: false })),
  me: (a) => get('/v1/auth/me', a),
  consoleAccess: (accountId, a) => get(`/v1/auth/console-access${qs({ accountId })}`, a),
  changePassword: (currentPassword, newPassword, a) => post('/v1/auth/password/change', { currentPassword, newPassword }, a),
  authContexts: (a) => get('/v1/auth/contexts', a),
  switchContext: (orgId, password, a) => post('/v1/auth/contexts/switch', { orgId, password }, a),
  orgs: (a) => get('/v1/orgs', a),
  orgsPaged: (params, a) => get(`/v1/orgs${pageQs(params)}`, a),
  org: (orgId, a) => get(`/v1/orgs/${encodeURIComponent(orgId)}`, a),
  orgQuotas: (orgId, a) => get(`/v1/orgs/${encodeURIComponent(orgId)}/quotas`, a),
  createOrg: (slug, displayName, a) => post('/v1/orgs', { slug, displayName }, a),
  updateOrg: (orgId, displayName, a) => patch(`/v1/orgs/${encodeURIComponent(orgId)}`, { displayName }, a),
  accounts: (orgId, a) => get(`/v1/orgs/${encodeURIComponent(orgId)}/accounts`, a),
  accountsPaged: (orgId, params, a) => get(`/v1/orgs/${encodeURIComponent(orgId)}/accounts${pageQs(params)}`, a),
  createAccount: (orgId, slug, displayName, a) =>
    post(`/v1/orgs/${encodeURIComponent(orgId)}/accounts`, { slug, displayName }, a),
  account: (accountId, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}`, a),
  updateAccount: (accountId, displayName, a) => patch(`/v1/accounts/${encodeURIComponent(accountId)}`, { displayName }, a),
  retireAccount: (accountId, reason, a) =>
    post(`/v1/accounts/${encodeURIComponent(accountId)}/retire`, { reason }, a),
  reactivateAccount: (accountId, a) =>
    post(`/v1/accounts/${encodeURIComponent(accountId)}/reactivate`, {}, a),
  users: (orgId, a) => get(`/v1/orgs/${encodeURIComponent(orgId)}/users`, a),
  usersPaged: (orgId, params, a) => get(`/v1/orgs/${encodeURIComponent(orgId)}/users${pageQs(params)}`, a),
  createUser: (orgId, email, displayName, a) =>
    post(`/v1/orgs/${encodeURIComponent(orgId)}/users`, displayName ? { email, displayName } : { email }, a),
  updateUser: (userId, displayName, a) => patch(`/v1/users/${encodeURIComponent(userId)}`, { displayName }, a),
  roles: (accountId, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/roles`, a),
  rolesPaged: (accountId, params, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/roles${pageQs(params)}`, a),
  createRole: (accountId, slug, a) => post(`/v1/accounts/${encodeURIComponent(accountId)}/roles`, { slug }, a),
  deleteRole: (roleId, a) => del(`/v1/roles/${encodeURIComponent(roleId)}`, a),
  policies: (accountId, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/policies`, a),
  policiesPaged: (accountId, params, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/policies${pageQs(params)}`, a),
  createPolicy: (accountId, slug, document, a) =>
    post(`/v1/accounts/${encodeURIComponent(accountId)}/policies`, { slug, document }, a),
  deletePolicy: (policyId, a) => del(`/v1/policies/${encodeURIComponent(policyId)}`, a),
  revokeKey: (id, a) => del(`/v1/keys/${encodeURIComponent(id)}`, a),
  attach: (roleId, policyId, a) => post(`/v1/roles/${encodeURIComponent(roleId)}/attach`, { policyId }, a),
  detach: (roleId, policyId, a) => del(`/v1/roles/${encodeURIComponent(roleId)}/policies/${encodeURIComponent(policyId)}`, a),
  rolePolicies: (roleId, a) => get(`/v1/roles/${encodeURIComponent(roleId)}/policies`, a),
  assign: (userId, roleId, a) => post(`/v1/users/${encodeURIComponent(userId)}/assign`, { roleId }, a),
  unassign: (userId, roleId, a) => del(`/v1/users/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`, a),
  userRoles: (userId, a) => get(`/v1/users/${encodeURIComponent(userId)}/roles`, a),
  userPolicies: (userId, a) => get(`/v1/users/${encodeURIComponent(userId)}/policies`, a),
  authorize: (userId, action, resource, context, a) =>
    post('/v1/authorize', { userId, action, resource, context }, a),
  simulate: (documents, action, resource, context, a) =>
    post('/v1/authorize/dry-run', { documents, action, resource, context }, a),
  audit: (limit, actor, a, allowed) =>
    get(`/v1/audit?limit=${limit || 50}${actor ? `&actor=${encodeURIComponent(actor)}` : ''}${allowed === undefined ? '' : `&allowed=${allowed ? 'true' : 'false'}`}`, a),
  createKey: (accountId, name, a, opts = {}) =>
    post(`/v1/accounts/${encodeURIComponent(accountId)}/keys`, {
      name,
      scopes: opts.scopes && opts.scopes.length ? opts.scopes : ['*:read'],
      ...(opts.userId ? { userId: opts.userId } : {}),
    }, a),
  rotateKey: (id, graceSeconds, a) => post(`/v1/keys/${encodeURIComponent(id)}/rotate`, { graceSeconds: graceSeconds || 0 }, a),
  signingKeys: (params, a) => get(`/v1/signing/keys${qs(params)}`, a),
  signingKey: (id, a) => get(`/v1/signing/keys/${encodeURIComponent(id)}`, a),
  createSigningKey: (body, a) => post('/v1/signing/keys', body, a),
  rotateSigningKey: (id, body, a) => post(`/v1/signing/keys/${encodeURIComponent(id)}/rotate`, body, a),
  revokeSigningKey: (id, reason, a) => post(`/v1/signing/keys/${encodeURIComponent(id)}/revoke`, { reason }, a),
  signingSignatures: (params, a) => get(`/v1/signing/signatures${qs(params)}`, a),
  verifySignature: (body, a) => post('/v1/signing/verify', body, a),
  sessions: (a) => get('/v1/auth/sessions', a),
  revokeSession: (id, a) => del(`/v1/auth/sessions/${encodeURIComponent(id)}`, a),
  managedPolicies: (a) => get('/v1/managed-policies', a),
  setOrgAdmin: (userId, isOrgAdmin, a) => put(`/v1/users/${encodeURIComponent(userId)}/org-admin`, { isOrgAdmin }, a),
  saRoles: (id, a) => get(`/v1/service-accounts/${encodeURIComponent(id)}/roles`, a),
  saGrantRole: (id, roleId, a) => post(`/v1/service-accounts/${encodeURIComponent(id)}/roles`, { roleId }, a),
  saRevokeRole: (id, roleId, a) => del(`/v1/service-accounts/${encodeURIComponent(id)}/roles/${encodeURIComponent(roleId)}`, a),
  listKeys: (accountId, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/keys`, a),
  keysPaged: (accountId, params, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/keys${pageQs(params)}`, a),
  serviceAccounts: (accountId, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/service-accounts`, a),
  serviceAccountsPaged: (accountId, params, a) => get(`/v1/accounts/${encodeURIComponent(accountId)}/service-accounts${pageQs(params)}`, a),
  createSA: (accountId, slug, a) => post(`/v1/accounts/${encodeURIComponent(accountId)}/service-accounts`, { slug }, a),
  saToken: (id, a) => post(`/v1/service-accounts/${encodeURIComponent(id)}/token`, {}, a),
  templates: (a) => get('/v1/templates', a),
  workflows: (a) => get('/v1/workflows', a),
  createWorkflow: (template, name, a) => post('/v1/workflows', { template, name }, a),
  createWorkflowRaw: (name, definition, a) => post('/v1/workflows', { name, definition }, a),
  workflow: (id, a) => get(`/v1/workflows/${encodeURIComponent(id)}`, a),
  updateWorkflow: (id, patch, a) => put(`/v1/workflows/${encodeURIComponent(id)}`, patch, a),
  deleteWorkflow: (id, a) => del(`/v1/workflows/${encodeURIComponent(id)}`, a),
  activateWorkflow: (id, a) => post(`/v1/workflows/${encodeURIComponent(id)}/activate`, {}, a),
  deactivateWorkflow: (id, a) => post(`/v1/workflows/${encodeURIComponent(id)}/deactivate`, {}, a),
  executeWorkflow: (id, input, a) => post(`/v1/workflows/${encodeURIComponent(id)}/execute`, input ?? {}, a),
  executeWorkflowWait: (id, input, a, timeoutMs = 300000) => post(`/v1/workflows/${encodeURIComponent(id)}/execute?wait=1&timeoutMs=${encodeURIComponent(timeoutMs)}`, input ?? {}, a),
  workflowRunners: (a) => get('/v1/workflow-runners', a),
  workflowRunnerOptions: (a) => get('/v1/workflow-runners/options', a),
  createWorkflowRunner: (body, a) => post('/v1/workflow-runners', body, a),
  workflowRunner: (id, a) => get(`/v1/workflow-runners/${encodeURIComponent(id)}`, a),
  updateWorkflowRunner: (id, body, a) => patch(`/v1/workflow-runners/${encodeURIComponent(id)}`, body, a),
  deleteWorkflowRunner: (id, a) => del(`/v1/workflow-runners/${encodeURIComponent(id)}`, a),
  deleteWorkflowRunnerInstance: (id, instanceId, a) => del(`/v1/workflow-runners/${encodeURIComponent(id)}/instances/${encodeURIComponent(instanceId)}`, a),
  workflowRunnerConnection: (id, a) => get(`/v1/workflow-runners/${encodeURIComponent(id)}/connection`, a),
  workflowRunnerCommand: (id, apiKey, a) => post(`/v1/workflow-runners/${encodeURIComponent(id)}/command`, { apiKey }, a),
  testRun: (definition, input, a, workflowId) => post('/v1/workflows/test-run', { definition, input: input ?? {}, ...(workflowId ? { workflowId } : {}) }, a),
  executions: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/executions${s ? `?${s}` : ''}`, a);
  },
  execution: (id, a) => get(`/v1/executions/${encodeURIComponent(id)}`, a),
  executionWithData: (id, a) => get(`/v1/executions/${encodeURIComponent(id)}?includeData=true`, a),
  cancelExecution: (id, reason, a) => post(`/v1/executions/${encodeURIComponent(id)}/cancel`, { reason }, a),
  humanTasks: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/human-tasks${s ? `?${s}` : ''}`, a);
  },
  completeHumanTask: (id, decision, note, a) =>
    post(`/v1/human-tasks/${encodeURIComponent(id)}/complete`, { decision, ...(note ? { note } : {}) }, a),
  rejectHumanTask: (id, note, a) =>
    post(`/v1/human-tasks/${encodeURIComponent(id)}/reject`, { note }, a),
  credentials: (accountId, a) => get(`/v1/credentials${accountId ? `?accountId=${encodeURIComponent(accountId)}` : ''}`, a),
  createCredential: (accountId, name, kind, secret, a) => post('/v1/credentials', { accountId, name, kind, secret }, a),
  deleteCredential: (id, a) => del(`/v1/credentials/${encodeURIComponent(id)}`, a),
  agent: (question, history, a) => post('/v1/ai/agent', { question, history }, a),
  notifications: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/notifications${s ? `?${s}` : ''}`, a);
  },
  notification: (id, a) => get(`/v1/notifications/${encodeURIComponent(id)}`, a),
  sendNotification: (body, a) => post('/v1/notifications', body, a),
  cancelNotification: (id, a) => post(`/v1/notifications/${encodeURIComponent(id)}/cancel`, {}, a),
  retryNotification: (id, a) => post(`/v1/notifications/${encodeURIComponent(id)}/retry`, {}, a),
  notificationTemplates: (params, a) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && String(v) !== '') q.set(k, String(v));
    return get(`/v1/notifications/templates${q.toString() ? `?${q}` : ''}`, a);
  },
  createNotificationTemplate: (body, a) => post('/v1/notifications/templates', body, a),
  updateNotificationTemplate: (id, body, a) => patch(`/v1/notifications/templates/${encodeURIComponent(id)}`, body, a),
  deleteNotificationTemplate: (id, a) => del(`/v1/notifications/templates/${encodeURIComponent(id)}`, a),
  previewNotificationTemplate: (id, data, a) => post(`/v1/notifications/templates/${encodeURIComponent(id)}/preview`, { data }, a),
  notificationPreferences: (recipient, a) => get(`/v1/notifications/preferences/${encodeURIComponent(recipient)}`, a),
  setNotificationPreferences: (recipient, body, a) => put(`/v1/notifications/preferences/${encodeURIComponent(recipient)}`, body, a),
  // ---- SynapseOCS (object cloud storage) ----
  ocsBuckets: (a) => get('/v1/ocs/buckets?withStats=1', a),
  ocsCreateBucket: (name, quotaBytes, a) =>
    post('/v1/ocs/buckets', { name, ...(quotaBytes ? { quotaBytes: Number(quotaBytes) } : {}) }, a),
  ocsDeleteBucket: (name, force, a) =>
    del(`/v1/ocs/buckets/${encodeURIComponent(name)}${force ? '?force=true' : ''}`, a),
  ocsObjects: (bucket, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/ocs/buckets/${encodeURIComponent(bucket)}/objects${s ? `?${s}` : ''}`, a);
  },
  ocsPutObject: (bucket, key, file, contentType, a) =>
    uploadBinary(ocsObjectPath(bucket, key), file, contentType, a),
  ocsDeleteObject: (bucket, key, a) => del(ocsObjectPath(bucket, key), a),
  ocsPresign: (bucket, key, method, expiresIn, a) =>
    post(`/v1/ocs/buckets/${encodeURIComponent(bucket)}/presign`, { key, method: method || 'GET', expiresIn: expiresIn || 300 }, a),
  // ---- SynapseLDS (linked data service) ----
  ldsLicenses: (a) => get('/v1/lds/licenses', a),
  ldsDatasources: (a) => get('/v1/lds/datasources', a),
  ldsCreateDatasource: (body, a) => post('/v1/lds/datasources', body, a),
  ldsDatasource: (id, a) => get(`/v1/lds/datasources/${encodeURIComponent(id)}`, a),
  ldsUpdateDatasource: (id, body, a) => patch(`/v1/lds/datasources/${encodeURIComponent(id)}`, body, a),
  ldsDeleteDatasource: (id, a) => del(`/v1/lds/datasources/${encodeURIComponent(id)}`, a),
  ldsSetAttributes: (id, attributes, a) => put(`/v1/lds/datasources/${encodeURIComponent(id)}/attributes`, { attributes }, a),
  ldsIngest: (id, payload, a) => post(`/v1/lds/datasources/${encodeURIComponent(id)}/records`, payload, a),
  ldsEntities: (id, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/lds/datasources/${encodeURIComponent(id)}/entities${s ? `?${s}` : ''}`, a);
  },
  ngsiEntities: (tenant, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/ngsi-ld/v1/entities${s ? `?${s}` : ''}`, {
      ...a,
      headers: { Accept: 'application/ld+json', ...(tenant ? { 'NGSILD-Tenant': String(tenant) } : {}), ...(a?.headers || {}) },
    });
  },
  ngsiEntity: (tenant, entityId, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/ngsi-ld/v1/entities/${encodeURIComponent(entityId)}${s ? `?${s}` : ''}`, {
      ...a,
      headers: { Accept: 'application/ld+json', ...(tenant ? { 'NGSILD-Tenant': String(tenant) } : {}), ...(a?.headers || {}) },
    });
  },
  ngsiTypes: (tenant, typeName, a) => {
    const suffix = typeName ? `/${encodeURIComponent(typeName)}` : '';
    return get(`/ngsi-ld/v1/types${suffix}`, {
      ...a,
      headers: { Accept: 'application/ld+json', ...(tenant ? { 'NGSILD-Tenant': String(tenant) } : {}), ...(a?.headers || {}) },
    });
  },
  ngsiAttributes: (tenant, attrName, a) => {
    const suffix = attrName ? `/${encodeURIComponent(attrName)}` : '';
    return get(`/ngsi-ld/v1/attributes${suffix}`, {
      ...a,
      headers: { Accept: 'application/ld+json', ...(tenant ? { 'NGSILD-Tenant': String(tenant) } : {}), ...(a?.headers || {}) },
    });
  },
  ngsiCreateEntity: (tenant, entity, a) =>
    post('/ngsi-ld/v1/entities', entity, {
      ...a,
      headers: { 'Content-Type': 'application/ld+json', ...(tenant ? { 'NGSILD-Tenant': String(tenant) } : {}), ...(a?.headers || {}) },
    }),
  ngsiUpsertEntities: (tenant, entities, a) =>
    post('/ngsi-ld/v1/entityOperations/upsert', entities, {
      ...a,
      headers: { 'Content-Type': 'application/ld+json', ...(tenant ? { 'NGSILD-Tenant': String(tenant) } : {}), ...(a?.headers || {}) },
    }),
  // ---- Search (SynapseBase index) ----
  search: (body, a) => post('/v1/search', body, a),
  searchStatus: (a) => get('/v1/search/status', a),
  searchReindex: (body, a) => post('/v1/search/reindex', body || {}, a),
  // ---- SynapseBase (document database) ----
  baseDatabases: (a) => get('/v1/base/databases', a),
  baseCreateDatabase: (body, a) => post('/v1/base/databases', body, a),
  baseUpdateDatabase: (db, body, a) =>
    patch(`/v1/base/databases/${encodeURIComponent(db)}`, body, a),
  baseDeleteDatabase: (db, a) =>
    del(`/v1/base/databases/${encodeURIComponent(db)}?cascade=true`, a),
  baseCollections: (a, db) => get(baseCollectionsPath(db), a),
  baseCreateCollection: (body, a, db) => post(baseCollectionsPath(db), body, a),
  baseUpdateCollection: (col, body, a, db) => patch(baseCollectionPath(col, db), body, a),
  baseDeleteCollection: (col, a, db) => del(baseCollectionPath(col, db), a),
  baseCollectionStats: (col, a, db) => get(`${baseCollectionPath(col, db)}/stats`, a),
  baseDocuments: (col, params, a, db) => {
    const qs = new URLSearchParams();
    const merged = { withTotal: '1', ...(params || {}) };
    for (const [k, v] of Object.entries(merged)) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`${baseCollectionPath(col, db)}/documents${s ? `?${s}` : ''}`, a);
  },
  baseCreateDocument: (col, body, a, db) =>
    post(`${baseCollectionPath(col, db)}/documents`, body, a),
  baseUpdateDocument: (col, id, body, a, db) =>
    put(`${baseCollectionPath(col, db)}/documents/${encodeURIComponent(id)}`, body, a),
  baseDeleteDocument: (col, id, a, db) =>
    del(`${baseCollectionPath(col, db)}/documents/${encodeURIComponent(id)}`, a),
  baseQuery: (col, body, a, db) =>
    post(`${baseCollectionPath(col, db)}/query`, body, a),
  baseIncrement: (col, id, body, a, db) =>
    post(`${baseCollectionPath(col, db)}/documents/${encodeURIComponent(id)}/increment`, body, a),
  baseChanges: (col, params, a, db) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`${baseCollectionPath(col, db)}/changes${s ? `?${s}` : ''}`, a);
  },
  baseOutbox: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/base/outbox${s ? `?${s}` : ''}`, a);
  },
  // ---- SynapseQueue (messaging) ----
  queueList: (a) => get('/v1/queue/queues', a),
  queueCreate: (name, body, a) => put(`/v1/queue/queues/${encodeURIComponent(name)}`, body, a),
  queueDelete: (name, a) => del(`/v1/queue/queues/${encodeURIComponent(name)}`, a),
  queuePurge: (name, a) => post(`/v1/queue/queues/${encodeURIComponent(name)}/purge`, {}, a),
  queueStats: (name, a) => get(`/v1/queue/queues/${encodeURIComponent(name)}/stats`, a),
  queuePublish: (name, body, a) => post(`/v1/queue/queues/${encodeURIComponent(name)}/messages`, body, a),
  queueConsume: (name, body, a) => post(`/v1/queue/queues/${encodeURIComponent(name)}/consume`, body, a),
  queueAck: (name, body, a) => post(`/v1/queue/queues/${encodeURIComponent(name)}/ack`, body, a),
  queueNack: (name, body, a) => post(`/v1/queue/queues/${encodeURIComponent(name)}/nack`, body, a),
  queueHeartbeat: (name, body, a) => post(`/v1/queue/queues/${encodeURIComponent(name)}/heartbeat`, body, a),
  queuePeek: (name, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/queue/queues/${encodeURIComponent(name)}/messages${s ? `?${s}` : ''}`, a);
  },
  queueDead: (name, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/queue/queues/${encodeURIComponent(name)}/dead${s ? `?${s}` : ''}`, a);
  },
  queueReplayDead: (name, id, body, a) =>
    post(`/v1/queue/queues/${encodeURIComponent(name)}/dead/${encodeURIComponent(id)}/replay`, body, a),
  queueDeleteDead: (name, id, a) =>
    del(`/v1/queue/queues/${encodeURIComponent(name)}/dead/${encodeURIComponent(id)}`, a),
  // ---- SynapseStream (event streaming log) ----
  streamTopicList: (a) => get('/v1/stream/topics', a),
  streamTopicCreate: (name, body, a) => put(`/v1/stream/topics/${encodeURIComponent(name)}`, body, a),
  streamTopicDelete: (name, a) => del(`/v1/stream/topics/${encodeURIComponent(name)}`, a),
  streamTopicStats: (name, a) => get(`/v1/stream/topics/${encodeURIComponent(name)}/stats`, a),
  streamPublish: (name, body, a) => post(`/v1/stream/topics/${encodeURIComponent(name)}/events`, body, a),
  streamRead: (name, body, a) => post(`/v1/stream/topics/${encodeURIComponent(name)}/read`, body, a),
  streamRange: (name, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/stream/topics/${encodeURIComponent(name)}/range${s ? `?${s}` : ''}`, a);
  },
  streamGroupCreate: (name, group, body, a) =>
    put(`/v1/stream/topics/${encodeURIComponent(name)}/groups/${encodeURIComponent(group)}`, body, a),
  streamGroupDelete: (name, group, a) =>
    del(`/v1/stream/topics/${encodeURIComponent(name)}/groups/${encodeURIComponent(group)}`, a),
  streamGroupRead: (name, group, body, a) =>
    post(`/v1/stream/topics/${encodeURIComponent(name)}/groups/${encodeURIComponent(group)}/read`, body, a),
  streamGroupAck: (name, group, body, a) =>
    post(`/v1/stream/topics/${encodeURIComponent(name)}/groups/${encodeURIComponent(group)}/ack`, body, a),
  // ---- Synapse Warehouse (OLAP + ETL) ----
  warehouseDatasets: (params = {}, a) => get(`/v1/warehouse/datasets${pageQs(params)}`, a),
  warehouseCreateDataset: (body, a) => post('/v1/warehouse/datasets', body, a),
  warehouseUpdateDataset: (id, body, a) => patch(`/v1/warehouse/datasets/${encodeURIComponent(id)}`, body, a),
  warehouseDeleteDataset: (id, a) => del(`/v1/warehouse/datasets/${encodeURIComponent(id)}`, a),
  warehouseQuery: (sql, limit, a) => post('/v1/warehouse/query', { sql, limit }, a),
  warehouseTemplates: (a) => get('/v1/warehouse/templates', a),
  warehouseJobs: (params = {}, a) => get(`/v1/warehouse/jobs${pageQs(params)}`, a),
  warehouseCreateJob: (body, a) => post('/v1/warehouse/jobs', body, a),
  warehouseEtlBase: (body, a) => post('/v1/warehouse/etl/base', body, a),
  warehouseEtlBaseLakehouse: (body, a) => post('/v1/warehouse/etl/base-lakehouse', body, a),
  warehouseOcsPreview: (body, a) => post('/v1/warehouse/etl/ocs/preview', body, a),
  warehouseEtlOcs: (body, a) => post('/v1/warehouse/etl/ocs', body, a),
  warehouseEtlLakehouse: (body, a) => post('/v1/warehouse/etl/lakehouse', body, a),
  lakehouseUsage: (a) => get('/v1/lakehouse/usage', a),
  lakehouseNamespaces: (a) => get('/v1/lakehouse/namespaces', a),
  lakehouseCreateNamespace: (name, a) => post('/v1/lakehouse/namespaces', { name }, a),
  lakehouseDeleteNamespace: (ns, a) => del(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}`, a),
  lakehouseTables: (ns, a) => get(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables`, a),
  lakehouseTable: (ns, table, a) => get(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}`, a),
  lakehouseCreateTable: (ns, body, a) => post(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables`, body, a),
  lakehouseDeleteTable: (ns, table, a) => del(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}`, a),
  lakehouseAppend: (ns, table, body, a) => post(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}/rows`, body, a),
  lakehouseQuery: (ns, table, body, a) => post(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}/query`, body, a),
  lakehouseSnapshots: (ns, table, a) => get(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}/snapshots`, a),
  lakehouseMaintenance: (ns, table, a) => get(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}/maintenance`, a),
  lakehouseEvolve: (ns, table, body, a) => post(`/v1/lakehouse/namespaces/${encodeURIComponent(ns)}/tables/${encodeURIComponent(table)}/schema`, body, a),
  warehouseRunJob: (id, a) => post(`/v1/warehouse/jobs/${encodeURIComponent(id)}/run`, {}, a),
  warehousePauseJob: (id, a) => post(`/v1/warehouse/jobs/${encodeURIComponent(id)}/pause`, {}, a),
  warehouseResumeJob: (id, a) => post(`/v1/warehouse/jobs/${encodeURIComponent(id)}/resume`, {}, a),
  warehouseUpdateJob: (id, body, a) => patch(`/v1/warehouse/jobs/${encodeURIComponent(id)}`, body, a),
  warehouseDeleteJob: (id, a) => del(`/v1/warehouse/jobs/${encodeURIComponent(id)}`, a),
  // ---- Synapse Faststore (cache / KV) ----
  faststoreStats: (a) => get('/v1/faststore/stats', a),
  faststoreKeys: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/faststore/keys${s ? `?${s}` : ''}`, a);
  },
  faststoreGet: (key, a) => get(`/v1/faststore/keys/${encodeURIComponent(key)}`, a),
  faststoreSet: (key, body, a) => put(`/v1/faststore/keys/${encodeURIComponent(key)}`, body, a),
  faststoreDelete: (key, a) => del(`/v1/faststore/keys/${encodeURIComponent(key)}`, a),
  faststoreTtl: (key, a) => get(`/v1/faststore/keys/${encodeURIComponent(key)}/ttl`, a),
  faststoreExpire: (key, ttlSeconds, a) => post(`/v1/faststore/keys/${encodeURIComponent(key)}/expire`, { ttlSeconds }, a),
  faststoreIncr: (key, body, a) => post(`/v1/faststore/keys/${encodeURIComponent(key)}/incr`, body, a),
  faststoreHashGet: (key, a) => get(`/v1/faststore/hashes/${encodeURIComponent(key)}`, a),
  faststoreHashSet: (key, body, a) => put(`/v1/faststore/hashes/${encodeURIComponent(key)}`, body, a),
  faststoreListGet: (key, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/faststore/lists/${encodeURIComponent(key)}${s ? `?${s}` : ''}`, a);
  },
  faststoreListPush: (key, body, a) => post(`/v1/faststore/lists/${encodeURIComponent(key)}/push`, body, a),
  faststoreSetGet: (key, a) => get(`/v1/faststore/sets/${encodeURIComponent(key)}`, a),
  faststoreSetAdd: (key, body, a) => post(`/v1/faststore/sets/${encodeURIComponent(key)}/add`, body, a),
  faststoreZsetGet: (key, params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/faststore/zsets/${encodeURIComponent(key)}${s ? `?${s}` : ''}`, a);
  },
  faststoreZsetAdd: (key, body, a) => post(`/v1/faststore/zsets/${encodeURIComponent(key)}/add`, body, a),
  faststoreLockAcquire: (name, body, a) => post(`/v1/faststore/locks/${encodeURIComponent(name)}/acquire`, body, a),
  faststoreLockRelease: (name, body, a) => post(`/v1/faststore/locks/${encodeURIComponent(name)}/release`, body, a),
  usageSummary: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/usage/summary${s ? `?${s}` : ''}`, a);
  },
  usageEvents: (params, a) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && String(v) !== '') qs.set(k, String(v));
    }
    const s = qs.toString();
    return get(`/v1/usage/events${s ? `?${s}` : ''}`, a);
  },
  // ---- Synapse Inference Engine ----
  inferenceHealth: (a) => get('/v1/inference/health', a),
  inferenceChat: (body, a) => post('/v1/inference/chat/completions', body, a),
  inferenceEmbeddings: (body, a) => post('/v1/inference/embeddings', body, a),
  inferenceDecision: (body, a) => post('/v1/inference/decision', body, a),
  inferenceRoute: (body, a) => post('/v1/inference/decision/route', body, a),
};
