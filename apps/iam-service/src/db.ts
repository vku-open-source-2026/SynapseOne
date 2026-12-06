// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * IAM persistence layer — Drizzle ORM on Postgres with in-memory fallback
 * (dev/test). Tables/indexes live in ./schema.ts and are applied by versioned
 * Drizzle migrations.
 */
import path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type PoolClient } from 'pg';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'crypto';
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import * as schema from './schema';

export interface Organization { id: string; slug: string; display_name: string; kind?: string; status?: string; suspended_at?: string; suspended_by?: string; suspend_reason?: string; created_at?: string }
export interface Account { id: string; org_id: string; slug: string; display_name: string; status?: string; retired_at?: string; retired_by?: string; retire_reason?: string }
export interface User { id: string; org_id: string; email: string; display_name?: string; external_sub?: string; password_hash?: string; password_updated_at?: string; must_change_password?: boolean; email_verified?: boolean; active?: boolean; is_org_admin?: boolean; auth_version?: number }
export interface Role { id: string; account_id: string; slug: string; description?: string }
export interface PolicyDoc { Version?: string; Statement: Array<{ Effect: 'Allow'|'Deny'; Action: string|string[]; Resource: string|string[]; Condition?: any }> }
export interface Policy { id: string; account_id: string; slug: string; description?: string; document: PolicyDoc }
export interface PlatformAdmin {
  user_id: string;
  role: 'owner' | 'operator' | 'auditor';
  granted_by?: string | null;
  granted_at?: string;
  revoked_at?: string | null;
  reason?: string;
}

const DATABASE_URL = process.env.DATABASE_URL || '';
// Migrations and advisory-lock work need a stable Postgres session; when
// DATABASE_URL points at PgBouncer in transaction mode they must bypass it.
const DIRECT_DATABASE_URL = process.env.DATABASE_DIRECT_URL || DATABASE_URL;
// Optional audit-list/count replica only. It is deliberately never exposed as
// a general database handle: migrations, auth and all writes stay on primary.
const DATABASE_READ_URL = (process.env.DATABASE_READ_URL || '').trim();

/** Only stable SQLSTATE/category codes are safe to log; error messages may
 *  contain credentials or a full connection string. */
function pgErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,16}$/.test(code) ? code : undefined;
}

let pool: Pool | null = null;
if (DATABASE_URL) {
  pool = new Pool({ connectionString: DATABASE_URL });
  pool.on('error', (e) => console.error('[iam][db] pool error', e.message));
}

let readPool: Pool | null = null;
if (DATABASE_URL && DATABASE_READ_URL) {
  readPool = new Pool({
    connectionString: DATABASE_READ_URL,
    max: 4,
    connectionTimeoutMillis: 2_000,
    query_timeout: 5_000,
    idleTimeoutMillis: 10_000,
    application_name: 'synapseone-iam-audit-read',
    // Startup defaults protect even a mistakenly opened session. The audit
    // path also applies these settings explicitly inside its transaction.
    options: '-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=1000 -c idle_in_transaction_session_timeout=5000',
  });
  readPool.on('error', (e) => console.error(JSON.stringify({
    event: 'iam_audit_read_pool_error',
    ...(pgErrorCode(e) ? { code: pgErrorCode(e) } : {}),
  })));
}

let directPool: Pool | null = null;
/** Small bypass pool for migrations and session-scoped advisory locks. */
export function getDirectPool(): Pool | null {
  if (!DIRECT_DATABASE_URL) return null;
  if (!directPool) {
    directPool = new Pool({ connectionString: DIRECT_DATABASE_URL, max: 2 });
    directPool.on('error', (e) => console.error('[iam][db] direct pool error', e.message));
  }
  return directPool;
}
const baseDb: NodePgDatabase<typeof schema> | null = pool ? drizzle(pool, { schema }) : null;
/** Request-scoped transaction context. A Proxy keeps every existing helper on
 *  the same connection inside withTransaction(), including audit inserts, so a
 *  failed mandatory audit rolls the privileged mutation back. */
const txStore = new AsyncLocalStorage<{ tx: any }>();
const db: NodePgDatabase<typeof schema> | null = baseDb
  ? new Proxy(baseDb, {
      get(target, prop, receiver) {
        const tx = txStore.getStore()?.tx;
        const src = tx || target;
        const value = Reflect.get(src, prop, src);
        return typeof value === 'function' ? value.bind(src) : value;
      },
    }) as NodePgDatabase<typeof schema>
  : null;

export async function withTransaction<T>(fn: () => Promise<T>): Promise<T> {
  if (!baseDb) return fn();
  // Join an ambient transaction instead of opening a second connection: a
  // guarded helper called from an already-transactional route must keep the
  // same advisory lock, connection and commit boundary.
  if (txStore.getStore()?.tx) return fn();
  return baseDb.transaction(async (tx) => txStore.run({ tx }, fn));
}

let ensurePromise: Promise<void> | null = null;
/** Run migrations once. A failed migration rejects (and is retried only by an
 *  explicit later call) so callers can fail the process before listening —
 *  never serve auth traffic against a missing or half-applied schema. */
export async function ensureTables(): Promise<void> {
  if (!db) return;
  if (!ensurePromise) {
    ensurePromise = (async () => {
      const client = await getDirectPool()!.connect();
      try {
        // Hold the advisory lock on the same dedicated session that runs the
        // migration (pool connections are not guaranteed to be reused).
        const migrationDb = drizzle(client, { schema });
        await migrationDb.execute(sql`select pg_advisory_lock(hashtext('synapseone_iam_migrations'))`);
        try {
          await migrate(migrationDb, {
            migrationsFolder: path.join(__dirname, '..', 'drizzle'),
            migrationsTable: '__drizzle_migrations_iam',
          });
        } finally {
          await migrationDb.execute(sql`select pg_advisory_unlock(hashtext('synapseone_iam_migrations'))`).catch(() => undefined);
        }
      } finally {
        client.release();
      }
    })().catch((e: any) => {
      ensurePromise = null;
      console.error('[iam][db] migrations failed:', e?.message || e);
      throw e;
    });
  }
  return ensurePromise;
}

/** Liveness/readiness probe for the Postgres dependency. */
export async function pingDb(): Promise<boolean> {
  if (!db) return true;
  try {
    await db.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

// ---- in-memory fallback ----
const mem = {
  orgs: new Map<string, Organization>(),
  orgsBySlug: new Map<string, Organization>(),
  accounts: new Map<string, Account>(),
  users: new Map<string, User>(),
  roles: new Map<string, Role>(),
  policies: new Map<string, Policy>(),
  rolePolicies: new Map<string, Set<string>>(), // roleId -> policyIds
  userRoles: new Map<string, Set<string>>(), // userId -> roleIds
  apiKeys: new Map<string, any>(), // hash -> record
  platformRunnerKeys: new Map<string, any>(), // hash -> record
  executionDelegations: new Map<string, any>(), // jti -> grant
  refresh: new Map<string, any>(),
  serviceAccounts: new Map<string, any>(),
  passwordResets: new Map<string, any>(), // hash -> { user_id, purpose, expires_at, used_at }
  serviceAccountRoles: new Map<string, Set<string>>(), // serviceAccountId -> roleIds
  platformAdmins: new Map<string, PlatformAdmin>(), // userId -> admin record
  platformStepUps: new Map<string, { user_id: string; session_jti: string; action: string; expires_at: string; used_at: string | null }>(),
  usage: [] as any[], // request/feature usage events (schedule from gateway)
  orgQuotas: new Map<string, any>(), // `${orgId}:${service}` -> raw quota override
  signingKeys: new Map<string, any>(), // key id -> signing key record
  signingSignatures: new Map<string, any>(), // envelope id -> signature record
};

function seedMem() {
  if (mem.orgsBySlug.has('acme')) return;
  const org: Organization = { id: randomUUID(), slug: 'acme', display_name: 'ACME Demo Organization' };
  mem.orgs.set(org.id, org); mem.orgsBySlug.set(org.slug, org);
  const quotaNow = new Date().toISOString();
  mem.orgQuotas.set(`${org.id}:inference`, {
    id: randomUUID(), org_id: org.id, service: 'inference',
    requests_per_min: null, requests_per_5h: null, requests_per_day: null,
    tokens_per_day: null, executions_per_hour: null, concurrent_executions: null,
    storage_quota_bytes: null,
    unlimited: true, updated_by: 'system', created_at: quotaNow, updated_at: quotaNow,
  });
  const acc: Account = { id: randomUUID(), org_id: org.id, slug: 'prod', display_name: 'Production' };
  mem.accounts.set(acc.id, acc);
  const adminRole: Role = { id: randomUUID(), account_id: acc.id, slug: 'admin', description: 'Full access' };
  mem.roles.set(adminRole.id, adminRole);
  const adminPolicy: Policy = {
    id: randomUUID(), account_id: acc.id, slug: 'admin-full',
    description: 'Allow all',
    document: { Version: '2026-01-01', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] },
  };
  mem.policies.set(adminPolicy.id, adminPolicy);
  mem.rolePolicies.set(adminRole.id, new Set([adminPolicy.id]));
}
seedMem();

export function useDb(): boolean { return !!db; }
export function getPool(): Pool | null { return pool; }
/** Internal Drizzle handle used by the token module; callers must check useDb(). */
export function getDb(): NodePgDatabase<typeof schema> | null { return db; }

function iso(v: Date | string | null | undefined): string | undefined {
  if (v == null) return undefined;
  if (v instanceof Date) return v.toISOString();
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
}

function orgRow(r: { id: string; slug: string; displayName: string; kind?: string | null; status?: string | null; suspendedAt?: Date | null; suspendedBy?: string | null; suspendReason?: string | null; createdAt?: Date | null }): Organization {
  return {
    id: r.id, slug: r.slug, display_name: r.displayName, kind: r.kind ?? 'tenant',
    status: r.status ?? 'active',
    ...(r.suspendedAt ? { suspended_at: iso(r.suspendedAt) } : {}),
    ...(r.suspendedBy ? { suspended_by: r.suspendedBy } : {}),
    ...(r.suspendReason ? { suspend_reason: r.suspendReason } : {}),
    ...(r.createdAt ? { created_at: iso(r.createdAt) } : {}),
  };
}
function accountRow(r: { id: string; orgId: string; slug: string; displayName: string; status?: string | null; retiredAt?: Date | null; retiredBy?: string | null; retireReason?: string | null }): Account {
  return {
    id: r.id,
    org_id: r.orgId,
    slug: r.slug,
    display_name: r.displayName,
    status: r.status || 'active',
    ...(r.retiredAt ? { retired_at: iso(r.retiredAt) } : {}),
    ...(r.retiredBy ? { retired_by: r.retiredBy } : {}),
    ...(r.retireReason ? { retire_reason: r.retireReason } : {}),
  };
}
function userRow(r: { id: string; orgId: string; email: string; displayName: string | null; externalSub: string | null; passwordHash?: string | null; passwordUpdatedAt?: Date | string | null; mustChangePassword?: boolean | null; emailVerified?: boolean | null; active?: boolean | null; isOrgAdmin?: boolean | null; authVersion?: number | null }): User {
  return {
    id: r.id,
    org_id: r.orgId,
    email: r.email,
    display_name: r.displayName ?? undefined,
    external_sub: r.externalSub ?? undefined,
    password_hash: r.passwordHash ?? undefined,
    ...(r.passwordUpdatedAt ? { password_updated_at: iso(r.passwordUpdatedAt) } : {}),
    must_change_password: r.mustChangePassword === true,
    email_verified: !!r.emailVerified,
    active: r.active !== false,
    is_org_admin: !!r.isOrgAdmin,
    auth_version: Number(r.authVersion) || 0,
  };
}
/** Strip credential material before a user row is serialized to a client. */
export function publicUser(user: User): Omit<User, 'password_hash'> {
  const { password_hash: _ignored, ...rest } = user;
  // Normalize defaults so the in-memory backend and Postgres return the same
  // shape. A missing `active` means active; a missing `is_org_admin` means not.
  return { ...rest, active: user.active !== false, is_org_admin: !!user.is_org_admin, must_change_password: user.must_change_password === true };
}
function roleRow(r: { id: string; accountId: string; slug: string; description: string | null }): Role {
  return { id: r.id, account_id: r.accountId, slug: r.slug, description: r.description ?? '' };
}
function policyRow(r: { id: string; accountId: string; slug: string; description: string | null; document: Record<string, any> }): Policy {
  return { id: r.id, account_id: r.accountId, slug: r.slug, description: r.description ?? '', document: r.document as PolicyDoc };
}

export function hashSecret(s: string): string {
  const pepper = process.env.IAM_API_KEY_PEPPER || '';
  if (pepper) return createHmac('sha256', pepper).update(s).digest('hex');
  if (!hashSecret.warned) {
    hashSecret.warned = true;
    console.warn('[iam][security] IAM_API_KEY_PEPPER not set — API keys hashed with plain SHA-256 (dev default). Set a pepper in production.');
  }
  return createHash('sha256').update(s).digest('hex');
}
hashSecret.warned = false as boolean;

/** Legacy plain-SHA-256 hash (for verifying keys created before a pepper was set). */
export function hashSecretLegacy(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/** Candidate hashes to try on verify: peppered first, then legacy (rotation-safe). */
export function hashCandidates(s: string): string[] {
  const pepper = process.env.IAM_API_KEY_PEPPER || '';
  if (pepper) return [hashSecret(s), hashSecretLegacy(s)];
  return [hashSecretLegacy(s)];
}

/** Constant-time string compare (hash-then-compare to hide length via timing). */
export function secretsEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

// ---------- high-level CRUD that works on both pg + memory ----------

export async function createOrganization(slug: string, display_name: string, kind = 'tenant'): Promise<Organization> {
  const reserved = (process.env.PLATFORM_ORG_SLUG || 'synapseone-platform').trim().toLowerCase();
  if (kind !== 'platform' && slug.toLowerCase() === reserved) {
    throw Object.assign(new Error('reserved platform organization slug'), {
      status: 403,
      code: 'reserved_org_slug',
    });
  }
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.organizations)
      .values({ slug, displayName: display_name, kind })
      .returning({ id: schema.organizations.id, slug: schema.organizations.slug, displayName: schema.organizations.displayName, kind: schema.organizations.kind });
    return orgRow(rows[0]);
  }
  if (mem.orgsBySlug.has(slug)) throw Object.assign(new Error('org exists'), { status: 409 });
  const o: Organization = { id: randomUUID(), slug, display_name, kind, status: 'active' };
  mem.orgs.set(o.id, o); mem.orgsBySlug.set(slug, o);
  return o;
}

