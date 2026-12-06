// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * SynapseLDS — Linked Data Service (NGSI-LD open data gateway).
 * Datasources with licensed, policy-filtered NGSI-LD exports built by a
 * structural-allowlist projector (see ./projector). Postgres persistence
 * with in-memory fallback (dev/test). Internal-service auth like the rest
 * of the platform (SYNAPSEONE_INTERNAL_SECRET + gateway-stamped principal).
 */
import './env-compat';
import express from 'express';
import cors from 'cors';
import morgan from 'morgan';
import dotenv from 'dotenv';
import { timingSafeEqual } from 'crypto';
import { auditMiddleware } from './audit';
import {
  createDatasourceRec, getDatasourceRec, listDatasourceRecs, findDatasourcesBySlug, updateDatasourceRec, deleteDatasourceRec,
  getAttributesRec, replaceAttributesRec, upsertRecordRec, getRecordRec, listRecordRecs, listAllRecordsRec, deleteRecordRec,
  datasourceStatsRec, ensureTables, useDb, StoredDatasource,
} from './store';
import {
  ingestRecord, projectEntity, mergeEntityAttributes, validateAttributeRegistry, resolveIdentity,
  compileNgsiQuery, compileGeoQuery, isReservedAttributeName, LDS_RESERVED_ATTRIBUTES, NGSI_LD_CORE_CONTEXT,
} from './projector';
import type { RegistryAttribute, StoredRecord } from './projector';
import { LDS_LICENSES, findLicense, isCustomLicenseId } from './licenses';

