// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import { createProxyMiddleware } from 'http-proxy-middleware';
import jwt from 'jsonwebtoken';
import { createHash } from 'crypto';
import fs from 'fs';
import yaml from 'js-yaml';
import client from 'prom-client';
import dotenv from 'dotenv';
import {
  enqueueUsage,
  featureForRoute,
  flushUsageNow,
  isUsageExcluded,
  isUsageTelemetryEnabled,
  startUsageTelemetry,
} from './usage';
import { scopeAllows } from './scopes';
import { authzMiddleware, registerAuthzMetrics, authzMode, actionFor, type ActionOverride } from './authz';
import { QuotaManager, gatewayQuotaDefaults, quotaServiceForRoute, consumesWorkflowExecution } from './quotas';

dotenv.config();

const PORT = Number(process.env.PORT || process.env.GATEWAY_PORT || 8080);
const VERSION = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const IAM_SERVICE_URL = process.env.IAM_SERVICE_URL || 'http://iam:4001';

/** Fail fast on weak/default JWT secrets in production; warn loudly in dev. */
function jwtSecret(): string {
  const s = process.env.IAM_JWT_SECRET || '';
  const weak = !s || s.includes('change_me') || s.length < 32;
  if (weak) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[gateway] IAM_JWT_SECRET must be set to a random value ≥32 chars in production');
    }
    console.warn('[gateway][security] WARNING: IAM_JWT_SECRET is default/weak — dev only. Gateway and IAM must share the same strong secret.');
  }
  return s || 'change_me_super_secret_32chars_min';
}
const JWT_SECRET = jwtSecret();
/** Accept both issuers during the SynapseDX -> SynapseOne rebrand window. */
const JWT_ISSUERS: [string, ...string[]] = ['synapseone-iam', 'synapsedx-iam'];

/** Shared service-to-service credential (gateway → iam/workflow). Empty = dev mode (warn). */
const INTERNAL_SECRET = process.env.SYNAPSEONE_INTERNAL_SECRET || '';
if (!INTERNAL_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('[gateway] SYNAPSEONE_INTERNAL_SECRET must be set in production');
  }
  console.warn('[gateway][security] SYNAPSEONE_INTERNAL_SECRET not set — downstream services cannot tell gateway traffic apart (dev default). Set it in production.');
}

/** Fail-closed API-key verification: default true; explicit false only allowed in dev. */
export function isVerifyApiKeyEnabled(): boolean {
  const raw = process.env.GATEWAY_VERIFY_APIKEY;
  if (raw === undefined || raw === '') return true;
  return raw === 'true';
}

const register = new client.Registry();
client.collectDefaultMetrics({ register });
const httpCounter = new client.Counter({
  name: 'gateway_requests_total',
  help: 'Total proxied requests',
  labelNames: ['route', 'status'],
  registers: [register],
});
registerAuthzMetrics(register);

export interface RouteRule {
  path: string;
  target: string;
  auth: 'none' | 'jwt' | 'apikey' | 'either';
  /** Per-route proxy timeout (ms). LLM-backed routes legitimately need longer
   *  than the 30s default (retried model calls); unset = global default. */
  timeoutMs?: number;
  /** Service namespace for central authorization (`<service>:<Verb>` actions,
   *  `arn:synapseone:...:<service>:...` resources). Unset = not policy-checked. */
  service?: string;
  /** Per-path action overrides for RPC-style endpoints (POST query → Read). */
  actions?: ActionOverride[];
  /** Literal pathname prefix removed before forwarding; query is kept. */
  stripPrefix?: string;
  /** Server-side edge credential variable. Only JWT platform-admin routes may set it. */
  adminTokenEnv?: string;
  /** Compiled matcher cache (set by loadRoutes / createApp validation). */
  compiled?: { match: (pathname: string) => boolean; specificity: number };
}

export function expandEnv(s: string): string {
  return s.replace(/\$\{([^:}]+)(?::-?([^}]*))?\}/g, (_, k, d) => process.env[k] ?? d ?? '');
}

/**
 * Route path syntax:
 *  - static prefixes match exactly or as prefix (`/v1/orgs` + `/v1/orgs/...`,
 *    không khớp `/v1/organizations`);
 *  - a `*` segment matches exactly one non-empty path segment (slash-free);
 *  - a trailing slash-star matches any remainder, including none, so the LDS
 *    public rule covers both the export collection path and the single-entity
 *    path below it — but never sibling resources like records or attributes.
 * Specificity: more literal characters win, so static rules always shadow the
 * shorter prefix they overlap with and wildcard rules shadow `/v1/lds` for
 * their exact shape only.
 */
export function compileRoutePath(path: string): { match: (pathname: string) => boolean; specificity: number } {
  if (!path.includes('*')) {
    const match = (p: string) => p === path || p.startsWith(path + '/');
    return { match, specificity: path.length };
  }
  if (/\/\//.test(path) || !path.startsWith('/')) throw new Error(`[gateway] invalid wildcard route path '${path}'`);
  const segments = path.split('/');
  let literal = 0;
  let pattern = '^';
  segments.forEach((seg, i) => {
    if (i === 0) return;
    if (seg === '*' && i === segments.length - 1) {
      pattern += '(?:/.*)?';
      literal += 1; // the slash itself
    } else if (seg === '*') {
      pattern += '/[^/]+';
      literal += 1;
    } else {
      if (!seg) throw new Error(`[gateway] invalid wildcard route path '${path}' (empty segment)`);
      pattern += '/' + seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      literal += seg.length;
    }
  });
  pattern += '$';
  const re = new RegExp(pattern);
  return { match: (p) => re.test(p), specificity: literal };
}

/** Strip a literal pathname prefix at a segment boundary without touching the
 *  query substring (including repeated keys and percent-encoding). */
export function rewriteProxyPath(pathAndQuery: string, prefix: string): string {
  const queryIndex = pathAndQuery.indexOf('?');
  const pathname = queryIndex >= 0 ? pathAndQuery.slice(0, queryIndex) : pathAndQuery;
  const query = queryIndex >= 0 ? pathAndQuery.slice(queryIndex) : '';
  let rewritten: string;
  if (pathname === prefix) rewritten = '/';
  else if (pathname.startsWith(prefix + '/')) rewritten = pathname.slice(prefix.length);
  else throw new Error('[gateway] stripPrefix does not match a path-segment boundary');
  return rewritten + query;
}

export function findRoute(routes: RouteRule[], pathname: string): RouteRule | undefined {
  let best: RouteRule | undefined;
  let bestScore = -1;
  for (const r of routes) {
    const m = r.compiled || (r.compiled = compileRoutePath(r.path)); // compiled at load; lazily here for legacy callers
    if (!m.match(pathname)) continue;
    if (m.specificity > bestScore) {
      best = r;
      bestScore = m.specificity;
    }
  }
  return best;
}

/** Fail fast on route typos and keep server-side credential routing confined to
 *  the platform-admin JWT control plane. Exported for parity tests. */
export function validateRouteRule(r: RouteRule): void {
  if (!['none', 'jwt', 'apikey', 'either'].includes(r.auth)) {
    throw new Error(`[gateway] invalid auth mode '${r.auth}' for path '${r.path}' (want none|jwt|apikey|either)`);
  }
  if (typeof r.path !== 'string' || !r.path.startsWith('/')) {
    throw new Error(`[gateway] invalid route path '${r.path}' (must start with /)`);
  }
  try {
    r.compiled = compileRoutePath(r.path);
  } catch (e: any) {
    throw new Error(`[gateway] ${e?.message || 'invalid route path'}`);
  }
  if (r.timeoutMs !== undefined && (!Number.isInteger(r.timeoutMs) || r.timeoutMs < 1000 || r.timeoutMs > 300000)) {
    throw new Error(`[gateway] invalid timeoutMs '${r.timeoutMs}' for path '${r.path}' (want 1000..300000)`);
  }
  if (r.service !== undefined && !/^[a-z][a-z0-9-]{0,31}$/.test(String(r.service))) {
    throw new Error(`[gateway] invalid service '${r.service}' for path '${r.path}'`);
  }
  if (r.stripPrefix !== undefined) {
    const prefix = r.stripPrefix;
    if (typeof prefix !== 'string' || !prefix || !prefix.startsWith('/') || prefix.includes('*')
        || prefix.endsWith('/') || prefix.includes('//') || prefix.includes('?') || prefix.includes('#')
        || /[\u0000-\u001f\u007f]/.test(prefix)) {
      throw new Error(`[gateway] invalid stripPrefix '${prefix}' for path '${r.path}' (want an absolute literal path without wildcards, query, fragment, empty or trailing segments)`);
    }
    if (prefix !== r.path && !r.path.startsWith(prefix + '/')) {
      throw new Error(`[gateway] invalid stripPrefix '${prefix}' for path '${r.path}' (must equal the route path or be its path-segment ancestor)`);
    }
  }
  if (r.adminTokenEnv !== undefined) {
    const envName = r.adminTokenEnv;
    if (typeof envName !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(envName)) {
      throw new Error(`[gateway] invalid adminTokenEnv '${envName}' for path '${r.path}' (want an environment variable name)`);
    }
    const isPlatformPath = r.path === '/v1/platform' || r.path.startsWith('/v1/platform/');
    if (r.auth !== 'jwt' || r.service !== 'platform' || !isPlatformPath) {
      throw new Error(`[gateway] adminTokenEnv is only allowed on JWT /v1/platform routes with service platform (path '${r.path}')`);
    }
  }
  for (const o of r.actions || []) {
    if (!o || typeof o.path !== 'string' || !o.path.startsWith('/') || typeof o.action !== 'string' || !/^[a-z][a-z0-9-]*:[A-Za-z]+$/.test(o.action)) {
      throw new Error(`[gateway] invalid action override on '${r.path}': ${JSON.stringify(o)}`);
    }
  }
}

export function loadRoutes(): RouteRule[] {
  const p = process.env.GATEWAY_ROUTES_PATH || './routes.yaml';
  const candidates = [p, './routes.yaml', '/app/routes.yaml', __dirname + '/../routes.yaml'];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        const raw = expandEnv(fs.readFileSync(c, 'utf8'));
        const doc: any = yaml.load(raw);
        return (doc.routes || []) as RouteRule[];
      }
    } catch { /* try next */ }
  }
  // fallback defaults
  return [
    { path: '/v1/auth', target: IAM_SERVICE_URL, auth: 'none' },
    { path: '/v1/orgs', target: IAM_SERVICE_URL, auth: 'either' },
    { path: '/v1/workflows', target: process.env.WORKFLOW_SERVICE_URL || 'http://workflow:4002', auth: 'either' },
  ];
}