export async function createOrganizationWithAdmin(
  slug: string,
  display_name: string,
  adminEmail: string,
  adminDisplayName?: string,
  externalSub?: string,
): Promise<{ organization: Organization; admin: User }> {
  if (db) {
    await ensureTables();
    return db.transaction(async (tx) => {
      const orgRows = await tx.insert(schema.organizations)
        .values({ slug, displayName: display_name, kind: 'tenant' })
        .returning({
          id: schema.organizations.id,
          slug: schema.organizations.slug,
          displayName: schema.organizations.displayName,
          kind: schema.organizations.kind,
          createdAt: schema.organizations.createdAt,
        });
      const org = orgRow(orgRows[0]);
      const userRows = await tx.insert(schema.users)
        .values({
          orgId: org.id,
          email: adminEmail,
          displayName: adminDisplayName || adminEmail,
          externalSub: externalSub || null,
          isOrgAdmin: true,
        })
        .returning({
          id: schema.users.id,
          orgId: schema.users.orgId,
          email: schema.users.email,
          displayName: schema.users.displayName,
          externalSub: schema.users.externalSub,
          mustChangePassword: schema.users.mustChangePassword,
          active: schema.users.active,
          isOrgAdmin: schema.users.isOrgAdmin,
        });
      return { organization: org, admin: userRow(userRows[0]) };
    });
  }
  const organization = await createOrganization(slug, display_name);
  const admin = await upsertUser(organization.id, adminEmail, adminDisplayName, externalSub);
  const updated = (await setOrgAdmin(admin.id, true)) || admin;
  return { organization, admin: updated };
}

export async function listOrganizations(): Promise<Organization[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.organizations.id,
      slug: schema.organizations.slug,
      displayName: schema.organizations.displayName,
      kind: schema.organizations.kind,
      status: schema.organizations.status,
      suspendedAt: schema.organizations.suspendedAt,
      suspendedBy: schema.organizations.suspendedBy,
      suspendReason: schema.organizations.suspendReason,
      createdAt: schema.organizations.createdAt,
    }).from(schema.organizations).orderBy(asc(schema.organizations.createdAt));
    return rows.map(orgRow);
  }
  return [...mem.orgs.values()];
}

export async function getOrgBySlug(slug: string): Promise<Organization | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.organizations.id,
      slug: schema.organizations.slug,
      displayName: schema.organizations.displayName,
      kind: schema.organizations.kind,
      status: schema.organizations.status,
      suspendedAt: schema.organizations.suspendedAt,
      suspendedBy: schema.organizations.suspendedBy,
      suspendReason: schema.organizations.suspendReason,
    }).from(schema.organizations).where(eq(schema.organizations.slug, slug)).limit(1);
    return rows[0] ? orgRow(rows[0]) : null;
  }
  return mem.orgsBySlug.get(slug) || null;
}

export async function getOrgById(id: string): Promise<Organization | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.organizations.id,
      slug: schema.organizations.slug,
      displayName: schema.organizations.displayName,
      kind: schema.organizations.kind,
      status: schema.organizations.status,
      suspendedAt: schema.organizations.suspendedAt,
      suspendedBy: schema.organizations.suspendedBy,
      suspendReason: schema.organizations.suspendReason,
    }).from(schema.organizations).where(eq(schema.organizations.id, id)).limit(1);
    return rows[0] ? orgRow(rows[0]) : null;
  }
  return mem.orgs.get(id) || null;
}

export async function createAccount(orgId: string, slug: string, display_name: string): Promise<Account> {
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.accounts)
      .values({ orgId, slug, displayName: display_name })
      .returning({ id: schema.accounts.id, orgId: schema.accounts.orgId, slug: schema.accounts.slug, displayName: schema.accounts.displayName, status: schema.accounts.status, retiredAt: schema.accounts.retiredAt, retiredBy: schema.accounts.retiredBy, retireReason: schema.accounts.retireReason });
    return accountRow(rows[0]);
  }
  const dup = [...mem.accounts.values()].find((a) => a.org_id === orgId && a.slug === slug);
  if (dup) throw Object.assign(new Error('account exists'), { status: 409 });
  const a: Account = { id: randomUUID(), org_id: orgId, slug, display_name, status: 'active' };
  mem.accounts.set(a.id, a);
  return a;
}

export async function setAccountStatus(
  accountId: string,
  status: 'active' | 'retired',
  actorId: string,
  reason = '',
): Promise<Account | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.accounts).set({
      status,
      retiredAt: status === 'retired' ? new Date() : null,
      retiredBy: status === 'retired' ? actorId : null,
      retireReason: status === 'retired' ? reason.slice(0, 500) : null,
    }).where(eq(schema.accounts.id, accountId)).returning({
      id: schema.accounts.id,
      orgId: schema.accounts.orgId,
      slug: schema.accounts.slug,
      displayName: schema.accounts.displayName,
      status: schema.accounts.status,
      retiredAt: schema.accounts.retiredAt,
      retiredBy: schema.accounts.retiredBy,
      retireReason: schema.accounts.retireReason,
    });
    return rows[0] ? accountRow(rows[0]) : null;
  }
  const acc = mem.accounts.get(accountId);
  if (!acc) return null;
  acc.status = status;
  if (status === 'retired') {
    acc.retired_at = new Date().toISOString();
    acc.retired_by = actorId;
    acc.retire_reason = reason.slice(0, 500);
  } else {
    delete acc.retired_at;
    delete acc.retired_by;
    delete acc.retire_reason;
  }
  return acc;
}

export async function listAccounts(orgId: string): Promise<Account[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.accounts.id,
      orgId: schema.accounts.orgId,
      slug: schema.accounts.slug,
      displayName: schema.accounts.displayName,
      status: schema.accounts.status,
      retiredAt: schema.accounts.retiredAt,
      retiredBy: schema.accounts.retiredBy,
      retireReason: schema.accounts.retireReason,
    }).from(schema.accounts).where(eq(schema.accounts.orgId, orgId)).orderBy(asc(schema.accounts.slug));
    return rows.map(accountRow);
  }
  return [...mem.accounts.values()].filter((a) => a.org_id === orgId);
}

export async function upsertUser(orgId: string, email: string, displayName?: string, externalSub?: string): Promise<User> {
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.users)
      .values({ orgId, email, displayName: displayName || email, externalSub: externalSub || null })
      .onConflictDoUpdate({
        target: [schema.users.orgId, schema.users.email],
        set: { displayName: sql`excluded.display_name` },
      })
      .returning({
        id: schema.users.id,
        orgId: schema.users.orgId,
        email: schema.users.email,
        displayName: schema.users.displayName,
        externalSub: schema.users.externalSub,
        passwordUpdatedAt: schema.users.passwordUpdatedAt,
        mustChangePassword: schema.users.mustChangePassword,
        emailVerified: schema.users.emailVerified,
        active: schema.users.active,
        isOrgAdmin: schema.users.isOrgAdmin,
        authVersion: schema.users.authVersion,
      });
    return userRow(rows[0]);
  }
  const existing = [...mem.users.values()].find((u) => u.org_id === orgId && u.email === email);
  if (existing) { existing.display_name = displayName || existing.display_name; return existing; }
  const u: User = { id: randomUUID(), org_id: orgId, email, display_name: displayName, external_sub: externalSub, is_org_admin: false, must_change_password: false };
  mem.users.set(u.id, u);
  return u;
}

export async function createRole(accountId: string, slug: string, description = ''): Promise<Role> {
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.roles)
      .values({ accountId, slug, description })
      .returning({
        id: schema.roles.id,
        accountId: schema.roles.accountId,
        slug: schema.roles.slug,
        description: schema.roles.description,
      });
    return roleRow(rows[0]);
  }
  const dup = [...mem.roles.values()].find((r) => r.account_id === accountId && r.slug === slug);
  if (dup) throw Object.assign(new Error('role exists'), { status: 409 });
  const r: Role = { id: randomUUID(), account_id: accountId, slug, description };
  mem.roles.set(r.id, r);
  return r;
}

export async function createPolicy(accountId: string, slug: string, description: string, document: PolicyDoc): Promise<Policy> {
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.policies)
      .values({ accountId, slug, description, document })
      .returning({
        id: schema.policies.id,
        accountId: schema.policies.accountId,
        slug: schema.policies.slug,
        description: schema.policies.description,
        document: schema.policies.document,
      });
    return policyRow(rows[0]);
  }
  const dup = [...mem.policies.values()].find((p) => p.account_id === accountId && p.slug === slug);
  if (dup) throw Object.assign(new Error('policy exists'), { status: 409 });
  const p: Policy = { id: randomUUID(), account_id: accountId, slug, description, document };
  mem.policies.set(p.id, p);
  return p;
}

export async function attachPolicy(roleId: string, policyId: string): Promise<void> {
  if (db) {
    await ensureTables();
    await db.insert(schema.rolePolicies).values({ roleId, policyId }).onConflictDoNothing();
    return;
  }
  if (!mem.rolePolicies.has(roleId)) mem.rolePolicies.set(roleId, new Set());
  mem.rolePolicies.get(roleId)!.add(policyId);
}

export async function assignRole(userId: string, roleId: string): Promise<void> {
  if (db) {
    await ensureTables();
    await db.insert(schema.userRoles).values({ userId, roleId }).onConflictDoNothing();
    return;
  }
  if (!mem.userRoles.has(userId)) mem.userRoles.set(userId, new Set());
  mem.userRoles.get(userId)!.add(roleId);
}

/** Idempotent removals (true when a row existed). */
export async function detachPolicy(roleId: string, policyId: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.delete(schema.rolePolicies).where(and(
      eq(schema.rolePolicies.roleId, roleId),
      eq(schema.rolePolicies.policyId, policyId),
    )).returning({ policyId: schema.rolePolicies.policyId });
    return rows.length > 0;
  }
  const set = mem.rolePolicies.get(roleId);
  if (!set) return false;
  return set.delete(policyId);
}

export async function unassignRole(userId: string, roleId: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.delete(schema.userRoles).where(and(
      eq(schema.userRoles.userId, userId),
      eq(schema.userRoles.roleId, roleId),
    )).returning({ roleId: schema.userRoles.roleId });
    return rows.length > 0;
  }
  const set = mem.userRoles.get(userId);
  if (!set) return false;
  return set.delete(roleId);
}

export async function policiesForUser(userId: string): Promise<PolicyDoc[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ document: schema.policies.document })
      .from(schema.policies)
      .innerJoin(schema.rolePolicies, eq(schema.rolePolicies.policyId, schema.policies.id))
      .innerJoin(schema.userRoles, eq(schema.userRoles.roleId, schema.rolePolicies.roleId))
      .where(eq(schema.userRoles.userId, userId));
    return rows.map((x) => x.document as PolicyDoc);
  }
  const roleIds = mem.userRoles.get(userId) || new Set();
  const docs: PolicyDoc[] = [];
  for (const rid of roleIds) {
    const pids = mem.rolePolicies.get(rid) || new Set();
    for (const pid of pids) {
      const p = mem.policies.get(pid);
      if (p) docs.push(p.document);
    }
  }
  return docs;
}

export async function listRoles(accountId: string): Promise<Role[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.roles.id,
      accountId: schema.roles.accountId,
      slug: schema.roles.slug,
      description: schema.roles.description,
    }).from(schema.roles).where(eq(schema.roles.accountId, accountId)).orderBy(asc(schema.roles.slug));
    return rows.map(roleRow);
  }
  return [...mem.roles.values()].filter((r) => r.account_id === accountId);
}

export async function listPolicies(accountId: string): Promise<Policy[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.policies.id,
      accountId: schema.policies.accountId,
      slug: schema.policies.slug,
      description: schema.policies.description,
      document: schema.policies.document,
    }).from(schema.policies).where(eq(schema.policies.accountId, accountId)).orderBy(asc(schema.policies.slug));
    return rows.map(policyRow);
  }
  return [...mem.policies.values()].filter((p) => p.account_id === accountId);
}