dotenv.config();
const PORT = Number(process.env.PORT || 4004);
const VERSION = (() => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();
const IS_PROD = process.env.NODE_ENV === 'production';

/** Caller principal from gateway-stamped headers (same contract as the other
 *  services). No-principal callers resolve via resolveCaller(): anonymous on
 *  public routes, platform for internal ops. */
export interface Principal {
  sub: string;
  org?: string;
  account?: string;
  kind?: string;
}

/** Three caller classes:
 *  - `principal`: gateway-verified user/org or API-key/account — full tenanted
 *    access (read public+restricted inside tenant, manage datasets);
 *  - `anon`: anonymous visitor on a PUBLIC route (gateway auth:none) — only the
 *    public NGSI-LD export + license catalog; no tenant existence leaks;
 *  - `platform`: internal ops (internal secret, no principal, direct call) —
 *    superuser, for services/ops/debugging; never exposed through the edge. */
export interface Caller {
  kind: 'anon' | 'principal' | 'platform';
  principal: Principal | null;
}

export function principalFromHeaders(req: express.Request): Principal | null {
  const h = (n: string): string => {
    // Accept the legacy x-synapsedx-* prefix during the rebrand window.
    const legacy = n.startsWith('x-synapseone-') ? n.replace('x-synapseone-', 'x-synapsedx-') : n;
    const v = req.headers[n] ?? req.headers[legacy];
    return (Array.isArray(v) ? v[0] : v || '').trim();
  };
  const clean = (v: string): string | undefined => (v && v.length <= 128 ? v : undefined);
  const user = h('x-synapseone-user');
  if (user) {
    if (user.length > 128) return null;
    return { sub: user, org: clean(h('x-synapseone-org')), account: clean(h('x-synapseone-account')), kind: clean(h('x-synapseone-kind')) };
  }
  // API keys are machine identities: the gateway stamps kind=apikey + account
  // but no user (keys carry no user claim). Without this fallback they would
  // look unauthenticated and fall through to `platform` — a cross-tenant
  // superuser. Any tenant marker means "authenticated principal", never
  // internal/platform; synthesize a non-user subject so scoping applies.
  const kind = clean(h('x-synapseone-kind'));
  const account = clean(h('x-synapseone-account'));
  const org = clean(h('x-synapseone-org'));
  if (kind || account || org) {
    return { sub: account ? `apikey:${account}` : `${kind || 'principal'}:unknown`, org, account, kind: kind || 'apikey' };
  }
  return null;
}

export function resolveCaller(req: express.Request): Caller {
  const p = principalFromHeaders(req);
  if (p) return { kind: 'principal', principal: p };
  const raw = (req.headers['x-synapseone-anon'] ?? req.headers['x-synapsedx-anon']);
  // The marker is stamped by the gateway for public routes; clients cannot
  // spoof it past the gateway (stripped) and a principal always wins.
  const anon = (Array.isArray(raw) ? raw[0] : raw) === '1';
  return anon ? { kind: 'anon', principal: null } : { kind: 'platform', principal: null };
}

function cleanId(v: unknown, max = 128): string | null {
  const s = String(v || '');
  if (!s || s.length > max || /[\r\n]/.test(s)) return null;
  return s;
}

function toApiDatasource(d: StoredDatasource): any {
  return {
    id: d.id,
    slug: d.slug,
    name: d.name,
    entityType: d.entity_type,
    license: d.license,
    licenseUrl: d.license_url ?? undefined,
    contexts: d.contexts,
    defaultVisibility: d.default_visibility,
    description: d.description ?? undefined,
    orgId: d.org_id ?? undefined,
    accountId: d.account_id ?? undefined,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
  };
}

/** Tenancy rules (existence is never leaked — outsiders get 404):
 *  - platform (internal ops): everything;
 *  - org-bound rows: principals inside the same org;
 *  - account-bound rows (org-less): principals carrying that account;
 *  - unbound rows (legacy/platform-created): platform only;
 *  - anonymous callers: never full access — they read only the public
 *    projection through the export routes. */
function canAccessDatasource(d: StoredDatasource, c: Caller): boolean {
  if (c.kind === 'platform') return true;
  if (c.kind !== 'principal') return false;
  const p = c.principal;
  if (d.org_id) return !!p?.org && p.org === d.org_id;
  if (d.account_id) return !!p?.account && p.account === d.account_id;
  return false;
}

/** Anonymous calls are limited to the public read surface by design. */
function isAnonymous(c: Caller): boolean {
  return c.kind === 'anon';
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CONTEXT_URL_RE = /^https?:\/\/[^\s]{1,400}$/;

function slugify(name: string): string {
  const s = String(name || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s || 'dataset';
}

function cleanContexts(v: unknown): { ok: true; value: string[] } | { ok: false; message: string } {
  if (v === undefined || v === null) return { ok: true, value: [] };
  if (!Array.isArray(v) || v.length > 10) return { ok: false, message: 'contexts must be an array of ≤10 URL strings' };
  const out: string[] = [];
  for (const c of v) {
    const s = String(c || '');
    if (!CONTEXT_URL_RE.test(s)) return { ok: false, message: `context URL invalid: '${s.slice(0, 80)}'` };
    out.push(s);
  }
  return { ok: true, value: out };
}

/** Resolve the license selection: built-in SPDX id or a namespaced custom
 *  LicenseRef-* (custom requires an explicit licenseUrl). */
function cleanLicense(id: unknown, url: unknown): { ok: true; license: string; licenseUrl: string | null } | { ok: false; message: string } {
  const lic = typeof id === 'string' ? id.trim() : '';
  if (!lic) return { ok: false, message: 'license is required (see GET /v1/lds/licenses)' };
  const builtin = findLicense(lic);
  if (builtin) {
    const customUrl = typeof url === 'string' && url.trim() ? url.trim() : null;
    if (customUrl && !CONTEXT_URL_RE.test(customUrl)) return { ok: false, message: 'licenseUrl must be an http(s) URL' };
    return { ok: true, license: builtin.id, licenseUrl: customUrl || builtin.url };
  }
  if (!isCustomLicenseId(lic)) {
    return { ok: false, message: `unknown license '${lic.slice(0, 64)}' (use a built-in SPDX id or LicenseRef-<name> with licenseUrl)` };
  }
  const customUrl = typeof url === 'string' ? url.trim() : '';
  if (!CONTEXT_URL_RE.test(customUrl)) return { ok: false, message: 'custom licenses require an http(s) licenseUrl' };
  return { ok: true, license: lic, licenseUrl: customUrl };
}

export function createApp(): express.Express {
  if (IS_PROD) {
    if (!process.env.SYNAPSEONE_INTERNAL_SECRET) {
      throw new Error('[lds] SYNAPSEONE_INTERNAL_SECRET must be set in production');
    }
    if (!process.env.DATABASE_URL) {
      throw new Error('[lds] DATABASE_URL must be set in production (in-memory fallback would split-brain)');
    }
  }
  const app = express();
  app.disable('x-powered-by');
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
  app.use(cors((() => {
    const origins = (process.env.CORS_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!origins.length) {
      // No wildcard CORS in production (the gateway front-ends the service
      // there); dev keeps the permissive default for local tooling.
      if (IS_PROD) return { origin: false } as any;
      console.warn('[lds][security] CORS_ORIGIN not set — allowing all origins (dev default).');
      return undefined;
    }
    return { origin: origins } as any;
  })()));
  app.use(morgan(':method :url :status :response-time ms rid=:req[x-request-id]'));
  app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const incoming = String(req.headers['x-request-id'] || '').replace(/[^A-Za-z0-9._~-]/g, '').slice(0, 128);
    const id = incoming || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    (req.headers as any)['x-request-id'] = id;
    res.setHeader('x-request-id', id);
    next();
  }) as any);
  app.use(express.json({
    limit: '2mb',
    type: ['application/json', 'application/ld+json', 'application/merge-patch+json', 'application/*+json'],
  }));
  // Data-plane mutation audit (#32): actor/tenant/action/result per write.
  app.use(auditMiddleware('lds'));

  // ---- Prometheus metrics (best-effort counter; bounded cardinality) ----
  const METRIC_REQUESTS: Map<string, number> = new Map();
  app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.on('finish', () => {
      try {
        // Route pattern when the request matched (no ids in labels); fall back
        // to first path segments; unbounded junk falls into a single bucket.
        let route: string = (req.route?.path as string) || '';
        if (!route) {
          const seg = (req.path || '/').split('/').filter(Boolean).slice(0, 3);
          route = '/' + seg.join('/');
        }
        if (METRIC_REQUESTS.size < 300) route = route.slice(0, 64);
        else route = '**';
        const key = `${req.method}|${route}|${res.statusCode}`;
        METRIC_REQUESTS.set(key, (METRIC_REQUESTS.get(key) || 0) + 1);
      } catch { /* metrics are best-effort */ }
    });
    next();
  }) as any);
  app.get('/metrics', async (_req, res) => {
    const lines: string[] = [
      '# HELP synapseone_lds_up LDS service up.',
      '# TYPE synapseone_lds_up gauge',
      'synapseone_lds_up 1',
      '# HELP synapseone_lds_process_uptime_seconds Process uptime in seconds.',
      '# TYPE synapseone_lds_process_uptime_seconds gauge',
      `synapseone_lds_process_uptime_seconds ${Math.floor(process.uptime())}`,
      '# HELP synapseone_lds_http_requests_total HTTP requests by key = method|route|status.',
      '# TYPE synapseone_lds_http_requests_total counter',
      ...[...METRIC_REQUESTS.entries()].map(([k, v]) => `synapseone_lds_http_requests_total{key="${k}"} ${v}`),
    ];
    try {
      const all = await listDatasourceRecs();
      let records = 0;
      for (const d of all) {
        try { records += (await datasourceStatsRec(d.id)).records || 0; } catch { /* best-effort */ }
      }
      lines.push(
        '# HELP synapseone_lds_datasources_total Datasource count.',
        '# TYPE synapseone_lds_datasources_total gauge',
        `synapseone_lds_datasources_total ${all.length}`,
        '# HELP synapseone_lds_records_total Stored records across all datasources.',
        '# TYPE synapseone_lds_records_total gauge',
        `synapseone_lds_records_total ${records}`,
      );
    } catch { /* scrape never fails on db blips */ }
    res.type('text/plain').send(`${lines.join('\n')}\n`);
  });

  // Service-to-service gate: when the internal secret is set, every /v1/* and
  // /ngsi-ld/v1/* call must carry it (the gateway stamps it after verifying the caller).
  const INTERNAL_SECRET = process.env.SYNAPSEONE_INTERNAL_SECRET || '';
  if (!INTERNAL_SECRET) {
    console.warn('[lds][security] SYNAPSEONE_INTERNAL_SECRET not set — service-to-service auth disabled (dev default).');
  }
  const internalGate: express.RequestHandler = (req, res, next) => {
    if (!INTERNAL_SECRET) {
      if (IS_PROD) return res.status(500).json({ error: 'misconfigured', message: 'internal secret required in production' });
      return next();
    }
    const raw = (req.headers['x-synapseone-internal'] ?? req.headers['x-synapsedx-internal']) as string | string[] | undefined;
    const got = Array.isArray(raw) ? (raw[0] || '') : (raw || '');
    const a = Buffer.from(got);
    const b = Buffer.from(INTERNAL_SECRET);
    const ok = got.length > 0 && a.length === b.length && timingSafeEqual(a, b);
    if (!ok) return res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid internal credential' });
    next();
  };
  app.use('/v1/' as any, internalGate as any);
  app.use('/ngsi-ld/v1/' as any, internalGate as any);

  // Async wrapper (Express 4 doesn't catch async throws).
  for (const m of ['get', 'post', 'put', 'delete', 'patch'] as const) {
    const orig = ((app as any)[m] as Function).bind(app);
    (app as any)[m] = (path: string, ...handlers: any[]) =>
      orig(
        path,
        ...handlers.map((h: any) =>
          typeof h === 'function' && h.length < 4
            ? (req: express.Request, res: express.Response, next: express.NextFunction) =>
                Promise.resolve(h(req, res, next)).catch(next)
            : h,
        ),
      );
  }

  app.get('/health', async (_req, res) => {
    let counts: any = {};
    try {
      const ds = await listDatasourceRecs();
      counts = { datasources: ds.length };
    } catch { /* health never fails on db */ }
    res.json({
      status: 'ok', service: 'lds', version: VERSION, db: useDb() ? 'postgres' : 'memory',
      licenses: LDS_LICENSES.length, reservedAttributes: LDS_RESERVED_ATTRIBUTES.length,
      ...counts, time: new Date().toISOString(),
    });
  });

  // ---- license catalog ----
  app.get('/v1/lds/licenses', (_req, res) => {
    res.json(LDS_LICENSES);
  });

  // ---- datasources ----
  app.get('/v1/lds/datasources', async (req, res) => {
    const c = resolveCaller(req);
    if (isAnonymous(c)) {
      return res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports (GET /v1/lds/licenses, GET /v1/lds/datasources/:id/entities)' });
    }
    const p = c.principal;
    const q = req.query as any;
    const all = await listDatasourceRecs();
    // Same visibility rule as every other route (single read, registry,
    // ingest, delete). Query params may only NARROW within what the principal
    // can see — never widen it (a tenant principal asking for another org
    // gets an empty list).
    let visible = all.filter((d) => canAccessDatasource(d, c));
    if (typeof q.orgId === 'string' && q.orgId) {
      const want = q.orgId.slice(0, 128);
      visible = visible.filter((d) => (d.org_id || '') === want);
    }
    if (typeof q.accountId === 'string' && q.accountId) {
      const want = q.accountId.slice(0, 128);
      visible = visible.filter((d) => (d.account_id || '') === want);
    }
    res.json(visible.map(toApiDatasource));
  });

  app.post('/v1/lds/datasources', async (req, res) => {
    const c = resolveCaller(req);
    if (isAnonymous(c)) {
      return res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports' });
    }
    const p = c.principal;
    const b = (req.body || {}) as any;
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 200) return res.status(400).json({ error: 'invalid_name', message: 'name must be 1..200 chars' });
    const entityType = typeof b.entityType === 'string' ? b.entityType.trim() : '';
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(entityType)) {
      return res.status(400).json({ error: 'invalid_entity_type', message: 'entityType must match [A-Za-z][A-Za-z0-9_-]{0,63}' });
    }
    const slug = b.slug !== undefined && b.slug !== null && String(b.slug) !== '' ? String(b.slug).trim() : slugify(name);
    if (!SLUG_RE.test(slug)) {
      return res.status(400).json({ error: 'invalid_slug', message: 'slug must match [a-z0-9][a-z0-9-]{0,63}' });
    }
    const lic = cleanLicense(b.license, b.licenseUrl);
    if (!lic.ok) return res.status(400).json({ error: 'invalid_license', message: lic.message });
    const ctx = cleanContexts(b.contexts);
    if (!ctx.ok) return res.status(400).json({ error: 'invalid_contexts', message: ctx.message });
    const dv = b.defaultVisibility === undefined ? 'internal' : String(b.defaultVisibility);
    if (!['public', 'internal'].includes(dv)) {
      return res.status(400).json({ error: 'invalid_visibility', message: 'defaultVisibility must be public|internal' });
    }
    if (b.description !== undefined && String(b.description).length > 500) {
      return res.status(400).json({ error: 'invalid_description', message: 'description ≤500 chars' });
    }
    // Tenancy: the principal decides where a datasource lives — a caller can
    // never create a row in an org/account they do not control.
    const bodyOrg = b.orgId !== undefined && b.orgId !== null && String(b.orgId) !== '' ? cleanId(b.orgId) : null;
    const bodyAcc = b.accountId !== undefined && b.accountId !== null && String(b.accountId) !== '' ? cleanId(b.accountId) : null;
    if ((b.orgId !== undefined && String(b.orgId) !== '' && bodyOrg === null) || (b.accountId !== undefined && String(b.accountId) !== '' && bodyAcc === null)) {
      return res.status(400).json({ error: 'invalid_tenant', message: 'orgId/accountId must be 1..128 chars' });
    }
    let reqOrg: string | null;
    let reqAcc: string | null;
    if (p?.org) {
      if (bodyOrg && bodyOrg !== p.org) {
        return res.status(403).json({ error: 'cross_tenant', message: 'cannot create a datasource outside your own org' });
      }
      reqOrg = p.org;
      reqAcc = bodyAcc ?? p.account ?? null;
    } else if (p) {
      // Account-scoped principals (API keys / service accounts) may only
      // create inside their own account — never into an org.
      if (bodyOrg) {
        return res.status(403).json({ error: 'cross_tenant', message: 'account-scoped principals cannot create org-bound datasources' });
      }
      reqOrg = null;
      reqAcc = p.account ?? null;
      if (bodyAcc && bodyAcc !== reqAcc) {
        return res.status(403).json({ error: 'cross_tenant', message: 'cannot create a datasource outside your own account' });
      }
    } else {
      // Platform context (internal service calls without a principal).
      reqOrg = bodyOrg;
      reqAcc = bodyAcc;
    }
    let ds: StoredDatasource;
    try {
      ds = await createDatasourceRec({
        slug, name, entity_type: entityType, license: lic.license, license_url: lic.licenseUrl,
        contexts: ctx.value, default_visibility: dv as 'public' | 'internal',
        description: b.description !== undefined ? String(b.description) : null,
        org_id: reqOrg, account_id: reqAcc, created_by: p?.sub ?? null,
      });
    } catch (e: any) {
      if (e?.code === 'conflict') return res.status(409).json({ error: 'slug_conflict', message: String(e.message) });
      throw e;
    }
    res.status(201).json(toApiDatasource(ds));
  });

  app.get('/v1/lds/datasources/:id', async (req, res) => {
    const id = cleanId(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_id' });
    const c = resolveCaller(req);
    if (isAnonymous(c)) return res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports' });
    const ds = await getDatasourceRec(id);
    if (!ds || !canAccessDatasource(ds, c)) {
      return res.status(404).json({ error: 'not_found', message: 'datasource not found' });
    }
    const [attributes, stats] = await Promise.all([getAttributesRec(id), datasourceStatsRec(id)]);
    res.json({ ...toApiDatasource(ds), attributes, stats });
  });

  app.patch('/v1/lds/datasources/:id', async (req, res) => {
    const id = cleanId(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_id' });
    const c = resolveCaller(req);
    if (isAnonymous(c)) return res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports' });
    const cur = await getDatasourceRec(id);
    if (!cur || !canAccessDatasource(cur, c)) {
      return res.status(404).json({ error: 'not_found', message: 'datasource not found' });
    }
    const b = (req.body || {}) as any;
    const patch: any = {};
    if (b.name !== undefined) {
      const name = String(b.name).trim();
      if (!name || name.length > 200) return res.status(400).json({ error: 'invalid_name', message: 'name must be 1..200 chars' });
      patch.name = name;
    }
    if (b.slug !== undefined) {
      const slug = String(b.slug).trim();
      if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'invalid_slug', message: 'slug must match [a-z0-9][a-z0-9-]{0,63}' });
      patch.slug = slug;
    }
    if (b.license !== undefined) {
      const lic = cleanLicense(b.license, b.licenseUrl);
      if (!lic.ok) return res.status(400).json({ error: 'invalid_license', message: lic.message });
      patch.license = lic.license;
      patch.license_url = lic.licenseUrl;
    } else if (b.licenseUrl !== undefined) {
      const url = String(b.licenseUrl).trim();
      if (!CONTEXT_URL_RE.test(url)) return res.status(400).json({ error: 'invalid_license', message: 'licenseUrl must be an http(s) URL' });
      patch.license_url = url;
    }
    if (b.contexts !== undefined) {
      const ctx = cleanContexts(b.contexts);
      if (!ctx.ok) return res.status(400).json({ error: 'invalid_contexts', message: ctx.message });
      patch.contexts = ctx.value;
    }
    if (b.defaultVisibility !== undefined) {
      const dv = String(b.defaultVisibility);
      if (!['public', 'internal'].includes(dv)) {
        return res.status(400).json({ error: 'invalid_visibility', message: 'defaultVisibility must be public|internal' });
      }
      patch.default_visibility = dv;
    }
    if (b.entityType !== undefined) {
      const et = String(b.entityType).trim();
      if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(et)) {
        return res.status(400).json({ error: 'invalid_entity_type', message: 'entityType must match [A-Za-z][A-Za-z0-9_-]{0,63}' });
      }
      patch.entity_type = et;
    }
    if (b.description !== undefined) {
      const d = b.description === null ? null : String(b.description);
      if (d !== null && d.length > 500) return res.status(400).json({ error: 'invalid_description', message: 'description ≤500 chars' });
      patch.description = d;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'invalid_body', message: 'no updatable fields provided' });
    let updated: StoredDatasource | null;
    try {
      updated = await updateDatasourceRec(id, patch);
    } catch (e: any) {
      if (e?.code === 'conflict') return res.status(409).json({ error: 'slug_conflict', message: String(e.message) });
      if (String(e?.code) === '23505' || /duplicate|unique/i.test(String(e?.message))) {
        return res.status(409).json({ error: 'slug_conflict', message: 'datasource slug already exists in this scope' });
      }
      throw e;
    }
    res.json(toApiDatasource(updated!));
  });

  app.delete('/v1/lds/datasources/:id', async (req, res) => {
    const id = cleanId(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_id' });
    const c = resolveCaller(req);
    if (isAnonymous(c)) return res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports' });
    const cur = await getDatasourceRec(id);
    if (!cur || !canAccessDatasource(cur, c)) {
      return res.status(404).json({ error: 'not_found', message: 'datasource not found' });
    }
    await deleteDatasourceRec(id);
    res.json({ ok: true, id });
  });

  // ---- attribute registry (schema) ----
  async function loadDatasource(req: express.Request, res: express.Response): Promise<StoredDatasource | null> {
    const id = cleanId(req.params.id);
    if (!id) {
      res.status(400).json({ error: 'invalid_id' });
      return null;
    }
    const c = resolveCaller(req);
    if (isAnonymous(c)) {
      res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports (GET /v1/lds/licenses, GET /v1/lds/datasources/:id/entities)' });
      return null;
    }
    const ds = await getDatasourceRec(id);
    if (!ds || !canAccessDatasource(ds, c)) {
      res.status(404).json({ error: 'not_found', message: 'datasource not found' });
      return null;
    }
    return ds;
  }

  app.get('/v1/lds/datasources/:id/attributes', async (req, res) => {
    const ds = await loadDatasource(req, res);
    if (!ds) return;
    res.json(await getAttributesRec(ds.id));
  });

  app.put('/v1/lds/datasources/:id/attributes', async (req, res) => {
    const ds = await loadDatasource(req, res);
    if (!ds) return;
    // Entries that omit visibility inherit the datasource's defaultVisibility
    // (which itself defaults to the safe 'internal').
    const bodyAttrs = (req.body || {}).attributes;
    const withDefaults = Array.isArray(bodyAttrs)
      ? bodyAttrs.map((a: any) =>
          a && typeof a === 'object' && !Array.isArray(a) && a.visibility === undefined
            ? { ...a, visibility: ds.default_visibility === 'public' ? 'public' : 'internal' }
            : a,
        )
      : bodyAttrs;
    const v = validateAttributeRegistry(withDefaults);
    if (!v.ok) {
      return res.status(400).json({ error: v.error, message: v.message, ...(v.reserved ? { reserved: v.reserved } : {}) });
    }
    const saved = await replaceAttributesRec(ds.id, v.value);
    res.json(saved);
  });

  // ---- record ingest ----
  app.post('/v1/lds/datasources/:id/records', async (req, res) => {
    const ds = await loadDatasource(req, res);
    if (!ds) return;
    const b = (req.body || {}) as any;
    let records: any[];
    if (Array.isArray(b.records)) records = b.records;
    else if (b.record && typeof b.record === 'object' && !Array.isArray(b.record) && Object.keys(b).length === 1) records = [b.record];
    else records = [b];
    if (!records.length || records.length > 1000) {
      return res.status(400).json({ error: 'invalid_records', message: '1..1000 records per call' });
    }
    const p = resolveCaller(req).principal;
    const registry = await getAttributesRec(ds.id);
    const entities: any[] = [];
    const quarantined: Array<{ field: string; reason: string; record?: string }> = [];
    let created = 0;
    let updated = 0;
    for (let i = 0; i < records.length; i++) {
      const raw = records[i];
      try {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('record must be a JSON object');
        if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > 256 * 1024) throw new Error('record exceeds 256KB');
        let prev = null;
        try {
          const ident = resolveIdentity({ id: ds.id, entity_type: ds.entity_type }, raw);
          prev = await getRecordRec(ds.id, ident.entityId);
        } catch { /* identity errors surface below with full context */ }
        const r = ingestRecord({ id: ds.id, entity_type: ds.entity_type }, registry, raw, p, prev);
        const up = await upsertRecordRec(r.record);
        if (up.created) created++;
        else updated++;
        for (const q of r.quarantined) quarantined.push({ ...q, record: r.record.sourceRecordId ? String(r.record.sourceRecordId).slice(0, 64) : undefined });
        // `_core` (incl. internalId) never leaves the service — the ingest
        // summary reports only the public identity + version.
        entities.push({ entityId: up.record.entityId, sourceRecordId: up.record.sourceRecordId, version: up.record.version });
      } catch (e: any) {
        quarantined.push({ field: `records[${i}]`, reason: String(e?.message || e).slice(0, 200) });
      }
    }
    res.status(created + updated ? 201 : 400).json({
      ingested: created + updated, created, updated,
      quarantined, entities,
    });
  });

  const EXPOSE_HEADERS = 'Link, NGSILD-Results-Count, NGSILD-Tenant, Location, X-LDS-License, X-LDS-Total, X-LDS-Datasource, X-LDS-Context';

  function parseAcceptQ(acceptHeader: string, mime: string): number | null {
    const parts = acceptHeader.split(',').map((s) => s.trim()).filter(Boolean);
    let best: number | null = null;
    for (const part of parts) {
      const [rawType, ...params] = part.split(';').map((s) => s.trim().toLowerCase());
      if (rawType !== mime) continue;
      let q = 1.0;
      for (const p of params) {
        if (p.startsWith('q=')) {
          const parsed = Number(p.slice(2));
          if (Number.isFinite(parsed)) q = parsed;
        }
      }
      if (best === null || q > best) best = q;
    }
    return best;
  }

  function negotiateNgsiLd(req: express.Request, isStandardRoute: boolean): { contentType: string; includeContext: boolean } {
    const accept = String(req.headers.accept || '').trim();
    const qLd = parseAcceptQ(accept, 'application/ld+json');
    const qJson = parseAcceptQ(accept, 'application/json');
    if (isStandardRoute) {
      if (qJson !== null && qJson > 0 && (qLd === null || qJson > qLd)) {
        return { contentType: 'application/json; charset=utf-8', includeContext: false };
      }
      return { contentType: 'application/ld+json; charset=utf-8', includeContext: true };
    }
    if (qLd !== null && qLd > 0 && (qJson === null || qLd >= qJson)) {
      return { contentType: 'application/ld+json; charset=utf-8', includeContext: true };
    }
    return { contentType: 'application/json; charset=utf-8', includeContext: true };
  }

  function buildLinkHeader(licenseUrl: string | null | undefined, contextUrl = NGSI_LD_CORE_CONTEXT): string {
    const links: string[] = [];
    if (licenseUrl) links.push(`<${licenseUrl}>; rel="license"`);
    links.push(`<${contextUrl}>; rel="http://www.w3.org/ns/json-ld#context"; type="application/ld+json"`);
    return links.join(', ');
  }

  const NGSI_PROBLEM_TYPES: Record<number, { type: string; title: string }> = {
    400: { type: 'https://uri.etsi.org/ngsi-ld/errors/BadRequestData', title: 'Bad Request Data' },
    401: { type: 'https://uri.etsi.org/ngsi-ld/errors/OperationNotSupported', title: 'Unauthorized' },
    404: { type: 'https://uri.etsi.org/ngsi-ld/errors/ResourceNotFound', title: 'Resource Not Found' },
    409: { type: 'https://uri.etsi.org/ngsi-ld/errors/AlreadyExists', title: 'Already Exists' },
    415: { type: 'https://uri.etsi.org/ngsi-ld/errors/UnsupportedMediaType', title: 'Unsupported Media Type' },
  };

  function sendProblem(res: express.Response, status: number, detail: string, errorCode?: string) {
    const meta = NGSI_PROBLEM_TYPES[status] || {
      type: 'https://uri.etsi.org/ngsi-ld/errors/InternalError',
      title: 'Internal Error',
    };
    return res
      .status(status)
      .type('application/problem+json; charset=utf-8')
      .json({
        type: meta.type,
        title: meta.title,
        detail,
        status,
        ...(errorCode ? { error: errorCode } : {}),
      });
  }

  // ---- NGSI-LD export (structural-allowlist projection) ----
  // Export visibility matrix (spec: public = "anyone reaching the API"):
  //  - anon (gateway public route): public projection only; ?visibility=restricted
  //    or any write → 401 auth_required; unknown dataset → uniform 404;
  //  - principal: existence-hidden — foreign tenant rows 404 (dataset catalog is
  //    tenant-private; public sharing goes through the anonymous route);
  //  - platform: full read (internal ops).
  async function exportEntities(req: express.Request, res: express.Response, single?: string) {
    const c = resolveCaller(req);
    if (c.kind === 'anon' && req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(401).json({ error: 'auth_required', message: 'anonymous callers may only read public exports' });
    }
    const id = cleanId(req.params.id);
    if (!id) return res.status(400).json({ error: 'invalid_id' });
    const ds = await getDatasourceRec(id);
    if (!ds) return res.status(404).json({ error: 'not_found', message: 'datasource not found' });
    if (c.kind === 'principal' && !canAccessDatasource(ds, c)) {
      return res.status(404).json({ error: 'not_found', message: 'datasource not found' });
    }
    const q = req.query as any;
    const visibility = q.visibility === undefined ? 'public' : String(q.visibility);
    if (!['public', 'restricted'].includes(visibility)) {
      return res.status(400).json({ error: 'invalid_visibility', message: 'visibility must be public|restricted' });
    }
    if (visibility === 'restricted') {
      const p = c.principal;
      const tenanted =
        c.kind === 'platform' ||
        (!!p?.org && !!ds.org_id && p.org === ds.org_id) ||
        (!!p?.account && !!ds.account_id && p.account === ds.account_id);
      if (!tenanted) {
        return res
          .status(c.kind === 'anon' ? 401 : 404)
          .json(c.kind === 'anon' ? { error: 'auth_required', message: 'restricted visibility requires an authenticated caller inside the datasource tenant' } : { error: 'not_found', message: 'datasource not found' });
      }
    }
    const registry = await getAttributesRec(ds.id);
    // License metadata rides in HTTP headers (Link rel="license" + X-LDS-License);
    // @context holds strictly JSON-LD contexts so strict JSON-LD processors expand cleanly.
    const contextUrls = [...(ds.contexts || [])];
    const negotiated = negotiateNgsiLd(req, false);
    res.setHeader('Link', buildLinkHeader(ds.license_url));
    res.setHeader('X-LDS-License', ds.license);
    res.setHeader('X-LDS-Datasource', ds.slug);
    res.setHeader('X-LDS-Context', NGSI_LD_CORE_CONTEXT);
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    // Restricted payloads are principal-dependent: never shared-cache them.
    res.setHeader('Cache-Control', visibility === 'restricted' ? 'private, no-store' : 'public, max-age=60');
    res.setHeader('Content-Type', negotiated.contentType);
    if (single) {
      const entityId = cleanId(String(req.params.entityId || ''), 512);
      if (!entityId) return res.status(400).json({ error: 'invalid_entity_id' });
      const rec = await getRecordRec(ds.id, entityId);
      if (!rec) return res.status(404).json({ error: 'not_found', message: 'entity not found' });
      return res.send(JSON.stringify(projectEntity(rec, { registry, contextUrls, mode: visibility === 'restricted' ? 'restricted' : 'public' })));
    }
    // Contract: ?limit 1..500, ?offset >= 0 — invalid values are a 400, not a
    // silent clamp (clients must know their pagination intent was ignored).
    const rawLimit = q.limit;
    if (rawLimit !== undefined && !/^\d{1,4}$/.test(String(rawLimit))) {
      return res.status(400).json({ error: 'invalid_limit', message: 'limit must be an integer 1..500' });
    }
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (limit < 1 || limit > 500) {
      return res.status(400).json({ error: 'invalid_limit', message: 'limit must be an integer 1..500' });
    }
    const rawOffset = q.offset;
    if (rawOffset !== undefined && !/^\d{1,9}$/.test(String(rawOffset))) {
      return res.status(400).json({ error: 'invalid_offset', message: 'offset must be an integer >= 0' });
    }
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    const { items, total } = await listRecordRecs(ds.id, { limit, offset });
    const entities = items.map((rec) => projectEntity(rec, { registry, contextUrls, mode: visibility === 'restricted' ? 'restricted' : 'public' }));
    res.setHeader('X-LDS-Total', String(total));
    res.setHeader('NGSILD-Results-Count', String(total));
    res.send(JSON.stringify(entities));
  }

  app.get('/v1/lds/datasources/:id/entities', async (req, res) => exportEntities(req, res));
  app.get('/v1/lds/datasources/:id/entities/:entityId', async (req, res) => exportEntities(req, res, String(req.params.entityId)));

  app.get('/v1/lds/datasources/:id/stats', async (req, res) => {
    const ds = await loadDatasource(req, res);
    if (!ds) return;
    res.json({ id: ds.id, slug: ds.slug, ...(await datasourceStatsRec(ds.id)) });
  });

  // ---- ETSI NGSI-LD v1 API façade (/ngsi-ld/v1/*) ----
  function extractTenantHeaderOrQuery(req: express.Request): { value: string | null; error?: string } {
    const hdr = req.headers['ngsild-tenant'];
    const rawHdr = (Array.isArray(hdr) ? hdr[0] : hdr || '').trim();
    const rawQ = typeof (req.query as any)?.datasource === 'string' ? String((req.query as any).datasource).trim() : '';
    const chosen = rawHdr || rawQ;
    if (!chosen) return { value: null };
    const cleaned = cleanId(chosen, 128);
    if (!cleaned) return { value: null, error: 'NGSILD-Tenant must be 1..128 chars' };
    return { value: cleaned };
  }

  async function resolveDatasourcesForRead(
    c: Caller,
    tenant: string | null,
  ): Promise<{ datasources: StoredDatasource[] } | { status: number; detail: string; code: string }> {
    const all = await listDatasourceRecs();
    const accessible =
      c.kind === 'platform' || c.kind === 'anon'
        ? all
        : all.filter((d) => canAccessDatasource(d, c));
    if (!tenant) {
      return { datasources: accessible };
    }
    const byId = accessible.find((d) => d.id === tenant);
    if (byId) return { datasources: [byId] };
    const bySlug = accessible.filter((d) => d.slug === tenant);
    if (bySlug.length === 1) return { datasources: [bySlug[0]] };
    if (bySlug.length > 1) {
      return { status: 400, detail: `ambiguous NGSILD-Tenant slug '${tenant}'; specify datasource UUID`, code: 'ambiguous_tenant' };
    }
    return { status: 404, detail: `datasource '${tenant}' not found`, code: 'not_found' };
  }

  async function resolveDatasourceForWrite(
    c: Caller,
    tenant: string | null,
    entityType?: string,
  ): Promise<{ datasource: StoredDatasource } | { status: number; detail: string; code: string }> {
    if (c.kind === 'anon') {
      return { status: 401, detail: 'anonymous callers may only read public exports', code: 'auth_required' };
    }
    const all = await listDatasourceRecs();
    const accessible = c.kind === 'platform' ? all : all.filter((d) => canAccessDatasource(d, c));
    if (tenant) {
      const byId = accessible.find((d) => d.id === tenant);
      if (byId) return { datasource: byId };
      const bySlug = accessible.filter((d) => d.slug === tenant);
      if (bySlug.length === 1) return { datasource: bySlug[0] };
      if (bySlug.length > 1) {
        return { status: 400, detail: `ambiguous NGSILD-Tenant slug '${tenant}'; specify datasource UUID`, code: 'ambiguous_tenant' };
      }
      return { status: 404, detail: `datasource '${tenant}' not found`, code: 'not_found' };
    }
    if (!entityType) {
      return { status: 400, detail: 'NGSILD-Tenant header or entity type is required to select a datasource', code: 'missing_tenant' };
    }
    const matches = accessible.filter((d) => d.entity_type === entityType);
    if (matches.length === 1) return { datasource: matches[0] };
    if (matches.length === 0) {
      return { status: 400, detail: `no accessible datasource found for entity type '${entityType}'; specify NGSILD-Tenant`, code: 'missing_tenant' };
    }
    return { status: 400, detail: `multiple datasources match entity type '${entityType}'; specify NGSILD-Tenant`, code: 'ambiguous_tenant' };
  }

  async function resolveEntityForWrite(
    c: Caller,
    tenant: string | null,
    entityId: string,
  ): Promise<{ datasource: StoredDatasource; record: StoredRecord } | { status: number; detail: string; code: string }> {
    if (c.kind === 'anon') {
      return { status: 401, detail: 'anonymous callers may only read public exports', code: 'auth_required' };
    }
    const dsRes = await resolveDatasourcesForRead(c, tenant);
    if ('status' in dsRes) return dsRes;
    const found: Array<{ datasource: StoredDatasource; record: StoredRecord }> = [];
    for (const ds of dsRes.datasources) {
      const rec = await getRecordRec(ds.id, entityId);
      if (rec) found.push({ datasource: ds, record: rec });
    }
    if (found.length === 0) {
      return { status: 404, detail: `entity '${entityId}' not found`, code: 'not_found' };
    }
    if (found.length > 1) {
      return { status: 400, detail: `entity '${entityId}' exists in multiple datasources; specify NGSILD-Tenant`, code: 'ambiguous_entity' };
    }
    return found[0];
  }

  function parseCsvParam(v: unknown): string[] {
    if (Array.isArray(v)) return v.flatMap((x) => parseCsvParam(x));
    if (typeof v !== 'string') return [];
    return v.split(',').map((s) => s.trim()).filter(Boolean);
  }

  function resolveVisibilityForDatasources(c: Caller, rawVis: unknown, datasources: StoredDatasource[]): { ok: true; mode: 'public' | 'restricted' } | { ok: false; status: number; detail: string; code: string } {
    const visibility = rawVis === undefined || rawVis === null || rawVis === '' ? 'public' : String(rawVis);
    if (!['public', 'restricted'].includes(visibility)) {
      return { ok: false, status: 400, detail: 'visibility must be public|restricted', code: 'invalid_visibility' };
    }
    if (visibility === 'restricted') {
      if (c.kind === 'anon') {
        return { ok: false, status: 401, detail: 'restricted visibility requires an authenticated caller inside the datasource tenant', code: 'auth_required' };
      }
      if (c.kind === 'principal') {
        const p = c.principal;
        const ok = datasources.every((ds) => (!!p?.org && !!ds.org_id && p.org === ds.org_id) || (!!p?.account && !!ds.account_id && p.account === ds.account_id));
        if (!ok) {
          return { ok: false, status: 404, detail: 'datasource not found', code: 'not_found' };
        }
      }
    }
    return { ok: true, mode: visibility === 'restricted' ? 'restricted' : 'public' };
  }

  function parseEntityQueryArgs(req: express.Request, body: any = null): { ok: true; args: any } | { ok: false; status: number; detail: string; code: string } {
    const q = (req.query || {}) as any;
    const src = body && typeof body === 'object' ? { ...q, ...body } : q;
    const rawLimit = src.limit;
    if (rawLimit !== undefined && !/^\d{1,4}$/.test(String(rawLimit))) {
      return { ok: false, status: 400, detail: 'limit must be an integer 1..500', code: 'invalid_limit' };
    }
    const limit = rawLimit === undefined ? 100 : Number(rawLimit);
    if (limit < 1 || limit > 500) {
      return { ok: false, status: 400, detail: 'limit must be an integer 1..500', code: 'invalid_limit' };
    }
    const rawOffset = src.offset;
    if (rawOffset !== undefined && !/^\d{1,9}$/.test(String(rawOffset))) {
      return { ok: false, status: 400, detail: 'offset must be an integer >= 0', code: 'invalid_offset' };
    }
    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
    const types = Array.isArray(src.entities)
      ? src.entities.map((e: any) => String(e?.type || '')).filter(Boolean)
      : parseCsvParam(src.type);
    const ids = Array.isArray(src.entities)
      ? src.entities.map((e: any) => String(e?.id || '')).filter(Boolean)
      : parseCsvParam(src.id);
    const idPatterns = Array.isArray(src.entities)
      ? src.entities.map((e: any) => String(e?.idPattern || '')).filter(Boolean)
      : src.idPattern ? [String(src.idPattern)] : [];
    const compiledIdPatterns: RegExp[] = [];
    for (const pat of idPatterns) {
      if (pat.length > 256) return { ok: false, status: 400, detail: 'idPattern exceeds 256 chars', code: 'invalid_id_pattern' };
      try {
        compiledIdPatterns.push(new RegExp(pat));
      } catch {
        return { ok: false, status: 400, detail: `invalid idPattern '${pat}'`, code: 'invalid_id_pattern' };
      }
    }
    const attrs = parseCsvParam(src.attrs);
    const options = parseCsvParam(src.options);
    const format = typeof src.format === 'string' ? src.format : '';
    const keyValues = options.includes('keyValues') || format === 'keyValues' || format === 'simplified';
    const sysAttrs = options.includes('sysAttrs');
    const qStr = typeof src.q === 'string' ? src.q.trim() : '';
    let qPred: ((e: Record<string, any>) => boolean) | null = null;
    if (qStr) {
      try {
        qPred = compileNgsiQuery(qStr);
      } catch (e: any) {
        return { ok: false, status: 400, detail: String(e?.message || e), code: 'invalid_query' };
      }
    }
    const geoSrc = src.geoQ && typeof src.geoQ === 'object' ? src.geoQ : src;
    const georel = typeof geoSrc.georel === 'string' ? geoSrc.georel.trim() : '';
    const geometry = typeof geoSrc.geometry === 'string' ? geoSrc.geometry.trim() : '';
    const coordinates = geoSrc.coordinates !== undefined
      ? (typeof geoSrc.coordinates === 'string' ? geoSrc.coordinates : JSON.stringify(geoSrc.coordinates))
      : '';
    const geoproperty = typeof geoSrc.geoproperty === 'string' ? geoSrc.geoproperty.trim() : undefined;
    let geoPred: ((e: Record<string, any>) => boolean) | null = null;
    if (georel || geometry || coordinates) {
      if (!georel || !geometry || !coordinates) {
        return { ok: false, status: 400, detail: 'georel, geometry and coordinates must all be provided together', code: 'invalid_geo_query' };
      }
      try {
        geoPred = compileGeoQuery({ georel, geometry, coordinates, geoproperty });
      } catch (e: any) {
        return { ok: false, status: 400, detail: String(e?.message || e), code: 'invalid_geo_query' };
      }
    }
    return {
      ok: true,
      args: {
        limit, offset, types, ids, compiledIdPatterns, attrs, keyValues, sysAttrs,
        qPred, geoPred, rawVisibility: src.visibility,
      },
    };
  }

  async function handleNgsiQueryEntities(req: express.Request, res: express.Response, bodyOverride: any = null) {
    const c = resolveCaller(req);
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const parsed = parseEntityQueryArgs(req, bodyOverride);
    if (!parsed.ok) return sendProblem(res, parsed.status, parsed.detail, parsed.code);
    const dsRes = await resolveDatasourcesForRead(c, tenantInfo.value);
    if ('status' in dsRes) return sendProblem(res, dsRes.status, dsRes.detail, dsRes.code);
    const vis = resolveVisibilityForDatasources(c, parsed.args.rawVisibility, dsRes.datasources);
    if (!vis.ok) return sendProblem(res, vis.status, vis.detail, vis.code);

    const negotiated = negotiateNgsiLd(req, true);
    const matches: Array<{ ds: StoredDatasource; registry: RegistryAttribute[]; record: StoredRecord }> = [];
    const regCache = new Map<string, RegistryAttribute[]>();
    for (const ds of dsRes.datasources) {
      const registry = await getAttributesRec(ds.id);
      regCache.set(ds.id, registry);
      const recs = await listAllRecordsRec(ds.id);
      for (const rec of recs) {
        const entityType = String(rec.entity?.type || '');
        if (parsed.args.types.length && !parsed.args.types.includes(entityType)) continue;
        if (parsed.args.ids.length && !parsed.args.ids.includes(rec.entityId)) continue;
        if (parsed.args.compiledIdPatterns.length && !parsed.args.compiledIdPatterns.some((re: RegExp) => re.test(rec.entityId))) continue;
        if (parsed.args.qPred || parsed.args.geoPred) {
          // Security: evaluate filters ONLY on the visibility-allowed projection.
          const evalView = projectEntity(rec, {
            registry,
            mode: vis.mode,
            includeContext: false,
            sysAttrs: parsed.args.sysAttrs,
          });
          if (parsed.args.qPred && !parsed.args.qPred(evalView)) continue;
          if (parsed.args.geoPred && !parsed.args.geoPred(evalView)) continue;
        }
        matches.push({ ds, registry, record: rec });
      }
    }
    matches.sort((a, b) => a.record.entityId.localeCompare(b.record.entityId) || a.ds.id.localeCompare(b.ds.id));
    const total = matches.length;
    const page = matches.slice(parsed.args.offset, parsed.args.offset + parsed.args.limit);
    const payload = page.map(({ ds, registry, record }) => projectEntity(record, {
      registry,
      contextUrls: ds.contexts || [],
      mode: vis.mode,
      includeContext: negotiated.includeContext,
      attrs: parsed.args.attrs,
      keyValues: parsed.args.keyValues,
      sysAttrs: parsed.args.sysAttrs,
    }));
    const singleDs = dsRes.datasources.length === 1 ? dsRes.datasources[0] : null;
    res.setHeader('Link', buildLinkHeader(singleDs?.license_url));
    res.setHeader('NGSILD-Results-Count', String(total));
    if (singleDs) {
      res.setHeader('X-LDS-License', singleDs.license);
      res.setHeader('X-LDS-Datasource', singleDs.slug);
    }
    res.setHeader('X-LDS-Context', NGSI_LD_CORE_CONTEXT);
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    res.setHeader('Cache-Control', vis.mode === 'restricted' ? 'private, no-store' : 'public, max-age=60');
    res.setHeader('Content-Type', negotiated.contentType);
    return res.send(JSON.stringify(payload));
  }

  app.get('/ngsi-ld/v1/entities', async (req, res) => handleNgsiQueryEntities(req, res));
  app.post('/ngsi-ld/v1/entityOperations/query', async (req, res) => {
    const body = req.body;
    if (body !== undefined && (typeof body !== 'object' || Array.isArray(body))) {
      return sendProblem(res, 400, 'query payload must be a JSON object', 'invalid_body');
    }
    return handleNgsiQueryEntities(req, res, body || {});
  });

  app.get('/ngsi-ld/v1/entities/:entityId', async (req, res) => {
    const c = resolveCaller(req);
    const entityId = cleanId(String(req.params.entityId || ''), 512);
    if (!entityId) return sendProblem(res, 400, 'invalid entityId', 'invalid_entity_id');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const dsRes = await resolveDatasourcesForRead(c, tenantInfo.value);
    if ('status' in dsRes) return sendProblem(res, dsRes.status, dsRes.detail, dsRes.code);
    const found: Array<{ ds: StoredDatasource; record: StoredRecord }> = [];
    for (const ds of dsRes.datasources) {
      const rec = await getRecordRec(ds.id, entityId);
      if (rec) found.push({ ds, record: rec });
    }
    if (found.length === 0) return sendProblem(res, 404, `entity '${entityId}' not found`, 'not_found');
    if (found.length > 1) return sendProblem(res, 400, `entity '${entityId}' exists in multiple datasources; specify NGSILD-Tenant`, 'ambiguous_entity');
    const { ds, record } = found[0];
    const vis = resolveVisibilityForDatasources(c, (req.query as any)?.visibility, [ds]);
    if (!vis.ok) return sendProblem(res, vis.status, vis.detail, vis.code);
    const registry = await getAttributesRec(ds.id);
    const q = (req.query || {}) as any;
    const options = parseCsvParam(q.options);
    const format = typeof q.format === 'string' ? q.format : '';
    const keyValues = options.includes('keyValues') || format === 'keyValues' || format === 'simplified';
    const sysAttrs = options.includes('sysAttrs');
    const attrs = parseCsvParam(q.attrs);
    const negotiated = negotiateNgsiLd(req, true);
    res.setHeader('Link', buildLinkHeader(ds.license_url));
    res.setHeader('X-LDS-License', ds.license);
    res.setHeader('X-LDS-Datasource', ds.slug);
    res.setHeader('X-LDS-Context', NGSI_LD_CORE_CONTEXT);
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    res.setHeader('Cache-Control', vis.mode === 'restricted' ? 'private, no-store' : 'public, max-age=60');
    res.setHeader('Content-Type', negotiated.contentType);
    return res.send(JSON.stringify(projectEntity(record, {
      registry,
      contextUrls: ds.contexts || [],
      mode: vis.mode,
      includeContext: negotiated.includeContext,
      attrs,
      keyValues,
      sysAttrs,
    })));
  });

  app.post('/ngsi-ld/v1/entities', async (req, res) => {
    const c = resolveCaller(req);
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const raw = req.body;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return sendProblem(res, 400, 'entity must be a JSON object', 'invalid_body');
    }
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > 256 * 1024) {
      return sendProblem(res, 400, 'entity exceeds 256KB', 'payload_too_large');
    }
    const entityType = typeof (raw.type ?? raw['@type']) === 'string' ? String(raw.type ?? raw['@type']).trim() : '';
    if (!entityType) return sendProblem(res, 400, 'entity requires a non-empty type', 'invalid_entity_type');
    if (raw.id === undefined && raw['@id'] === undefined && raw.ngsiLdId === undefined) {
      return sendProblem(res, 400, 'entity requires an id', 'invalid_entity_id');
    }
    const dsRes = await resolveDatasourceForWrite(c, tenantInfo.value, entityType);
    if ('status' in dsRes) return sendProblem(res, dsRes.status, dsRes.detail, dsRes.code);
    const ds = dsRes.datasource;
    let ident: { entityId: string; sourceRecordId: string | null; entityType: string };
    try {
      ident = resolveIdentity({ id: ds.id, entity_type: ds.entity_type }, raw);
    } catch (e: any) {
      return sendProblem(res, 400, String(e?.message || e), 'invalid_entity_id');
    }
    const existing = await getRecordRec(ds.id, ident.entityId);
    if (existing) {
      return sendProblem(res, 409, `entity '${ident.entityId}' already exists`, 'already_exists');
    }
    const registry = await getAttributesRec(ds.id);
    const ingested = ingestRecord({ id: ds.id, entity_type: ds.entity_type }, registry, raw, c.principal);
    const { record: saved } = await upsertRecordRec(ingested.record);
    res.setHeader('Location', `/ngsi-ld/v1/entities/${encodeURIComponent(saved.entityId)}`);
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    return res.status(201).end();
  });

  async function handleEntityAttrsWrite(req: express.Request, res: express.Response, deleteNull: boolean) {
    const c = resolveCaller(req);
    const entityId = cleanId(String(req.params.entityId || ''), 512);
    if (!entityId) return sendProblem(res, 400, 'invalid entityId', 'invalid_entity_id');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const patch = req.body;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return sendProblem(res, 400, 'attributes payload must be a JSON object', 'invalid_body');
    }
    const target = await resolveEntityForWrite(c, tenantInfo.value, entityId);
    if ('status' in target) return sendProblem(res, target.status, target.detail, target.code);
    const registry = await getAttributesRec(target.datasource.id);
    const options = parseCsvParam((req.query as any)?.options);
    const noOverwrite = !deleteNull && options.includes('noOverwrite');
    const merged = mergeEntityAttributes(target.record, registry, patch, c.principal, { noOverwrite, deleteNull });
    await upsertRecordRec(merged.record);
    return res.status(204).end();
  }

  app.post('/ngsi-ld/v1/entities/:entityId/attrs', async (req, res) => handleEntityAttrsWrite(req, res, false));
  app.patch('/ngsi-ld/v1/entities/:entityId/attrs', async (req, res) => handleEntityAttrsWrite(req, res, true));

  app.delete('/ngsi-ld/v1/entities/:entityId', async (req, res) => {
    const c = resolveCaller(req);
    const entityId = cleanId(String(req.params.entityId || ''), 512);
    if (!entityId) return sendProblem(res, 400, 'invalid entityId', 'invalid_entity_id');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const target = await resolveEntityForWrite(c, tenantInfo.value, entityId);
    if ('status' in target) return sendProblem(res, target.status, target.detail, target.code);
    await deleteRecordRec(target.datasource.id, entityId);
    return res.status(204).end();
  });

  app.delete('/ngsi-ld/v1/entities/:entityId/attrs/:attrName', async (req, res) => {
    const c = resolveCaller(req);
    const entityId = cleanId(String(req.params.entityId || ''), 512);
    const attrName = cleanId(String(req.params.attrName || ''), 128);
    if (!entityId || !attrName) return sendProblem(res, 400, 'invalid entityId or attrName', 'invalid_id');
    if (isReservedAttributeName(attrName)) return sendProblem(res, 400, `cannot delete reserved attribute '${attrName}'`, 'reserved_attribute');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const target = await resolveEntityForWrite(c, tenantInfo.value, entityId);
    if ('status' in target) return sendProblem(res, target.status, target.detail, target.code);
    const attrs = { ...(target.record.attributes || {}) };
    if (!(attrName in attrs)) {
      return sendProblem(res, 404, `attribute '${attrName}' not found on entity '${entityId}'`, 'not_found');
    }
    delete attrs[attrName];
    const updated: StoredRecord = {
      ...target.record,
      version: (target.record.version || 0) + 1,
      core: {
        ...(target.record.core || {}),
        version: (target.record.version || 0) + 1,
        updatedAt: new Date().toISOString(),
        ingestedBy: c.principal?.sub ?? target.record.core?.ingestedBy ?? null,
      },
      attributes: attrs,
    };
    await upsertRecordRec(updated);
    return res.status(204).end();
  });

  app.post('/ngsi-ld/v1/entityOperations/upsert', async (req, res) => {
    const c = resolveCaller(req);
    if (c.kind === 'anon') return sendProblem(res, 401, 'anonymous callers may only read public exports', 'auth_required');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const items = req.body;
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) {
      return sendProblem(res, 400, 'body must be a non-empty array of 1..1000 entities', 'invalid_records');
    }
    const replaceMode = parseCsvParam((req.query as any)?.options).includes('replace');
    const createdIds: string[] = [];
    const updatedIds: string[] = [];
    const errors: Array<{ entityId: string; error: { type: string; title: string; detail: string } }> = [];
    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push({ entityId: `items[${i}]`, error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: 'entity must be a JSON object' } });
        continue;
      }
      const entityType = typeof (raw.type ?? raw['@type']) === 'string' ? String(raw.type ?? raw['@type']).trim() : '';
      const dsRes = await resolveDatasourceForWrite(c, tenantInfo.value, entityType);
      if ('status' in dsRes) {
        errors.push({ entityId: String(raw.id || `items[${i}]`), error: { type: (NGSI_PROBLEM_TYPES[dsRes.status] || NGSI_PROBLEM_TYPES[400]).type, title: (NGSI_PROBLEM_TYPES[dsRes.status] || NGSI_PROBLEM_TYPES[400]).title, detail: dsRes.detail } });
        continue;
      }
      const ds = dsRes.datasource;
      try {
        const registry = await getAttributesRec(ds.id);
        const ident = resolveIdentity({ id: ds.id, entity_type: ds.entity_type }, raw);
        const existing = await getRecordRec(ds.id, ident.entityId);
        const nextRec = existing && !replaceMode
          ? mergeEntityAttributes(existing, registry, raw, c.principal, { noOverwrite: false, deleteNull: false }).record
          : ingestRecord({ id: ds.id, entity_type: ds.entity_type }, registry, raw, c.principal, existing).record;
        const { record: saved, created } = await upsertRecordRec(nextRec);
        if (created) createdIds.push(saved.entityId);
        else updatedIds.push(saved.entityId);
      } catch (e: any) {
        errors.push({ entityId: String(raw.id || `items[${i}]`), error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: String(e?.message || e) } });
      }
    }
    if (errors.length === 0 && updatedIds.length === 0) return res.status(201).json(createdIds);
    if (errors.length === 0 && createdIds.length === 0) return res.status(204).end();
    return res.status(207).json({ success: [...createdIds, ...updatedIds], errors });
  });

  app.post('/ngsi-ld/v1/entityOperations/create', async (req, res) => {
    const c = resolveCaller(req);
    if (c.kind === 'anon') return sendProblem(res, 401, 'anonymous callers may only read public exports', 'auth_required');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const items = req.body;
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) {
      return sendProblem(res, 400, 'body must be a non-empty array of 1..1000 entities', 'invalid_records');
    }
    const createdIds: string[] = [];
    const errors: Array<{ entityId: string; error: { type: string; title: string; detail: string } }> = [];
    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        errors.push({ entityId: `items[${i}]`, error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: 'entity must be a JSON object' } });
        continue;
      }
      const entityType = typeof (raw.type ?? raw['@type']) === 'string' ? String(raw.type ?? raw['@type']).trim() : '';
      const dsRes = await resolveDatasourceForWrite(c, tenantInfo.value, entityType);
      if ('status' in dsRes) {
        errors.push({ entityId: String(raw.id || `items[${i}]`), error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: dsRes.detail } });
        continue;
      }
      const ds = dsRes.datasource;
      try {
        const ident = resolveIdentity({ id: ds.id, entity_type: ds.entity_type }, raw);
        const existing = await getRecordRec(ds.id, ident.entityId);
        if (existing) {
          errors.push({ entityId: ident.entityId, error: { type: NGSI_PROBLEM_TYPES[409].type, title: 'Already Exists', detail: `entity '${ident.entityId}' already exists` } });
          continue;
        }
        const registry = await getAttributesRec(ds.id);
        const ingested = ingestRecord({ id: ds.id, entity_type: ds.entity_type }, registry, raw, c.principal);
        const { record: saved } = await upsertRecordRec(ingested.record);
        createdIds.push(saved.entityId);
      } catch (e: any) {
        errors.push({ entityId: String(raw.id || `items[${i}]`), error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: String(e?.message || e) } });
      }
    }
    if (errors.length === 0) return res.status(201).json(createdIds);
    return res.status(207).json({ success: createdIds, errors });
  });

  app.post('/ngsi-ld/v1/entityOperations/update', async (req, res) => {
    const c = resolveCaller(req);
    if (c.kind === 'anon') return sendProblem(res, 401, 'anonymous callers may only read public exports', 'auth_required');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const items = req.body;
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) {
      return sendProblem(res, 400, 'body must be a non-empty array of 1..1000 entities', 'invalid_records');
    }
    const noOverwrite = parseCsvParam((req.query as any)?.options).includes('noOverwrite');
    const updatedIds: string[] = [];
    const errors: Array<{ entityId: string; error: { type: string; title: string; detail: string } }> = [];
    for (let i = 0; i < items.length; i++) {
      const raw = items[i];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.id !== 'string') {
        errors.push({ entityId: `items[${i}]`, error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: 'entity must be a JSON object with string id' } });
        continue;
      }
      const target = await resolveEntityForWrite(c, tenantInfo.value, raw.id);
      if ('status' in target) {
        errors.push({ entityId: raw.id, error: { type: (NGSI_PROBLEM_TYPES[target.status] || NGSI_PROBLEM_TYPES[400]).type, title: (NGSI_PROBLEM_TYPES[target.status] || NGSI_PROBLEM_TYPES[400]).title, detail: target.detail } });
        continue;
      }
      const registry = await getAttributesRec(target.datasource.id);
      const merged = mergeEntityAttributes(target.record, registry, raw, c.principal, { noOverwrite, deleteNull: false });
      await upsertRecordRec(merged.record);
      updatedIds.push(target.record.entityId);
    }
    if (errors.length === 0) return res.status(204).end();
    return res.status(207).json({ success: updatedIds, errors });
  });

  app.post('/ngsi-ld/v1/entityOperations/delete', async (req, res) => {
    const c = resolveCaller(req);
    if (c.kind === 'anon') return sendProblem(res, 401, 'anonymous callers may only read public exports', 'auth_required');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const items = req.body;
    if (!Array.isArray(items) || items.length === 0 || items.length > 1000) {
      return sendProblem(res, 400, 'body must be a non-empty array of 1..1000 entity IDs', 'invalid_records');
    }
    const deletedIds: string[] = [];
    const errors: Array<{ entityId: string; error: { type: string; title: string; detail: string } }> = [];
    for (let i = 0; i < items.length; i++) {
      const entityId = typeof items[i] === 'string' ? cleanId(items[i], 512) : null;
      if (!entityId) {
        errors.push({ entityId: String(items[i]), error: { type: NGSI_PROBLEM_TYPES[400].type, title: 'Bad Request Data', detail: 'entityId must be a valid string' } });
        continue;
      }
      const target = await resolveEntityForWrite(c, tenantInfo.value, entityId);
      if ('status' in target) {
        errors.push({ entityId, error: { type: (NGSI_PROBLEM_TYPES[target.status] || NGSI_PROBLEM_TYPES[400]).type, title: (NGSI_PROBLEM_TYPES[target.status] || NGSI_PROBLEM_TYPES[400]).title, detail: target.detail } });
        continue;
      }
      await deleteRecordRec(target.datasource.id, entityId);
      deletedIds.push(entityId);
    }
    if (errors.length === 0) return res.status(204).end();
    return res.status(207).json({ success: deletedIds, errors });
  });

  async function collectTypeAttributeDiscovery(c: Caller, tenant: string | null, rawVisibility: unknown) {
    const dsRes = await resolveDatasourcesForRead(c, tenant);
    if ('status' in dsRes) return dsRes;
    const vis = resolveVisibilityForDatasources(c, rawVisibility, dsRes.datasources);
    if (!vis.ok) return { status: vis.status, detail: vis.detail, code: vis.code };
    const allowedVis = vis.mode === 'restricted' ? new Set(['public', 'restricted']) : new Set(['public']);

    const typeCounts = new Map<string, number>();
    const typeAttrNames = new Map<string, Set<string>>();
    const attrInfo = new Map<string, { attributeTypes: Set<string>; typeNames: Set<string>; count: number }>();

    for (const ds of dsRes.datasources) {
      const registry = await getAttributesRec(ds.id);
      const allowedAttrs = registry.filter((a) => allowedVis.has(a.visibility));
      const recs = await listAllRecordsRec(ds.id);
      if (recs.length === 0) {
        typeCounts.set(ds.entity_type, typeCounts.get(ds.entity_type) ?? 0);
        const set = typeAttrNames.get(ds.entity_type) ?? new Set<string>();
        for (const a of allowedAttrs) {
          set.add(a.name);
          const entry = attrInfo.get(a.name) ?? { attributeTypes: new Set(), typeNames: new Set(), count: 0 };
          entry.attributeTypes.add(a.ngsiLdType);
          entry.typeNames.add(ds.entity_type);
          attrInfo.set(a.name, entry);
        }
        typeAttrNames.set(ds.entity_type, set);
        continue;
      }
      for (const rec of recs) {
        const et = String(rec.entity?.type || ds.entity_type);
        typeCounts.set(et, (typeCounts.get(et) ?? 0) + 1);
        const set = typeAttrNames.get(et) ?? new Set<string>();
        for (const a of allowedAttrs) {
          if (rec.attributes && a.name in rec.attributes) {
            set.add(a.name);
            const entry = attrInfo.get(a.name) ?? { attributeTypes: new Set(), typeNames: new Set(), count: 0 };
            entry.attributeTypes.add(a.ngsiLdType);
            entry.typeNames.add(et);
            entry.count += 1;
            attrInfo.set(a.name, entry);
          }
        }
        typeAttrNames.set(et, set);
      }
    }
    return { dsRes, vis, typeCounts, typeAttrNames, attrInfo };
  }

  app.get('/ngsi-ld/v1/types', async (req, res) => {
    const c = resolveCaller(req);
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const data = await collectTypeAttributeDiscovery(c, tenantInfo.value, (req.query as any)?.visibility);
    if ('status' in data) return sendProblem(res, data.status, data.detail, data.code);
    const negotiated = negotiateNgsiLd(req, true);
    const details = String((req.query as any)?.details || '') === 'true';
    const typeNames = [...data.typeCounts.keys()].sort();
    res.setHeader('Link', buildLinkHeader(null));
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    res.setHeader('Content-Type', negotiated.contentType);
    if (details) {
      const list = typeNames.map((t) => ({
        id: t,
        type: 'EntityType',
        typeName: t,
        attributeNames: [...(data.typeAttrNames.get(t) || [])].sort(),
        ...(negotiated.includeContext ? { '@context': [NGSI_LD_CORE_CONTEXT] } : {}),
      }));
      return res.send(JSON.stringify(list));
    }
    return res.send(JSON.stringify({
      id: 'urn:ngsi-ld:EntityTypeList:default',
      type: 'EntityTypeList',
      typeList: typeNames,
      ...(negotiated.includeContext ? { '@context': [NGSI_LD_CORE_CONTEXT] } : {}),
    }));
  });

  app.get('/ngsi-ld/v1/types/:type', async (req, res) => {
    const c = resolveCaller(req);
    const typeName = cleanId(String(req.params.type || ''), 128);
    if (!typeName) return sendProblem(res, 400, 'invalid type', 'invalid_entity_type');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const data = await collectTypeAttributeDiscovery(c, tenantInfo.value, (req.query as any)?.visibility);
    if ('status' in data) return sendProblem(res, data.status, data.detail, data.code);
    if (!data.typeCounts.has(typeName)) return sendProblem(res, 404, `entity type '${typeName}' not found`, 'not_found');
    const negotiated = negotiateNgsiLd(req, true);
    const attrNames = [...(data.typeAttrNames.get(typeName) || [])].sort();
    res.setHeader('Link', buildLinkHeader(null));
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    res.setHeader('Content-Type', negotiated.contentType);
    return res.send(JSON.stringify({
      id: typeName,
      type: 'EntityTypeInfo',
      typeName,
      entityCount: data.typeCounts.get(typeName) ?? 0,
      attributeDetails: attrNames.map((name) => ({
        id: name,
        type: 'Attribute',
        attributeName: name,
        attributeTypes: [...(data.attrInfo.get(name)?.attributeTypes || ['Property'])].sort(),
      })),
      ...(negotiated.includeContext ? { '@context': [NGSI_LD_CORE_CONTEXT] } : {}),
    }));
  });

  app.get('/ngsi-ld/v1/attributes', async (req, res) => {
    const c = resolveCaller(req);
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const data = await collectTypeAttributeDiscovery(c, tenantInfo.value, (req.query as any)?.visibility);
    if ('status' in data) return sendProblem(res, data.status, data.detail, data.code);
    const negotiated = negotiateNgsiLd(req, true);
    const details = String((req.query as any)?.details || '') === 'true';
    const names = [...data.attrInfo.keys()].sort();
    res.setHeader('Link', buildLinkHeader(null));
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    res.setHeader('Content-Type', negotiated.contentType);
    if (details) {
      return res.send(JSON.stringify(names.map((name) => {
        const info = data.attrInfo.get(name)!;
        return {
          id: name,
          type: 'Attribute',
          attributeName: name,
          attributeTypes: [...info.attributeTypes].sort(),
          typeNames: [...info.typeNames].sort(),
          ...(negotiated.includeContext ? { '@context': [NGSI_LD_CORE_CONTEXT] } : {}),
        };
      })));
    }
    return res.send(JSON.stringify({
      id: 'urn:ngsi-ld:AttributeList:default',
      type: 'AttributeList',
      attributeList: names,
      ...(negotiated.includeContext ? { '@context': [NGSI_LD_CORE_CONTEXT] } : {}),
    }));
  });

  app.get('/ngsi-ld/v1/attributes/:attrName', async (req, res) => {
    const c = resolveCaller(req);
    const attrName = cleanId(String(req.params.attrName || ''), 128);
    if (!attrName) return sendProblem(res, 400, 'invalid attribute name', 'invalid_attribute_name');
    const tenantInfo = extractTenantHeaderOrQuery(req);
    if (tenantInfo.error) return sendProblem(res, 400, tenantInfo.error, 'invalid_tenant');
    const data = await collectTypeAttributeDiscovery(c, tenantInfo.value, (req.query as any)?.visibility);
    if ('status' in data) return sendProblem(res, data.status, data.detail, data.code);
    const info = data.attrInfo.get(attrName);
    if (!info) return sendProblem(res, 404, `attribute '${attrName}' not found`, 'not_found');
    const negotiated = negotiateNgsiLd(req, true);
    res.setHeader('Link', buildLinkHeader(null));
    res.setHeader('Access-Control-Expose-Headers', EXPOSE_HEADERS);
    res.setHeader('Content-Type', negotiated.contentType);
    return res.send(JSON.stringify({
      id: attrName,
      type: 'Attribute',
      attributeName: attrName,
      attributeCount: info.count,
      attributeTypes: [...info.attributeTypes].sort(),
      typeNames: [...info.typeNames].sort(),
      ...(negotiated.includeContext ? { '@context': [NGSI_LD_CORE_CONTEXT] } : {}),
    }));
  });

  app.use('/ngsi-ld/v1/' as any, ((_req: express.Request, res: express.Response) => {
    return sendProblem(res, 404, 'NGSI-LD endpoint not found', 'not_found');
  }) as any);

  // Final error handler (async wrapper funnels here).
  app.use((e: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (res.headersSent) return;
    const isNgsi = String(req.path || '').startsWith('/ngsi-ld/v1');
    // Malformed JSON body → 400 (express.json emits entity.parse.failed).
    if (e?.type === 'entity.parse.failed' || (e instanceof SyntaxError && /JSON/i.test(String(e?.message)))) {
      return isNgsi
        ? sendProblem(res, 400, 'Request body is not valid JSON', 'invalid_json')
        : res.status(400).json({ error: 'invalid_json', message: 'Request body is not valid JSON' });
    }
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      return res.status(413).json({ error: 'payload_too_large', message: 'Request body exceeds the size limit' });
    }
    // Express tags malformed URL escapes (URIError) with status 400.
    if (e?.status === 400) {
      return isNgsi
        ? sendProblem(res, 400, 'malformed request', 'bad_request')
        : res.status(400).json({ error: 'bad_request', message: 'malformed request' });
    }
    console.error('[lds] unhandled:', e?.message || e);
    res.status(500).json({ error: 'internal', message: 'unexpected error' });
  });

  return app;
}

if (require.main === module) {
  const app = createApp();
  ensureTables()
    .catch(() => {})
    .finally(() => {
      app.listen(PORT, () => console.log(`[lds] SynapseLDS listening on :${PORT} (db=${useDb() ? 'postgres' : 'memory'})`));
    });
}