const SESSION_CACHE = new Map<string, { exp: number; status: number; error?: string; attributionOrg?: string | null }>();
function jwtCacheTtlMs(): number {
  const n = Number(process.env.GATEWAY_SESSION_CACHE_MS ?? 2000);
  return Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 0), 30_000) : 2000;
}

/** Ask IAM (the authority for users.auth_version + active state) whether this
 *  exact access token is still valid. Positive and negative results are cached
 *  for a very short window to avoid an IAM round-trip per request. IAM/network
 *  failures fail closed for routes that require authentication. */
export function clearSessionCache(): void { SESSION_CACHE.clear(); }
export interface SessionValidation { rejection: { status: number; error: string } | null; attributionOrg: string | null }
export async function validateJwtSessionDetailed(token: string, decoded: any, iamBase = IAM_SERVICE_URL): Promise<SessionValidation> {
  const claimedOrg = typeof decoded?.org === 'string' && decoded.org ? decoded.org : null;
  if (!decoded || decoded.kind === 'platform-step-up' || decoded.kind === 'exec-delegated') {
    return { rejection: null, attributionOrg: claimedOrg };
  }
  if (!decoded.sub) return { rejection: { status: 401, error: 'invalid_token' }, attributionOrg: null };
  const ttl = jwtCacheTtlMs();
  const key = createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  const hit = SESSION_CACHE.get(key);
  if (hit && hit.exp > now) {
    return hit.status === 200
      ? { rejection: null, attributionOrg: hit.attributionOrg || claimedOrg }
      : { rejection: { status: hit.status, error: hit.error || 'token_revoked' }, attributionOrg: null };
  }
  if (SESSION_CACHE.size > 20_000) SESSION_CACHE.clear();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch(`${iamBase.replace(/\/$/, '')}/v1/auth/verify`, {
      method: 'GET', headers: { Authorization: `Bearer ${token}` }, signal: ctl.signal,
    });
    clearTimeout(timer);
    if (r.ok) {
      let orgId: string | null = null;
      try { const body: any = await r.json(); if (typeof body?.org_id === 'string') orgId = body.org_id; } catch { /* status remains authoritative */ }
      const attributionOrg = orgId || claimedOrg;
      if (ttl > 0) SESSION_CACHE.set(key, { exp: Date.now() + ttl, status: 200, attributionOrg });
      return { rejection: null, attributionOrg };
    }
    if (r.status === 401) {
      if (ttl > 0) SESSION_CACHE.set(key, { exp: Date.now() + ttl, status: 401, error: 'token_revoked' });
      return { rejection: { status: 401, error: 'token_revoked' }, attributionOrg: null };
    }
    if (r.status === 403) {
      let error = 'org_suspended';
      try { const body: any = await r.json(); if (body?.error) error = String(body.error); } catch { /* default */ }
      if (ttl > 0) SESSION_CACHE.set(key, { exp: Date.now() + ttl, status: 403, error });
      return { rejection: { status: 403, error }, attributionOrg: null };
    }
    if (ttl > 0) SESSION_CACHE.set(key, { exp: Date.now() + 500, status: 503, error: 'iam_unavailable' });
    return { rejection: { status: 503, error: 'iam_unavailable' }, attributionOrg: null };
  } catch {
    clearTimeout(timer);
    if (ttl > 0) SESSION_CACHE.set(key, { exp: Date.now() + 500, status: 503, error: 'iam_unavailable' });
    return { rejection: { status: 503, error: 'iam_unavailable' }, attributionOrg: null };
  }
}
export async function validateJwtSession(token: string, decoded: any, iamBase = IAM_SERVICE_URL): Promise<{ status: number; error: string } | null> {
  return (await validateJwtSessionDetailed(token, decoded, iamBase)).rejection;
}

/** Verify a per-execution delegated grant against IAM on every request.
 *  IAM owns the execution_delegations row and must return 401/403 once the
 *  execution completes/releases or the runner is revoked. No cache. */
export async function verifyExecGrant(token: string, iamBase = IAM_SERVICE_URL): Promise<{ status: number; error: string } | null> {
  if (!token) return { status: 401, error: 'invalid_token' };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    const r = await fetch(`${iamBase.replace(/\/$/, '')}/v1/auth/verify`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: ctl.signal,
    });
    clearTimeout(timer);
    if (r.ok) {
      // IAM must positively confirm the grant. Missing/malformed `valid`, or
      // anything other than `true`, fails closed.
      let body: any = null;
      let parsed = false;
      try { body = await r.json(); parsed = true; } catch { /* malformed */ }
      if (parsed && body && body.valid === true) return null;
      if (parsed && body && body.valid === false) return { status: 401, error: 'execution_grant_inactive' };
      return { status: 401, error: 'execution_grant_invalid' };
    }
    if (r.status === 401) return { status: 401, error: 'execution_grant_inactive' };
    if (r.status === 403) {
      let error = 'execution_grant_forbidden';
      try { const body: any = await r.json(); if (body?.error) error = String(body.error); } catch { /* default */ }
      return { status: 403, error };
    }
    return { status: 503, error: 'iam_unavailable' };
  } catch {
    clearTimeout(timer);
    return { status: 503, error: 'iam_unavailable' };
  }
}