export async function listUsers(orgId: string): Promise<User[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.users.id,
      orgId: schema.users.orgId,
      email: schema.users.email,
      displayName: schema.users.displayName,
      externalSub: schema.users.externalSub,
      mustChangePassword: schema.users.mustChangePassword,
      active: schema.users.active,
      isOrgAdmin: schema.users.isOrgAdmin,
      authVersion: schema.users.authVersion,
    }).from(schema.users).where(eq(schema.users.orgId, orgId)).orderBy(asc(schema.users.email));
    return rows.map(userRow).map(publicUser);
  }
  return [...mem.users.values()].filter((u) => u.org_id === orgId).map(publicUser);
}

export async function getUserById(id: string): Promise<User | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.users.id,
      orgId: schema.users.orgId,
      email: schema.users.email,
      displayName: schema.users.displayName,
      externalSub: schema.users.externalSub,
      passwordHash: schema.users.passwordHash,
      passwordUpdatedAt: schema.users.passwordUpdatedAt,
      mustChangePassword: schema.users.mustChangePassword,
      emailVerified: schema.users.emailVerified,
      active: schema.users.active,
      isOrgAdmin: schema.users.isOrgAdmin,
      authVersion: schema.users.authVersion,
    }).from(schema.users).where(eq(schema.users.id, id)).limit(1);
    return rows[0] ? userRow(rows[0]) : null;
  }
  return mem.users.get(id) || null;
}

/** Membership check by (org, email) — used by the OIDC callback before letting
 *  an IdP identity join an EXISTING org (no auto-join across tenants, #9). */
export async function findUserByOrgEmail(orgId: string, email: string): Promise<User | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.users.id,
      orgId: schema.users.orgId,
      email: schema.users.email,
      displayName: schema.users.displayName,
      externalSub: schema.users.externalSub,
      passwordHash: schema.users.passwordHash,
      passwordUpdatedAt: schema.users.passwordUpdatedAt,
      mustChangePassword: schema.users.mustChangePassword,
      emailVerified: schema.users.emailVerified,
      active: schema.users.active,
      isOrgAdmin: schema.users.isOrgAdmin,
      authVersion: schema.users.authVersion,
    }).from(schema.users).where(and(
      eq(schema.users.orgId, orgId),
      eq(schema.users.email, email),
    )).limit(1);
    return rows[0] ? userRow(rows[0]) : null;
  }
  return [...mem.users.values()].find((u) => u.org_id === orgId && u.email === email) || null;
}

/** Existence checks for FK-safe attach/assign (404 thay vì 500 khi id lạ). */
export async function roleExists(id: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ id: schema.roles.id }).from(schema.roles).where(eq(schema.roles.id, id)).limit(1);
    return rows.length > 0;
  }
  return mem.roles.has(id);
}

export async function policyExists(id: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ id: schema.policies.id }).from(schema.policies).where(eq(schema.policies.id, id)).limit(1);
    return rows.length > 0;
  }
  return mem.policies.has(id);
}

/** Policies attached to a role / roles assigned to a user (for management UI). */
export async function policiesForRole(roleId: string): Promise<Policy[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.policies.id,
      accountId: schema.policies.accountId,
      slug: schema.policies.slug,
      description: schema.policies.description,
      document: schema.policies.document,
    }).from(schema.policies)
      .innerJoin(schema.rolePolicies, eq(schema.rolePolicies.policyId, schema.policies.id))
      .where(eq(schema.rolePolicies.roleId, roleId))
      .orderBy(asc(schema.policies.slug));
    return rows.map(policyRow);
  }
  const out: Policy[] = [];
  for (const pid of mem.rolePolicies.get(roleId) || []) {
    const p = mem.policies.get(pid);
    if (p) out.push(p);
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

export async function rolesForUser(userId: string): Promise<Role[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.roles.id,
      accountId: schema.roles.accountId,
      slug: schema.roles.slug,
      description: schema.roles.description,
    }).from(schema.roles)
      .innerJoin(schema.userRoles, eq(schema.userRoles.roleId, schema.roles.id))
      .where(eq(schema.userRoles.userId, userId))
      .orderBy(asc(schema.roles.slug));
    return rows.map(roleRow);
  }
  const out: Role[] = [];
  for (const rid of mem.userRoles.get(userId) || []) {
    const role = mem.roles.get(rid);
    if (role) out.push(role);
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

/** Full-row lookups for cross-tenant scoping (attach/assign/mint). */
export async function getRoleById(id: string): Promise<Role | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.roles.id,
      accountId: schema.roles.accountId,
      slug: schema.roles.slug,
      description: schema.roles.description,
    }).from(schema.roles).where(eq(schema.roles.id, id)).limit(1);
    return rows[0] ? roleRow(rows[0]) : null;
  }
  return mem.roles.get(id) || null;
}

export async function getPolicyById(id: string): Promise<Policy | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.policies.id,
      accountId: schema.policies.accountId,
      slug: schema.policies.slug,
      description: schema.policies.description,
      document: schema.policies.document,
    }).from(schema.policies).where(eq(schema.policies.id, id)).limit(1);
    return rows[0] ? policyRow(rows[0]) : null;
  }
  return mem.policies.get(id) || null;
}

export async function getAccountById(id: string): Promise<Account | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.accounts.id,
      orgId: schema.accounts.orgId,
      slug: schema.accounts.slug,
      displayName: schema.accounts.displayName,
      status: schema.accounts.status,
      retiredAt: schema.accounts.retiredAt,
      retiredBy: schema.accounts.retiredBy,
      retireReason: schema.accounts.retireReason,
    }).from(schema.accounts).where(eq(schema.accounts.id, id)).limit(1);
    return rows[0] ? accountRow(rows[0]) : null;
  }
  return mem.accounts.get(id) || null;
}

/** Account ids where the user holds at least one role (tenant membership). */
export async function accountsForUser(userId: string): Promise<string[]> {
  if (db) {
    await ensureTables();
    const rows = await db.selectDistinct({ accountId: schema.roles.accountId })
      .from(schema.roles)
      .innerJoin(schema.userRoles, eq(schema.userRoles.roleId, schema.roles.id))
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.roles.accountId))
      .where(and(eq(schema.userRoles.userId, userId), eq(schema.accounts.status, 'active')));
    return rows.map((x) => x.accountId);
  }
  const out = new Set<string>();
  for (const rid of mem.userRoles.get(userId) || []) {
    const role = mem.roles.get(rid);
    if (role && (mem.accounts.get(role.account_id)?.status || 'active') === 'active') out.add(role.account_id);
  }
  return [...out];
}

export async function deleteRole(id: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.delete(schema.roles).where(eq(schema.roles.id, id)).returning({ id: schema.roles.id });
    return rows.length > 0;
  }
  return mem.roles.delete(id);
}

export async function deletePolicy(id: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.delete(schema.policies).where(eq(schema.policies.id, id)).returning({ id: schema.policies.id });
    return rows.length > 0;
  }
  return mem.policies.delete(id);
}

export interface AuditEntry {
  id?: string;
  actor_type: string;
  actor_id: string;
  action: string;
  resource: string;
  decision: boolean;
  org_id?: string | null;
  context?: any;
}

function auditOrgId(e: AuditEntry): string | null {
  const raw = e.org_id ?? e.context?.org ?? e.context?.callerOrg ?? null;
  return typeof raw === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)
    ? raw
    : null;
}

export async function logAudit(e: AuditEntry): Promise<void> {
  if (db) {
    await ensureTables();
    await db.insert(schema.auditLog).values({
      actorType: e.actor_type,
      actorId: e.actor_id,
      action: e.action,
      resource: e.resource || '',
      decision: !!e.decision,
      orgId: auditOrgId(e),
      context: e.context || {},
    });
    return;
  }
  if (!(__mem as any).audit) (__mem as any).audit = [];
  ((__mem as any).audit as any[]).push({ id: randomUUID(), created_at: new Date().toISOString(), org_id: auditOrgId(e), ...e });
  if (((__mem as any).audit as any[]).length > 1000) ((__mem as any).audit as any[]).splice(0, 100);
}

export interface AuditQuery {
  limit?: number;
  offset?: number;
  actor?: string;
  allowed?: boolean;
  orgId?: string;
  action?: string;
  resource?: string;
  from?: Date;
  to?: Date;
}

type AuditDatabase = NodePgDatabase<typeof schema>;

/** One shared predicate builder keeps primary and replica filtering identical,
 *  including the legacy context.org/context.callerOrg tenant fallback. */
function auditConditions(q: AuditQuery): SQL[] {
  const conds: SQL[] = [];
  const dec = q.allowed === undefined ? undefined : !!q.allowed;
  if (q.actor) conds.push(eq(schema.auditLog.actorId, q.actor));
  if (dec !== undefined) conds.push(eq(schema.auditLog.decision, dec));
  if (q.action) conds.push(eq(schema.auditLog.action, q.action));
  if (q.resource) conds.push(eq(schema.auditLog.resource, q.resource));
  if (q.from) conds.push(sql`${schema.auditLog.createdAt} >= ${q.from}`);
  if (q.to) conds.push(sql`${schema.auditLog.createdAt} <= ${q.to}`);
  if (q.orgId) {
    const fallback = sql`(${schema.auditLog.context}->>'org' = ${q.orgId} OR ${schema.auditLog.context}->>'callerOrg' = ${q.orgId})`;
    conds.push(or(eq(schema.auditLog.orgId, q.orgId), and(isNull(schema.auditLog.orgId), fallback))!);
  }
  return conds;
}

function auditRow(r: {
  id: string;
  createdAt: Date;
  actorType: string;
  actorId: string;
  action: string;
  resource: string;
  decision: boolean;
  orgId: string | null;
  context: any;
}): any {
  return {
    id: r.id,
    created_at: iso(r.createdAt),
    actor_type: r.actorType,
    actor_id: r.actorId,
    action: r.action,
    resource: r.resource,
    decision: r.decision,
    org_id: r.orgId,
    context: r.context,
  };
}

async function queryAuditOn(database: AuditDatabase, q: AuditQuery): Promise<any[]> {
  const lim = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const off = Math.min(Math.max(Number(q.offset) || 0, 0), 100_000);
  const conds = auditConditions(q);
  const where = conds.length ? and(...conds) : undefined;
  const rows = await database.select({
    id: schema.auditLog.id,
    createdAt: schema.auditLog.createdAt,
    actorType: schema.auditLog.actorType,
    actorId: schema.auditLog.actorId,
    action: schema.auditLog.action,
    resource: schema.auditLog.resource,
    decision: schema.auditLog.decision,
    orgId: schema.auditLog.orgId,
    context: schema.auditLog.context,
  }).from(schema.auditLog).where(where).orderBy(desc(schema.auditLog.createdAt)).limit(lim).offset(off);
  return rows.map(auditRow);
}

async function countAuditOn(database: AuditDatabase, q: AuditQuery): Promise<number> {
  const conds = auditConditions(q);
  const where = conds.length ? and(...conds) : undefined;
  const rows = await database.select({ n: sql<number>`count(*)::int` }).from(schema.auditLog).where(where);
  return Number(rows[0]?.n) || 0;
}

const auditReadCounters = {
  attempts: 0,
  replica_hits: 0,
  fallbacks: 0,
  not_in_recovery: 0,
  replica_errors: 0,
  primary_errors: 0,
};

function logAuditRead(
  operation: 'query' | 'count',
  outcome: 'replica' | 'fallback' | 'primary_error',
  startedAt: number,
  details: { reason?: 'not_in_recovery' | 'replica_error' | 'primary_error'; code?: string } = {},
): void {
  console.info(JSON.stringify({
    event: 'iam_audit_read',
    operation,
    outcome,
    duration_ms: Date.now() - startedAt,
    ...details,
    counters: { ...auditReadCounters },
  }));
}

/** Run one audit SELECT on the replica inside an explicitly read-only,
 *  bounded transaction. Any failure (including a non-replica endpoint) falls
 *  back to the unchanged primary implementation. The client handle never
 *  escapes this function, so no caller can use it for a write. */
async function withAuditReadReplica<T>(
  operation: 'query' | 'count',
  read: (database: AuditDatabase) => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  if (!readPool) return fallback();
  const startedAt = Date.now();
  auditReadCounters.attempts++;
  let client: PoolClient | null = null;
  let result!: T;
  let usedReplica = false;
  let discardClient = false;
  let reason: 'not_in_recovery' | 'replica_error' | undefined;
  let code: string | undefined;
  try {
    client = await readPool.connect();
    await client.query('BEGIN READ ONLY');
    await client.query('SET LOCAL transaction_read_only = on');
    await client.query("SET LOCAL statement_timeout = '5s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
    const recovery = await client.query<{ in_recovery: boolean }>('SELECT pg_is_in_recovery() AS in_recovery');
    if (recovery.rows[0]?.in_recovery !== true) {
      reason = 'not_in_recovery';
    } else {
      result = await read(drizzle(client, { schema }));
      await client.query('COMMIT');
      usedReplica = true;
    }
  } catch (error) {
    reason = 'replica_error';
    code = pgErrorCode(error);
    discardClient = true;
  } finally {
    if (client) {
      if (!usedReplica && !discardClient) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discardClient = true;
        }
      }
      client.release(discardClient);
    }
  }
  if (usedReplica) {
    auditReadCounters.replica_hits++;
    logAuditRead(operation, 'replica', startedAt);
    return result;
  }

  auditReadCounters.fallbacks++;
  if (reason === 'not_in_recovery') auditReadCounters.not_in_recovery++;
  if (reason === 'replica_error') auditReadCounters.replica_errors++;
  logAuditRead(operation, 'fallback', startedAt, { reason, ...(code ? { code } : {}) });
  try {
    return await fallback();
  } catch (error) {
    auditReadCounters.primary_errors++;
    logAuditRead(operation, 'primary_error', startedAt, {
      reason: 'primary_error',
      ...(pgErrorCode(error) ? { code: pgErrorCode(error) } : {}),
    });
    throw error;
  }
}

/** Audit query with filters + pagination (#32). Tenant scoping stays mandatory:
 *  callers pass their resolved orgId and can never read another tenant's rows. */
export async function queryAudit(q: AuditQuery = {}): Promise<any[]> {
  const lim = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
  const off = Math.min(Math.max(Number(q.offset) || 0, 0), 100_000);
  const dec = q.allowed === undefined ? undefined : !!q.allowed;
  if (db) {
    await ensureTables();
    return queryAuditOn(db, q);
  }
  const all: any[] = (((__mem as any).audit as any[]) || []).slice().reverse();
  const fromMs = q.from ? q.from.getTime() : -Infinity;
  const toMs = q.to ? q.to.getTime() : Infinity;
  const filtered = all.filter((a) => {
    const at = Date.parse(String(a.created_at || '')) || 0;
    return (!q.actor || a.actor_id === q.actor)
      && (dec === undefined || !!a.decision === dec)
      && (!q.action || a.action === q.action)
      && (!q.resource || a.resource === q.resource)
      && (!q.orgId || a.org_id === q.orgId || a.context?.org === q.orgId || a.context?.callerOrg === q.orgId)
      && at >= fromMs
      && at <= toMs;
  });
  return filtered.slice(off, off + lim);
}

/** Optional replica variant. Authorization must already have completed on
 *  primary; this function only executes the tenant-filtered audit SELECT. */
export async function queryAuditRead(q: AuditQuery = {}): Promise<any[]> {
  return withAuditReadReplica(
    'query',
    (database) => queryAuditOn(database, q),
    () => queryAudit(q),
  );
}

/** Count rows matching the same filters as queryAudit (paged management UI). */
export async function countAudit(q: AuditQuery = {}): Promise<number> {
  const dec = q.allowed === undefined ? undefined : !!q.allowed;
  if (db) {
    await ensureTables();
    return countAuditOn(db, q);
  }
  const all: any[] = (((__mem as any).audit as any[]) || []);
  const fromMs = q.from ? q.from.getTime() : -Infinity;
  const toMs = q.to ? q.to.getTime() : Infinity;
  return all.filter((a) => {
    const at = Date.parse(String(a.created_at || '')) || 0;
    return (!q.actor || a.actor_id === q.actor)
      && (dec === undefined || !!a.decision === dec)
      && (!q.action || a.action === q.action)
      && (!q.resource || a.resource === q.resource)
      && (!q.orgId || a.org_id === q.orgId || a.context?.org === q.orgId || a.context?.callerOrg === q.orgId)
      && at >= fromMs
      && at <= toMs;
  }).length;
}

/** Optional replica count with the same fail-open-to-primary behavior as
 *  queryAuditRead. It shares the exact primary predicate builder. */
export async function countAuditRead(q: AuditQuery = {}): Promise<number> {
  return withAuditReadReplica(
    'count',
    (database) => countAuditOn(database, q),
    () => countAudit(q),
  );
}

export async function listAudit(limit = 50, actorId?: string, allowed?: boolean, orgId?: string): Promise<any[]> {
  return queryAudit({ limit, actor: actorId, allowed, orgId });
}

/** Small aggregate used by the platform overview. */
export async function platformAuditStats(from: Date, to: Date): Promise<{
  denied: number; platformActions: number; failedLogins: number;
}> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      denied: sql<number>`count(*) filter (where ${schema.auditLog.decision} = false)::int`,
      platformActions: sql<number>`count(*) filter (where ${schema.auditLog.actorType} = 'platform-admin')::int`,
      failedLogins: sql<number>`count(*) filter (where ${schema.auditLog.action} = 'iam:auth:login' and ${schema.auditLog.decision} = false)::int`,
    }).from(schema.auditLog).where(and(
      sql`${schema.auditLog.createdAt} >= ${from}`,
      sql`${schema.auditLog.createdAt} <= ${to}`,
    ));
    return {
      denied: Number(rows[0]?.denied) || 0,
      platformActions: Number(rows[0]?.platformActions) || 0,
      failedLogins: Number(rows[0]?.failedLogins) || 0,
    };
  }
  const all: any[] = ((__mem as any).audit as any[]) || [];
  const rows = all.filter((a) => {
    const t = Date.parse(String(a.created_at || '')) || 0;
    return t >= from.getTime() && t <= to.getTime();
  });
  return {
    denied: rows.filter((a) => !a.decision).length,
    platformActions: rows.filter((a) => a.actor_type === 'platform-admin').length,
    failedLogins: rows.filter((a) => a.action === 'iam:auth:login' && !a.decision).length,
  };
}

/** Retention purge: delete audit rows older than `olderThanDays` (batched).
 *  Non-positive input is a no-op (retention disabled by default). */
export async function purgeAudit(olderThanDays: number, batch = 1000): Promise<number> {
  if (!(olderThanDays > 0) || !Number.isFinite(olderThanDays)) return 0;
  const cutoff = new Date(Date.now() - olderThanDays * 86400000);
  const lim = Math.min(Math.max(Math.floor(batch) || 1000, 1), 10000);
  if (db) {
    await ensureTables();
    // Postgres has no DELETE..LIMIT: batch via id sub-select.
    const ids = await db.select({ id: schema.auditLog.id }).from(schema.auditLog)
      .where(lt(schema.auditLog.createdAt, cutoff))
      .limit(lim);
    if (ids.length === 0) return 0;
    const rows = await db.delete(schema.auditLog)
      .where(inArray(schema.auditLog.id, ids.map((x) => x.id)))
      .returning({ id: schema.auditLog.id });
    return rows.length;
  }
  const arr: any[] = ((__mem as any).audit as any[]) || [];
  const kept = arr.filter((a) => String(a.created_at || '') >= cutoff.toISOString()).slice(-10000);
  const removed = arr.length - kept.length;
  (__mem as any).audit = kept;
  return removed;
}

export interface ServiceAccount { id: string; account_id: string; slug: string; description?: string; revoked_at?: string | null }

export async function createServiceAccount(accountId: string, slug: string, description = ''): Promise<ServiceAccount> {
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.serviceAccounts)
      .values({ accountId, slug, description })
      .returning({
        id: schema.serviceAccounts.id,
        accountId: schema.serviceAccounts.accountId,
        slug: schema.serviceAccounts.slug,
        description: schema.serviceAccounts.description,
        revokedAt: schema.serviceAccounts.revokedAt,
      });
    return { id: rows[0].id, account_id: rows[0].accountId, slug: rows[0].slug, description: rows[0].description ?? '', revoked_at: rows[0].revokedAt ? iso(rows[0].revokedAt) : null };
  }
  const dup = [...__mem.serviceAccounts.values()].find((s: any) => s.account_id === accountId && s.slug === slug);
  if (dup) throw Object.assign(new Error('service account exists'), { status: 409 });
  const sa: ServiceAccount = { id: randomUUID(), account_id: accountId, slug, description };
  __mem.serviceAccounts.set(sa.id, sa);
  return sa;
}

export async function listServiceAccounts(accountId: string): Promise<ServiceAccount[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.serviceAccounts.id,
      accountId: schema.serviceAccounts.accountId,
      slug: schema.serviceAccounts.slug,
      description: schema.serviceAccounts.description,
      revokedAt: schema.serviceAccounts.revokedAt,
    }).from(schema.serviceAccounts).where(eq(schema.serviceAccounts.accountId, accountId)).orderBy(asc(schema.serviceAccounts.slug));
    return rows.map((r) => ({ id: r.id, account_id: r.accountId, slug: r.slug, description: r.description ?? '', revoked_at: r.revokedAt ? iso(r.revokedAt) : null }));
  }
  return [...__mem.serviceAccounts.values()]
    .filter((s: any) => s.account_id === accountId)
    .map((s: any) => ({ ...s, revoked_at: s.revoked_at || null }));
}

export async function getServiceAccount(id: string): Promise<ServiceAccount | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.serviceAccounts.id,
      accountId: schema.serviceAccounts.accountId,
      slug: schema.serviceAccounts.slug,
      description: schema.serviceAccounts.description,
      revokedAt: schema.serviceAccounts.revokedAt,
    }).from(schema.serviceAccounts).where(eq(schema.serviceAccounts.id, id)).limit(1);
    return rows[0]
      ? { id: rows[0].id, account_id: rows[0].accountId, slug: rows[0].slug, description: rows[0].description ?? '', revoked_at: rows[0].revokedAt ? iso(rows[0].revokedAt) : null }
      : null;
  }
  const sa: any = __mem.serviceAccounts.get(id);
  return sa ? { ...sa, revoked_at: sa.revoked_at || null } : null;
}

/** Set/replace a user's password hash (never returns the hash to callers).
 * Password changes clear the first-login requirement by default; invite
 * acceptance explicitly preserves it until the follow-up change. */
export async function setUserPassword(
  userId: string,
  hash: string,
  options: { mustChangePassword?: boolean; passwordUpdatedAt?: Date } = {},
): Promise<boolean> {
  const passwordUpdatedAt = options.passwordUpdatedAt ?? new Date();
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.users)
      .set({ passwordHash: hash, passwordUpdatedAt, mustChangePassword: options.mustChangePassword === true })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id });
    return rows.length > 0;
  }
  const u = mem.users.get(userId);
  if (!u) return false;
  u.password_hash = hash;
  u.password_updated_at = passwordUpdatedAt.toISOString();
  u.must_change_password = options.mustChangePassword === true;
  return true;
}

/** Set the first-login password requirement without changing credentials. */
export async function setUserMustChangePassword(userId: string, mustChangePassword: boolean): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.users)
      .set({ mustChangePassword: mustChangePassword === true })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id });
    return rows.length > 0;
  }
  const u = mem.users.get(userId);
  if (!u) return false;
  u.must_change_password = mustChangePassword === true;
  return true;
}

export async function updateOrganization(
  id: string,
  patch: { displayName?: string },
): Promise<Organization | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.organizations)
      .set({
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      })
      .where(eq(schema.organizations.id, id))
      .returning({
        id: schema.organizations.id,
        slug: schema.organizations.slug,
        displayName: schema.organizations.displayName,
        kind: schema.organizations.kind,
        status: schema.organizations.status,
        suspendedAt: schema.organizations.suspendedAt,
        suspendedBy: schema.organizations.suspendedBy,
        suspendReason: schema.organizations.suspendReason,
        createdAt: schema.organizations.createdAt,
      });
    return rows[0] ? orgRow(rows[0]) : null;
  }
  const org = mem.orgs.get(id);
  if (!org) return null;
  if (patch.displayName !== undefined) org.display_name = patch.displayName;
  return org;
}

export async function updateAccount(
  id: string,
  patch: { displayName?: string },
): Promise<Account | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.accounts)
      .set({
        ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      })
      .where(eq(schema.accounts.id, id))
      .returning({
        id: schema.accounts.id,
        orgId: schema.accounts.orgId,
        slug: schema.accounts.slug,
        displayName: schema.accounts.displayName,
        status: schema.accounts.status,
        retiredAt: schema.accounts.retiredAt,
        retiredBy: schema.accounts.retiredBy,
        retireReason: schema.accounts.retireReason,
        createdAt: schema.accounts.createdAt,
      });
    return rows[0] ? accountRow(rows[0]) : null;
  }
  const account = mem.accounts.get(id);
  if (!account) return null;
  if (patch.displayName !== undefined) account.display_name = patch.displayName;
  return account;
}

export async function updateRole(
  id: string,
  patch: { description?: string },
): Promise<Role | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.roles)
      .set({
        ...(patch.description !== undefined ? { description: patch.description } : {}),
      })
      .where(eq(schema.roles.id, id))
      .returning({
        id: schema.roles.id,
        accountId: schema.roles.accountId,
        slug: schema.roles.slug,
        description: schema.roles.description,
      });
    return rows[0] ? roleRow(rows[0]) : null;
  }
  const role = mem.roles.get(id);
  if (!role) return null;
  if (patch.description !== undefined) role.description = patch.description;
  return role;
}

export async function updatePolicy(
  id: string,
  patch: { description?: string; document?: PolicyDoc },
): Promise<Policy | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.policies)
      .set({
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.document !== undefined ? { document: patch.document } : {}),
      })
      .where(eq(schema.policies.id, id))
      .returning({
        id: schema.policies.id,
        accountId: schema.policies.accountId,
        slug: schema.policies.slug,
        description: schema.policies.description,
        document: schema.policies.document,
      });
    return rows[0] ? policyRow(rows[0]) : null;
  }
  const policy = mem.policies.get(id);
  if (!policy) return null;
  if (patch.description !== undefined) policy.description = patch.description;
  if (patch.document !== undefined) policy.document = patch.document;
  return policy;
}