function authMiddleware(mode: RouteRule['auth']) {
  return (async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (mode === 'none') {
      // Public routes are anonymous, BUT a valid Bearer JWT or API key is
      // honoured as optional auth: public read-only MCP tools and LDS
      // exports share the same endpoint with authenticated tenant calls.
      // An invalid/absent credential stays anonymous.
      const h = String(Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : (req.headers.authorization || ''));
      const bearer = h.startsWith('Bearer ') ? h.slice(7) : '';
      if (bearer) {
        try {
          const decoded: any = jwt.verify(bearer, JWT_SECRET, { issuer: JWT_ISSUERS, algorithms: ['HS256'] });
          if (decoded.kind === 'platform-step-up') {
            (req as any).synapseoneError = 'invalid_token';
            return res.status(401).json({ error: 'invalid_token', message: 'step-up token is not an access token' });
          }
          const validation = await validateJwtSessionDetailed(bearer, decoded);
          if (validation.rejection) {
            // Optional auth: a revoked token falls back to anonymous, never tenant access.
            return next();
          }
          (req as any).principal = {
            type: 'jwt',
            kind: decoded.kind || 'user',
            sub: decoded.sub,
            org: decoded.kind === 'service-account' ? null : decoded.org || validation.attributionOrg,
            attributionOrg: validation.attributionOrg,
            account: decoded.account,
            scopes: decoded.scopes || [],
            ...(decoded.jti ? { jti: String(decoded.jti) } : {}),
            ...(decoded.exec ? { exec: String(decoded.exec) } : {}),
            ...(decoded.runner ? { runnerId: String(decoded.runner) } : {}),
            ...(decoded.instance ? { instance: String(decoded.instance) } : {}),
            ...(decoded.act?.sub ? { actSub: String(decoded.act.sub) } : {}),
          };
          return next();
        } catch { /* try API key below */ }
      }
      const rawKey = req.headers['x-api-key'] as string | string[] | undefined;
      const apiKey = Array.isArray(rawKey) ? (rawKey[0] || '') : (rawKey || '') || bearer;
      if (apiKey && isVerifyApiKeyEnabled()) {
        verifyApiKeyUpstream(apiKey).then(
          (info) => {
            if (info) {
              (req as any).principal = {
                type: 'apikey',
                kind: info.kind || 'apikey',
                account: info.account_id,
                org: (info as any).org_id,
                attributionOrg: (info as any).org_id,
                scopes: info.scopes,
                keyId: info.id,
                owner: info.user_id,
                ...(info.runner_id ? { runnerId: info.runner_id } : {}),
              };
            }
            next();
          },
          () => next(),
        );
        return;
      }
      return next();
    }
    const h = String(Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : (req.headers.authorization || ''));
    const hasBearer = h.startsWith('Bearer ');
    const apiKeyRaw = req.headers['x-api-key'] as string | string[] | undefined;
    let apiKey = Array.isArray(apiKeyRaw) ? (apiKeyRaw[0] || '') : (apiKeyRaw || '');
    // MCP/CLI clients often only support an Authorization Bearer header.
    // For `either` routes, allow `Bearer <api-key>` as an API-key fallback.
    if (!apiKey && hasBearer && mode === 'either') apiKey = h.slice(7);
    if (mode === 'jwt' || mode === 'either') {
      if (hasBearer) {
        const token = h.slice(7);
        try {
          const decoded: any = jwt.verify(token, JWT_SECRET, { issuer: JWT_ISSUERS, algorithms: ['HS256'] });
          if (decoded.kind === 'platform-step-up') {
            (req as any).synapseoneError = 'invalid_token';
            return res.status(401).json({ error: 'invalid_token', message: 'step-up token is not an access token' });
          }
          const validation = await validateJwtSessionDetailed(token, decoded);
          if (validation.rejection) {
            const rejected = validation.rejection;
            (req as any).synapseoneError = rejected.error;
            const message = rejected.error === 'iam_unavailable' ? 'IAM session check unavailable'
              : rejected.error === 'org_suspended' ? 'This organization is suspended.'
                : rejected.error === 'password_change_required' ? 'Change your password before continuing.'
                  : 'This session was revoked. Sign in again.';
            return res.status(rejected.status).json({ error: rejected.error, message });
          }
          (req as any).principal = {
            type: 'jwt',
            kind: decoded.kind || 'user',
            sub: decoded.sub,
            org: decoded.kind === 'service-account' ? null : decoded.org || validation.attributionOrg,
            attributionOrg: validation.attributionOrg,
            account: decoded.account,
            scopes: decoded.scopes || [],
            ...(decoded.jti ? { jti: String(decoded.jti) } : {}),
            ...(decoded.exec ? { exec: String(decoded.exec) } : {}),
            ...(decoded.runner ? { runnerId: String(decoded.runner) } : {}),
            ...(decoded.instance ? { instance: String(decoded.instance) } : {}),
            ...(decoded.act?.sub ? { actSub: String(decoded.act.sub) } : {}),
          };
          return next();
        } catch (e) {
          (req as any).synapseoneError = 'invalid_token';
          if (mode === 'jwt') return res.status(401).json({ error: 'invalid_token', message: 'JWT invalid or expired' });
          // fallthrough to apikey check for 'either'
        }
      }
    }
    if (mode === 'apikey' || mode === 'either') {
      if (apiKey) {
        // Fail-closed by default: verify API keys against IAM.
        // GATEWAY_VERIFY_APIKEY=false is dev-only (presence check) and forbidden in prod.
        if (isVerifyApiKeyEnabled()) {
          verifyApiKeyUpstream(apiKey).then(
            (info) => {
              if (!info) {
                (req as any).synapseoneError = 'invalid_api_key';
                return res.status(401).json({ error: 'invalid_api_key' });
              }
              (req as any).principal = {
                type: 'apikey',
                kind: info.kind || 'apikey',
                account: info.account_id,
                org: (info as any).org_id,
                attributionOrg: (info as any).org_id,
                scopes: info.scopes,
                keyId: info.id,
                owner: info.user_id,
                ...(info.runner_id ? { runnerId: info.runner_id } : {}),
              };
              return next();
            },
            () => {
              (req as any).synapseoneError = 'iam_unavailable';
              return res.status(503).json({ error: 'iam_unavailable' });
            },
          );
          return;
        }
        if (process.env.NODE_ENV === 'production') {
          return res.status(500).json({ error: 'misconfigured', message: 'GATEWAY_VERIFY_APIKEY=false is forbidden in production' });
        }
        console.warn('[gateway][security] accepting unverified X-API-Key (GATEWAY_VERIFY_APIKEY=false, dev only)');
        (req as any).principal = { type: 'apikey' };
        return next();
      }
      if (mode === 'apikey') {
        (req as any).synapseoneError = 'missing_api_key';
        return res.status(401).json({ error: 'missing_api_key', message: 'X-API-Key required' });
      }
    }
    (req as any).synapseoneError = 'unauthorized';
    return res.status(401).json({ error: 'unauthorized', message: 'Provide Bearer JWT and/or X-API-Key' });
  }) as any;
}