export async function updateUserProfile(userId: string, patch: { displayName?: string; externalSub?: string | null }): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.users).set({
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.externalSub !== undefined ? { externalSub: patch.externalSub } : {}),
    }).where(eq(schema.users.id, userId)).returning({ id: schema.users.id });
    return rows.length > 0;
  }
  const user = mem.users.get(userId);
  if (!user) return false;
  if (patch.displayName !== undefined) user.display_name = patch.displayName;
  if (patch.externalSub !== undefined) user.external_sub = patch.externalSub || undefined;
  return true;
}

/** Bump the per-user credential epoch. Every access JWT carries the epoch it
 *  was issued with; a mismatch is rejected by IAM and the gateway. */
export async function bumpAuthVersion(userId: string): Promise<number> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.users)
      .set({ authVersion: sql`${schema.users.authVersion} + 1` })
      .where(eq(schema.users.id, userId))
      .returning({ version: schema.users.authVersion });
    return Number(rows[0]?.version) || 0;
  }
  const user = mem.users.get(userId);
  if (!user) return 0;
  user.auth_version = (Number(user.auth_version) || 0) + 1;
  return user.auth_version;
}

export async function setUserActive(userId: string, active: boolean): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.users).set({ active }).where(eq(schema.users.id, userId)).returning({ id: schema.users.id });
    return rows.length > 0;
  }
  const user = mem.users.get(userId);
  if (!user) return false;
  user.active = active;
  return true;
}

export async function markEmailVerified(userId: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.users)
      .set({ emailVerified: true })
      .where(eq(schema.users.id, userId))
      .returning({ id: schema.users.id });
    return rows.length > 0;
  }
  const u = mem.users.get(userId);
  if (!u) return false;
  u.email_verified = true;
  return true;
}

/** Store a hashed single-use token (password reset or email verification). */
export async function storeOneTimeToken(
  userId: string,
  tokenHash: string,
  purpose: 'reset' | 'verify' | 'invite',
  expiresAt: Date,
): Promise<void> {
  if (db) {
    await ensureTables();
    // Invalidate any outstanding token of the same purpose for this user.
    await db.update(schema.passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(and(
        eq(schema.passwordResetTokens.userId, userId),
        eq(schema.passwordResetTokens.purpose, purpose),
        sql`${schema.passwordResetTokens.usedAt} is null`,
      ));
    await db.insert(schema.passwordResetTokens).values({ userId, tokenHash, purpose, expiresAt });
    return;
  }
  for (const rec of mem.passwordResets.values()) {
    if (rec.user_id === userId && rec.purpose === purpose && !rec.used_at) rec.used_at = new Date().toISOString();
  }
  mem.passwordResets.set(tokenHash, { user_id: userId, purpose, expires_at: expiresAt.toISOString(), used_at: null });
}

/** Atomically consume a single-use token. Returns the owning user id. */
export async function consumeOneTimeToken(
  tokenHash: string,
  purpose: 'reset' | 'verify' | 'invite',
): Promise<string | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(and(
        eq(schema.passwordResetTokens.tokenHash, tokenHash),
        eq(schema.passwordResetTokens.purpose, purpose),
        sql`${schema.passwordResetTokens.usedAt} is null`,
        sql`${schema.passwordResetTokens.expiresAt} > now()`,
      ))
      .returning({ userId: schema.passwordResetTokens.userId });
    return rows[0]?.userId ?? null;
  }
  const rec = mem.passwordResets.get(tokenHash);
  if (!rec || rec.used_at || rec.purpose !== purpose) return null;
  if (new Date(rec.expires_at).getTime() < Date.now()) return null;
  rec.used_at = new Date().toISOString();
  return rec.user_id;
}

// ---------- Org administrators ----------

/** Grant/revoke org-admin (AWS root-like, scoped to the user's own org). */
export async function setOrgAdmin(userId: string, isAdmin: boolean): Promise<User | null> {
  if (db) {
    await ensureTables();
    await db.update(schema.users).set({ isOrgAdmin: isAdmin }).where(eq(schema.users.id, userId));
    return getUserById(userId);
  }
  const u = mem.users.get(userId);
  if (!u) return null;
  u.is_org_admin = isAdmin;
  return u;
}

/** Count active organization administrators. Callers must hold the per-org
 *  guard below when using the result for a last-admin decision. */
export async function countActiveOrgAdmins(orgId: string): Promise<number> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ id: schema.users.id }).from(schema.users)
      .where(and(
        eq(schema.users.orgId, orgId),
        eq(schema.users.isOrgAdmin, true),
        eq(schema.users.active, true),
      ));
    return rows.length;
  }
  return [...mem.users.values()]
    .filter((u) => u.org_id === orgId && u.is_org_admin && u.active !== false).length;
}

/** Serialize last-admin checks with the mutation that consumes the count.
 *  Postgres uses a transaction-scoped advisory lock keyed by org; the memory
 *  fallback uses a promise-chain mutex so concurrent test requests cannot both
 *  observe two administrators. */
const orgAdminLocks = new Map<string, Promise<void>>();
async function withOrgAdminLock<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
  if (db) {
    return withTransaction(async () => {
      await db.execute(sql`select pg_advisory_xact_lock(hashtext(${`iam-org-admin:${orgId}`}))`);
      return fn();
    });
  }
  const previous = orgAdminLocks.get(orgId) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  orgAdminLocks.set(orgId, previous.then(() => gate));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

export type GuardedAdminResult =
  | { ok: true; user: User | null }
  | { ok: false; reason: 'not_found' | 'last_admin' };

/** Change org-admin membership without ever removing the last active admin. */
export async function setOrgAdminGuarded(userId: string, isAdmin: boolean): Promise<GuardedAdminResult> {
  const initial = await getUserById(userId);
  if (!initial) return { ok: false, reason: 'not_found' };
  return withOrgAdminLock(initial.org_id, async () => {
    const current = await getUserById(userId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (!isAdmin && current.is_org_admin && current.active !== false) {
      if ((await countActiveOrgAdmins(current.org_id)) <= 1) {
        return { ok: false, reason: 'last_admin' };
      }
    }
    if (!!current.is_org_admin !== isAdmin) {
      // The org-admin bit is carried in sessions; invalidate stale claims.
      await bumpAuthVersion(userId);
    }
    const user = await setOrgAdmin(userId, isAdmin);
    return { ok: true, user };
  });
}

/** Activate/deactivate a user without ever deactivating the last active admin. */
export async function setUserActiveGuarded(userId: string, active: boolean): Promise<GuardedAdminResult> {
  const initial = await getUserById(userId);
  if (!initial) return { ok: false, reason: 'not_found' };
  return withOrgAdminLock(initial.org_id, async () => {
    const current = await getUserById(userId);
    if (!current) return { ok: false, reason: 'not_found' };
    if (!active && current.is_org_admin && current.active !== false) {
      if ((await countActiveOrgAdmins(current.org_id)) <= 1) {
        return { ok: false, reason: 'last_admin' };
      }
    }
    if (current.active === active) return { ok: true, user: current };
    if (!active) await bumpAuthVersion(userId);
    await setUserActive(userId, active);
    return { ok: true, user: await getUserById(userId) };
  });
}

/** Does the org already have at least one administrator? (bootstrap rule) */
export async function orgHasAdmin(orgId: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ id: schema.users.id }).from(schema.users)
      .where(and(eq(schema.users.orgId, orgId), eq(schema.users.isOrgAdmin, true))).limit(1);
    return rows.length > 0;
  }
  return [...mem.users.values()].some((u) => u.org_id === orgId && u.is_org_admin);
}

// ---------- Service-account roles ----------

export async function assignRoleToServiceAccount(serviceAccountId: string, roleId: string): Promise<void> {
  if (db) {
    await ensureTables();
    await db.insert(schema.serviceAccountRoles).values({ serviceAccountId, roleId }).onConflictDoNothing();
    return;
  }
  if (!mem.serviceAccountRoles.has(serviceAccountId)) mem.serviceAccountRoles.set(serviceAccountId, new Set());
  mem.serviceAccountRoles.get(serviceAccountId)!.add(roleId);
}

export async function unassignRoleFromServiceAccount(serviceAccountId: string, roleId: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.delete(schema.serviceAccountRoles)
      .where(and(eq(schema.serviceAccountRoles.serviceAccountId, serviceAccountId), eq(schema.serviceAccountRoles.roleId, roleId)))
      .returning({ roleId: schema.serviceAccountRoles.roleId });
    return rows.length > 0;
  }
  return mem.serviceAccountRoles.get(serviceAccountId)?.delete(roleId) || false;
}

export async function rolesForServiceAccount(serviceAccountId: string): Promise<Role[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.roles.id,
      accountId: schema.roles.accountId,
      slug: schema.roles.slug,
      description: schema.roles.description,
    }).from(schema.roles)
      .innerJoin(schema.serviceAccountRoles, eq(schema.serviceAccountRoles.roleId, schema.roles.id))
      .where(eq(schema.serviceAccountRoles.serviceAccountId, serviceAccountId))
      .orderBy(asc(schema.roles.slug));
    return rows.map(roleRow);
  }
  const out: Role[] = [];
  for (const rid of mem.serviceAccountRoles.get(serviceAccountId) || []) {
    const role = mem.roles.get(rid);
    if (role) out.push(role);
  }
  return out.sort((a, b) => a.slug.localeCompare(b.slug));
}

export async function policiesForServiceAccount(serviceAccountId: string): Promise<PolicyDoc[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ document: schema.policies.document })
      .from(schema.policies)
      .innerJoin(schema.rolePolicies, eq(schema.rolePolicies.policyId, schema.policies.id))
      .innerJoin(schema.serviceAccountRoles, eq(schema.serviceAccountRoles.roleId, schema.rolePolicies.roleId))
      .where(eq(schema.serviceAccountRoles.serviceAccountId, serviceAccountId));
    return rows.map((x) => x.document as PolicyDoc);
  }
  const docs: PolicyDoc[] = [];
  for (const rid of mem.serviceAccountRoles.get(serviceAccountId) || []) {
    for (const pid of mem.rolePolicies.get(rid) || []) {
      const p = mem.policies.get(pid);
      if (p) docs.push(p.document);
    }
  }
  return docs;
}

// ---------- platform administrators / cross-tenant read models ----------

function platformAdminRow(r: any): PlatformAdmin {
  return {
    user_id: String(r.userId ?? r.user_id),
    role: (r.role || 'auditor') as PlatformAdmin['role'],
    granted_by: r.grantedBy ?? r.granted_by ?? null,
    granted_at: iso(r.grantedAt ?? r.granted_at),
    revoked_at: iso(r.revokedAt ?? r.revoked_at) ?? null,
    reason: r.reason || '',
  };
}

export async function getPlatformAdmin(userId: string): Promise<PlatformAdmin | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select().from(schema.platformAdmins)
      .where(eq(schema.platformAdmins.userId, userId)).limit(1);
    return rows[0] ? platformAdminRow(rows[0]) : null;
  }
  return mem.platformAdmins.get(userId) || null;
}

export async function listPlatformAdmins(): Promise<PlatformAdmin[]> {
  if (db) {
    await ensureTables();
    const rows = await db.select().from(schema.platformAdmins).orderBy(asc(schema.platformAdmins.grantedAt));
    return rows.map(platformAdminRow);
  }
  return [...mem.platformAdmins.values()].sort((a, b) => String(a.granted_at || '').localeCompare(String(b.granted_at || '')));
}

export async function grantPlatformAdmin(input: {
  userId: string; role: PlatformAdmin['role']; grantedBy?: string | null; reason?: string;
}): Promise<PlatformAdmin> {
  const role = ['owner', 'operator', 'auditor'].includes(input.role) ? input.role : 'auditor';
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.platformAdmins).values({
      userId: input.userId,
      role,
      grantedBy: input.grantedBy ?? null,
      reason: (input.reason || '').slice(0, 500),
    }).onConflictDoUpdate({
      target: schema.platformAdmins.userId,
      set: {
        role,
        grantedBy: input.grantedBy ?? null,
        grantedAt: sql`now()`,
        revokedAt: null,
        reason: (input.reason || '').slice(0, 500),
      },
    }).returning();
    return platformAdminRow(rows[0]);
  }
  const rec: PlatformAdmin = {
    user_id: input.userId,
    role,
    granted_by: input.grantedBy ?? null,
    granted_at: new Date().toISOString(),
    revoked_at: null,
    reason: (input.reason || '').slice(0, 500),
  };
  mem.platformAdmins.set(input.userId, rec);
  return rec;
}

export type PlatformAdminGuardResult =
  | { ok: true; admin: PlatformAdmin }
  | { ok: false; reason: 'last_owner' | 'not_found' };

/** Grant/demote with a transaction-scoped last-owner check. The advisory lock
 *  (or memory mutex) spans the count and the mutation, so two concurrent
 *  demotions cannot both observe two owners. */
export async function grantPlatformAdminGuarded(input: {
  userId: string;
  role: PlatformAdmin['role'];
  grantedBy?: string | null;
  reason?: string;
}): Promise<PlatformAdminGuardResult> {
  return withOrgAdminLock('__platform_owners__', async () => {
    const role = ['owner', 'operator', 'auditor'].includes(input.role) ? input.role : 'auditor';
    const previous = await getPlatformAdmin(input.userId);
    if (previous && !previous.revoked_at && previous.role === 'owner' && role !== 'owner'
        && (await countActivePlatformOwners()) <= 1) {
      return { ok: false, reason: 'last_owner' } as const;
    }
    return {
      ok: true,
      admin: await grantPlatformAdmin({ ...input, role }),
    } as const;
  });
}

/** Revoke with the same last-owner invariant as grant/demote. */
export async function revokePlatformAdminGuarded(userId: string): Promise<PlatformAdminGuardResult> {
  return withOrgAdminLock('__platform_owners__', async () => {
    const current = await getPlatformAdmin(userId);
    if (!current || current.revoked_at) return { ok: false, reason: 'not_found' } as const;
    if (current.role === 'owner' && (await countActivePlatformOwners()) <= 1) {
      return { ok: false, reason: 'last_owner' } as const;
    }
    const ok = await revokePlatformAdmin(userId);
    if (!ok) return { ok: false, reason: 'not_found' } as const;
    return { ok: true, admin: { ...current, revoked_at: new Date().toISOString() } } as const;
  });
}

export async function revokePlatformAdmin(userId: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.platformAdmins)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(schema.platformAdmins.userId, userId), isNull(schema.platformAdmins.revokedAt)))
      .returning({ userId: schema.platformAdmins.userId });
    return rows.length > 0;
  }
  const rec = mem.platformAdmins.get(userId);
  if (!rec || rec.revoked_at) return false;
  rec.revoked_at = new Date().toISOString();
  return true;
}

/** Count owners that can actually sign in (active user rows). An owner row for
 *  an unclaimed/inactive account must not satisfy last-owner protection. */
export async function countActivePlatformOwners(): Promise<number> {
  if (db) {
    await ensureTables();
    const rows = await db.select({ n: sql<number>`count(*)::int` })
      .from(schema.platformAdmins)
      .innerJoin(schema.users, eq(schema.users.id, schema.platformAdmins.userId))
      .where(and(
        eq(schema.platformAdmins.role, 'owner'),
        isNull(schema.platformAdmins.revokedAt),
        eq(schema.users.active, true),
      ));
    return Number(rows[0]?.n) || 0;
  }
  return [...mem.platformAdmins.values()].filter((r) => {
    if (r.role !== 'owner' || r.revoked_at) return false;
    return mem.users.get(r.user_id)?.active !== false;
  }).length;
}

export async function registerPlatformStepUp(input: {
  jti: string; userId: string; sessionJti: string; action: string; expiresAt: Date;
}): Promise<void> {
  if (db) {
    await ensureTables();
    await db.insert(schema.platformStepUps).values({
      jti: input.jti,
      userId: input.userId,
      sessionJti: input.sessionJti,
      action: input.action,
      expiresAt: input.expiresAt,
    });
    // Best-effort cleanup; never blocks issuance of a fresh proof.
    await db.delete(schema.platformStepUps).where(lt(schema.platformStepUps.expiresAt, new Date())).catch(() => undefined);
    return;
  }
  mem.platformStepUps.set(input.jti, {
    user_id: input.userId,
    session_jti: input.sessionJti,
    action: input.action,
    expires_at: input.expiresAt.toISOString(),
    used_at: null,
  });
}

/** Atomically consume a step-up proof. False means missing, wrong session,
 *  wrong action, expired, or already used. */
export async function consumePlatformStepUp(input: {
  jti: string; userId: string; sessionJti: string; action: string;
}): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.platformStepUps)
      .set({ usedAt: new Date() })
      .where(and(
        eq(schema.platformStepUps.jti, input.jti),
        eq(schema.platformStepUps.userId, input.userId),
        eq(schema.platformStepUps.sessionJti, input.sessionJti),
        eq(schema.platformStepUps.action, input.action),
        isNull(schema.platformStepUps.usedAt),
        sql`${schema.platformStepUps.expiresAt} > now()`,
      ))
      .returning({ jti: schema.platformStepUps.jti });
    return rows.length > 0;
  }
  const rec = mem.platformStepUps.get(input.jti);
  if (!rec || rec.used_at) return false;
  if (rec.user_id !== input.userId || rec.session_jti !== input.sessionJti || rec.action !== input.action) return false;
  if (new Date(rec.expires_at).getTime() <= Date.now()) return false;
  rec.used_at = new Date().toISOString();
  return true;
}

export interface PlatformOrgCounts {
  accounts: number;
  users: number;
  activeUsers: number;
  orgAdmins: number;
}

export interface PlatformOrgListItem extends Organization {
  counts: PlatformOrgCounts;
}

export async function listPlatformOrganizations(opts: {
  q?: string; limit?: number; offset?: number;
} = {}): Promise<{ items: PlatformOrgListItem[]; total: number }> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || 50), 1), 200);
  const offset = Math.min(Math.max(Math.floor(Number(opts.offset) || 0), 0), 100_000);
  const q = String(opts.q || '').trim().slice(0, 200);
  if (db) {
    await ensureTables();
    const where = and(
      eq(schema.organizations.kind, 'tenant'),
      q ? or(ilike(schema.organizations.slug, `%${q}%`), ilike(schema.organizations.displayName, `%${q}%`)) : undefined,
    );
    const totalRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.organizations).where(where);
    const rows = await db.select({
      id: schema.organizations.id,
      slug: schema.organizations.slug,
      displayName: schema.organizations.displayName,
      kind: schema.organizations.kind,
      status: schema.organizations.status,
      suspendedAt: schema.organizations.suspendedAt,
      suspendedBy: schema.organizations.suspendedBy,
      suspendReason: schema.organizations.suspendReason,
      createdAt: schema.organizations.createdAt,
    }).from(schema.organizations).where(where)
      .orderBy(desc(schema.organizations.createdAt)).limit(limit).offset(offset);
    const ids = rows.map((r) => r.id);
    const counts = new Map<string, PlatformOrgCounts>();
    for (const id of ids) counts.set(id, { accounts: 0, users: 0, activeUsers: 0, orgAdmins: 0 });
    if (ids.length) {
      const accRows = await db.select({
        orgId: schema.accounts.orgId, n: sql<number>`count(*)::int`,
      }).from(schema.accounts).where(inArray(schema.accounts.orgId, ids)).groupBy(schema.accounts.orgId);
      for (const r of accRows) {
        const c = counts.get(r.orgId);
        if (c) c.accounts = Number(r.n) || 0;
      }
      const userRows = await db.select({
        orgId: schema.users.orgId,
        total: sql<number>`count(*)::int`,
        active: sql<number>`count(*) filter (where ${schema.users.active})::int`,
        admins: sql<number>`count(*) filter (where ${schema.users.isOrgAdmin})::int`,
      }).from(schema.users).where(inArray(schema.users.orgId, ids)).groupBy(schema.users.orgId);
      for (const r of userRows) {
        const c = counts.get(r.orgId);
        if (c) {
          c.users = Number(r.total) || 0;
          c.activeUsers = Number(r.active) || 0;
          c.orgAdmins = Number(r.admins) || 0;
        }
      }
    }
    return {
      items: rows.map((r) => ({ ...orgRow(r), counts: counts.get(r.id)! })),
      total: Number(totalRows[0]?.n) || 0,
    };
  }
  const all = [...mem.orgs.values()]
    .filter((o) => (o.kind || 'tenant') === 'tenant')
    .filter((o) => !q || o.slug.includes(q) || o.display_name.toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  const page = all.slice(offset, offset + limit);
  return {
    items: page.map((o) => {
      const users = [...mem.users.values()].filter((u) => u.org_id === o.id);
      return {
        ...o,
        counts: {
          accounts: [...mem.accounts.values()].filter((a) => a.org_id === o.id).length,
          users: users.length,
          activeUsers: users.filter((u) => u.active !== false).length,
          orgAdmins: users.filter((u) => u.is_org_admin).length,
        },
      };
    }),
    total: all.length,
  };
}

export async function getPlatformOrganization(orgId: string): Promise<{
  organization: Organization; accounts: Account[]; counts: PlatformOrgCounts; admins: User[];
} | null> {
  const org = await getOrgById(orgId);
  if (!org || (org.kind || 'tenant') !== 'tenant') return null;
  const accounts = await listAccounts(orgId);
  const users = await listUsers(orgId);
  return {
    organization: org,
    accounts,
    admins: users.filter((u) => u.is_org_admin),
    counts: {
      accounts: accounts.length,
      users: users.length,
      activeUsers: users.filter((u) => u.active !== false).length,
      orgAdmins: users.filter((u) => u.is_org_admin).length,
    },
  };
}


/** Reversible organization lifecycle. Returns the updated row or null. */
export async function setOrganizationStatus(
  orgId: string,
  status: 'active' | 'suspended',
  actorId: string,
  reason = '',
): Promise<Organization | null> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.organizations).set({
      status,
      suspendedAt: status === 'suspended' ? new Date() : null,
      suspendedBy: status === 'suspended' ? actorId : null,
      suspendReason: status === 'suspended' ? reason.slice(0, 500) : null,
    }).where(and(eq(schema.organizations.id, orgId), eq(schema.organizations.kind, 'tenant'))).returning({
      id: schema.organizations.id,
      slug: schema.organizations.slug,
      displayName: schema.organizations.displayName,
      kind: schema.organizations.kind,
      status: schema.organizations.status,
      suspendedAt: schema.organizations.suspendedAt,
      suspendedBy: schema.organizations.suspendedBy,
      suspendReason: schema.organizations.suspendReason,
      createdAt: schema.organizations.createdAt,
    });
    return rows[0] ? orgRow(rows[0]) : null;
  }
  const org = mem.orgs.get(orgId);
  if (!org || (org.kind || 'tenant') !== 'tenant') return null;
  org.status = status;
  org.suspended_at = status === 'suspended' ? new Date().toISOString() : undefined;
  org.suspended_by = status === 'suspended' ? actorId : undefined;
  org.suspend_reason = status === 'suspended' ? reason.slice(0, 500) : undefined;
  return org;
}

/** Identity metadata for context discovery. Load the full user separately to authenticate. */
export async function listUserRowsByEmail(email: string): Promise<Array<User & { org_slug: string; org_name: string; org_kind: string; org_status: string }>> {
  const normalized = email.trim().toLowerCase();
  if (db) {
    await ensureTables();
    const rows = await db.select({
      id: schema.users.id,
      orgId: schema.users.orgId,
      email: schema.users.email,
      displayName: schema.users.displayName,
      externalSub: schema.users.externalSub,
      mustChangePassword: schema.users.mustChangePassword,
      active: schema.users.active,
      isOrgAdmin: schema.users.isOrgAdmin,
      authVersion: schema.users.authVersion,
      orgSlug: schema.organizations.slug,
      orgName: schema.organizations.displayName,
      orgKind: schema.organizations.kind,
      orgStatus: schema.organizations.status,
    }).from(schema.users)
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.users.orgId))
      .where(sql`lower(${schema.users.email}) = ${normalized}`)
      .orderBy(asc(schema.organizations.slug));
    return rows.map((r) => ({
      ...userRow(r),
      org_slug: r.orgSlug,
      org_name: r.orgName,
      org_kind: r.orgKind,
      org_status: r.orgStatus,
    }));
  }
  const out: any[] = [];
  for (const u of mem.users.values()) {
    if (u.email.toLowerCase() !== normalized) continue;
    const org = mem.orgs.get(u.org_id);
    if (!org) continue;
    out.push({ ...publicUser(u), org_slug: org.slug, org_name: org.display_name, org_kind: org.kind || 'tenant', org_status: org.status || 'active' });
  }
  return out.sort((a, b) => a.org_slug.localeCompare(b.org_slug));
}