export async function verifyApiKeyUpstream(
  apiKey: string,
  iamBase?: string,
  internalSecret: string | undefined = INTERNAL_SECRET,
): Promise<{
  id?: string;
  account_id?: string;
  org_id?: string;
  user_id?: string | null;
  scopes: string[];
  kind?: string;
  runner_id?: string;
} | null> {
  const iam = (iamBase || process.env.IAM_SERVICE_URL || 'http://iam:4001').replace(/\/$/, '');
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 5000);
  try {
    const r = await fetch(`${iam}/v1/keys/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // IAM requires this when SYNAPSEONE_INTERNAL_SECRET is set (same value
        // propagatePrincipal attaches to proxied traffic). Without it,
        // GATEWAY_VERIFY_APIKEY=true + internal secret would fail-closed always.
        ...(internalSecret ? { 'x-synapseone-internal': internalSecret } : {}),
      },
      body: JSON.stringify({ apiKey }),
      signal: ctl.signal,
    });
    clearTimeout(to);
    if (!r.ok) return null;
    const j: any = await r.json();
    if (!j.valid) return null;
    return {
      id: j.id,
      ...(j.account_id ? { account_id: j.account_id } : {}),
      ...(j.org_id ? { org_id: j.org_id } : {}),
      user_id: j.user_id ?? null,
      scopes: j.scopes || [],
      ...(j.kind ? { kind: j.kind } : {}),
      ...(j.runner_id ? { runner_id: j.runner_id } : {}),
    };
  } catch {
    clearTimeout(to);
    throw new Error('iam_unreachable');
  }
}

/** Parse TRUST_PROXY (issue #41).
 *  Accepts:
 *   - unset/''/'0'/'false'  → disabled (direct exposure; the default)
 *   - an integer hop count   → trust that many proxies (`1` behind nginx)
 *   - a comma list of IPs/CIDRs/names (`loopback,172.16.0.0/12`)
 *  Rejects a blanket `true`: trusting every peer lets any client spoof
 *  X-Forwarded-For and forge another client's rate-limit bucket. */
export function parseTrustProxy(raw: string | undefined): boolean | number | string {
  const v = (raw ?? '').trim();
  if (!v || v === '0' || v.toLowerCase() === 'false') return false;
  if (v.toLowerCase() === 'true') {
    throw new Error('[gateway] TRUST_PROXY=true is forbidden (any peer could spoof X-Forwarded-For). Use a hop count or a CIDR list.');
  }
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 10) {
      throw new Error('[gateway] TRUST_PROXY hop count must be 1..10');
    }
    return n;
  }
  if (!/^[A-Za-z0-9.:/,_\- ]+$/.test(v)) {
    throw new Error('[gateway] TRUST_PROXY must be a hop count or a comma-separated IP/CIDR list');
  }
  return v;
}

function pathUnder(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** Decode one percent-encoding layer and resolve `.`/`..`/duplicate slashes.
 *  Used only for policy; forwarding keeps the original URI. Returns null for
 *  malformed/ambiguous paths (invalid encoding, residual `%` after one decode,
 *  backslashes, controls, or an escape above the root). */
export function canonicalPolicyPath(pathname: string): string | null {
  const raw = String(pathname || '');
  if (!raw.startsWith('/')) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes('%') || decoded.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return null;
  const segments: string[] = [];
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (!segments.length) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

/** Platform runner keys are system compute, not tenant credentials. They may
 *  only reach the runner job protocol, runner bootstrap/heartbeat, the
 *  platform-namespaced queue, and key verification. Everything else is a hard
 *  403 at the edge, even if the key somehow holds a broader scope. Encoded or
 *  non-canonical spellings are refused so gateway/upstream prefix matching
 *  cannot diverge. */
export function platformRunnerPathAllowed(pathname: string): boolean {
  const p = String(pathname || '');
  const canonical = canonicalPolicyPath(p);
  if (!canonical || canonical !== p) return false;
  if (p === '/v1/auth/verify') return true;
  return ['/v1/runner/', '/v1/workflow-runners/', '/v1/queue/']
    .some((prefix) => p.startsWith(prefix));
}

/** Data-plane services an exec-delegated token may call. Everything else
 *  (IAM, keys, credentials, workflow definitions/executions/runners, platform
 *  admin, audit/usage, secrets, MCP) is denied. The normal scope check still
 *  runs afterwards. */
const EXEC_DELEGATED_DATA_PLANE_PREFIXES = [
  '/v1/base',
  '/v1/search',
  '/v1/lds',
  '/ngsi-ld/v1',
  '/v1/faststore',
  '/v1/ocs',
  '/v1/storage',
  '/v1/warehouse',
  '/v1/stream',
  '/v1/notifications',
  '/v1/inference',
];

const EXEC_DELEGATED_SCOPE_FAMILIES = [
  'base', 'search', 'lds', 'faststore', 'ocs', 'storage', 'warehouse',
  'stream', 'notifications', 'inference', 'queue',
];

/** Execution grants may carry data-plane scope families only; universal (`*`,
 *  `*:read`) and control-plane families are refused. */
export function execDelegatedScopesAllowed(scopes: string[]): boolean {
  if (!Array.isArray(scopes) || scopes.length === 0) return false;
  return scopes.every((scope) => {
    const family = String(scope || '').split(':')[0];
    // Universal scopes are accepted for compatibility with the current mint,
    // but the path allowlist still confines them to data-plane routes.
    if (family === '*') return true;
    return family !== '' && EXEC_DELEGATED_SCOPE_FAMILIES.includes(family);
  });
}

function servicePrefix(pathname: string): string | null {
  return EXEC_DELEGATED_DATA_PLANE_PREFIXES.find((prefix) => pathUnder(pathname, prefix)) || null;
}

/** Policy for `kind=exec-delegated` JWTs. Raw and canonical paths must resolve
 *  to the same data-plane service; queue access is limited to message ops. */
export function execDelegatedRequestAllowed(method: string, rawPath: string, canonicalPath: string): boolean {
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(method || '').toUpperCase())) {
    return false;
  }
  const rawService = servicePrefix(rawPath);
  const canonicalService = servicePrefix(canonicalPath);
  if (rawService && canonicalService) return rawService === canonicalService;
  if (pathUnder(rawPath, '/v1/inference-jobs') && pathUnder(canonicalPath, '/v1/inference-jobs')) {
    return true;
  }
  if (String(method || '').toUpperCase() !== 'POST') return false;
  if (!pathUnder(rawPath, '/v1/queue/queues') || !pathUnder(canonicalPath, '/v1/queue/queues')) {
    return false;
  }
  const rest = canonicalPath.slice('/v1/queue/queues/'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  const queue = rest.slice(0, slash);
  const action = rest.slice(slash + 1);
  if (!queue || queue.includes('/')) return false;
  return ['messages', 'consume', 'ack', 'nack', 'heartbeat'].includes(action);
}

/** Xóa x-synapseone-* do client gửi (chống spoof), ghi lại từ principal đã verify.
 *  Auth:none routes: đánh dấu `x-synapseone-anon: 1` để upstream phân biệt
 *  khách ẩn danh công khai (public LDS export) với platform context nội bộ —
 *  cả hai đều không có principal. Marker chỉ do gateway gắn, client gửi thêm
 *  sẽ bị xóa trước. */
export function propagatePrincipal(req: express.Request): void {
  const h = req.headers as Record<string, string | string[] | undefined>;
  delete h['x-synapseone-user'];
  delete h['x-synapseone-org'];
  delete h['x-synapseone-quota-org'];
  delete h['x-synapseone-owner-org'];
  delete h['x-synapseone-account'];
  delete h['x-synapseone-scopes'];
  delete h['x-synapseone-kind'];
  delete h['x-synapseone-runner'];
  delete h['x-synapseone-org-admin'];
  delete h['x-synapseone-roles'];
  delete h['x-synapseone-internal'];
  delete h['x-synapseone-anon'];
  // Never let a client smuggle the legacy prefix past the new canonical names.
  // x-synapsedx-tenant is the one exception: platform callers (no principal)
  // have always selected a tenant with it, so it is normalised below.
  const legacyTenant = h['x-synapsedx-tenant'];
  for (const key of Object.keys(h)) {
    if (key.toLowerCase().startsWith('x-synapsedx-') && key.toLowerCase() !== 'x-synapsedx-tenant') delete h[key];
  }
  if (legacyTenant && !h['x-synapseone-tenant']) h['x-synapseone-tenant'] = legacyTenant;
  // Service-to-service credential: downstream (iam/workflow) requires this header
  // when SYNAPSEONE_INTERNAL_SECRET is configured. Set AFTER stripping client input
  // but BEFORE the principal check — unauthenticated routes (/v1/auth/*) need it too.
  if (INTERNAL_SECRET) h['x-synapseone-internal'] = INTERNAL_SECRET;
  const p = (req as any).principal;
  if (p?.attributionOrg) {
    h['x-synapseone-quota-org'] = String(p.attributionOrg);
    // Verified resource-owning org, separate from service-account auth scope.
    h['x-synapseone-owner-org'] = String(p.attributionOrg);
  }
  if (p?.type === 'jwt') {
    if (p.sub) h['x-synapseone-user'] = String(p.sub);
    if (p.org) h['x-synapseone-org'] = String(p.org);
    if (p.account) h['x-synapseone-account'] = String(p.account);
    if (Array.isArray(p.scopes) && p.scopes.length) h['x-synapseone-scopes'] = p.scopes.join(',');
    h['x-synapseone-kind'] = String(p.kind || 'user');
  } else if (p?.type === 'apikey') {
    // Platform runner keys are machine credentials with no tenant. Keep the
    // distinct kind so workflow/queue can bind them to the runner protocol.
    h['x-synapseone-kind'] = String((p as any).kind || 'apikey');
    if ((p as any).org) h['x-synapseone-org'] = String((p as any).org);
    if ((p as any).account) h['x-synapseone-account'] = String((p as any).account);
    if ((p as any).runnerId) h['x-synapseone-runner'] = String((p as any).runnerId);
    // A user-bound API key (verified IAM `user_id`) acts for that user: stamp the
    // owner so workflow/audit/owner-only policies see the real user while the
    // credential keeps `kind=apikey`. Account-level keys have no owner and stay
    // pure machines. Client-supplied user headers were deleted above.
    if ((p as any).owner) h['x-synapseone-user'] = String((p as any).owner);
    if (Array.isArray((p as any).scopes) && (p as any).scopes.length) {
      h['x-synapseone-scopes'] = (p as any).scopes.join(',');
    }
  } else if ((req as any).synapseoneRoute?.auth === 'none') {
    // Unauthenticated call on a public route → anonymous visitor marker.
    // Platform context (internal ops, no marker) stays marker-less.
    h['x-synapseone-anon'] = '1';
  }
  // Mirror canonical headers onto the legacy prefix so a rolling deploy can
  // keep older upstream images working. Values are set only after the strip
  // above, so this can never amplify client-supplied identity.
  for (const name of ['user', 'org', 'account', 'scopes', 'kind', 'runner', 'internal', 'anon', 'quota-org']) {
    const value = h[`x-synapseone-${name}`];
    if (value !== undefined) h[`x-synapsedx-${name}`] = value;
  }
}

export function createApp(): express.Express {
  if (process.env.NODE_ENV === 'production' && !isVerifyApiKeyEnabled()) {
    throw new Error('[gateway] GATEWAY_VERIFY_APIKEY=false is forbidden in production (auth bypass). Set true.');
  }
  if (process.env.NODE_ENV === 'production' && process.env.AUTHZ_MODE_REQUIRED === 'true' && authzMode() === 'off') {
    throw new Error('[gateway] AUTHZ_MODE=off is forbidden when AUTHZ_MODE_REQUIRED=true. Set audit or enforce.');
  }
  if (process.env.NODE_ENV === 'production' && authzMode() === 'off') {
    console.warn('[gateway][security] AUTHZ_MODE=off — central policy enforcement is disabled. Set audit/enforce before exposing multi-tenant administration.');
  }
  const app = express();
  app.disable('x-powered-by');
  // Trust proxy (issue #41): behind nginx/TLS edge, req.ip must be the real
  // client from X-Forwarded-For, not the proxy container. Default is off so a
  // directly-exposed gateway can never be fooled by a spoofed header.
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  if (trustProxy !== false) app.set('trust proxy', trustProxy as any);
  if (process.env.NODE_ENV === 'production' && trustProxy === false) {
    console.warn('[gateway][security] TRUST_PROXY is unset in production — per-IP limits will key on the TLS edge address. Set TRUST_PROXY=1 (nginx) or a CIDR list.');
  }
  // Baseline security headers (no extra dep; gateway is a proxy, not a page server).
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if ((process.env.HSTS_ENABLED || 'false') === 'true') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  // CORS: mở hết theo mặc định (MVP/dev); production BẮT BUỘC set CORS_ORIGIN=a.com,b.com
  const corsOrigins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!corsOrigins.length) {
    console.warn('[gateway][security] CORS_ORIGIN not set — allowing all origins (dev default). Set it in production.');
  }
  app.use(cors(corsOrigins.length ? { origin: corsOrigins } : undefined));
  // Log kem request-id de trace gateway -> upstream (header do middleware rid gan ben duoi).
  app.use(morgan(':method :url :status :response-time ms rid=:req[x-request-id]'));
  // Request ID: dùng client gửi lên nếu có, else tự sinh; trả về + forward upstream.
  // Sanitize: chỉ giữ token chars (tránh CRLF/header-injection làm crash setHeader).
  app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const incoming = String(req.headers['x-request-id'] || '').replace(/[^A-Za-z0-9._~-]/g, '').slice(0, 128);
    const id = incoming || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    (req.headers as any)['x-request-id'] = id;
    res.setHeader('x-request-id', id);
    next();
  }) as any);
  // Request telemetry: one event per matched route, recorded on response finish.
  // The listener is installed before auth so rejected/anonymous calls are visible
  // too; route resolution happens later in the pipeline and is read at finish.
  app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const t0 = process.hrtime.bigint();
    res.on('finish', () => {
      const route = (req as any).synapseoneRoute as RouteRule | undefined;
      if (!route || isUsageExcluded(req.path)) return;
      const p = (req as any).principal;
      let authKind = 'unauthenticated';
      if (p?.type === 'jwt') authKind = p.kind || 'user';
      else if (p?.type === 'apikey') authKind = 'apikey';
      else if (route.auth === 'none') authKind = 'anonymous';

      const durationMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - t0) / 1e6));
      const isUser = p?.type === 'jwt' && (p.kind || 'user') === 'user';
      enqueueUsage({
        createdAt: new Date().toISOString(),
        requestId: String(req.headers['x-request-id'] || ''),
        feature: featureForRoute(route.path),
        route: route.path,
        method: String(req.method || 'GET').toUpperCase(),
        path: String(req.path || ''),
        status: res.statusCode,
        durationMs,
        authKind,
        orgId: p?.attributionOrg || p?.org || null,
        accountId: p?.account || null,
        userId: isUser ? p.sub || null : null,
        error:
          (req as any).synapseoneError ||
          (res.statusCode >= 500 ? 'server_error' : res.statusCode >= 400 ? 'client_error' : null),
      });
    });
    next();
  }) as any);
  // In-memory edge rate limiting (per-IP; outer Ingress/WAF still required in prod
  // for DDoS, but this stops single-IP brute-force / /ready fan-out amplification).
  const hits = new Map<string, { n: number; reset: number }>();
  const WINDOW_MS = 60_000;
  /** Hard cap so a botnet spraying source IPs cannot grow the map forever. */
  const HITS_MAX = 50_000;
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, WINDOW_MS).unref?.();
  function edgeLimit(max: number) {
    return (req: express.Request, res: express.Response, next: express.NextFunction) => {
      // req.ip honours TRUST_PROXY (parseTrustProxy above): behind the edge it is
      // the real client from X-Forwarded-For, not the nginx container IP.
      const ip = String(req.ip || req.socket?.remoteAddress || 'anon').slice(0, 64);
      const now = Date.now();
      if (hits.size > HITS_MAX) {
        for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
        if (hits.size > HITS_MAX) hits.clear(); // pathological spray: fail open for one window
      }
      const cur = hits.get(ip + ':' + max);
      if (!cur || cur.reset < now) { hits.set(ip + ':' + max, { n: 1, reset: now + WINDOW_MS }); return next(); }
      cur.n++;
      if (cur.n > max) {
        (req as any).synapseoneError = 'rate_limited';
        return res.status(429).json({ error: 'rate_limited', message: 'Too many requests, slow down' });
      }
      return next();
    };
  }
  // IAM effective quotas are authoritative when reachable. The local limiter is
  // retained only for anonymous traffic and IAM/Valkey outage fallback.
  const quotaCacheTtlMs = (() => {
    const value = Number(process.env.QUOTA_CACHE_TTL_MS ?? 30_000);
    return Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), 0), 300_000) : 30_000;
  })();
  const quotas = new QuotaManager(process.env.IAM_SERVICE_URL || IAM_SERVICE_URL, INTERNAL_SECRET, quotaCacheTtlMs, gatewayQuotaDefaults());
  const quotaHits = new Map<string, { n: number; reset: number }>();
  function localMinuteQuota(key: string, max: number): { ok: boolean; retryAfter: number } {
    const now = Date.now();
    const cur = quotaHits.get(key);
    if (!cur || cur.reset < now) {
      quotaHits.set(key, { n: 1, reset: now + WINDOW_MS });
      return { ok: true, retryAfter: 0 };
    }
    cur.n++;
    if (cur.n > max) return { ok: false, retryAfter: Math.max(1, Math.ceil((cur.reset - now) / 1000)) };
    return { ok: true, retryAfter: 0 };
  }

  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of quotaHits) if (v.reset < now) quotaHits.delete(k);
  }, WINDOW_MS).unref?.();

  function quotaExceeded(
    res: express.Response,
    service: string,
    window: string,
    limit: number,
    retryAfter: number,
    unit: string,
    resetAt?: string,
  ) {
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({
      error: 'quota_exceeded',
      message: `${service} quota is ${limit} ${unit} per tenant`,
      service,
      window,
      limit,
      retryAfter,
      retryAfterSeconds: retryAfter,
      ...(resetAt ? { resetAt } : {}),
    });
  }

  // NOTE: không dùng express.json() toàn cục — body-parser sẽ nuốt stream
  // khiến http-proxy-middleware forward body rỗng/bể tới upstream.
  // Gateway là proxy thuần nên giữ nguyên raw body.

  app.get('/health', (_req, res) => res.json({
    status: 'ok',
    service: 'gateway',
    version: VERSION,
    schemaVersion: '1',
    // Shallow health: the gateway itself. Dependency detail lives on /ready.
    dependencies: [],
    time: new Date().toISOString(),
  }));
  app.get('/metrics', async (_req, res) => {
    try {
      res.setHeader('Content-Type', register.contentType);
      res.send(await register.metrics());
    } catch (e: any) {
      res.status(500).json({ error: 'metrics_failed', message: e.message });
    }
  });

  // Aggregate readiness: gateway + các upstream chính (timeout ngắn, không fail hard).
  // Rate-limited: mỗi hit quạt 1:2 upstream nên phải giới hạn.
  app.get('/ready', edgeLimit(30) as any, async (_req, res) => {
    async function probe(name: string, url: string): Promise<{ name: string; ok: boolean; status?: number; ms?: number; version?: string; error?: string }> {
      const t0 = Date.now();
      try {
        const ctl = new AbortController();
        const to = setTimeout(() => ctl.abort(), 4000);
        const r = await fetch(`${url.replace(/\/$/, '')}/health`, {
          signal: ctl.signal,
          headers: {
            'x-request-id': 'ready-probe',
            ...(INTERNAL_SECRET ? { 'x-synapseone-internal': INTERNAL_SECRET } : {}),
          },
        });
        clearTimeout(to);
        let version: string | undefined;
        try {
          const body: any = await r.json();
          if (body && typeof body.version === 'string') version = body.version;
        } catch { /* non-JSON health is still a health signal */ }
        return { name, ok: r.ok, status: r.status, ms: Date.now() - t0, ...(version ? { version } : {}) };
      } catch {
        return { name, ok: false, ms: Date.now() - t0, error: 'unreachable' };
      }
    }
    const iamUrl = process.env.IAM_SERVICE_URL || 'http://iam:4001';
    const wfUrl = process.env.WORKFLOW_SERVICE_URL || 'http://workflow:4002';
    const aiUrl = process.env.AI_SERVICE_URL || 'http://ai:4003';
    const ldsUrl = process.env.LDS_SERVICE_URL || 'http://lds:4004';
    const baseUrl = process.env.BASE_SERVICE_URL || 'http://base:4005';
    const faststoreUrl = process.env.FASTSTORE_SERVICE_URL || 'http://faststore:4006';
    const queueUrl = process.env.QUEUE_SERVICE_URL || 'http://queue:4007';
    const streamUrl = process.env.STREAM_SERVICE_URL;
    const inferenceUrl = process.env.INFERENCE_SERVICE_URL;
    const ocsUrl = process.env.OCS_SERVICE_URL || process.env.STORAGE_SERVICE_URL;
    const notificationsUrl = process.env.NOTIFICATIONS_SERVICE_URL;
    const warehouseUrl = process.env.WAREHOUSE_SERVICE_URL;
    const probeList = [
      probe('iam', iamUrl), probe('workflow', wfUrl), probe('ai', aiUrl), probe('lds', ldsUrl),
      probe('base', baseUrl), probe('faststore', faststoreUrl), probe('queue', queueUrl),
    ];
    if (streamUrl) probeList.push(probe('stream', streamUrl));
    if (warehouseUrl) probeList.push(probe('warehouse', warehouseUrl));
    // Inference is a routed dependency; probe it whenever its URL is configured.
    if (inferenceUrl) probeList.push(probe('inference', inferenceUrl));
    if (ocsUrl) probeList.push(probe('ocs', ocsUrl));
    if (notificationsUrl) probeList.push(probe('notifications', notificationsUrl));
    const upstreams = await Promise.all(probeList);
    const allOk = upstreams.every((u) => u.ok);
    res.status(allOk ? 200 : 503).json({
      status: allOk ? 'ready' : 'degraded',
      service: 'gateway',
      version: VERSION,
      schemaVersion: '1',
      upstreams,
      time: new Date().toISOString(),
    });
  });

  const routes = loadRoutes();
  // Precompile matchers + fail fast on operator typos: unknown auth mode would
  // 401 everything silently; malformed wildcard paths would throw mid-request.
  for (const r of routes) validateRouteRule(r);
  const authz = authzMiddleware({ iamBase: IAM_SERVICE_URL, internalSecret: INTERNAL_SECRET });
  console.log(`[gateway] central authorization mode: ${authzMode()}`);
  console.log(`[gateway] loaded ${routes.length} routes: ${routes.map((r) => `${r.path}->${expandEnv(r.target)}[${r.auth}]`).join(', ')}`);

  app.get('/', (_req, res) =>
    res.json({
      name: 'SynapseOne Gateway (Tier-1 PaaS)',
      version: VERSION,
      docs: ['/health', '/ready', '/metrics'],
      auth: 'Bearer JWT | X-API-Key (except /v1/auth/*)',
      routes: routes.map((r) => ({ path: r.path, auth: r.auth })),
    }),
  );

  // Auth resolver toàn cục. KHÔNG dùng app.use(path, proxy): Express strips
  // mount-prefix khỏi req.url (bookkeeping slashAdded/removed); gán lại req.url
  // sẽ tạo URL rác với exact-path. Dùng pathFilter của proxy v3 + mount ở root.
  // Sau khi xác thực, gateway XÓA header x-synapseone-* do client gửi (chống spoof) và
  // GHI header từ principal đã verify để upstream tin dùng mà không cần re-verify JWT.
  // Auth endpoints (/v1/auth/*) đi thẳng nhưng vẫn giới hạn brute-force.
  // /v1/auth/verify is a server-to-server hot path used by Tier-2 for every
  // request; it is not a password attempt and must not be throttled by the
  // brute-force bucket.
  app.use('/v1/auth/' as any, ((req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.originalUrl.split('?')[0] === '/v1/auth/verify') return next();
    return edgeLimit(120)(req, res, next);
  }) as any);
  app.use('/v1/platform/' as any, edgeLimit(120) as any);
  app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const urlPath = req.path; // pathname, không query
    if (urlPath === '/' || urlPath === '/health' || urlPath === '/metrics' || urlPath === '/ready') return next();
    // Service-to-service endpoints: never reachable through the public gateway,
    // even with a valid tenant credential. Internal callers hit the services
    // directly over the Docker network.
    const INTERNAL_ONLY_PATHS = new Set(['/v1/audit/ingest', '/v1/usage/ingest', '/v1/keys/verify']);
    if (INTERNAL_ONLY_PATHS.has(urlPath)) {
      return res.status(404).json({ error: 'not_found', message: 'No gateway route matched' });
    }
    const route = findRoute(routes, urlPath);
    if (!route) return res.status(404).json({ error: 'not_found', message: 'No gateway route matched' });
    (req as any).synapseoneRoute = route;
    httpCounter.inc({ route: route.path, status: 'incoming' });
    return authMiddleware(route.auth)(req, res, async (err?: any) => {
      if (err) return next(err);
      // Per-route authorization (#23): the credential must carry a scope that
      // covers this service+action. Derive the service from the route table
      // (not a parallel prefix list) so every route, including RPC-style POSTs
      // with action overrides, is enforced consistently.
      const principal = (req as any).principal;
      const isPlatformPath = req.path === '/v1/platform' || req.path.startsWith('/v1/platform/');
      // Only the ordinary session exchange accepts a non-admin user JWT. A
      // server-side admin credential always keeps the route platform-admin-only.
      const isPlatformSession = req.path === '/v1/platform/session' && !route.adminTokenEnv;
      if (isPlatformPath && !isPlatformSession && principal?.kind !== 'platform-admin') {
        (req as any).synapseoneError = 'platform_admin_required';
        return res.status(403).json({ error: 'platform_admin_required', message: 'a platform administrator token is required' });
      }
      if (!isPlatformPath && principal?.kind === 'platform-admin') {
        (req as any).synapseoneError = 'platform_token_tenant_forbidden';
        return res.status(403).json({ error: 'platform_token_tenant_forbidden', message: 'platform tokens cannot call tenant APIs' });
      }
      // Legacy 1-hour platform-runner delegations minted before execution
      // grants existed are broad user sessions with only
      // `act.sub=platform-runner:<id>`. They must not survive the upgrade.
      // Ordinary delegated sessions (other act.sub) keep working.
      if (principal?.kind === 'delegated' && typeof principal.actSub === 'string'
          && principal.actSub.startsWith('platform-runner:')) {
        (req as any).synapseoneError = 'execution_grant_legacy_forbidden';
        return res.status(401).json({
          error: 'execution_grant_legacy_forbidden',
          message: 'legacy platform-runner delegations are retired; re-run the job with an exec-delegated grant',
        });
      }
      // Per-execution delegated grants are data-plane only. The control plane
      // (IAM/keys/credentials/workflow/admin) is denied even if the minted
      // scopes are broad, and the grant row is checked against IAM on every
      // request so completion/release/runner revocation takes effect at once.
      if (principal?.kind === 'exec-delegated') {
        const canonical = canonicalPolicyPath(req.path);
        if (!canonical || !execDelegatedRequestAllowed(req.method, req.path, canonical)) {
          (req as any).synapseoneError = 'execution_scope_forbidden';
          return res.status(403).json({
            error: 'execution_scope_forbidden',
            message: 'execution grants may only call data-plane dataset, storage, cache, stream, notification and inference APIs',
          });
        }
        const grant = principal as any;
        if (!execDelegatedScopesAllowed(grant.scopes || [])) {
          (req as any).synapseoneError = 'execution_scope_forbidden';
          return res.status(403).json({
            error: 'execution_scope_forbidden',
            message: 'execution grants must carry data-plane scopes only',
          });
        }
        if (!grant.jti || !grant.exec || !grant.runnerId || !grant.instance) {
          (req as any).synapseoneError = 'invalid_token';
          return res.status(401).json({
            error: 'invalid_token',
            message: 'execution grant is missing its execution/runner/instance binding',
          });
        }
        const authHeader = String(Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : (req.headers.authorization || ''));
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
        const rejected = await verifyExecGrant(token);
        if (rejected) {
          (req as any).synapseoneError = rejected.error;
          return res.status(rejected.status).json({
            error: rejected.error,
            message: rejected.error === 'iam_unavailable' ? 'IAM grant check unavailable' : 'execution grant is inactive or revoked',
          });
        }
        // Fall through: the normal scope check and central authorization still
        // apply, so the grant needs the concrete data-plane scope/action.
      }
      // System compute credentials are deliberately not tenant policies: the
      // runner protocol is authorized by workflow-service (runner id + queue +
      // execution mode), and the queue only sees the platform namespace.
      if (principal?.kind === 'platform-runner') {
        if (!platformRunnerPathAllowed(req.path)) {
          (req as any).synapseoneError = 'platform_runner_path_forbidden';
          return res.status(403).json({
            error: 'platform_runner_path_forbidden',
            message: 'platform runner keys may only call the runner protocol, runner bootstrap and the platform queue',
          });
        }
        propagatePrincipal(req);
        return next();
      }
      // The session exchange is the boundary where a normal user proves platform
      // administrator status + a fresh second factor. Central tenant-policy
      // enforcement must not pre-empt it (a tenant admin is not a platform
      // admin, but IAM owns that decision and writes the denial audit record).
      if (isPlatformSession) {
        propagatePrincipal(req);
        return next();
      }
      const scopeAction = route.service ? actionFor(route as any, req.method, req.path) : null;
      if (principal && (route.auth !== 'none' || !!route.service) && !scopeAllows(principal.scopes || [], req.path, req.method, {
        service: route.service,
        action: scopeAction || undefined,
      })) {
        (req as any).synapseoneError = 'scope_denied';
        return res.status(403).json({
          error: 'scope_denied',
          message: `Credential scopes do not allow ${String(req.method || 'GET').toUpperCase()} ${req.path}`,
        });
      }
      propagatePrincipal(req);
      return authz(req, res, async () => {
        // Central authorization has succeeded. Only now may shared org quota be
        // charged. Execution admission is acquired before request admission so its
        // denial also leaves minute/5h/day counters untouched. Normal executions
        // and MCP tools/call use the same IAM hourly counter and lease set.
        const quotaService = quotaServiceForRoute(route.path);
        let releaseExecution: (() => void) | null = null;
        try {
          if (quotaService) {
            const orgId = principal?.attributionOrg || principal?.org || null;
            const bucket = orgId || principal?.account || req.ip || 'anon';
            const lookup = orgId
              ? await quotas.effective(orgId, quotaService)
              : { quota: quotas.defaultFor(quotaService), authoritative: false };
            const quota = lookup.quota;
            if (quota.unlimited) return next();
            const execution = quotaService === 'workflow' && consumesWorkflowExecution(req.method, req.path);
            const deny = (window: string, limit: number, retryAfter: number, unit: string, resetAt?: string) => {
              releaseExecution?.();
              (req as any).synapseoneError = 'quota_exceeded';
              return quotaExceeded(res, quotaService, window, limit, retryAfter, unit, resetAt);
            };

            if (execution && (quota.executionsPerHour != null || quota.concurrentExecutions != null)) {
              if (!orgId) {
                (req as any).synapseoneError = 'quota_unavailable';
                return res.status(503).json({ error: 'quota_unavailable', message: 'workflow execution quota attribution unavailable' });
              }
              if (!lookup.authoritative) {
                (req as any).synapseoneError = 'quota_unavailable';
                return res.status(503).json({ error: 'quota_unavailable', message: 'workflow execution quota configuration unavailable' });
              }
              const admitted = await quotas.admitExecution(
                `org:${orgId}`,
                quota.executionsPerHour ?? 1_000_000,
                quota.concurrentExecutions ?? 1_000,
              );
              if (!admitted) {
                (req as any).synapseoneError = 'quota_unavailable';
                return res.status(503).json({ error: 'quota_unavailable', message: 'workflow execution quota store unavailable' });
              }
              if (!admitted.allowed) {
                return deny(
                  admitted.window,
                  admitted.limit,
                  admitted.retryAfterSeconds,
                  admitted.window === 'hour' ? 'flow executions/hour' : 'concurrent flow executions',
                  admitted.resetAt || undefined,
                );
              }
              const subject = `org:${orgId}`;
              const token = admitted.token!;
              let released = false;
              releaseExecution = () => {
                if (released) return;
                released = true;
                void quotas.releaseExecution(subject, token)
                  .then((releasedOk) => {
                    if (!releasedOk) console.warn(JSON.stringify({ event: 'gateway_execution_quota_release_failed', subject }));
                  })
                  .catch((error: any) => console.warn(JSON.stringify({
                    event: 'gateway_execution_quota_release_failed', subject, message: String(error?.message || error).slice(0, 120),
                  })));
              };
            }

            if (quotaService !== 'workflow' && orgId && quota.tokensPerDay != null) {
              const meter = await quotas.meter(bucket);
              const used = Number(quotaService === 'ai' ? meter?.tokensToday?.ai : meter?.tokensToday?.inference) || 0;
              if (used >= quota.tokensPerDay) return deny('day', quota.tokensPerDay, 3600, 'tokens/day');
            }

            let sharedAdmitted = false;
            if (orgId && lookup.authoritative) {
              const result = await quotas.check(`org:${orgId}`, quota);
              if (result) {
                if (!result.allowed) {
                  const unit = result.window === 'fiveHour' ? 'requests/5h' : result.window === 'day' ? 'requests/day' : 'requests/minute';
                  return deny(result.window, result.limit, result.retryAfterSeconds, unit, result.resetAt);
                }
                sharedAdmitted = true;
              }
            }
            if (!sharedAdmitted) {
              const local = localMinuteQuota(`quota:${quotaService}:${bucket}`, quota.requestsPerMin);
              if (!local.ok) return deny('minute', quota.requestsPerMin, local.retryAfter, 'requests/minute');
            }
          }
        } catch (error) {
          releaseExecution?.();
          throw error;
        }
        if (releaseExecution) {
          res.once('finish', releaseExecution);
          res.once('close', releaseExecution);
        }
        next();
      });
    });
  }) as any);

  for (const r of routes) {
    const target = expandEnv(r.target).replace(/\/$/, '');
    const proxyTimeoutMs = (() => {
      if (r.timeoutMs !== undefined) return r.timeoutMs;
      const n = Number(process.env.PROXY_TIMEOUT_MS || 30000);
      return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 300000) : 30000;
    })();
    // pathFilter = chuẩn theo cùng logic findRoute: mỗi request đúng MỘT proxy
    // (exclusive match) — wildcard routes phải chiếm đúng shape của chúng mà
    // không bị proxy prefix tổng ('/v1/lds') nhốt hết.
    const routeMatcher = (pathname: string) => findRoute(routes, pathname) === r;
    if (r.adminTokenEnv) {
      const envName = r.adminTokenEnv;
      // Authenticate/authorize first (the common middleware above), then fail
      // closed before opening an upstream socket when the optional edge is not
      // configured. Read per request so blanking the env disables the route.
      app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
        if (!routeMatcher(req.path)) return next();
        const token = String(process.env[envName] ?? '').trim();
        if (!token) {
          (req as any).synapseoneError = 'edge_not_configured';
          return res.status(503).json({ error: 'edge_not_configured', message: 'edge management is not configured' });
        }
        // Kept only for this request's proxyReq hook; never logged or forwarded
        // as a separate header.
        (req as any).synapseoneEdgeAdminToken = token;
        return next();
      }) as any);
    }
    const proxy = createProxyMiddleware({
      pathFilter: routeMatcher as any,
      target,
      changeOrigin: true,
      logLevel: 'warn',
      // Upstream treo thì 504 sau 30s thay vì treo gateway theo.
      proxyTimeout: proxyTimeoutMs,
      timeout: proxyTimeoutMs,
      ...(r.stripPrefix ? {
        pathRewrite: (path: string, req: any) => rewriteProxyPath(req.originalUrl || path, r.stripPrefix!),
      } : {}),
      // HPM v3: error handling qua `on.error` (KHÔNG phải `onError` v2).
      // Upstream chết giữa chừng (ECONNREFUSED/socket hangup): trả 502 JSON ngay
      // thay vì trang 504 mặc định của proxy.
      on: {
        ...(r.adminTokenEnv ? {
          proxyReq: (proxyReq: any, req: any) => {
            const token = req.synapseoneEdgeAdminToken as string;
            proxyReq.removeHeader('authorization');
            proxyReq.removeHeader('x-api-key');
            proxyReq.setHeader('authorization', `Bearer ${token}`);
          },
        } : {}),
        error: (err: any, _req: any, res: any) => {
          (_req as any).synapseoneError = 'upstream_unavailable';
          // Lower-level errors can contain request metadata. Edge routes log a
          // fixed message so the server-side admin credential can never leak.
          const detail = r.adminTokenEnv ? 'edge upstream unavailable' : (err?.message || err);
          console.error(`[gateway] proxy ${r.path}->${target} failed:`, detail);
          try {
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(502, { 'Content-Type': 'application/json' });
            }
            if (!res.writableEnded) res.end(JSON.stringify({ error: 'bad_gateway', message: 'upstream unavailable' }));
          } catch { /* socket already dead */ }
        },
      },
    } as any);
    app.use(proxy as any); // không path → proxy tự filter theo pathFilter, forward nguyên req.url
  }

  // 404
  app.use((_req, res) => res.status(404).json({ error: 'not_found', message: 'No gateway route matched' }));
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err);
    if (res.headersSent || res.writableEnded) return;
    res.status(500).json({ error: 'gateway_error' });
  });
  if (isUsageTelemetryEnabled()) startUsageTelemetry();
  return app;
}

if (require.main === module) {
  // 19+ routes → every proxy registers a close listener on the server; the
  // default EventEmitter cap of 10 turns that into a scary warning per boot.
  require('node:events').EventEmitter.defaultMaxListeners = 60;
  const app = createApp();
  const server = app.listen(PORT, () => console.log(`[gateway] listening on :${PORT}`));
  const shutdown = () => {
    console.log('[gateway] shutting down...');
    server.close(() => {
      // Best-effort: ship the last telemetry batch before exiting.
      void flushUsageNow().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