/** Platform control-plane view of all administrative resources in one org. */
export async function getPlatformOrganizationResources(orgId: string): Promise<any | null> {
  const org = await getOrgById(orgId);
  if (!org || (org.kind || 'tenant') !== 'tenant') return null;
  const accounts = await listAccounts(orgId);
  const users = await listUsers(orgId);
  const accountIds = accounts.map((a) => a.id);
  const roles: any[] = [];
  const policies: any[] = [];
  const keys: any[] = [];
  const serviceAccounts: any[] = [];
  if (db) {
    await ensureTables();
    if (accountIds.length) {
      const roleRows = await db.select().from(schema.roles).where(inArray(schema.roles.accountId, accountIds)).orderBy(asc(schema.roles.slug));
      roles.push(...roleRows.map((r: any) => ({ id: r.id, account_id: r.accountId, slug: r.slug, description: r.description || '' })));
      const policyRows = await db.select().from(schema.policies).where(inArray(schema.policies.accountId, accountIds)).orderBy(asc(schema.policies.slug));
      policies.push(...policyRows.map((r: any) => ({ id: r.id, account_id: r.accountId, slug: r.slug, description: r.description || '', document: r.document })));
      const keyRows = await db.select({
        id: schema.apiKeys.id, accountId: schema.apiKeys.accountId, name: schema.apiKeys.name,
        prefix: schema.apiKeys.keyPrefix, scopes: schema.apiKeys.scopes, userId: schema.apiKeys.userId,
        expiresAt: schema.apiKeys.expiresAt, revokedAt: schema.apiKeys.revokedAt, lastUsedAt: schema.apiKeys.lastUsedAt,
        createdAt: schema.apiKeys.createdAt,
      }).from(schema.apiKeys).where(inArray(schema.apiKeys.accountId, accountIds)).orderBy(desc(schema.apiKeys.createdAt));
      keys.push(...keyRows.map((r: any) => ({
        id: r.id, account_id: r.accountId, name: r.name, prefix: r.prefix, scopes: r.scopes || [],
        user_id: r.userId, expires_at: iso(r.expiresAt), revoked_at: iso(r.revokedAt), last_used_at: iso(r.lastUsedAt),
        created_at: iso(r.createdAt),
      })));
      const saRows = await db.select().from(schema.serviceAccounts).where(inArray(schema.serviceAccounts.accountId, accountIds)).orderBy(asc(schema.serviceAccounts.slug));
      serviceAccounts.push(...saRows.map((r: any) => ({ id: r.id, account_id: r.accountId, slug: r.slug, description: r.description || '', revoked_at: iso(r.revokedAt) })));
    }
  } else {
    for (const a of accounts) {
      roles.push(...[...mem.roles.values()].filter((r) => r.account_id === a.id));
      policies.push(...[...mem.policies.values()].filter((p) => p.account_id === a.id));
      keys.push(...[...mem.apiKeys.values()]
        .filter((k: any) => k.account_id === a.id)
        .map((k: any) => ({
          id: k.id,
          account_id: k.account_id,
          name: k.name,
          prefix: k.key_prefix,
          scopes: k.scopes || [],
          user_id: k.user_id || null,
          expires_at: k.expires_at || null,
          revoked_at: k.revoked_at || null,
          last_used_at: k.last_used_at || null,
          created_at: k.created_at || null,
        })));
      serviceAccounts.push(...[...__mem.serviceAccounts.values()]
        .filter((s: any) => s.account_id === a.id)
        .map((s: any) => ({ ...s, revoked_at: s.revoked_at || null })));
    }
  }
  const accountSlug = new Map(accounts.map((a) => [a.id, a.slug]));
  for (const r of [...roles, ...policies, ...keys, ...serviceAccounts]) r.account_slug = accountSlug.get(r.account_id) || '';
  return {
    organization: org,
    accounts,
    users,
    admins: users.filter((u) => u.is_org_admin),
    roles,
    policies,
    keys,
    serviceAccounts,
    counts: {
      accounts: accounts.length, users: users.length,
      activeUsers: users.filter((u) => u.active !== false).length,
      orgAdmins: users.filter((u) => u.is_org_admin).length,
    },
  };
}

/** Revoke a service account without deleting its audit history. */
export async function revokeServiceAccount(id: string): Promise<boolean> {
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.serviceAccounts)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.serviceAccounts.id, id), isNull(schema.serviceAccounts.revokedAt)))
      .returning({ id: schema.serviceAccounts.id });
    return rows.length > 0;
  }
  const sa: any = __mem.serviceAccounts.get(id);
  if (!sa || sa.revoked_at) return false;
  sa.revoked_at = new Date().toISOString();
  return true;
}


export interface PlatformAccountRow {
  id: string; org_id: string; org_slug: string; org_name: string; slug: string; display_name: string; status?: string; created_at?: string;
}

export async function listPlatformAccounts(opts: { q?: string; orgId?: string; limit?: number; offset?: number } = {}): Promise<{ items: PlatformAccountRow[]; total: number }> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || 50), 1), 200);
  const offset = Math.min(Math.max(Math.floor(Number(opts.offset) || 0), 0), 100_000);
  const q = String(opts.q || '').trim().slice(0, 200);
  if (db) {
    await ensureTables();
    const conds = [eq(schema.organizations.kind, 'tenant')];
    if (opts.orgId) conds.push(eq(schema.accounts.orgId, opts.orgId));
    if (q) conds.push(or(ilike(schema.accounts.slug, `%${q}%`), ilike(schema.accounts.displayName, `%${q}%`))!);
    const where = and(...conds);
    const total = await db.select({ n: sql<number>`count(*)::int` }).from(schema.accounts)
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.accounts.orgId)).where(where);
    const rows = await db.select({
      id: schema.accounts.id, orgId: schema.accounts.orgId, orgSlug: schema.organizations.slug,
      orgName: schema.organizations.displayName, slug: schema.accounts.slug,
      displayName: schema.accounts.displayName, status: schema.accounts.status, createdAt: schema.accounts.createdAt,
    }).from(schema.accounts).innerJoin(schema.organizations, eq(schema.organizations.id, schema.accounts.orgId))
      .where(where).orderBy(asc(schema.organizations.slug), asc(schema.accounts.slug)).limit(limit).offset(offset);
    return {
      items: rows.map((r) => ({ id: r.id, org_id: r.orgId, org_slug: r.orgSlug, org_name: r.orgName, slug: r.slug, display_name: r.displayName, status: r.status || 'active', created_at: iso(r.createdAt) })),
      total: Number(total[0]?.n) || 0,
    };
  }
  const rows = [...mem.accounts.values()]
    .filter((a) => (mem.orgs.get(a.org_id)?.kind || 'tenant') === 'tenant')
    .map((a) => {
      const org = mem.orgs.get(a.org_id);
      return { id: a.id, org_id: a.org_id, org_slug: org?.slug || '', org_name: org?.display_name || '', slug: a.slug, display_name: a.display_name, status: a.status || 'active' };
    })
    .filter((a) => (!opts.orgId || a.org_id === opts.orgId) && (!q || a.slug.includes(q) || a.display_name.toLowerCase().includes(q.toLowerCase())));
  return { items: rows.slice(offset, offset + limit), total: rows.length };
}

export interface PlatformUserRow {
  id: string;
  email: string;
  display_name?: string;
  org_id: string;
  org_slug?: string;
  active: boolean;
  is_org_admin: boolean;
  must_change_password: boolean;
  mfa_enabled: boolean;
  created_at?: string;
}

export async function listPlatformUsers(opts: {
  q?: string; orgId?: string; active?: boolean; isOrgAdmin?: boolean; limit?: number; offset?: number;
} = {}): Promise<{ items: PlatformUserRow[]; total: number }> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || 50), 1), 200);
  const offset = Math.min(Math.max(Math.floor(Number(opts.offset) || 0), 0), 100_000);
  const q = String(opts.q || '').trim().slice(0, 200);
  if (db) {
    await ensureTables();
    const conds = [eq(schema.organizations.kind, 'tenant')];
    if (opts.orgId) conds.push(eq(schema.users.orgId, opts.orgId));
    if (opts.active !== undefined) conds.push(eq(schema.users.active, opts.active));
    if (opts.isOrgAdmin !== undefined) conds.push(eq(schema.users.isOrgAdmin, opts.isOrgAdmin));
    if (q) conds.push(or(ilike(schema.users.email, `%${q}%`), ilike(schema.users.displayName, `%${q}%`))!);
    const where = and(...conds);
    const totalRows = await db.select({ n: sql<number>`count(*)::int` })
      .from(schema.users).innerJoin(schema.organizations, eq(schema.organizations.id, schema.users.orgId))
      .where(where);
    const rows = await db.select({
      id: schema.users.id,
      email: schema.users.email,
      displayName: schema.users.displayName,
      orgId: schema.users.orgId,
      orgSlug: schema.organizations.slug,
      active: schema.users.active,
      isOrgAdmin: schema.users.isOrgAdmin,
      mustChangePassword: schema.users.mustChangePassword,
      authVersion: schema.users.authVersion,
      createdAt: schema.users.createdAt,
    }).from(schema.users).innerJoin(schema.organizations, eq(schema.organizations.id, schema.users.orgId))
      .where(where).orderBy(asc(schema.users.email)).limit(limit).offset(offset);
    const ids = rows.map((r) => r.id);
    const mfaIds = new Set<string>();
    if (ids.length) {
      const mfaRows = await db.select({ userId: schema.userMfa.userId }).from(schema.userMfa)
        .where(and(inArray(schema.userMfa.userId, ids), eq(schema.userMfa.enabled, true)));
      for (const r of mfaRows) mfaIds.add(r.userId);
    }
    return {
      items: rows.map((r) => ({
        id: r.id,
        email: r.email,
        display_name: r.displayName ?? undefined,
        org_id: r.orgId,
        org_slug: r.orgSlug,
        active: r.active !== false,
        is_org_admin: !!r.isOrgAdmin,
        must_change_password: r.mustChangePassword === true,
        mfa_enabled: mfaIds.has(r.id),
        created_at: iso(r.createdAt),
      })),
      total: Number(totalRows[0]?.n) || 0,
    };
  }
  const orgById = new Map([...mem.orgs.values()].map((o) => [o.id, o]));
  const all = [...mem.users.values()]
    .filter((u) => (orgById.get(u.org_id)?.kind || 'tenant') === 'tenant')
    .filter((u) => !opts.orgId || u.org_id === opts.orgId)
    .filter((u) => opts.active === undefined || (u.active !== false) === opts.active)
    .filter((u) => opts.isOrgAdmin === undefined || !!u.is_org_admin === opts.isOrgAdmin)
    .filter((u) => !q || u.email.toLowerCase().includes(q.toLowerCase()) || String(u.display_name || '').toLowerCase().includes(q.toLowerCase()))
    .sort((a, b) => a.email.localeCompare(b.email));
  return {
    items: all.slice(offset, offset + limit).map((u) => ({
      id: u.id,
      email: u.email,
      display_name: u.display_name,
      org_id: u.org_id,
      org_slug: orgById.get(u.org_id)?.slug,
      active: u.active !== false,
      is_org_admin: !!u.is_org_admin,
      must_change_password: u.must_change_password === true,
      mfa_enabled: !!((__mem as any).mfa?.get?.(u.id)?.enabled),
    })),
    total: all.length,
  };
}

export async function getPlatformOverviewCounts(): Promise<{
  organizations: number; accounts: number; users: number; activeUsers: number;
  orgAdmins: number; mfaEnabledUsers: number; activeApiKeys: number; serviceAccounts: number;
}> {
  if (db) {
    await ensureTables();
    const orgRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.organizations)
      .where(eq(schema.organizations.kind, 'tenant'));
    const accRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.accounts)
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.accounts.orgId))
      .where(eq(schema.organizations.kind, 'tenant'));
    const userRows = await db.select({
      total: sql<number>`count(*)::int`,
      active: sql<number>`count(*) filter (where ${schema.users.active})::int`,
      admins: sql<number>`count(*) filter (where ${schema.users.isOrgAdmin})::int`,
    }).from(schema.users).innerJoin(schema.organizations, eq(schema.organizations.id, schema.users.orgId))
      .where(eq(schema.organizations.kind, 'tenant'));
    const mfaRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.userMfa)
      .innerJoin(schema.users, eq(schema.users.id, schema.userMfa.userId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.users.orgId))
      .where(and(eq(schema.organizations.kind, 'tenant'), eq(schema.userMfa.enabled, true)));
    const keyRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.apiKeys)
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.apiKeys.accountId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.accounts.orgId))
      .where(and(eq(schema.organizations.kind, 'tenant'), isNull(schema.apiKeys.revokedAt)));
    const saRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.serviceAccounts)
      .innerJoin(schema.accounts, eq(schema.accounts.id, schema.serviceAccounts.accountId))
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.accounts.orgId))
      .where(eq(schema.organizations.kind, 'tenant'));
    return {
      organizations: Number(orgRows[0]?.n) || 0,
      accounts: Number(accRows[0]?.n) || 0,
      users: Number(userRows[0]?.total) || 0,
      activeUsers: Number(userRows[0]?.active) || 0,
      orgAdmins: Number(userRows[0]?.admins) || 0,
      mfaEnabledUsers: Number(mfaRows[0]?.n) || 0,
      activeApiKeys: Number(keyRows[0]?.n) || 0,
      serviceAccounts: Number(saRows[0]?.n) || 0,
    };
  }
  const tenantOrgs = new Set([...mem.orgs.values()].filter((o) => (o.kind || 'tenant') === 'tenant').map((o) => o.id));
  const accounts = [...mem.accounts.values()].filter((a) => tenantOrgs.has(a.org_id));
  const users = [...mem.users.values()].filter((u) => tenantOrgs.has(u.org_id));
  return {
    organizations: tenantOrgs.size,
    accounts: accounts.length,
    users: users.length,
    activeUsers: users.filter((u) => u.active !== false).length,
    orgAdmins: users.filter((u) => u.is_org_admin).length,
    mfaEnabledUsers: users.filter((u) => !!((__mem as any).mfa?.get?.(u.id)?.enabled)).length,
    activeApiKeys: [...mem.apiKeys.values()].filter((k) => !k.revoked_at && accounts.some((a) => a.id === k.account_id)).length,
    serviceAccounts: [...mem.serviceAccounts.values()].filter((sa) => accounts.some((a) => a.id === sa.account_id)).length,
  };
}

/* ------------------------------------------------------------------ *
 * Tier-1 digital signing keys and envelope audit records.
 * ------------------------------------------------------------------ */

export interface SigningKeyRecord {
  id: string;
  org_id: string;
  name: string;
  version: number;
  algorithm: string;
  public_key_pem: string;
  encrypted_private_key: string;
  fingerprint: string;
  status: string;
  metadata: Record<string, unknown>;
  created_by?: string;
  created_at: string;
  rotated_at?: string;
  revoked_at?: string;
  revoked_by?: string;
  revoke_reason?: string;
}

export interface SigningSignatureRecord {
  id: string;
  org_id: string;
  key_id: string;
  payload_type: string;
  payload_hash: string;
  purpose?: string;
  envelope: Record<string, unknown>;
  signed_at: string;
  timestamp_status: string;
  timestamp_gen_time?: string;
  timestamp_tsa?: string;
  signer_user_id?: string;
  signer_account_id?: string;
  signer_kind: string;
  created_at: string;
}

function signingKeyRow(r: any): SigningKeyRecord {
  return {
    id: r.id,
    org_id: r.orgId,
    name: r.name,
    version: Number(r.version) || 1,
    algorithm: r.algorithm,
    public_key_pem: r.publicKeyPem,
    encrypted_private_key: r.encryptedPrivateKey,
    fingerprint: r.fingerprint,
    status: r.status || 'active',
    metadata: (r.metadata || {}) as Record<string, unknown>,
    ...(r.createdBy ? { created_by: r.createdBy } : {}),
    created_at: iso(r.createdAt) || new Date().toISOString(),
    ...(r.rotatedAt ? { rotated_at: iso(r.rotatedAt) } : {}),
    ...(r.revokedAt ? { revoked_at: iso(r.revokedAt) } : {}),
    ...(r.revokedBy ? { revoked_by: r.revokedBy } : {}),
    ...(r.revokeReason ? { revoke_reason: r.revokeReason } : {}),
  };
}

function signingSignatureRow(r: any): SigningSignatureRecord {
  return {
    id: r.id,
    org_id: r.orgId,
    key_id: r.keyId,
    payload_type: r.payloadType,
    payload_hash: r.payloadHash,
    ...(r.purpose ? { purpose: r.purpose } : {}),
    envelope: (r.envelope || {}) as Record<string, unknown>,
    signed_at: iso(r.signedAt) || new Date().toISOString(),
    timestamp_status: r.timestampStatus || 'none',
    ...(r.timestampGenTime ? { timestamp_gen_time: iso(r.timestampGenTime) } : {}),
    ...(r.timestampTsa ? { timestamp_tsa: r.timestampTsa } : {}),
    ...(r.signerUserId ? { signer_user_id: r.signerUserId } : {}),
    ...(r.signerAccountId ? { signer_account_id: r.signerAccountId } : {}),
    signer_kind: r.signerKind || 'service',
    created_at: iso(r.createdAt) || new Date().toISOString(),
  };
}

export async function createSigningKeyRecord(input: {
  id: string;
  orgId: string;
  name: string;
  algorithm: string;
  publicKeyPem: string;
  encryptedPrivateKey: string;
  fingerprint: string;
  metadata?: Record<string, unknown>;
  createdBy?: string;
}): Promise<SigningKeyRecord> {
  if (db) {
    await ensureTables();
    const maxRows = await db.select({ n: sql<number>`coalesce(max(${schema.signingKeys.version}), 0)::int` })
      .from(schema.signingKeys)
      .where(and(eq(schema.signingKeys.orgId, input.orgId), eq(schema.signingKeys.name, input.name)));
    const version = (Number(maxRows[0]?.n) || 0) + 1;
    const rows = await db.insert(schema.signingKeys).values({
      id: input.id,
      orgId: input.orgId,
      name: input.name,
      version,
      algorithm: input.algorithm,
      publicKeyPem: input.publicKeyPem,
      encryptedPrivateKey: input.encryptedPrivateKey,
      fingerprint: input.fingerprint,
      metadata: input.metadata || {},
      createdBy: input.createdBy || null,
    }).returning();
    return signingKeyRow(rows[0]);
  }
  if (!mem.orgs.has(input.orgId)) throw Object.assign(new Error('organization not found'), { status: 404 });
  const versions = [...mem.signingKeys.values()].filter((row) => row.org_id === input.orgId && row.name === input.name);
  if (versions.some((row) => row.id === input.id) || versions.some((row) => row.status === 'active')) {
    throw Object.assign(new Error('an active key with this name already exists'), { status: 409 });
  }
  const record: SigningKeyRecord = {
    id: input.id,
    org_id: input.orgId,
    name: input.name,
    version: Math.max(0, ...versions.map((row) => Number(row.version) || 0)) + 1,
    algorithm: input.algorithm,
    public_key_pem: input.publicKeyPem,
    encrypted_private_key: input.encryptedPrivateKey,
    fingerprint: input.fingerprint,
    status: 'active',
    metadata: input.metadata || {},
    ...(input.createdBy ? { created_by: input.createdBy } : {}),
    created_at: new Date().toISOString(),
  };
  mem.signingKeys.set(record.id, record);
  return record;
}

export async function getSigningKeyRecord(orgId: string, id: string, lockForSigning = false): Promise<SigningKeyRecord | null> {
  if (db) {
    await ensureTables();
    const query = db.select().from(schema.signingKeys)
      .where(and(eq(schema.signingKeys.orgId, orgId), eq(schema.signingKeys.id, id))).limit(1);
    const rows = await (lockForSigning ? query.for('share') : query);
    return rows[0] ? signingKeyRow(rows[0]) : null;
  }
  const row = mem.signingKeys.get(id);
  return row && row.org_id === orgId ? row : null;
}

export async function findActiveSigningKeyByName(orgId: string, name: string): Promise<SigningKeyRecord | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select().from(schema.signingKeys)
      .where(and(
        eq(schema.signingKeys.orgId, orgId),
        eq(schema.signingKeys.name, name),
        eq(schema.signingKeys.status, 'active'),
      ))
      .orderBy(desc(schema.signingKeys.version)).limit(1);
    return rows[0] ? signingKeyRow(rows[0]) : null;
  }
  const rows = [...mem.signingKeys.values()]
    .filter((row) => row.org_id === orgId && row.name === name && row.status === 'active')
    .sort((a, b) => Number(b.version) - Number(a.version));
  return rows[0] || null;
}

export async function listSigningKeyRecords(
  orgId: string,
  opts: { name?: string; status?: string; limit?: number; offset?: number } = {},
): Promise<{ items: SigningKeyRecord[]; total: number }> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || 50), 1), 200);
  const offset = Math.min(Math.max(Math.floor(Number(opts.offset) || 0), 0), 100_000);
  if (db) {
    await ensureTables();
    const conditions = [eq(schema.signingKeys.orgId, orgId)];
    if (opts.name) conditions.push(eq(schema.signingKeys.name, opts.name));
    if (opts.status) conditions.push(eq(schema.signingKeys.status, opts.status));
    const where = and(...conditions);
    const totalRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.signingKeys).where(where);
    const rows = await db.select().from(schema.signingKeys).where(where)
      .orderBy(desc(schema.signingKeys.createdAt)).limit(limit).offset(offset);
    return { items: rows.map(signingKeyRow), total: Number(totalRows[0]?.n) || 0 };
  }
  const rows = [...mem.signingKeys.values()]
    .filter((row) => row.org_id === orgId)
    .filter((row) => !opts.name || row.name === opts.name)
    .filter((row) => !opts.status || row.status === opts.status)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return { items: rows.slice(offset, offset + limit), total: rows.length };
}

export async function rotateSigningKeyRecord(input: {
  orgId: string;
  id: string;
  newKeyId: string;
  algorithm: string;
  publicKeyPem: string;
  encryptedPrivateKey: string;
  fingerprint: string;
  createdBy?: string;
}): Promise<SigningKeyRecord | null> {
  const now = new Date();
  if (db) {
    await ensureTables();
    return db.transaction(async (tx) => {
      const rows = await tx.select().from(schema.signingKeys)
        .where(and(eq(schema.signingKeys.orgId, input.orgId), eq(schema.signingKeys.id, input.id))).limit(1);
      const old = rows[0];
      if (!old || old.status !== 'active') return null;
      const updated = await tx.update(schema.signingKeys)
        .set({ status: 'retired', rotatedAt: now })
        .where(and(
          eq(schema.signingKeys.orgId, input.orgId),
          eq(schema.signingKeys.id, input.id),
          eq(schema.signingKeys.status, 'active'),
        ))
        .returning({ id: schema.signingKeys.id });
      if (!updated.length) return null;
      const inserted = await tx.insert(schema.signingKeys).values({
        id: input.newKeyId,
        orgId: input.orgId,
        name: old.name,
        version: Number(old.version) + 1,
        algorithm: input.algorithm,
        publicKeyPem: input.publicKeyPem,
        encryptedPrivateKey: input.encryptedPrivateKey,
        fingerprint: input.fingerprint,
        metadata: old.metadata || {},
        createdBy: input.createdBy || null,
      }).returning();
      return signingKeyRow(inserted[0]);
    });
  }
  const old = mem.signingKeys.get(input.id);
  if (!old || old.org_id !== input.orgId || old.status !== 'active') return null;
  const record: SigningKeyRecord = {
    id: input.newKeyId,
    org_id: input.orgId,
    name: old.name,
    version: Number(old.version) + 1,
    algorithm: input.algorithm,
    public_key_pem: input.publicKeyPem,
    encrypted_private_key: input.encryptedPrivateKey,
    fingerprint: input.fingerprint,
    status: 'active',
    metadata: { ...(old.metadata || {}) },
    ...(input.createdBy ? { created_by: input.createdBy } : {}),
    created_at: now.toISOString(),
  };
  old.status = 'retired';
  old.rotated_at = now.toISOString();
  mem.signingKeys.set(record.id, record);
  return record;
}

export async function revokeSigningKeyRecord(
  orgId: string,
  id: string,
  actor: string,
  reason: string,
): Promise<SigningKeyRecord | null> {
  const now = new Date();
  if (db) {
    await ensureTables();
    const rows = await db.update(schema.signingKeys).set({
      status: 'revoked',
      revokedAt: now,
      revokedBy: actor || null,
      revokeReason: reason.slice(0, 500),
    }).where(and(
      eq(schema.signingKeys.orgId, orgId),
      eq(schema.signingKeys.id, id),
      sql`${schema.signingKeys.status} <> 'revoked'`,
    )).returning();
    return rows[0] ? signingKeyRow(rows[0]) : null;
  }
  const row = mem.signingKeys.get(id);
  if (!row || row.org_id !== orgId || row.status === 'revoked') return null;
  row.status = 'revoked';
  row.revoked_at = now.toISOString();
  row.revoked_by = actor || undefined;
  row.revoke_reason = reason.slice(0, 500);
  return row;
}

export async function createSigningSignatureRecord(input: SigningSignatureRecord): Promise<SigningSignatureRecord> {
  if (db) {
    await ensureTables();
    const rows = await db.insert(schema.signingSignatures).values({
      id: input.id,
      orgId: input.org_id,
      keyId: input.key_id,
      payloadType: input.payload_type,
      payloadHash: input.payload_hash,
      purpose: input.purpose || null,
      envelope: input.envelope,
      signedAt: new Date(input.signed_at),
      timestampStatus: input.timestamp_status || 'none',
      timestampGenTime: input.timestamp_gen_time ? new Date(input.timestamp_gen_time) : null,
      timestampTsa: input.timestamp_tsa || null,
      signerUserId: input.signer_user_id || null,
      signerAccountId: input.signer_account_id || null,
      signerKind: input.signer_kind,
    }).returning();
    return signingSignatureRow(rows[0]);
  }
  mem.signingSignatures.set(input.id, input);
  return input;
}

export async function getSigningSignatureRecord(orgId: string, id: string): Promise<SigningSignatureRecord | null> {
  if (db) {
    await ensureTables();
    const rows = await db.select().from(schema.signingSignatures)
      .where(and(eq(schema.signingSignatures.orgId, orgId), eq(schema.signingSignatures.id, id))).limit(1);
    return rows[0] ? signingSignatureRow(rows[0]) : null;
  }
  const row = mem.signingSignatures.get(id);
  return row && row.org_id === orgId ? row : null;
}

export async function listSigningSignatureRecords(
  orgId: string,
  opts: { keyId?: string; payloadHash?: string; timestampStatus?: string; limit?: number; offset?: number } = {},
): Promise<{ items: SigningSignatureRecord[]; total: number }> {
  const limit = Math.min(Math.max(Math.floor(Number(opts.limit) || 50), 1), 200);
  const offset = Math.min(Math.max(Math.floor(Number(opts.offset) || 0), 0), 100_000);
  if (db) {
    await ensureTables();
    const conditions = [eq(schema.signingSignatures.orgId, orgId)];
    if (opts.keyId) conditions.push(eq(schema.signingSignatures.keyId, opts.keyId));
    if (opts.payloadHash) conditions.push(eq(schema.signingSignatures.payloadHash, opts.payloadHash));
    if (opts.timestampStatus) conditions.push(eq(schema.signingSignatures.timestampStatus, opts.timestampStatus));
    const where = and(...conditions);
    const totalRows = await db.select({ n: sql<number>`count(*)::int` }).from(schema.signingSignatures).where(where);
    const rows = await db.select().from(schema.signingSignatures).where(where)
      .orderBy(desc(schema.signingSignatures.signedAt)).limit(limit).offset(offset);
    return { items: rows.map(signingSignatureRow), total: Number(totalRows[0]?.n) || 0 };
  }
  const rows = [...mem.signingSignatures.values()]
    .filter((row) => row.org_id === orgId)
    .filter((row) => !opts.keyId || row.key_id === opts.keyId)
    .filter((row) => !opts.payloadHash || row.payload_hash === opts.payloadHash)
    .filter((row) => !opts.timestampStatus || row.timestamp_status === opts.timestampStatus)
    .sort((a, b) => String(b.signed_at).localeCompare(String(a.signed_at)));
  return { items: rows.slice(offset, offset + limit), total: rows.length };
}

export const __mem = mem;
