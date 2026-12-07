// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import './env-compat';
import express from 'express';
import cors from 'cors';
import expressRateLimit from 'express-rate-limit';
import morgan from 'morgan';
import dotenv from 'dotenv';
import { createHmac, randomUUID } from 'crypto';
import { z } from 'zod';
import {
  createOrganization, createOrganizationWithAdmin, listOrganizations, getOrgBySlug,
  createAccount, listAccounts, upsertUser, listUsers, getUserById, findUserByOrgEmail,
  createRole, createPolicy,
  attachPolicy, assignRole, detachPolicy, unassignRole, policiesForUser, useDb, deleteRole, deletePolicy,
  createServiceAccount, listServiceAccounts, getServiceAccount,
  listRoles, listPolicies, logAudit, listAudit, queryAudit, countAudit, queryAuditRead, countAuditRead, purgeAudit,
  getRoleById, getPolicyById, getAccountById, accountsForUser, getOrgById,
  policiesForRole, rolesForUser, ensureTables,
  setUserPassword, setUserMustChangePassword, markEmailVerified, storeOneTimeToken, consumeOneTimeToken,
  setUserActive, updateUserProfile, publicUser, bumpAuthVersion,
  setOrgAdmin, orgHasAdmin, assignRoleToServiceAccount, unassignRoleFromServiceAccount, rolesForServiceAccount,
  countActiveOrgAdmins, setOrgAdminGuarded, setUserActiveGuarded, pingDb,
  getPlatformAdmin, listPlatformAdmins, grantPlatformAdmin, revokePlatformAdmin,
  grantPlatformAdminGuarded, revokePlatformAdminGuarded, countActivePlatformOwners,
  registerPlatformStepUp, consumePlatformStepUp,
  listPlatformOrganizations, getPlatformOrganization, getPlatformOrganizationResources, listPlatformUsers, getPlatformOverviewCounts, platformAuditStats,
  setOrganizationStatus, setAccountStatus, listUserRowsByEmail, revokeServiceAccount, listPlatformAccounts,
  updateOrganization, updateAccount, updateRole, updatePolicy,
  createSigningKeyRecord, getSigningKeyRecord, findActiveSigningKeyByName, listSigningKeyRecords,
  rotateSigningKeyRecord, revokeSigningKeyRecord, createSigningSignatureRecord,
  getSigningSignatureRecord, listSigningSignatureRecords,
  type SigningKeyRecord, type SigningSignatureRecord,
  type PlatformAdmin, type User,
} from './db';
import {
  createScimToken, listScimTokens, revokeScimToken, verifyScimToken,
  listScimGroups, getScimGroup, createScimGroup, updateScimGroup, deleteScimGroup,
  toScimUser, toScimGroup, parseScimFilter, matchesScimFilter,
} from './scim';
import { evaluatePolicies, validatePolicyDocument } from './policy';
import {
  signAccess, newRefreshToken, storeRefresh, consumeRefresh, revokeRefresh, revokeAllRefresh,
  consumeAndRevokeRefresh, findRefreshOwner, refreshExpiry, revokeApiKey, createApiKeyRecord,
  verifyApiKey, verifyAccess, listApiKeys, findApiKeyById, signDelegated,
  listRefreshSessions, revokeRefreshById, revokeApiKeysForUser, rotateApiKey,
  signPlatformAccess, verifyPlatformAccess, signPlatformStepUp, verifyPlatformStepUp,
  createPlatformRunnerKey, verifyPlatformRunnerKey, revokePlatformRunnerKey,
  revokePlatformRunnerKeysForRunner, listPlatformRunnerKeys, normalizePlatformRunnerScopes,
  PLATFORM_RUNNER_DEFAULT_SCOPES, storeExecutionDelegation, verifyExecutionDelegation,
  revokeExecutionDelegations,
} from './tokens';
import {
  beginTotpEnrolment, checkSecondFactor, clearLoginFailures, enableTotp, getMfa, isGlobalMfaEnabled, lockRemaining, mfaEnabled,
  otpauthUrl, recordLoginFailure, regenerateRecoveryCodes, removeMfa, signMfaChallenge, verifyMfaChallenge,
  TOTP_DIGITS, TOTP_PERIOD,
} from './mfa';
import {
  buildEnvelope, describePayload, generateKeyMaterial, newSignatureId, normalizePayloadHash,
  sealPrivateKey, validateEnvelope, verifyEnvelope,
  type SignatureEnvelope, type SignaturePayloadType, type SigningAlgorithm,
} from './signing';
import {
  requestTimestamp, tsaConfigured, tsaRequired, verifyTimestamp,
  TimestampError, type TimestampInfo,
} from './timestamp';
import { consoleAccess } from './console-access';
import { decideForPrincipal, managedPolicyList, MANAGED_POLICIES, type PrincipalInput } from './authz';
import { secretsEqual, hashCandidates, withTransaction } from './db';
import {
  createHackathonRegistration, getHackathonRegistration, listHackathonRegistrations,
  updateHackathonRegistration, reviewHackathonRegistration, markHackathonApiKeySent, suggestHackathonTeams,
} from './hackathon';
import { ingestUsageEvents, listUsageEvents, purgeUsage, usageMeter, usageSummary, type UsageFilter } from './usage';
import {
  quotaDefaults, isQuotaService, listOrgQuotas, getEffectiveQuota, effectiveQuotas,
  upsertOrgQuota, deleteOrgQuota, listAllQuotas, type QuotaService,
} from './quotas';
import {
  getQuotaMeter, getQuotaMeterHealth, validateQuotaCheck, validateExecutionAdmission,
  validateStorageQuotaReservation, validateStorageLockAcquire, validateStorageLockRelease,
} from './quota-meter';
import { attachQuotaUsageToItems, effectiveQuotasWithUsage } from './quota-usage';
import { startUsageRollup } from './usage-rollup';
import { assertOidcConfig, isPublicHttpsUrl, createOidcState, exchangeCode, authorizationEndpoint, oidcSettings, OidcError } from './oidc';
import {
  OIDC_BROWSER_COOKIE, OIDC_BROWSER_COOKIE_MAX_AGE_MS, OIDC_BROWSER_COOKIE_PATH,
  newOidcBrowserToken, readOidcBrowserCookie,
} from './oidc-state';
import {
  hashPassword, verifyPassword, passwordPolicyError, newOneTimeToken,
  resetTokenExpiry, verifyTokenExpiry, inviteTokenExpiry, PASSWORD_MAX,
} from './passwords';

dotenv.config();
const PORT = Number(process.env.PORT || 4001);
const VERSION = (() => {
  const injected = String(process.env.SYNAPSEONE_BUILD_VERSION || '').trim();
  if (injected) return injected.slice(0, 128);
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../package.json').version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/**
 * Production detection. `NODE_ENV=production` is the documented switch, but a
 * deployment that forgets it (the prod compose overlay/Helm values are the only
 * places that set it) would silently fall back to dev behaviour — including
 * echoing password-reset/verification tokens in API responses. Accept the
 * common environment aliases so a live stack fails closed even then.
 */
const IS_PROD = (() => {
  if (process.env.NODE_ENV === 'production') return true;
  const env = (process.env.SYNAPSEONE_ENV ?? process.env.SYNAPSEDX_ENV ?? process.env.APP_ENV ?? process.env.ENVIRONMENT ?? '').trim().toLowerCase();
  return env === 'production' || env === 'prod';
})();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUniqueViolation(e: any): boolean {
  return e?.code === '23505' || e?.cause?.code === '23505' || /duplicate key value/i.test(String(e?.message || ''));
}

function isUuid(s: string): boolean { return UUID_RE.test(s || ''); }
/** Linear-time email sanity check (avoids CodeQL's polynomial-regex alert). */
function validScimEmail(value: string): boolean {
  if (!value || value.length > 320 || /\s/.test(value)) return false;
  const at = value.indexOf('@');
  const dot = value.lastIndexOf('.');
  return at > 0 && dot > at + 1 && dot < value.length - 1 && value.indexOf('@', at + 1) === -1;
}
function firstHeader(v: string | string[] | undefined): string {
  return Array.isArray(v) ? (v[0] || '') : (v || '');
}
/** Strip control chars / angle brackets to blunt stored-XSS via display names. */
function sanitizeName(s: string, max = 200): string {
  return String(s || '').trim().replace(/[\u0000-\u001f\u007f<>]/g, '').slice(0, max);
}
/** Cap caller-supplied audit context (DoS via 1mb JSON body full of context). */
function capContext(ctx: any, maxBytes = 8192): any {
  if (!ctx || typeof ctx !== 'object') return {};
  try {
    let raw = JSON.stringify(ctx);
    if (Buffer.byteLength(raw, 'utf8') <= maxBytes) return ctx;
    const out: any = {};
    for (const [k, v] of Object.entries(ctx)) {
      if (Buffer.byteLength(JSON.stringify(out), 'utf8') > maxBytes) break;
      const vs = String(JSON.stringify(v) || '').slice(0, 512);
      try { out[String(k).slice(0, 64)] = JSON.parse(vs); } catch { out[String(k).slice(0, 64)] = vs.slice(0, 512); }
    }
    return out;
  } catch { return {}; }
}
type PageQuery = {
  limit: number;
  offset: number;
  paged: boolean;
  q: string;
  sort: string;
  order: 'asc' | 'desc';
};

/** Parse the shared management-list query contract. Returns null on invalid
 *  input; the route answers 400 invalid_page. `paged=1` opts into the
 *  envelope, so existing clients that expect a bare array keep working. */
function pageQuery(
  req: express.Request,
  allowedSorts: string[],
  defaultSort: string,
): PageQuery | null {
  const rawLimit = req.query.limit === undefined ? 50 : Number(req.query.limit);
  const rawOffset = req.query.offset === undefined ? 0 : Number(req.query.offset);
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 200) return null;
  if (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > 100_000) return null;
  const sort = typeof req.query.sort === 'string' && req.query.sort ? String(req.query.sort) : defaultSort;
  if (!allowedSorts.includes(sort)) return null;
  const orderRaw = typeof req.query.order === 'string' ? req.query.order.toLowerCase() : 'asc';
  if (orderRaw !== 'asc' && orderRaw !== 'desc') return null;
  const paged = ['1', 'true', 'yes'].includes(String(req.query.paged ?? '').toLowerCase());
  const q = typeof req.query.q === 'string'
    ? req.query.q.trim().slice(0, 200)
    : typeof req.query.search === 'string'
      ? req.query.search.trim().slice(0, 200)
      : '';
  return { limit: rawLimit, offset: rawOffset, paged, q, sort, order: orderRaw };
}

function filterByQuery<T>(rows: T[], q: string, text: (row: T) => string): T[] {
  if (!q) return rows;
  const needle = q.toLowerCase();
  return rows.filter((row) => text(row).toLowerCase().includes(needle));
}

function sortRows<T>(
  rows: T[],
  query: PageQuery,
  selectors: Record<string, (row: T) => string | number | boolean | null | undefined>,
  tie: (row: T) => string,
): T[] {
  const selector = selectors[query.sort] || selectors[Object.keys(selectors)[0]];
  const factor = query.order === 'desc' ? -1 : 1;
  return rows.slice().sort((a, b) => {
    const av = selector(a);
    const bv = selector(b);
    let cmp = 0;
    if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
    else if (typeof av === 'boolean' && typeof bv === 'boolean') cmp = Number(av) - Number(bv);
    else cmp = String(av ?? '').localeCompare(String(bv ?? ''), undefined, { sensitivity: 'base', numeric: true });
    if (cmp === 0) cmp = tie(a).localeCompare(tie(b));
    return cmp * factor;
  });
}

function pagePayload<T>(query: PageQuery, total: number, items: T[]): any {
  if (!query.paged) return items;
  return {
    items,
    total,
    limit: query.limit,
    offset: query.offset,
    nextOffset: query.offset + items.length < total ? query.offset + items.length : null,
  };
}

function noStore(res: express.Response): void {
  res.setHeader('Cache-Control', 'no-store');
}
/** Tenant membership of the caller: account ids they may act for.
 *  Prefers the gateway-stamped header (verified principal) — but ONLY when
 *  the internal secret is configured (prod): without it, direct callers could
 *  spoof any x-synapseone-* header, so stamped values are ignored and the
 *  presented credential is always verified directly. Null = unresolvable. */
async function resolveCallerAccounts(req: express.Request, trustStamped: boolean): Promise<string[] | null> {
  if (trustStamped) {
    const stamped = firstHeader((req.headers['x-synapseone-account'] ?? req.headers['x-synapsedx-account']) as any);
    if (stamped) return [stamped];
  }
  const h = firstHeader(req.headers.authorization as any);
  if (h.startsWith('Bearer ')) {
    try {
      const claims = verifyAccess(h.slice(7));
      if (claims.account) return [claims.account];
      if (claims.sub) return await accountsForUser(claims.sub);
      return [];
    } catch {
      return null;
    }
  }
  const apiKey = firstHeader(req.headers['x-api-key'] as any);
  if (apiKey) {
    try {
      const rec = await verifyApiKey(apiKey);
      return rec?.account_id ? [rec.account_id] : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Owning org of the caller (same stamped-trust rule as accounts).
 *  Service-account (machine) tokens are strictly account-bound → null. */
async function resolveCallerOrg(req: express.Request, trustStamped: boolean): Promise<string | null> {
  if (trustStamped) {
    const so = firstHeader((req.headers['x-synapseone-org'] ?? req.headers['x-synapsedx-org']) as any);
    if (so) return so;
  }
  const h = firstHeader(req.headers.authorization as any);
  if (h.startsWith('Bearer ')) {
    try {
      const claims = verifyAccess(h.slice(7));
      if (claims.kind === 'service-account') return null;
      if (!claims.sub) return null;
      const user = await getUserById(claims.sub);
      return user?.org_id || null;
    } catch {
      return null;
    }
  }
  const apiKey = firstHeader(req.headers['x-api-key'] as any);
  if (apiKey) {
    try {
      const rec = await verifyApiKey(apiKey);
      if (!rec?.account_id) return null;
      const acc = await getAccountById(rec.account_id);
      return acc?.org_id || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** User id of the caller (same stamped-trust rule as org). Service-account
 *  tokens and API keys are machine identities → null. */
async function resolveCallerUser(req: express.Request, trustStamped: boolean): Promise<string | null> {
  if (trustStamped) {
    const su = firstHeader((req.headers['x-synapseone-user'] ?? req.headers['x-synapsedx-user']) as any);
    if (su) return su;
  }
  const h = firstHeader(req.headers.authorization as any);
  if (h.startsWith('Bearer ')) {
    try {
      const claims = verifyAccess(h.slice(7));
      if (claims.kind === 'service-account') return null;
      return claims.sub || null;
    } catch {
      return null;
    }
  }
  return null;
}

function isUserSessionClaims(claims: any): boolean {
  return !claims?.kind || claims.kind === 'user';
}

/** A user JWT must still map to an active account. Disabling or deleting a
 *  user must invalidate existing access tokens before their natural expiry. */
async function claimsUserStatus(claims: any): Promise<'ok' | 'inactive' | 'revoked' | 'org_suspended' | 'password_change_required'> {
  if (!claims) return 'revoked';
  if (claims.kind === 'service-account') {
    const sa = await getServiceAccount(String(claims.sub || ''));
    if (!sa || sa.revoked_at) return 'revoked';
    const account = claims.account ? await getAccountById(String(claims.account)) : null;
    const org = account ? await getOrgById(account.org_id) : null;
    return org && org.status === 'suspended' ? 'org_suspended' : 'ok';
  }
  if (!claims.sub) return 'revoked';
  const user = await getUserById(String(claims.sub));
  if (!user || user.active === false) return 'inactive';
  const org = await getOrgById(user.org_id);
  if (org && org.status === 'suspended') return 'org_suspended';
  // Credential epoch: logout-all/disable/MFA-reset bumps users.auth_version.
  if (Number(claims.ver || 0) !== Number(user.auth_version || 0)) return 'revoked';
  if (isUserSessionClaims(claims) && claims.pcr === true) return 'password_change_required';
  return 'ok';
}

function orgSuspendedResponse(res: express.Response): express.Response {
  return res.status(403).json({ error: 'org_suspended', message: 'This organization is suspended. Contact a platform administrator.' });
}

function passwordChangeRequiredResponse(res: express.Response): express.Response {
  noStore(res);
  return res.status(403).json({ error: 'password_change_required', message: 'Change your initial password before using protected APIs.' });
}

/** Machine credentials stay account-bound; only human login JWTs get the
 *  same-org fallback used by the bootstrap/first-token flow. */
function callerIsMachineCredential(req: express.Request, trustStamped: boolean): boolean {
  if (trustStamped) {
    const kind = firstHeader((req.headers['x-synapseone-kind'] ?? req.headers['x-synapsedx-kind']) as any);
    if (kind && kind !== 'user') return true;
  }
  if (firstHeader(req.headers['x-api-key'] as any)) return true;
  const h = firstHeader(req.headers.authorization as any);
  if (!h.startsWith('Bearer ')) return false;
  try {
    const claims = verifyAccess(h.slice(7));
    return claims.kind === 'service-account' || claims.kind === 'apikey';
  } catch {
    return false;
  }
}

/** May the caller act for `accountId`? Role-based account membership first,
 *  then same-org fallback (login JWTs carry org but no account, and fresh
 *  users hold no roles yet — without this the bootstrap flow could never mint
 *  its first token). Tenant boundary stays the org. Machine
 *  (service-account/API-key) credentials are account-bound: no org fallback. */
async function canActForAccount(req: express.Request, trustStamped: boolean, accountId: string): Promise<boolean> {
  const accounts = await resolveCallerAccounts(req, trustStamped);
  if (accounts && accounts.includes(accountId)) return true;
  if (callerIsMachineCredential(req, trustStamped)) return false;
  const org = await resolveCallerOrg(req, trustStamped);
  if (!org) return false;
  // Login JWTs carry the org but no account; account is a subordinate scope,
  // not a second tenant boundary. Sensitive key/role/policy mutations still
  // require an org admin in enforce mode.
  const acc = await getAccountById(accountId);
  return !!acc && acc.org_id === org && (acc.status || 'active') !== 'retired';
}

/** Bootstrap rule: the first user of an organization becomes its
 *  administrator (AWS root-like). Later users start with no permissions and
 *  are granted roles/managed policies by an admin. */
async function bootstrapOrgAdmin(user: User): Promise<User> {
  if (user.is_org_admin) return user;
  const org = await getOrgById(user.org_id);
  if (org?.kind === 'platform') return user;
  if (await orgHasAdmin(user.org_id)) return user;
  return (await setOrgAdmin(user.id, true)) || user;
}

/** Is the caller an administrator of `orgId`? Machine identities never are. */
async function callerIsOrgAdmin(req: express.Request, trustStamped: boolean, orgId: string): Promise<boolean> {
  const uid = await resolveCallerUser(req, trustStamped);
  if (!uid) return false;
  const u = await getUserById(uid);
  return !!u && u.org_id === orgId && !!u.is_org_admin;
}

/** May the caller act for `orgId`? Same stamped-trust rule; service-account
 *  tokens are account-scoped, never org-scoped. */
async function canActForOrg(req: express.Request, trustStamped: boolean, orgId: string): Promise<boolean> {
  const org = await resolveCallerOrg(req, trustStamped);
  return !!org && org === orgId;
}

/** Sensitive IAM mutations (roles, policies, users, keys, service accounts)
 *  need more than tenant membership. The default is audit for a safe rollout;
 *  production should set enforce. The bootstrap rule still makes the first
 *  user of an org an org admin, so a fresh tenant remains manageable. */
function sensitiveMutationMode(): 'off' | 'audit' | 'enforce' {
  const raw = String(process.env.IAM_SENSITIVE_MUTATION_MODE || 'audit').trim().toLowerCase();
  return raw === 'off' || raw === 'enforce' ? raw : 'audit';
}

async function requireSensitiveMutation(
  req: express.Request,
  res: express.Response,
  trustStamped: boolean,
  orgId: string,
  action: string,
): Promise<boolean> {
  const mode = sensitiveMutationMode();
  if (mode === 'off') return true;
  if (await callerIsOrgAdmin(req, trustStamped, orgId)) return true;
  if (mode === 'audit') {
    const actor = await resolveCallerUser(req, trustStamped);
    await logAudit({
      actor_type: actor ? 'user' : 'service',
      actor_id: actor || '',
      action: `${action}:would-deny`,
      resource: String(req.path || ''),
      decision: false,
      context: { org: orgId, mode, method: req.method, route: req.path },
    }).catch(() => undefined);
    return true;
  }
  res.status(403).json({
    error: 'org_admin_required',
    message: 'only an organization administrator can perform this operation',
  });
  return false;
}

async function orgForAccount(accountId: string): Promise<string | null> {
  const acc = await getAccountById(accountId);
  return acc?.org_id || null;
}

function platformFeatureEnabled(): boolean {
  return (process.env.PLATFORM_ADMIN_ENABLED ?? (IS_PROD ? 'false' : 'true')) === 'true';
}

/** The global kill switch overrides both platform-specific MFA settings. */
function platformMfaRequired(): boolean {
  return isGlobalMfaEnabled() && (process.env.PLATFORM_ADMIN_REQUIRE_MFA ?? 'true') === 'true';
}

function platformStepUpRequired(): boolean {
  return isGlobalMfaEnabled() && (process.env.PLATFORM_ADMIN_REQUIRE_STEP_UP ?? 'true') === 'true';
}

const PLATFORM_ROLE_RANK: Record<string, number> = { auditor: 1, operator: 2, owner: 3 };
const PLATFORM_STEP_UP_ACTIONS = new Set([
  'org:create',
  'org:account:create',
  'org:suspend',
  'org:reactivate',
  'org:role:create',
  'org:policy:create',
  'org:key:create',
  'org:key:revoke',
  'org:key:rotate',
  'org:quota:update',
  'org:service-account:revoke',
  'user:org-admin',
  'user:reset-mfa',
  'user:invite',
  'user:revoke-sessions',
  'user:disable',
  'user:enable',
  'user:unlock',
  'admin:grant',
  'admin:revoke',
  'hackathon:review',
  'hackathon:update',
  'hackathon:api-key-sent',
]);

const HACKATHON_DEFAULT_CLOSE_AT = Date.parse('2026-11-28T17:00:00.000Z'); // 00:00 UTC+7 on 29/11/2026
function hackathonCloseAt(): number {
  const raw = String(process.env.HACKATHON_REGISTRATION_CLOSE_AT || '').trim();
  const parsed = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : HACKATHON_DEFAULT_CLOSE_AT;
}

const HACKATHON_SKILLS = ['competitive-programming', 'practical-experience', 'product-experience'] as const;
const hackathonRegistrationShape = {
  registrationType: z.enum(['team', 'individual']),
  teamName: z.string().trim().min(2).max(100).nullish(),
  captainName: z.string().trim().min(2).max(100),
  captainEmail: z.string().trim().toLowerCase().email().max(320),
  captainPhone: z.string().trim().regex(/^[0-9+().\-\s]{8,20}$/),
  captainStudentId: z.string().trim().regex(/^[A-Za-z0-9._-]{3,32}$/),
  members: z.array(z.string().trim().min(2).max(100)).max(2),
  memberYears: z.array(z.number().int().min(1).max(5)).min(1).max(3),
  memberSkills: z.array(z.array(z.enum(HACKATHON_SKILLS)).max(3)).min(1).max(3),
  projectIdea: z.string().trim().max(2000).nullish(),
};
const publicHackathonRegistrationSchema = z.object({
  ...hackathonRegistrationShape,
  registrationType: z.enum(['team', 'individual']).default('team'),
  members: z.array(z.string().trim().min(2).max(100)).max(2).default([]),
  acceptedRules: z.literal(true),
  website: z.string().max(200).nullish(),
});
const adminHackathonRegistrationSchema = z.object({
  ...hackathonRegistrationShape,
  expectedUpdatedAt: z.string().datetime(),
}).strict();

function validHackathonMemberShape(input: Omit<z.infer<typeof adminHackathonRegistrationSchema>, 'expectedUpdatedAt'>): boolean {
  const expectedMembers = input.registrationType === 'team' ? input.members.length + 1 : 1;
  return input.memberYears.length === expectedMembers
    && input.memberSkills.length === expectedMembers
    && (input.registrationType === 'team'
      ? !!input.teamName && input.members.length >= 1
      : input.members.length === 0 && !input.teamName);
}

function sanitizedHackathonInput(input: Omit<z.infer<typeof adminHackathonRegistrationSchema>, 'expectedUpdatedAt'>) {
  const captainName = sanitizeName(input.captainName, 100);
  const teamName = input.registrationType === 'team' ? sanitizeName(input.teamName || '', 100) : '';
  const members = input.members.map((name) => sanitizeName(name, 100));
  if (captainName.length < 2 || (input.registrationType === 'team' && teamName.length < 2)
    || members.some((name) => name.length < 2)) return null;
  return {
    registrationType: input.registrationType,
    teamName,
    captainName,
    captainEmail: input.captainEmail,
    captainPhone: input.captainPhone,
    captainStudentId: input.captainStudentId,
    members,
    memberYears: input.memberYears,
    memberSkills: input.memberSkills,
    projectIdea: input.projectIdea ? input.projectIdea.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, '').trim() : undefined,
  };
}

/**
 * A recent login that completed a second factor can open the platform console
 * without asking for the same OTP twice in a row. The claim is signed by IAM
 * and the window is intentionally short; anything older falls back to the
 * explicit fresh-code exchange.
 */
function hasFreshLoginMfa(claims: any): boolean {
  const raw = Number(process.env.PLATFORM_FRESH_MFA_SECONDS ?? 900);
  const windowMs = Math.min(Math.max(Number.isFinite(raw) ? Math.floor(raw) : 900, 60), 3600) * 1000;
  const amr = Array.isArray(claims?.amr) ? claims.amr.map(String) : [];
  const authTime = Number(claims?.auth_time || 0) * 1000;
  return amr.some((entry: string) => entry === 'totp' || entry === 'recovery' || entry === 'mfa')
    && authTime > 0
    && Date.now() - authTime <= windowMs;
}

async function currentPlatformAdmin(
  req: express.Request,
  res: express.Response,
  minRole: 'auditor' | 'operator' | 'owner' = 'auditor',
): Promise<{ claims: any; admin: PlatformAdmin; user: User } | null> {
  if (!platformFeatureEnabled()) {
    res.status(404).json({ error: 'not_found', message: 'platform administration is disabled' });
    return null;
  }
  const h = firstHeader(req.headers.authorization as any);
  if (!h.startsWith('Bearer ')) {
    res.status(401).json({ error: 'unauthorized', message: 'platform administrator Bearer token required' });
    return null;
  }
  let claims: any;
  try {
    claims = verifyPlatformAccess(h.slice(7));
  } catch {
    await auditPlatformDenied(req, '', null, 'platform:access', 'invalid_platform_token');
    res.status(403).json({ error: 'platform_admin_required', message: 'a platform administrator token is required' });
    return null;
  }
  const admin = await getPlatformAdmin(String(claims.sub || ''));
  if (!admin || admin.revoked_at) {
    await auditPlatformDenied(req, String(claims.sub || ''), null, 'platform:access', 'admin_revoked_or_missing');
    res.status(403).json({ error: 'platform_admin_inactive', message: 'platform administrator access has been revoked' });
    return null;
  }
  const user = await getUserById(String(claims.sub));
  if (!user || user.active === false) {
    await auditPlatformDenied(req, String(claims.sub || ''), user?.org_id || null, 'platform:access', 'account_inactive');
    res.status(403).json({ error: 'platform_admin_inactive', message: 'platform administrator account is inactive' });
    return null;
  }
  // Long platform sessions remain revocable: revoking sessions/passwords bumps
  // users.auth_version, so an older token is rejected before its natural expiry.
  if (Number(claims.ver || 0) !== Number(user.auth_version || 0)) {
    await auditPlatformDenied(req, user.id, user.org_id, 'platform:access', 'session_revoked');
    res.status(403).json({ error: 'platform_session_revoked', message: 'the platform session is no longer valid; sign in again' });
    return null;
  }
  const org = await getOrgById(user.org_id);
  if (!org || (org.kind || 'tenant') !== 'platform') {
    await auditPlatformDenied(req, user.id, user.org_id, 'platform:access', 'platform_org_required');
    res.status(403).json({ error: 'platform_admin_org_required', message: 'platform administrators must belong to the platform organization' });
    return null;
  }
  const requireMfa = platformMfaRequired();
  if (requireMfa && !(await mfaEnabled(user.id))) {
    await auditPlatformDenied(req, user.id, user.org_id, 'platform:access', 'mfa_not_enabled');
    res.status(403).json({ error: 'platform_mfa_required', message: 'enable TOTP MFA before using the platform console' });
    return null;
  }
  if ((PLATFORM_ROLE_RANK[admin.role] || 0) < (PLATFORM_ROLE_RANK[minRole] || 0)) {
    await auditPlatformDenied(req, user.id, user.org_id, 'platform:access', 'role_required');
    res.status(403).json({ error: 'platform_role_required', message: `platform ${minRole} role required` });
    return null;
  }
  return { claims, admin, user };
}

/** Authorized organization contexts for one verified email. Read-only
 *  metadata; tokens are never minted here. `preferred` lets clients land a
 *  dual-role Platform Administrator in the platform console without trusting a
 *  client-side label, while the platform session still requires fresh MFA. */
async function authorizedContextsFor(user: User) {
  // Own context is always allowed. Cross-organization rows sharing this email
  // are revealed only after the caller has proven ownership of that address
  // (`email_verified`). Password login does not imply verification: a stranger
  // can self-register a victim's email with their own password.
  const emailProven = user.email_verified === true;
  const rows = emailProven ? await listUserRowsByEmail(user.email) : [user];
  const contexts: any[] = [];
  for (const row of rows) {
    if (row.active === false) continue;
    const org = await getOrgById(row.org_id);
    if (!org || org.status === 'suspended') continue;
    if (org.kind === 'platform') {
      const admin = await getPlatformAdmin(row.id);
      if (!admin || admin.revoked_at) continue;
      contexts.push({
        id: `platform:${org.id}`, type: 'platform', orgId: org.id, slug: org.slug,
        name: org.display_name, role: admin.role, userId: row.id,
      });
    } else {
      contexts.push({
        id: `tenant:${org.id}`, type: 'tenant', orgId: org.id, slug: org.slug,
        name: org.display_name, role: row.is_org_admin ? 'org_admin' : 'member', userId: row.id,
      });
    }
  }
  contexts.sort((a, b) => (a.type === b.type ? a.slug.localeCompare(b.slug) : a.type === 'platform' ? -1 : 1));
  const current = contexts.find((c) => c.orgId === user.org_id && c.userId === user.id) || null;
  const preferred = contexts.find((c) => c.type === 'platform') || current;
  return { contexts, current, preferred };
}

/** Attach authoritative context metadata to a freshly issued session. If the
 *  lookup fails we expose `contextsError` instead of silently pretending the
 *  account has no contexts (which previously routed superadmins to /dashboard). */
async function sessionWithContexts(session: Record<string, any>, user: User) {
  try {
    const { contexts, current, preferred } = await authorizedContextsFor(user);
    return { ...session, contexts, currentContext: current, preferredContext: preferred };
  } catch (e: any) {
    console.error('[iam][contexts] failed to attach session contexts:', e?.message || e);
    return { ...session, contexts: null, currentContext: null, preferredContext: null, contextsError: 'contexts_unavailable' };
  }
}

/** Resolve the platform identity for a verified user session. Platform
 *  privileges are bound to the caller's own user row: a same-email membership
 *  in another organization never upgrades into the platform organization. */
async function resolvePlatformIdentity(user: User) {
  const admin = await getPlatformAdmin(user.id);
  if (!admin || admin.revoked_at) return { status: 'platform_admin_required' as const };
  const org = await getOrgById(user.org_id);
  if (!org || (org.kind || 'tenant') !== 'platform' || org.status === 'suspended') {
    return { status: 'platform_org_required' as const };
  }
  return { status: 'ok' as const, user, admin, org };
}

async function requirePlatformStepUp(
  req: express.Request,
  res: express.Response,
  ctx: { claims: any; user: User },
  action: string,
): Promise<boolean> {
  if (!platformStepUpRequired()) return true;
  const token = firstHeader(req.headers['x-platform-step-up'] as any);
  const sessionJti = String(ctx.claims?.jti || '');
  const claims = token ? verifyPlatformStepUp(token, ctx.user.id, action, sessionJti) : null;
  if (!claims) {
    await auditPlatformDenied(req, ctx.user.id, ctx.user.org_id, action, 'step_up_required');
    res.status(403).json({ error: 'platform_step_up_required', message: 'fresh TOTP step-up verification is required for this action' });
    return false;
  }
  const consumed = await consumePlatformStepUp({
    jti: String(claims.jti),
    userId: ctx.user.id,
    sessionJti,
    action,
  });
  if (!consumed) {
    await auditPlatformDenied(req, ctx.user.id, ctx.user.org_id, action, 'step_up_replayed_or_expired');
    res.status(403).json({ error: 'platform_step_up_required', message: 'this step-up proof was already used, expired, or belongs to another session' });
    return false;
  }
  return true;
}

/** Retry a privileged audit insert, then fail closed. Used by platform and
 *  tenant administrative mutations so a lost audit row is never silent. */
async function writeAuditStrict(entry: Parameters<typeof logAudit>[0]): Promise<void> {
  let lastError: any;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await logAudit(entry);
      return;
    } catch (e: any) {
      lastError = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
  console.error('[iam][audit] privileged audit write failed:', entry.action, lastError?.message || lastError);
  throw Object.assign(new Error('privileged audit write failed'), {
    status: 503,
    code: 'audit_write_failed',
  });
}

/** Privileged platform actions must never silently succeed without their
 *  audit row. Retry transient DB failures, then fail closed with 503. */
async function auditPlatformAction(
  req: express.Request,
  actorId: string,
  action: string,
  targetOrgId?: string | null,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const entry = {
    actor_type: 'platform-admin',
    actor_id: actorId,
    action,
    resource: String(req.path || ''),
    decision: true,
    org_id: targetOrgId || null,
    context: {
      platformAdmin: true,
      ...(targetOrgId ? { targetOrg: targetOrgId } : {}),
      requestId: firstHeader(req.headers['x-request-id'] as any) || '',
      ...extra,
    },
  };
  await writeAuditStrict(entry);
}

/** Denied platform-plane attempts are security events too. A denied request
 *  remains denied even if the audit sink is degraded; log loudly for alerting. */
async function auditPlatformDenied(
  req: express.Request,
  actorId: string,
  targetOrgId: string | null | undefined,
  action: string,
  reason: string,
): Promise<void> {
  try {
    await logAudit({
      actor_type: 'user',
      actor_id: actorId || '',
      action,
      resource: String(req.path || ''),
      decision: false,
      org_id: targetOrgId || null,
      context: {
        platformAdmin: false,
        reason,
        requestId: firstHeader(req.headers['x-request-id'] as any) || '',
      },
    });
  } catch (e: any) {
    console.error('[iam][audit] denied-action audit write failed:', action, reason, e?.message || e);
  }
}

/** Issue a one-time activation code for a passwordless invited account. The
 * requirement and token are written together; callers may join this transaction. */
async function issueInvite(user: User): Promise<string | null> {
  if (user.password_hash) return null;
  const token = newOneTimeToken('invite');
  await withTransaction(async () => {
    if (!(await setUserMustChangePassword(user.id, true))) {
      throw Object.assign(new Error('user_not_found'), { status: 404 });
    }
    await storeOneTimeToken(user.id, token.hash, 'invite', inviteTokenExpiry());
  });
  user.must_change_password = true;
  return token.value;
}

function parsePlatformRange(req: express.Request, res: express.Response, defaultHours = 24): { from: Date; to: Date } | null {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - defaultHours * 3600_000);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) {
    res.status(400).json({ error: 'invalid_time', message: 'from/to must be valid ISO timestamps' });
    return null;
  }
  const span = to.getTime() - from.getTime();
  if (span <= 0 || span > 366 * 86_400_000) {
    res.status(400).json({ error: 'invalid_time', message: 'time range must be positive and at most 366 days' });
    return null;
  }
  return { from, to };
}

/** Optional OIDC org allowlist (#9): comma-separated slugs. Empty = any slug
 *  is allowed (membership rules below still apply). */
function oidcAllowedOrgs(): string[] {
  return (process.env.OIDC_ALLOWED_ORGS || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/** Resolve the org + user for an OIDC identity (#9). A brand-new slug is
 *  self-service (the org is created for the first login), but joining an
 *  EXISTING org requires an existing membership (user row for that email):
 *  an IdP login can never auto-join another tenant by guessing its slug.
 *  Returns a typed failure for the fail-closed paths. */
async function resolveOidcIdentity(
  slug: string,
  email: string,
  displayName?: string,
  externalSub?: string,
): Promise<{ user: import('./db').User } | { error: 'org_not_allowed' | 'org_membership_required' | 'reserved_org_slug'; message: string }> {
  const allowed = oidcAllowedOrgs();
  if (allowed.length && !allowed.includes(slug)) {
    return { error: 'org_not_allowed', message: `organization '${slug}' is not in OIDC_ALLOWED_ORGS` };
  }
  let org = await getOrgBySlug(slug);
  if (!org) {
    if (slug.toLowerCase() === (process.env.PLATFORM_ORG_SLUG || 'synapseone-platform').toLowerCase()) {
      return { error: 'reserved_org_slug', message: 'This organization slug is reserved for platform administration.' };
    }
    try {
      // The first identity that creates an organization is its administrator.
      const created = await createOrganizationWithAdmin(slug, slug, email, displayName, externalSub);
      return { user: created.admin };
    } catch (e: any) {
      // Lost a concurrent-create race → fall back to the membership rule.
      org = await getOrgBySlug(slug);
      if (!org) throw e;
    }
  }
  const existing = await findUserByOrgEmail(org.id, email);
  if (!existing) {
    return {
      error: 'org_membership_required',
      message: 'Your IdP identity is not a member of this organization. Ask an admin to invite you, or start a new organization.',
    };
  }
  // Keep the external identifier set at provisioning, including SCIM external IDs.
  return { user: await upsertUser(org.id, email, displayName) };
}
export function isDevLoginEnabled(): boolean {
  if (IS_PROD) return false; // fail-closed in production regardless of env
  return (process.env.IAM_ALLOW_DEV_LOGIN || 'true') === 'true';
}
export function isDemoCallbackEnabled(): boolean {
  if (IS_PROD) return false;
  return (process.env.IAM_ALLOW_OIDC_DEMO_CALLBACK || 'true') === 'true';
}

/** First-party registration is opt-out; production operators can disable it. */
export function isRegistrationEnabled(): boolean {
  return (process.env.IAM_REGISTRATION_ENABLED ?? 'true') !== 'false';
}

/** Whether self-service registration may create a brand-new organization. */
export function registrationAllowsNewOrgs(): boolean {
  return (process.env.IAM_REGISTRATION_ALLOW_NEW_ORGS ?? 'true') !== 'false';
}

/** Dev-only convenience: return reset/verification tokens in the response
 *  (there is no mailer wired by default). Opt-in: a deployment must set
 *  `IAM_EXPOSE_LIFECYCLE_TOKENS=true` explicitly, so an unset/typo'd env can
 *  never hand a reset token to an unauthenticated caller. Forced off in prod. */
export function exposesLifecycleTokens(): boolean {
  if (IS_PROD) return false;
  return process.env.IAM_EXPOSE_LIFECYCLE_TOKENS === 'true';
}

/** Issue an access+refresh pair for a user (login/register/refresh). */
async function issueSession(
  user: { id: string; email: string; org_id: string; password_hash?: string; must_change_password?: boolean; auth_version?: number; is_org_admin?: boolean },
  options: { amr?: string[]; authTime?: number; mustChangePassword?: boolean } = {},
): Promise<{ accessToken: string; expiresIn: number; refreshToken: string; mustChangePassword: boolean; user: unknown }> {
  const roles = await rolesForUser(user.id).then((rows) => rows.map((r) => r.slug).slice(0, 50)).catch(() => []);
  const mustChangePassword = options.mustChangePassword ?? (!!user.password_hash && user.must_change_password === true);
  const { token, expiresIn } = signAccess({
    sub: user.id,
    email: user.email,
    org: user.org_id,
    ver: Number(user.auth_version) || 0,
    pcr: mustChangePassword,
    adm: user.is_org_admin === true,
    ...(roles.length ? { roles } : {}),
    ...(options.amr && options.amr.length ? { amr: options.amr } : {}),
    ...(options.authTime ? { auth_time: options.authTime } : {}),
  });
  const rt = newRefreshToken();
  await storeRefresh(user.id, rt.hash, refreshExpiry(), mustChangePassword);
  return { accessToken: token, expiresIn, refreshToken: rt.value, mustChangePassword, user: publicUser(user as User) };
}

function sendLocked(res: express.Response, seconds: number) {
  res.setHeader('Retry-After', String(seconds));
  return res.status(429).json({
    error: 'account_locked',
    message: 'Too many failed sign-in attempts. Try again later or ask an administrator to unlock the account.',
    retryAfter: seconds,
  });
}

function sendMfaChallenge(res: express.Response, userId: string, method: string) {
  noStore(res);
  return res.status(401).json({
    error: 'mfa_required',
    message: 'Enter the code from your authenticator app',
    ...signMfaChallenge(userId, method),
    methods: ['totp', 'recovery'],
  });
}

function sendMfaDisabled(res: express.Response) {
  noStore(res);
  return res.status(403).json({ error: 'mfa_disabled', message: 'MFA is disabled by the server administrator.' });
}

/** Self-service MFA calls need a real user session (not a key or delegated token). */
async function requireUserCaller(req: express.Request, res: express.Response): Promise<User | null> {
  const h = firstHeader(req.headers.authorization as any);
  if (!h.startsWith('Bearer ')) {
    res.status(401).json({ error: 'unauthorized', message: 'Bearer token required' });
    return null;
  }
  let claims: any;
  try {
    claims = verifyAccess(h.slice(7));
  } catch {
    res.status(401).json({ error: 'invalid_token' });
    return null;
  }
  if (claims.kind && claims.kind !== 'user') {
    res.status(403).json({ error: 'mfa_requires_user', message: 'Only a signed-in user can manage their own MFA' });
    return null;
  }
  const user = await getUserById(claims.sub);
  if (!user) {
    res.status(404).json({ error: 'user_not_found' });
    return null;
  }
  if (user.active === false) {
    res.status(401).json({ error: 'account_deactivated', message: 'This account has been deactivated.' });
    return null;
  }
  const callerOrg = await getOrgById(user.org_id);
  if (callerOrg && callerOrg.status === 'suspended') {
    orgSuspendedResponse(res);
    return null;
  }
  if (Number(claims.ver || 0) !== Number(user.auth_version || 0)) {
    res.status(401).json({ error: 'token_revoked', message: 'This session was revoked. Sign in again.' });
    return null;
  }
  return user;
}

/** Resolve the security subject of an org-admin action on another user. */
async function orgAdminTarget(req: express.Request, res: express.Response, trustStamped: boolean): Promise<User | null> {
  if (!isUuid(req.params.userId)) {
    res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    return null;
  }
  const user = await getUserById(req.params.userId);
  if (!user) {
    res.status(404).json({ error: 'user_not_found' });
    return null;
  }
  if (!(await canActForOrg(req, trustStamped, user.org_id))) {
    res.status(403).json({ error: 'forbidden', message: 'user belongs to another tenant' });
    return null;
  }
  if (!(await callerIsOrgAdmin(req, trustStamped, user.org_id))) {
    res.status(403).json({ error: 'org_admin_required', message: 'only an organization administrator can do this' });
    return null;
  }
  return user;
}

/** Resolve a service identity from a Bearer service-account token or API key.
 *  User JWTs cannot call the delegated-exchange endpoint. */
async function resolveServiceIdentity(req: express.Request): Promise<
  { ok: true; kind: 'service-account' | 'apikey'; id: string; accountId: string; orgId: string | null; scopes: string[] }
  | { ok: false; error: string; status: number; message: string }
> {
  const h = firstHeader(req.headers.authorization as any);
  if (h.startsWith('Bearer ')) {
    let claims: any;
    try {
      claims = verifyAccess(h.slice(7));
    } catch {
      return { ok: false, error: 'invalid_token', status: 401, message: 'Bearer token is invalid or expired' };
    }
    if (claims.kind !== 'service-account') {
      return {
        ok: false,
        error: 'exchange_requires_service_credential',
        status: 403,
        message: 'Only a service-account token or API key may exchange for a delegated user token',
      };
    }
    if (!claims.account) {
      return { ok: false, error: 'service_account_unbound', status: 403, message: 'Service account has no account binding' };
    }
    const sa = await getServiceAccount(String(claims.sub || ''));
    if (!sa || sa.revoked_at) {
      return { ok: false, error: 'service_account_revoked', status: 403, message: 'Service account is revoked or missing' };
    }
    const acc = await getAccountById(String(claims.account));
    if (!acc) {
      return { ok: false, error: 'service_account_unbound', status: 403, message: 'Service account account binding no longer exists' };
    }
    if (sa.account_id !== acc.id) {
      return { ok: false, error: 'service_account_binding_changed', status: 403, message: 'Service account account binding no longer matches its token' };
    }
    const org = await getOrgById(acc.org_id);
    if (!org || org.status === 'suspended') {
      return { ok: false, error: 'org_suspended', status: 403, message: 'This organization is suspended or missing' };
    }
    return {
      ok: true,
      kind: 'service-account',
      id: sa.id,
      accountId: acc.id,
      orgId: acc.org_id,
      scopes: Array.isArray(claims.scopes) ? claims.scopes : [],
    };
  }
  const apiKey = firstHeader(req.headers['x-api-key'] as any);
  if (apiKey) {
    const rec = await verifyApiKey(apiKey);
    if (!rec) return { ok: false, error: 'invalid_api_key', status: 401, message: 'API key is invalid or expired' };
    // Only account-level keys minted by an operator may exchange. A user-bound
    // key carries that member's authority and must never self-delegate into a
    // different identity (even the same user or an org admin).
    if (rec.user_id) {
      return { ok: false, error: 'exchange_requires_account_key', status: 403, message: 'User-bound API keys cannot exchange for delegated user tokens' };
    }
    const acc = await getAccountById(rec.account_id);
    if (!acc) {
      return { ok: false, error: 'account_not_found', status: 403, message: 'API key account no longer exists' };
    }
    const org = await getOrgById(acc.org_id);
    if (!org || org.status === 'suspended') {
      return { ok: false, error: 'org_suspended', status: 403, message: 'This organization is suspended or missing' };
    }
    return {
      ok: true,
      kind: 'apikey',
      id: `apikey:${rec.account_id}`,
      accountId: rec.account_id,
      orgId: acc.org_id,
      scopes: rec.scopes || [],
    };
  }
  return {
    ok: false,
    error: 'credential_required',
    status: 401,
    message: 'Provide a service-account Bearer token or an X-API-Key',
  };
}

function scopesSubset(requested: string[], caller: string[]): boolean {
  if (caller.includes('*')) return true;
  return requested.every((s) => caller.includes(s));
}

/** Effective scopes of the caller: the stamped header (trusted only with the
 *  internal secret) or the verified credential itself. */
async function resolveCallerScopes(req: express.Request, trustStamped: boolean): Promise<string[]> {
  const stamped = firstHeader((req.headers['x-synapseone-scopes'] ?? req.headers['x-synapsedx-scopes']) as any);
  if (trustStamped && stamped) return stamped.split(',').map((s) => s.trim()).filter(Boolean);
  const h = firstHeader(req.headers.authorization as any);
  if (h.startsWith('Bearer ')) {
    try {
      return verifyAccess(h.slice(7)).scopes || [];
    } catch {
      return [];
    }
  }
  const apiKey = firstHeader(req.headers['x-api-key'] as any);
  if (apiKey) {
    try {
      return (await verifyApiKey(apiKey))?.scopes || [];
    } catch {
      return [];
    }
  }
  return [];
}
/** Tiny in-memory rate limiter (no Redis dep): per-IP token bucket. */
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, windowMs).unref?.();
  void timer;
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const ip = String(req.ip || req.socket?.remoteAddress || 'anon').slice(0, 64);
    const now = Date.now();
    const cur = hits.get(ip);
    if (!cur || cur.reset < now) { hits.set(ip, { n: 1, reset: now + windowMs }); return next(); }
    cur.n++;
    if (cur.n > max) return res.status(429).json({ error: 'rate_limited', message: 'Too many requests, slow down' });
    return next();
  };
}

const USAGE_MAX_RANGE_MS = 366 * 86_400_000;
type UsageQueryFilter = Omit<UsageFilter, 'orgId'>;

/** Parse + validate the shared usage query parameters (summary + events). */
function parseUsageFilter(req: express.Request): { filter?: UsageQueryFilter; error?: string } {
  const now = Date.now();
  const toRaw = typeof req.query.to === 'string' ? req.query.to : '';
  const fromRaw = typeof req.query.from === 'string' ? req.query.from : '';
  const to = toRaw ? new Date(toRaw) : new Date(now);
  const from = fromRaw ? new Date(fromRaw) : new Date(to.getTime() - 86_400_000);
  if (!Number.isFinite(to.getTime()) || !Number.isFinite(from.getTime())) {
    return { error: 'from/to must be valid ISO timestamps' };
  }
  if (from.getTime() >= to.getTime()) return { error: 'from must be before to' };
  if (to.getTime() - from.getTime() > USAGE_MAX_RANGE_MS) {
    return { error: 'range must be at most 366 days' };
  }

  const filter: UsageQueryFilter = { from, to };
  if (req.query.feature !== undefined) {
    const feature = String(req.query.feature).trim().toLowerCase();
    if (!/^[a-z0-9-]{1,64}$/.test(feature)) return { error: 'feature must match ^[a-z0-9-]{1,64}$' };
    filter.feature = feature;
  }
  if (req.query.accountId !== undefined) {
    const accountId = String(req.query.accountId);
    if (!isUuid(accountId)) return { error: 'accountId must be a UUID' };
    filter.accountId = accountId;
  }
  if (req.query.actor !== undefined) {
    const actor = String(req.query.actor);
    if (!isUuid(actor)) return { error: 'actor must be a UUID' };
    filter.actor = actor;
  }
  if (req.query.method !== undefined) {
    const method = String(req.query.method).trim().toUpperCase();
    if (!/^[A-Z]{1,16}$/.test(method)) return { error: 'method must be a valid HTTP method' };
    filter.method = method;
  }
  if (req.query.status !== undefined) {
    const status = Number(req.query.status);
    if (!Number.isInteger(status) || status < 100 || status > 599) {
      return { error: 'status must be an integer 100..599' };
    }
    filter.status = status;
  }
  if (req.query.statusClass !== undefined) {
    const cls = String(req.query.statusClass).trim().toLowerCase();
    if (!/^[2-5]xx$/.test(cls)) return { error: 'statusClass must be one of 2xx..5xx' };
    filter.statusClass = Number(cls[0]);
  }
  if (req.query.q !== undefined) {
    const q = String(req.query.q).trim().slice(0, 200);
    if (q) filter.q = q;
  }
  if (req.query.limit !== undefined) {
    const limit = Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return { error: 'limit must be an integer 1..200' };
    }
    filter.limit = limit;
  }
  if (req.query.offset !== undefined) {
    const offset = Number(req.query.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return { error: 'offset must be an integer 0..100000' };
    }
    filter.offset = offset;
  }
  return { filter };
}

export function createApp(): express.Express {
  if (!isGlobalMfaEnabled()) {
    console.warn('[iam][security] SYNAPSEONE_MFA_ENABLED=false: local MFA and platform step-up are disabled deployment-wide.');
  }
  // Fail-closed production guards (checked at boot, before serving anything).
  if (IS_PROD) {
    if ((process.env.IAM_ALLOW_DEV_LOGIN || 'false') === 'true') {
      throw new Error('[iam] IAM_ALLOW_DEV_LOGIN=true is forbidden in production (passwordless mint). Set false.');
    }
    if ((process.env.IAM_ALLOW_OIDC_DEMO_CALLBACK || 'false') === 'true') {
      throw new Error('[iam] IAM_ALLOW_OIDC_DEMO_CALLBACK=true is forbidden in production (impersonation). Set false.');
    }
    if (!process.env.SYNAPSEONE_INTERNAL_SECRET) {
      throw new Error('[iam] SYNAPSEONE_INTERNAL_SECRET must be set in production (else :4001 is reachable directly).');
    }
    if (!process.env.DATABASE_URL) {
      throw new Error('[iam] DATABASE_URL must be set in production (in-memory fallback would split-brain).');
    }
    if (sensitiveMutationMode() !== 'enforce') {
      throw new Error('[iam] IAM_SENSITIVE_MUTATION_MODE must be enforce in production (audit/off silently allows member privilege escalation).');
    }
    if (platformFeatureEnabled()) {
      if (isGlobalMfaEnabled()) {
        if ((process.env.PLATFORM_ADMIN_REQUIRE_MFA ?? 'true') !== 'true') {
          throw new Error('[iam] PLATFORM_ADMIN_REQUIRE_MFA must be true when the platform console is enabled in production.');
        }
        if ((process.env.PLATFORM_ADMIN_REQUIRE_STEP_UP ?? 'true') !== 'true') {
          throw new Error('[iam] PLATFORM_ADMIN_REQUIRE_STEP_UP must be true when the platform console is enabled in production.');
        }
      }
      const slug = process.env.PLATFORM_ORG_SLUG || 'synapseone-platform';
      if (!/^[a-z0-9-]{1,64}$/.test(slug)) {
        throw new Error('[iam] PLATFORM_ORG_SLUG must match ^[a-z0-9-]{1,64}$.');
      }
      for (const [name, value] of [
        ['PLATFORM_BOOTSTRAP_SECRET', process.env.PLATFORM_BOOTSTRAP_SECRET],
        ['PLATFORM_RECOVERY_SECRET', process.env.PLATFORM_RECOVERY_SECRET],
      ] as const) {
        if (value && value.length < 32) throw new Error(`[iam] ${name} must be at least 32 characters.`);
      }
    }
    // OIDC must be browser-reachable: public HTTPS issuer + redirect (issue #21).
    assertOidcConfig();
  }
  const app = express();
  app.disable('x-powered-by');
  // IAM sits behind the gateway/edge; trust exactly one proxy hop so the
  // brute-force limiter keys on the real client, never silently on the gateway.
  if (process.env.NODE_ENV === 'production' || process.env.TRUST_PROXY === '1') app.set('trust proxy', 1);
  // Baseline security headers (no extra dep; API-only service).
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
      if (!IS_PROD) console.warn('[iam][security] CORS_ORIGIN not set — allowing all origins (dev default). Set it in production.');
      return undefined;
    }
    return { origin: origins } as any;
  })()));
  app.use(morgan(':method :url :status :response-time ms rid=:req[x-request-id]'));
  // Echo/propagate x-request-id (gateway sets it; direct callers get one generated
  // here so every response is traceable). Sanitized like the gateway.
  app.use(((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const incoming = String(req.headers['x-request-id'] || '').replace(/[^A-Za-z0-9._~-]/g, '').slice(0, 128);
    const id = incoming || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    (req.headers as any)['x-request-id'] = id;
    res.setHeader('x-request-id', id);
    next();
  }) as any);
  app.use(express.json({ limit: '1mb' }));

  // Defense-in-depth: IAM KHÔNG tin gateway một cách mù quáng.
  // - SYNAPSEONE_INTERNAL_SECRET (khi được set ở cả gateway + iam): mọi /v1/* (trừ
  //   /health và /v1/auth/*) phải mang header x-synapseone-internal khớp secret.
  //   Chặn truy cập trực tiếp vào :4001 vượt mặt gateway khi secret đã cấu hình.
  // - Kể cả khi secret chưa set (dev), các route còn lại vẫn tự verify Bearer/API key.
  const INTERNAL_SECRET = process.env.SYNAPSEONE_INTERNAL_SECRET || '';
  if (!INTERNAL_SECRET) {
    console.warn('[iam][security] SYNAPSEONE_INTERNAL_SECRET not set — service-to-service auth disabled (dev default). Set it in production so only the gateway can reach IAM.');
  }
  // Stamped x-synapseone-* headers are trusted ONLY when the secret is set:
  // without it, direct callers could spoof any tenant header (dev default).
  const TRUST_STAMPED = INTERNAL_SECRET.length > 0;

  /**
   * True when the request carries an end-user credential or gateway-stamped
   * principal headers. Internal-only ingest/verify endpoints must never be
   * reachable with these: the gateway forwards the original Authorization and
   * stamps the internal secret on every proxied request, so an ordinary
   * tenant could otherwise forge audit/usage rows or probe API keys.
   */
  function hasEndUserCredential(req: express.Request): boolean {
    if (firstHeader(req.headers.authorization as any)) return true;
    if (firstHeader(req.headers['x-api-key'] as any)) return true;
    for (const h of ['x-synapseone-user', 'x-synapseone-org', 'x-synapseone-account', 'x-synapseone-kind']) {
      if (firstHeader(req.headers[h] as any)) return true;
      const legacy = h.replace('x-synapseone-', 'x-synapsedx-');
      if (firstHeader(req.headers[legacy] as any)) return true;
    }
    return false;
  }
/** Fire-and-forget mutation audit trail (#32), scoped to the caller's org. */
async function auditMutation(req: express.Request, action: string, resource: string, extra: Record<string, unknown> = {}): Promise<void> {
  const [org, user] = await Promise.all([
    resolveCallerOrg(req, TRUST_STAMPED),
    resolveCallerUser(req, TRUST_STAMPED),
  ]);
  await writeAuditStrict({
    actor_type: user ? 'user' : 'service',
    actor_id: user || '',
    action,
    resource,
    decision: true,
    context: { ...(org ? { org } : {}), ...(user ? { callerUser: user } : {}), ...extra },
  });
}

  // Audit retention (opt-in): hourly purge of rows older than N days.
  // Default 0 = disabled (zero behavior change); prod sets e.g. 180.
  const RETENTION_DAYS = (() => {
    const n = Number(process.env.AUDIT_RETENTION_DAYS || 0);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 3650) : 0;
  })();
  if (RETENTION_DAYS > 0) {
    // Retention is destructive; make the active policy unmistakable in boot
    // logs and point operators at the backup/restore procedure.
    console.warn(`[iam][retention] audit rows older than ${RETENTION_DAYS} days will be purged hourly (AUDIT_RETENTION_DAYS=${RETENTION_DAYS})`);
    const sweep = () => {
      purgeAudit(RETENTION_DAYS).then(
        (n) => {
          if (n > 0) console.log(`[iam] audit retention: purged ${n} rows older than ${RETENTION_DAYS}d`);
        },
        (e) => console.error('[iam] audit retention failed:', e?.message || e),
      );
    };
    setInterval(sweep, 60 * 60 * 1000).unref?.();
    setTimeout(sweep, 30_000).unref?.();
  }
  // Usage telemetry is high-volume: default retention 30 days (0 disables).
  const USAGE_RETENTION_DAYS = (() => {
    const n = Number(process.env.USAGE_RETENTION_DAYS ?? 30);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 3650) : 0;
  })();
  if (USAGE_RETENTION_DAYS > 0) {
    const sweep = () => {
      purgeUsage(USAGE_RETENTION_DAYS).then(
        (n) => {
          if (n > 0) console.log(`[iam] usage retention: purged ${n} rows older than ${USAGE_RETENTION_DAYS}d`);
        },
        (e) => console.error('[iam] usage retention failed:', e?.message || e),
      );
    };
    setInterval(sweep, 60 * 60 * 1000).unref?.();
    setTimeout(sweep, 45_000).unref?.();
  }
  // Hourly usage rollups → Synapse Warehouse (no-op without WAREHOUSE_SERVICE_URL).
  startUsageRollup();
  const PUBLIC_PREFIXES = ['/v1/auth/'];
  const PUBLIC_EXACT = new Set(['/v1/auth', '/v1/hackathon/registrations', '/ready']);
  app.use(((async (req: express.Request, res: express.Response, next: express.NextFunction) => {
    const p = req.path;
    if (p === '/health' || PUBLIC_EXACT.has(p) || PUBLIC_PREFIXES.some((x) => p.startsWith(x))) return next();
    // Gateway telemetry + data-plane audit ingest: authenticated by the shared
    // internal secret in the handler itself (no end-user credential).
    if (p === '/v1/usage/ingest' || p === '/v1/audit/ingest') return next();
    // SCIM carries its own scoped bearer token (never a user session).
    if (p.startsWith('/scim/')) return next();
    // Gateway-only endpoints (central authorization). There is no gateway
    // route for /internal/*, so clients cannot reach them through the edge;
    // the shared secret authenticates the gateway itself.
    if (p.startsWith('/internal/')) {
      if (INTERNAL_SECRET) {
        const got = firstHeader((req.headers['x-synapseone-internal'] ?? req.headers['x-synapsedx-internal']) as any);
        if (!got || !secretsEqual(got, INTERNAL_SECRET)) {
          return res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid internal credential' });
        }
      }
      return next();
    }
    if (INTERNAL_SECRET) {
      const got = firstHeader((req.headers['x-synapseone-internal'] ?? req.headers['x-synapsedx-internal']) as any);
      if (!got || !secretsEqual(got, INTERNAL_SECRET)) {
        return res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid internal credential' });
      }
      // Defense-in-depth: internal secret alone is NOT enough — also require a
      // valid caller credential (gateway forwards the original Authorization).
      // /v1/keys/verify is the sole exception (gateway calls it with internal only).
      if (p === '/v1/keys/verify') return next();
      const h = firstHeader(req.headers.authorization as any);
      if (h.startsWith('Bearer ')) {
        try {
          const claims = verifyAccess(h.slice(7));
          const state = await claimsUserStatus(claims);
          if (state !== 'ok') {
            if (state === 'org_suspended') return orgSuspendedResponse(res);
            if (state === 'password_change_required') return passwordChangeRequiredResponse(res);
            return res.status(401).json(state === 'revoked'
              ? { error: 'token_revoked', message: 'This session was revoked. Sign in again.' }
              : { error: 'account_deactivated', message: 'This account has been deactivated.' });
          }
          return next();
        } catch { /* fall through */ }
      }
      const apiKey = firstHeader(req.headers['x-api-key'] as any);
      if (apiKey) {
        verifyApiKey(apiKey).then(
          (rec) => (rec ? next() : res.status(401).json({ error: 'invalid_api_key' })),
          () => res.status(503).json({ error: 'iam_unavailable', message: 'credential store unreachable' }),
        );
        return;
      }
      return res.status(401).json({ error: 'unauthorized', message: 'Provide Bearer JWT or X-API-Key' });
    }
    // Dev fallback (no internal secret): verify caller credential directly.
    const h = firstHeader(req.headers.authorization as any);
    if (h.startsWith('Bearer ')) {
      try {
        const claims = verifyAccess(h.slice(7));
        const state = await claimsUserStatus(claims);
        if (state !== 'ok') {
          if (state === 'org_suspended') return orgSuspendedResponse(res);
          if (state === 'password_change_required') return passwordChangeRequiredResponse(res);
          return res.status(401).json(state === 'revoked'
            ? { error: 'token_revoked', message: 'This session was revoked. Sign in again.' }
            : { error: 'account_deactivated', message: 'This account has been deactivated.' });
        }
        return next();
      } catch { /* fall through to apikey */ }
    }
    const apiKey = firstHeader(req.headers['x-api-key'] as any);
    if (apiKey) {
      verifyApiKey(apiKey).then(
        (rec) => (rec ? next() : res.status(401).json({ error: 'invalid_api_key' })),
        () => res.status(503).json({ error: 'iam_unavailable', message: 'credential store unreachable' }),
      );
      return;
    }
    // /v1/keys/verify is gateway-internal: in dev (no secret) still allow it so
    // GATEWAY_VERIFY_APIKEY=true keeps working without extra config.
    if (p === '/v1/keys/verify') return next();
    return res.status(401).json({ error: 'unauthorized', message: 'Provide Bearer JWT or X-API-Key' });
  })) as any);

  // Bọc mọi async handler: Express 4 không catch async throw (treo request /
  // unhandledRejection khi lỗi DB như slug trùng). Map unique-violation → 409.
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

  app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'iam', version: VERSION, ...(IS_PROD ? {} : { db: useDb() ? 'postgres' : 'memory' }), quota: getQuotaMeterHealth(), time: new Date().toISOString() }));
  // Readiness must reflect the auth store, not just the process. A DB outage
  // returns 503 so the gateway removes this instance from rotation.
  app.get('/ready', async (_req, res) => {
    const dbOk = await pingDb();
    noStore(res);
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? 'ready' : 'degraded',
      service: 'iam',
      version: VERSION,
      db: useDb() ? (dbOk ? 'ok' : 'down') : 'memory',
      critical: { database: dbOk },
      time: new Date().toISOString(),
    });
  });

  if (isDevLoginEnabled()) {
    console.warn('[iam][security] IAM_ALLOW_DEV_LOGIN=true — passwordless dev login ENABLED (any email gets a token). Set false in production.');
  }
  if (isDemoCallbackEnabled()) {
    console.warn('[iam][security] IAM_ALLOW_OIDC_DEMO_CALLBACK=true — OIDC callback trusts caller-supplied email (impersonation possible). Set false in production.');
  }

  // Brute-force guard for credential endpoints (in-memory; edge WAF still required in prod).
  const authLimiter = rateLimit(
    Math.max(1, Number(process.env.IAM_AUTH_RATE_LIMIT_PER_MIN) || 60),
    60_000,
  );
  const consoleAccessLimiter = rateLimit(120, 60_000);
  // `/v1/auth/verify` is a machine-to-machine token check that Tier-2 calls on
  // every write. Keep the brute-force ceiling for credential endpoints while
  // letting verification use the internal-service traffic path.
  app.use('/v1/auth/', ((req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path === '/verify') return next();
    if (req.path === '/console-access') return consoleAccessLimiter(req, res, next);
    return authLimiter(req, res, next);
  }) as any);
  // SCIM is machine-to-machine but still needs a brute-force / abuse ceiling.
  const scimLimiter = rateLimit(120, 60_000);
  app.use('/scim/', scimLimiter as any);
  // Public event registration is intentionally anonymous, so use a strict
  // per-address ceiling in addition to validation and database uniqueness.
  const hackathonLimiter = rateLimit(
    Math.max(1, Number(process.env.HACKATHON_REGISTRATION_RATE_LIMIT) || 5),
    Math.max(60_000, Number(process.env.HACKATHON_REGISTRATION_RATE_WINDOW_MS) || 15 * 60_000),
  );
  app.use('/v1/hackathon/registrations', hackathonLimiter as any);
  // Platform registration mutations are privileged, but still need an abuse
  // ceiling in case an owner/operator token is stolen or automation loops.
  // Attach the standard middleware directly to each mutation route so static
  // security analysis can verify the protection as well as runtime tests.
  const platformMutationLimiter = expressRateLimit({
    windowMs: 60_000,
    limit: Math.max(1, Number(process.env.IAM_PLATFORM_MUTATION_RATE_LIMIT_PER_MIN) || 120),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many requests, slow down' },
  });
  // Per-route ceiling for second-factor and account-recovery endpoints
  // (per-user lockout in mfa.ts is the primary brute-force defence).
  const mfaLimiter = expressRateLimit({
    windowMs: 60_000,
    limit: Math.max(1, Number(process.env.IAM_MFA_RATE_LIMIT_PER_MIN) || 60),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many requests, slow down' },
  });
  // Same ceiling on password/dev sign-in (per-user lockout lives in mfa.ts).
  const loginLimiter = expressRateLimit({
    windowMs: 60_000,
    limit: Math.max(1, Number(process.env.IAM_LOGIN_RATE_LIMIT_PER_MIN) || 60),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many sign-in attempts, slow down' },
  });

  // ---------- OIDC discovery (Authentik, Keycloak, or any OIDC IdP) ----------
  const oidcCookieOptions = {
    httpOnly: true,
    secure: true,
    sameSite: 'lax' as const,
    path: OIDC_BROWSER_COOKIE_PATH,
  };
  app.get('/v1/auth/oidc/config', (_req, res) => {
    const cfg = oidcSettings();
    res.json({
      issuer: cfg.issuer,
      clientId: cfg.clientId,
      redirectUri: cfg.redirectUri,
      provider: cfg.provider,
      codeExchange: true,
      // Whether a browser can actually reach the configured IdP (public HTTPS).
      // Local development may use an http://localhost IdP; production must not.
      issuerPublic: isPublicHttpsUrl(cfg.issuer),
      ssoAvailable: isPublicHttpsUrl(cfg.issuer) || process.env.NODE_ENV !== 'production',
      synapseDxSsoAvailable: Boolean(oidcSettings('synapsedx').redirectUri)
        && (isPublicHttpsUrl(cfg.issuer) || process.env.NODE_ENV !== 'production'),
      demoCallback: isDemoCallbackEnabled(),
      note: 'Federated OIDC upstream. IAM keeps the shadow user + org/account/role/policy authorization.',
    });
  });

  app.get('/v1/auth/oidc/start', async (req, res) => {
    const client = req.query.client === 'synapsedx' ? 'synapsedx' : undefined;
    const cfg = oidcSettings(client);
    if (!cfg.redirectUri || (process.env.NODE_ENV === 'production' && !isPublicHttpsUrl(cfg.issuer))) {
      return res.status(503).json({
        error: 'sso_unavailable',
        message: 'SSO is not configured for this console.',
      });
    }
    const org = typeof req.query.org === 'string' ? req.query.org.trim().toLowerCase() : '';
    if (!/^[a-z0-9-]{1,64}$/.test(org)) {
      return res.status(400).json({
        error: 'oidc_org_required',
        message: 'Choose an organization before signing in with SSO.',
      });
    }
    const allowed = oidcAllowedOrgs();
    if (allowed.length && !allowed.includes(org)) {
      return res.status(403).json({ error: 'org_not_allowed', message: `organization '${org}' is not allowed for SSO` });
    }
    // Signed state references a one-time server-side nonce + encrypted PKCE
    // verifier, bound to the initiating browser's Secure/HttpOnly cookie.
    const browserToken = readOidcBrowserCookie(req.headers.cookie) || newOidcBrowserToken();
    try {
      const { state, nonce, codeChallenge } = await createOidcState(org, browserToken, client);
      // Use the IdP's discovery document instead of guessing `<issuer>/authorize`;
      // this validates the endpoint (https + issuer origin in production).
      const endpoint = await authorizationEndpoint(cfg.issuer);
      const params = new URLSearchParams({
        client_id: cfg.clientId,
        response_type: 'code',
        scope: 'openid email profile',
        redirect_uri: cfg.redirectUri,
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      });
      const sep = endpoint.includes('?') ? '&' : '?';
      noStore(res);
      res.cookie(OIDC_BROWSER_COOKIE, browserToken, {
        ...oidcCookieOptions,
        maxAge: OIDC_BROWSER_COOKIE_MAX_AGE_MS,
      });
      res.json({ authorizeUrl: `${endpoint}${sep}${params.toString()}`, state, nonce });
    } catch (e: any) {
      if (e instanceof OidcError) {
        return res.status(e.status).json({ error: e.code, message: e.message, issuer: cfg.issuer });
      }
      res.status(502).json({ error: 'oidc_start_failed', message: e?.message || String(e), issuer: cfg.issuer });
    }
  });

  // Callback: two modes.
  // 1. Real Authorization Code flow (`code` + signed `state`): exchanged at the
  //    IdP token endpoint and the ID token is signature-verified against the
  //    IdP JWKS. Works in every environment, including production.
  // 2. Demo email callback (dev only): trusts the caller-supplied email, hence
  //    impersonation-prone. Disable in production with
  //    IAM_ALLOW_OIDC_DEMO_CALLBACK=false.
  app.post('/v1/auth/oidc/callback', async (req, res) => {
    // Clear the short-lived binding on every callback attempt. The raw value is
    // captured first; the server-side record is consumed atomically by exchange.
    const browserToken = readOidcBrowserCookie(req.headers.cookie) || '';
    noStore(res);
    res.clearCookie(OIDC_BROWSER_COOKIE, oidcCookieOptions);
    try {
      const demoAllowed = isDemoCallbackEnabled();
      const { email, sub, displayName, orgSlug, code, state } = (req.body || {}) as any;
      if (typeof code === 'string' && code) {
        if (typeof state !== 'string' || !state) {
          return res.status(400).json({ error: 'oidc_state_required', message: 'Signed `state` from /v1/auth/oidc/start is required with `code`.' });
        }
        try {
          const id = await exchangeCode(code, state, browserToken);
          // #9: new org → self-service; existing org → membership required.
          const resolved = await resolveOidcIdentity(id.org, id.email, id.displayName, id.sub);
          if ('error' in resolved) {
            return res.status(403).json({ error: resolved.error, message: resolved.message });
          }
          const user = await bootstrapOrgAdmin(resolved.user);
          if (user.active === false) return res.status(403).json({ error: 'account_deactivated', message: 'This account has been deactivated.' });
          const oidcOrg = await getOrgById(user.org_id);
          if (oidcOrg && oidcOrg.status === 'suspended') return orgSuspendedResponse(res);
          // Do not silently bypass local MFA assurance unless the global kill
          // switch is off. Enrolled TOTP factors otherwise remain mandatory even
          // when the upstream IdP signed the user in.
          if (isGlobalMfaEnabled() && await mfaEnabled(user.id)) {
            const left = await lockRemaining(user.id);
            if (left > 0) return sendLocked(res, left);
            return sendMfaChallenge(res, user.id, 'oidc');
          }
          const session = await sessionWithContexts(await issueSession(user, { mustChangePassword: false }), user);
          await logAudit({
            actor_type: 'user', actor_id: user.id, action: 'iam:auth:login', resource: `user:${user.id}`,
            decision: true, context: { org: user.org_id, method: 'oidc', provider: oidcSettings().provider },
          }).catch(() => undefined);
          noStore(res);
          return res.json(session);
        } catch (e: any) {
          if (e instanceof OidcError) {
            return res.status(e.status).json({ error: e.code, message: e.message });
          }
          throw e;
        }
      }
      if (!demoAllowed) {
        return res.status(501).json({
          error: 'oidc_code_required',
          message: 'Demo email callback is disabled (IAM_ALLOW_OIDC_DEMO_CALLBACK=false). Provide an authorization `code` (+ signed `state`) for real IdP exchange.',
        });
      }
      const schema = z.object({
        email: z.string().trim().toLowerCase().email().max(320),
        orgSlug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/).nullish(),
      });
      const parsed = schema.safeParse({ email, orgSlug });
      if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
      const normEmail = parsed.data.email;
      const slug = parsed.data.orgSlug || 'acme';
      const safeName = sanitizeName(typeof displayName === 'string' && displayName.trim() ? displayName : normEmail);
      const safeSub = sanitizeName(typeof sub === 'string' && sub.trim() ? sub : normEmail, 320);
      // #9: same membership rule as the real code flow (no auto-join of an
      // existing org by email alone).
      const resolved = await resolveOidcIdentity(slug, normEmail, safeName, safeSub);
      if ('error' in resolved) {
        return res.status(403).json({ error: resolved.error, message: resolved.message });
      }
      const user = await bootstrapOrgAdmin(resolved.user);
      if (user.active === false) return res.status(403).json({ error: 'account_deactivated', message: 'This account has been deactivated.' });
      const demoOrg = await getOrgById(user.org_id);
      if (demoOrg && demoOrg.status === 'suspended') return orgSuspendedResponse(res);
      if (isGlobalMfaEnabled() && await mfaEnabled(user.id)) return sendMfaChallenge(res, user.id, 'oidc');
      const session = await sessionWithContexts(await issueSession(user, { mustChangePassword: false }), user);
      noStore(res);
      res.json(session);
    } catch (e: any) {
      res.status(500).json({ error: 'oidc_callback_failed', message: e.message });
    }
  });

  // Login supports three paths:
  //  1. email + password (first-party credential; works in production),
  //  2. email only when IAM_ALLOW_DEV_LOGIN=true (dev/test passwordless),
  //  3. OIDC code exchange (see /v1/auth/oidc/callback).
  // ---------- SCIM 2.0 provisioning (#48) ----------
  async function scimContext(req: express.Request, res: express.Response) {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) {
      res.status(401).json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: 'SCIM bearer token required', status: '401' });
      return null;
    }
    const token = await verifyScimToken(h.slice(7));
    if (!token) {
      res.status(401).json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: 'invalid or expired SCIM token', status: '401' });
      return null;
    }
    // Read and write are independent privileges. In particular, scim:write
    // never implies scim:read: provisioning-only credentials cannot enumerate
    // user/group PII. HEAD follows Express's GET handlers and needs read too.
    const requiredScope = req.method === 'GET' || req.method === 'HEAD' ? 'scim:read' : 'scim:write';
    if (!token.scopes.includes(requiredScope)) {
      res.status(403).json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: `${requiredScope} scope required`, status: '403' });
      return null;
    }
    const scimOrg = await getOrgById(token.orgId);
    if (!scimOrg || scimOrg.status === 'suspended') {
      res.status(403).json({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail: 'organization is suspended', status: '403' });
      return null;
    }
    return token;
  }

  function scimList(resources: any[], startIndex: number, count: number, total?: number) {
    const totalResults = total ?? resources.length;
    const start = Math.max(1, startIndex);
    const page = resources.slice(start - 1, start - 1 + count);
    return {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
      totalResults,
      startIndex: start,
      itemsPerPage: page.length,
      Resources: page,
    };
  }

  function scimError(res: express.Response, status: number, detail: string, scimType?: string) {
    res.status(status).json({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
      detail, status: String(status), ...(scimType ? { scimType } : {}),
    });
  }

  async function scimUserView(user: any, orgId: string) {
    const groups = await listScimGroups(orgId);
    return toScimUser(user, groups);
  }

  app.get('/scim/v2/Users', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const users = await listUsers(token.orgId);
    const filter = parseScimFilter((req.query as any).filter);
    if ((req.query as any).filter && !filter) return scimError(res, 400, 'unsupported filter', 'invalidFilter');
    const groups = await listScimGroups(token.orgId);
    const views = users.map((u) => toScimUser(u, groups)).filter((v) => matchesScimFilter(v, filter));
    const startIndex = Number((req.query as any).startIndex) || 1;
    const count = Math.min(Math.max(Number((req.query as any).count) || 100, 1), 1000);
    res.setHeader('cache-control', 'no-store');
    res.json(scimList(views, startIndex, count));
  });

  app.get('/scim/v2/Users/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    if (!isUuid(req.params.id)) return scimError(res, 404, 'user not found');
    const user = await getUserById(req.params.id);
    if (!user || user.org_id !== token.orgId) return scimError(res, 404, 'user not found');
    res.json(await scimUserView(user, token.orgId));
  });

  app.post('/scim/v2/Users', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const b = (req.body || {}) as any;
    const email = String(b.userName || b.emails?.[0]?.value || '').trim().toLowerCase();
    if (!validScimEmail(email)) return scimError(res, 400, 'userName must be an email', 'invalidValue');
    if (await findUserByOrgEmail(token.orgId, email)) return scimError(res, 409, 'user already exists', 'uniqueness');
    const { user, fresh } = await withTransaction(async () => {
      const created = await upsertUser(token.orgId, email, sanitizeName(b.displayName || b.name?.formatted || email), b.externalId ? String(b.externalId).slice(0, 256) : undefined);
      if (!(await setUserMustChangePassword(created.id, true))) {
        throw Object.assign(new Error('user_not_found'), { status: 404 });
      }
      created.must_change_password = true;
      if (b.externalId) await updateUserProfile(created.id, { externalSub: String(b.externalId).slice(0, 256) });
      if (b.active === false) await setUserActive(created.id, false);
      const current = await getUserById(created.id);
      await auditMutation(req, 'iam:scim:user:create', `user:${created.id}`, { org: token.orgId, email, tokenId: token.id });
      return { user: created, fresh: current };
    });
    res.status(201).setHeader('location', `/scim/v2/Users/${user.id}`);
    res.json(await scimUserView(fresh || user, token.orgId));
  });

  app.put('/scim/v2/Users/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    if (!isUuid(req.params.id)) return scimError(res, 404, 'user not found');
    const user = await getUserById(req.params.id);
    if (!user || user.org_id !== token.orgId) return scimError(res, 404, 'user not found');
    const b = (req.body || {}) as any;
    const email = String(b.userName || b.emails?.[0]?.value || user.email).trim().toLowerCase();
    if (email !== user.email) return scimError(res, 409, 'userName is immutable; use deactivate + create', 'mutability');
    const displayName = b.displayName || b.name?.formatted;
    if (displayName !== undefined || b.externalId !== undefined || b.active !== undefined) {
      await updateUserProfile(user.id, {
        ...(displayName !== undefined ? { displayName: sanitizeName(displayName) } : {}),
        ...(b.externalId !== undefined ? { externalSub: b.externalId ? String(b.externalId).slice(0, 256) : null } : {}),
      });
      if (b.active !== undefined) {
        const active = b.active !== false;
        const guarded = await setUserActiveGuarded(user.id, active);
        if (!guarded.ok) {
          if (guarded.reason === 'last_admin') {
            return scimError(res, 409, 'cannot deactivate the last active organization administrator', 'mutability');
          }
          return scimError(res, 404, 'user not found');
        }
        if (!active) {
          await revokeAllRefresh(user.id);
          await revokeApiKeysForUser(user.id);
        }
      }
      await auditMutation(req, 'iam:scim:user:replace', `user:${user.id}`, { org: token.orgId, tokenId: token.id });
    }
    const fresh = await getUserById(user.id);
    res.json(await scimUserView(fresh || user, token.orgId));
  });

  app.patch('/scim/v2/Users/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    if (!isUuid(req.params.id)) return scimError(res, 404, 'user not found');
    const user = await getUserById(req.params.id);
    if (!user || user.org_id !== token.orgId) return scimError(res, 404, 'user not found');
    const ops = (req.body || {}).Operations;
    if (!Array.isArray(ops) || !ops.length) return scimError(res, 400, 'Operations[] required', 'invalidSyntax');
    let displayName: string | undefined;
    let externalSub: string | null | undefined;
    let active: boolean | undefined;
    for (const op of ops.slice(0, 50)) {
      const verb = String(op?.op || '').toLowerCase();
      const path = String(op?.path || '').toLowerCase();
      if (verb === 'replace' || verb === 'add') {
        if (path === 'active' || (!path && op?.value && typeof op.value === 'object' && 'active' in op.value)) {
          const value = path ? op.value : op.value.active;
          if (typeof value !== 'boolean') return scimError(res, 400, 'active must be boolean', 'invalidValue');
          active = value;
        } else if (path === 'displayname' || path === 'name.formatted') {
          displayName = sanitizeName(op.value);
        } else if (path === 'externalid') {
          externalSub = op.value ? String(op.value).slice(0, 256) : null;
        } else {
          return scimError(res, 400, `unsupported patch path '${op?.path || '(none)'}'`, 'invalidPath');
        }
      } else if (verb === 'remove' && path === 'active') {
        return scimError(res, 400, 'active is required', 'invalidPath');
      } else {
        return scimError(res, 400, `unsupported operation '${op?.op}'`, 'invalidSyntax');
      }
    }
    if (displayName !== undefined || externalSub !== undefined) {
      await updateUserProfile(user.id, { ...(displayName !== undefined ? { displayName } : {}), ...(externalSub !== undefined ? { externalSub } : {}) });
    }
    if (active !== undefined) {
      const guarded = await setUserActiveGuarded(user.id, active);
      if (!guarded.ok) {
        if (guarded.reason === 'last_admin') {
          return scimError(res, 409, 'cannot deactivate the last active organization administrator', 'mutability');
        }
        return scimError(res, 404, 'user not found');
      }
      if (!active) {
        await revokeAllRefresh(user.id);
        await revokeApiKeysForUser(user.id);
      }
    }
    await auditMutation(req, 'iam:scim:user:patch', `user:${user.id}`, { org: token.orgId, tokenId: token.id, active });
    const fresh = await getUserById(user.id);
    res.json(await scimUserView(fresh || user, token.orgId));
  });

  app.delete('/scim/v2/Users/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    if (!isUuid(req.params.id)) return scimError(res, 404, 'user not found');
    const user = await getUserById(req.params.id);
    if (!user || user.org_id !== token.orgId) return scimError(res, 404, 'user not found');
    const guarded = await setUserActiveGuarded(user.id, false);
    if (!guarded.ok) {
      if (guarded.reason === 'last_admin') {
        return scimError(res, 409, 'cannot deactivate the last active organization administrator', 'mutability');
      }
      return scimError(res, 404, 'user not found');
    }
    const revokedSessions = await revokeAllRefresh(user.id);
    const revokedKeys = await revokeApiKeysForUser(user.id);
    await auditMutation(req, 'iam:scim:user:deactivate', `user:${user.id}`, { org: token.orgId, tokenId: token.id, revokedSessions, revokedKeys });
    res.status(204).end();
  });

  // ---- SCIM Groups ----
  async function scimGroupView(group: any): Promise<any> {
    const view = toScimGroup(group);
    view.members = await Promise.all(group.members.map(async (id: string) => {
      const user = await getUserById(id);
      return { value: id, ...(user ? { display: user.email } : {}) };
    }));
    return view;
  }

  async function applyGroupRoles(orgId: string, group: any, memberIds: string[]): Promise<void> {
    if (!group.account_id || !group.roles?.length) return;
    const roles = await listRoles(group.account_id);
    for (const userId of memberIds) {
      const user = await getUserById(userId);
      if (!user || user.org_id !== orgId) continue;
      for (const slug of group.roles) {
        const role = roles.find((r) => r.slug === slug);
        if (role) {
          await assignRole(userId, role.id);
        }
      }
    }
  }

  async function revokeGroupRoles(orgId: string, group: any, memberIds: string[]): Promise<void> {
    if (!group.account_id || !group.roles?.length) return;
    const roles = await listRoles(group.account_id);
    for (const userId of memberIds) {
      const user = await getUserById(userId);
      if (!user || user.org_id !== orgId) continue;
      for (const slug of group.roles) {
        const role = roles.find((r) => r.slug === slug);
        if (role) {
          await unassignRole(userId, role.id);
        }
      }
    }
  }

  app.get('/scim/v2/Groups', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const groups = await listScimGroups(token.orgId);
    const filter = parseScimFilter((req.query as any).filter);
    if ((req.query as any).filter && !filter) return scimError(res, 400, 'unsupported filter', 'invalidFilter');
    const views = await Promise.all(groups.map(scimGroupView));
    const filtered = views.filter((v) => matchesScimFilter(v, filter));
    res.json(scimList(filtered, Number((req.query as any).startIndex) || 1, Math.min(Math.max(Number((req.query as any).count) || 100, 1), 1000)));
  });

  app.get('/scim/v2/Groups/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const group = isUuid(req.params.id) ? await getScimGroup(token.orgId, req.params.id) : null;
    if (!group) return scimError(res, 404, 'group not found');
    res.json(await scimGroupView(group));
  });

  app.post('/scim/v2/Groups', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const b = (req.body || {}) as any;
    const displayName = sanitizeName(b.displayName, 200);
    if (!displayName) return scimError(res, 400, 'displayName required', 'invalidValue');
    const existing = (await listScimGroups(token.orgId)).find((g) => g.display_name.toLowerCase() === displayName.toLowerCase());
    if (existing) return scimError(res, 409, 'group already exists', 'uniqueness');
    const accounts = await listAccounts(token.orgId);
    const accountId = b.accountId ? String(b.accountId) : accounts[0]?.id || null;
    if (accountId && !accounts.some((a) => a.id === accountId)) return scimError(res, 400, 'accountId is outside the tenant', 'invalidValue');
    const roles = Array.isArray(b.roles) ? b.roles.map(String).slice(0, 20) : [];
    if (roles.length) {
      const available = accountId ? await listRoles(accountId) : [];
      const unknown = roles.filter((slug: string) => !available.some((r) => r.slug === slug));
      if (unknown.length) return scimError(res, 400, `unknown roles: ${unknown.join(', ')}`, 'invalidValue');
    }
    const members = Array.isArray(b.members) ? b.members.map((m: any) => String(m?.value || m)).filter(Boolean).slice(0, 5000) : [];
    const group = await createScimGroup(token.orgId, {
      displayName, accountId, externalId: b.externalId ? String(b.externalId).slice(0, 256) : null, members, roles,
    });
    await applyGroupRoles(token.orgId, group, members);
    await auditMutation(req, 'iam:scim:group:create', `group:${group.id}`, { org: token.orgId, tokenId: token.id, roles });
    res.status(201).setHeader('location', `/scim/v2/Groups/${group.id}`);
    res.json(await scimGroupView(group));
  });

  app.patch('/scim/v2/Groups/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const group = isUuid(req.params.id) ? await getScimGroup(token.orgId, req.params.id) : null;
    if (!group) return scimError(res, 404, 'group not found');
    const ops = (req.body || {}).Operations;
    if (!Array.isArray(ops) || !ops.length) return scimError(res, 400, 'Operations[] required', 'invalidSyntax');
    let members = [...group.members];
    let displayName = group.display_name;
    let roles = [...group.roles];
    for (const op of ops.slice(0, 50)) {
      const verb = String(op?.op || '').toLowerCase();
      const path = String(op?.path || '').toLowerCase();
      const values = Array.isArray(op?.value) ? op.value.map((v: any) => String(v?.value || v)).filter(Boolean) : [];
      if (path === 'members' && (verb === 'add' || verb === 'replace')) {
        if (verb === 'replace') members = values;
        else for (const id of values) if (!members.includes(id)) members.push(id);
      } else if (path === 'members' && verb === 'remove') {
        const target = op?.value ? String(op.value?.value || op.value) : '';
        members = target ? members.filter((id) => id !== target) : [];
      } else if (path === 'displayname' && verb === 'replace') {
        displayName = sanitizeName(op.value, 200);
      } else if (path === 'roles' && verb === 'replace') {
        roles = Array.isArray(op.value) ? op.value.map(String).slice(0, 20) : [];
      } else {
        return scimError(res, 400, `unsupported patch path '${op?.path || '(none)'}'`, 'invalidPath');
      }
    }
    const before = new Set(group.members);
    const after = new Set(members);
    const added = members.filter((id) => !before.has(id));
    const removed = group.members.filter((id) => !after.has(id));
    const updated = await updateScimGroup(token.orgId, group.id, { members, displayName, roles });
    if (!updated) return scimError(res, 404, 'group not found');
    if (roles.length !== group.roles.length) await revokeGroupRoles(token.orgId, group, group.members);
    await applyGroupRoles(token.orgId, updated, added);
    await revokeGroupRoles(token.orgId, group, removed);
    await auditMutation(req, 'iam:scim:group:patch', `group:${group.id}`, { org: token.orgId, tokenId: token.id, added, removed });
    res.json(await scimGroupView(updated));
  });

  app.delete('/scim/v2/Groups/:id', async (req, res) => {
    const token = await scimContext(req, res);
    if (!token) return;
    const group = isUuid(req.params.id) ? await getScimGroup(token.orgId, req.params.id) : null;
    if (!group) return scimError(res, 404, 'group not found');
    await revokeGroupRoles(token.orgId, group, group.members);
    await deleteScimGroup(token.orgId, group.id);
    await auditMutation(req, 'iam:scim:group:delete', `group:${group.id}`, { org: token.orgId, tokenId: token.id });
    res.status(204).end();
  });

  // ---- SCIM token lifecycle ----
  app.post('/v1/scim/tokens', async (req, res) => {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) return res.status(403).json({ error: 'org_required', message: 'SCIM tokens are org-scoped' });
    if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, org, 'iam:scim:token:create'))) return;
    const b = (req.body || {}) as any;
    const scopes = Array.isArray(b.scopes)
      ? b.scopes.map(String).filter((s: string) => s === 'scim:read' || s === 'scim:write')
      : ['scim:read', 'scim:write'];
    if (!scopes.length) return res.status(400).json({ error: 'invalid_scopes' });
    const created = await createScimToken({
      orgId: org, description: b.description ? String(b.description).slice(0, 300) : '',
      scopes, createdBy: await resolveCallerUser(req, TRUST_STAMPED),
      ttlSeconds: b.ttlSeconds === undefined ? null : Number(b.ttlSeconds),
    });
    await auditMutation(req, 'iam:scim:token:create', `scim-token:${created.record.id}`, { org, scopes });
    res.status(201).json({
      id: created.record.id, token: created.token, orgId: org, scopes,
      expiresAt: created.record.expires_at,
      hint: 'Store this token now; it is never shown again.',
    });
  });

  app.get('/v1/scim/tokens', async (req, res) => {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) return res.status(403).json({ error: 'org_required' });
    if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, org, 'iam:scim:token:list'))) return;
    res.setHeader('cache-control', 'no-store');
    res.json({ items: await listScimTokens(org) });
  });

  app.delete('/v1/scim/tokens/:id', async (req, res) => {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) return res.status(403).json({ error: 'org_required' });
    if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, org, 'iam:scim:token:revoke'))) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const ok = await revokeScimToken(org, req.params.id);
    if (!ok) return res.status(404).json({ error: 'not_found' });
    await auditMutation(req, 'iam:scim:token:revoke', `scim-token:${req.params.id}`, { org });
    res.json({ ok: true });
  });

  app.post('/v1/auth/login', loginLimiter, async (req, res) => {
    const schema = z.object({
      email: z.string().trim().toLowerCase().email().max(320),
      password: z.string().max(PASSWORD_MAX).optional(),
      orgSlug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/).nullish(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { email, password, orgSlug } = parsed.data;
    const slug = orgSlug || 'acme';

    if (password !== undefined) {
      const org = await getOrgBySlug(slug);
      const user = org ? await findUserByOrgEmail(org.id, email) : null;
      if (user) {
        const left = await lockRemaining(user.id);
        if (left > 0) return sendLocked(res, left);
      }
      // Constant-ish work for unknown users; never reveal whether the account exists.
      const ok = user ? await verifyPassword(password, user.password_hash) : false;
      if (!user || !ok) {
        const lockedFor = user ? await recordLoginFailure(user.id) : 0;
        await logAudit({
          actor_type: 'user', actor_id: user?.id || '', action: 'iam:auth:login', resource: `org:${org?.id || slug}`,
          decision: false, context: { method: 'password', email, ...(org ? { org: org.id } : {}), ...(lockedFor ? { lockedForSeconds: lockedFor } : {}) },
        }).catch(() => undefined);
        return res.status(401).json({ error: 'invalid_credentials', message: 'Email or password is incorrect' });
      }
      if (user.active === false) {
        return res.status(403).json({ error: 'account_deactivated', message: 'This account has been deactivated by an administrator.' });
      }
      if (org && org.status === 'suspended') return orgSuspendedResponse(res);
      // Second factor: when enabled globally, the password alone never yields
      // a session for an enrolled user. Failures count until login succeeds.
      if (isGlobalMfaEnabled() && await mfaEnabled(user.id)) return sendMfaChallenge(res, user.id, 'pwd');
      await clearLoginFailures(user.id);
      const session = await sessionWithContexts(await issueSession(user), user);
      await logAudit({
        actor_type: 'user', actor_id: user.id, action: 'iam:auth:login', resource: `org:${user.org_id}`,
        decision: true, context: { method: 'password', org: user.org_id },
      }).catch(() => undefined);
      noStore(res);
      return res.json(session);
    }

    if (!isDevLoginEnabled()) {
      return res.status(403).json({
        error: 'dev_login_disabled',
        message: 'Passwordless dev login is disabled. Use email+password or the OIDC flow.',
      });
    }
    const existingOrg = await getOrgBySlug(slug);
    if (!existingOrg && slug.toLowerCase() === (process.env.PLATFORM_ORG_SLUG || 'synapseone-platform').toLowerCase()) {
      return res.status(403).json({ error: 'reserved_org_slug', message: 'This organization slug is reserved for platform administration.' });
    }
    const org = existingOrg || (await createOrganization(slug, slug));
    if (org.status === 'suspended') return orgSuspendedResponse(res);
    const user = await bootstrapOrgAdmin(await upsertUser(org.id, email, email));
    if (user.active === false) {
      return res.status(403).json({ error: 'account_deactivated', message: 'This account has been deactivated by an administrator.' });
    }
    if (isGlobalMfaEnabled() && await mfaEnabled(user.id)) {
      const left = await lockRemaining(user.id);
      if (left > 0) return sendLocked(res, left);
      return sendMfaChallenge(res, user.id, 'dev');
    }
    const session = await sessionWithContexts(await issueSession(user, { mustChangePassword: false }), user);
    noStore(res);
    res.json(session);
  });

  // ---------- Multi-factor authentication (TOTP) ----------
  // Step 2 of a login that returned 401 mfa_required.
  app.post('/v1/auth/mfa/verify', mfaLimiter, async (req, res) => {
    if (!isGlobalMfaEnabled()) return sendMfaDisabled(res);
    const parsed = z.object({
      mfaToken: z.string().min(1).max(4096),
      code: z.string().trim().max(16).nullish(),
      recoveryCode: z.string().trim().max(32).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { mfaToken, code, recoveryCode } = parsed.data;
    if (!code && !recoveryCode) return res.status(400).json({ error: 'invalid_body', message: 'code or recoveryCode required' });
    const challenge = verifyMfaChallenge(mfaToken);
    if (!challenge) return res.status(401).json({ error: 'invalid_mfa_token', message: 'The sign-in challenge expired. Sign in again.' });
    const user = await getUserById(challenge.sub);
    if (!user) return res.status(401).json({ error: 'invalid_mfa_token' });
    if (user.active === false) {
      return res.status(403).json({ error: 'account_deactivated', message: 'This account has been deactivated by an administrator.' });
    }
    const mfaOrg = await getOrgById(user.org_id);
    if (mfaOrg && mfaOrg.status === 'suspended') return orgSuspendedResponse(res);
    const left = await lockRemaining(user.id);
    if (left > 0) return sendLocked(res, left);
    const result = await checkSecondFactor(user.id, { code, recoveryCode });
    if (!result.ok) {
      const lockedFor = await recordLoginFailure(user.id);
      await logAudit({
        actor_type: 'user', actor_id: user.id, action: 'iam:auth:mfa', resource: `user:${user.id}`,
        decision: false, context: { org: user.org_id, method: recoveryCode ? 'recovery' : 'totp', ...(lockedFor ? { lockedForSeconds: lockedFor } : {}) },
      }).catch(() => undefined);
      return res.status(401).json({ error: 'invalid_mfa_code', message: 'The verification code is incorrect' });
    }
    await clearLoginFailures(user.id);
    const session = await sessionWithContexts(await issueSession(user, {
      amr: ['pwd', result.method === 'recovery' ? 'recovery' : 'totp'],
      authTime: Math.floor(Date.now() / 1000),
      ...(['oidc', 'dev'].includes(challenge.amr[0]) ? { mustChangePassword: false } : {}),
    }), user);
    await logAudit({
      actor_type: 'user', actor_id: user.id, action: 'iam:auth:login', resource: `org:${user.org_id}`,
      decision: true, context: { method: challenge.amr[0] || 'pwd', mfa: result.method, org: user.org_id, recoveryCodesRemaining: result.remainingRecovery },
    }).catch(() => undefined);
    noStore(res);
    res.json({ ...session, mfa: { method: result.method, recoveryCodesRemaining: result.remainingRecovery } });
  });

  app.get('/v1/auth/mfa', mfaLimiter, async (req, res) => {
    const caller = await requireUserCaller(req, res);
    if (!caller) return;
    const globallyEnabled = isGlobalMfaEnabled();
    const rec = globallyEnabled ? await getMfa(caller.id) : null;
    noStore(res);
    res.json({
      enabled: globallyEnabled && !!rec?.enabled,
      available: globallyEnabled,
      pending: globallyEnabled && !!rec && !rec.enabled,
      methods: rec?.enabled ? ['totp', 'recovery'] : [],
      recoveryCodesRemaining: rec?.enabled ? rec.recovery_hashes.length : 0,
      enabledAt: rec?.enabled_at ?? null,
    });
  });

  app.post('/v1/auth/mfa/totp/setup', mfaLimiter, async (req, res) => {
    if (!isGlobalMfaEnabled()) return sendMfaDisabled(res);
    const caller = await requireUserCaller(req, res);
    if (!caller) return;
    const started = await beginTotpEnrolment(caller.id);
    if (!started) return res.status(409).json({ error: 'mfa_already_enabled', message: 'Disable the current authenticator before enrolling a new one' });
    noStore(res);
    res.json({ secret: started.secret, otpauthUrl: otpauthUrl(started.secret, caller.email), period: TOTP_PERIOD, digits: TOTP_DIGITS, algorithm: 'SHA1' });
  });

  app.post('/v1/auth/mfa/totp/enable', mfaLimiter, async (req, res) => {
    if (!isGlobalMfaEnabled()) return sendMfaDisabled(res);
    const caller = await requireUserCaller(req, res);
    if (!caller) return;
    const parsed = z.object({ code: z.string().trim().max(16) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: 'code required' });
    const rec = await getMfa(caller.id);
    if (!rec) return res.status(409).json({ error: 'mfa_not_started', message: 'Call /v1/auth/mfa/totp/setup first' });
    if (rec.enabled) return res.status(409).json({ error: 'mfa_already_enabled' });
    const check = await checkSecondFactor(caller.id, { code: parsed.data.code }, false);
    if (!check.ok) return res.status(400).json({ error: 'invalid_mfa_code', message: 'The verification code is incorrect' });
    const recoveryCodes = await enableTotp(caller.id);
    await logAudit({
      actor_type: 'user', actor_id: caller.id, action: 'iam:mfa:enable', resource: `user:${caller.id}`,
      decision: true, context: { org: caller.org_id, method: 'totp' },
    }).catch(() => undefined);
    noStore(res);
    res.json({ enabled: true, recoveryCodes });
  });

  app.post('/v1/auth/mfa/recovery-codes', mfaLimiter, async (req, res) => {
    if (!isGlobalMfaEnabled()) return sendMfaDisabled(res);
    const caller = await requireUserCaller(req, res);
    if (!caller) return;
    const parsed = z.object({ code: z.string().trim().max(16) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: 'code required' });
    if (!(await mfaEnabled(caller.id))) return res.status(409).json({ error: 'mfa_not_enabled' });
    const check = await checkSecondFactor(caller.id, { code: parsed.data.code });
    if (!check.ok) return res.status(401).json({ error: 'invalid_mfa_code', message: 'The verification code is incorrect' });
    const recoveryCodes = await regenerateRecoveryCodes(caller.id);
    await logAudit({
      actor_type: 'user', actor_id: caller.id, action: 'iam:mfa:recovery-codes', resource: `user:${caller.id}`,
      decision: true, context: { org: caller.org_id },
    }).catch(() => undefined);
    noStore(res);
    res.json({ recoveryCodes });
  });

  app.post('/v1/auth/mfa/disable', mfaLimiter, async (req, res) => {
    if (!isGlobalMfaEnabled()) return sendMfaDisabled(res);
    const caller = await requireUserCaller(req, res);
    if (!caller) return;
    const parsed = z.object({
      code: z.string().trim().max(16).nullish(),
      recoveryCode: z.string().trim().max(32).nullish(),
    }).safeParse(req.body);
    if (!parsed.success || (!parsed.data.code && !parsed.data.recoveryCode)) {
      return res.status(400).json({ error: 'invalid_body', message: 'code or recoveryCode required' });
    }
    if (!(await mfaEnabled(caller.id))) {
      await removeMfa(caller.id); // drop an unfinished enrolment
      return res.json({ enabled: false });
    }
    const check = await checkSecondFactor(caller.id, parsed.data);
    if (!check.ok) return res.status(401).json({ error: 'invalid_mfa_code', message: 'The verification code is incorrect' });
    await removeMfa(caller.id);
    await logAudit({
      actor_type: 'user', actor_id: caller.id, action: 'iam:mfa:disable', resource: `user:${caller.id}`,
      decision: true, context: { org: caller.org_id },
    }).catch(() => undefined);
    res.json({ enabled: false });
  });

  // ---------- First-party credential lifecycle (#22) ----------
  app.post('/v1/auth/register', async (req, res) => {
    if (!isRegistrationEnabled()) {
      return res.status(403).json({ error: 'registration_disabled', message: 'Self-service registration is disabled. Ask an admin to invite you or use OIDC.' });
    }
    const schema = z.object({
      email: z.string().trim().toLowerCase().email().max(320),
      password: z.string().min(1).max(PASSWORD_MAX),
      displayName: z.string().trim().max(200).nullish(),
      orgSlug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/).nullish(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { email, password, displayName, orgSlug } = parsed.data;
    const policyErr = passwordPolicyError(password, email);
    if (policyErr) return res.status(400).json({ error: 'weak_password', message: policyErr });
    const slug = orgSlug || 'acme';

    let org = await getOrgBySlug(slug);
    if (!org) {
      if (slug.toLowerCase() === (process.env.PLATFORM_ORG_SLUG || 'synapseone-platform').toLowerCase()) {
        return res.status(403).json({ error: 'reserved_org_slug', message: 'This organization slug is reserved for platform administration.' });
      }
      if (!registrationAllowsNewOrgs()) {
        return res.status(403).json({ error: 'unknown_org', message: 'Organization does not exist and self-service org creation is disabled' });
      }
      try {
        org = await createOrganization(slug, slug);
      } catch (e: any) {
        org = await getOrgBySlug(slug);
        if (!org) throw e;
      }
    } else {
      // Joining an EXISTING org requires a one-time invite code. Membership
      // grants org-wide access, so an email+slug guess must never be enough.
      const existing = await findUserByOrgEmail(org.id, email);
      if (!existing) {
        return res.status(403).json({
          error: 'org_membership_required',
          message: 'Your email is not invited to this organization. Ask an admin to invite you.',
        });
      }
      if (existing.password_hash) {
        return res.status(409).json({ error: 'account_exists', message: 'An account with this email already has a password. Sign in or reset it.' });
      }
      return res.status(403).json({
        error: 'invite_required',
        message: 'Use the one-time activation code from your administrator.',
      });
    }
    const existing = await findUserByOrgEmail(org.id, email);
    if (existing?.password_hash) {
      return res.status(409).json({ error: 'account_exists', message: 'An account with this email already has a password. Sign in or reset it.' });
    }
    const user = await bootstrapOrgAdmin(await upsertUser(org.id, email, displayName || email));
    await setUserPassword(user.id, await hashPassword(password));
    const fresh = (await getUserById(user.id)) || user;
    const verify = newOneTimeToken('verify');
    await storeOneTimeToken(user.id, verify.hash, 'verify', verifyTokenExpiry());
    const session = await sessionWithContexts(await issueSession(fresh), fresh);
    await logAudit({
      actor_type: 'user', actor_id: user.id, action: 'iam:user:register', resource: `org:${org.id}`,
      decision: true, context: { org: org.id, email },
    }).catch(() => undefined);
    noStore(res);
    res.status(201).json({
      ...session,
      user: { ...publicUser(fresh), email_verified: false },
      ...(exposesLifecycleTokens() ? { emailVerificationToken: verify.value } : {}),
    });
  });

  /** Activate an invited account with a one-time invite code. The code is
   *  generated by a platform admin (or org admin) and returned exactly once. */
  app.post('/v1/auth/invite/accept', async (req, res) => {
    const schema = z.object({
      token: z.string().trim().min(10).max(512),
      password: z.string().min(1).max(PASSWORD_MAX),
      displayName: z.string().trim().max(200).nullish(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    let userId: string | null = null;
    for (const hash of hashCandidates(parsed.data.token)) {
      userId = await consumeOneTimeToken(hash, 'invite');
      if (userId) break;
    }
    if (!userId) {
      return res.status(400).json({ error: 'invalid_invite_token', message: 'This activation code is invalid, expired or already used.' });
    }
    const user = await getUserById(userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (user.active === false) return res.status(403).json({ error: 'account_deactivated' });
    if (user.password_hash) return res.status(409).json({ error: 'account_exists', message: 'This account already has a password.' });
    const policyErr = passwordPolicyError(parsed.data.password, user.email);
    if (policyErr) return res.status(400).json({ error: 'weak_password', message: policyErr });
    await setUserPassword(user.id, await hashPassword(parsed.data.password), { mustChangePassword: true });
    if (parsed.data.displayName) await updateUserProfile(user.id, { displayName: sanitizeName(parsed.data.displayName) });
    const fresh = (await getUserById(user.id)) || user;
    const session = await sessionWithContexts(await issueSession(fresh), fresh);
    await logAudit({
      actor_type: 'user', actor_id: user.id, action: 'iam:user:invite-accept', resource: `user:${user.id}`,
      decision: true, context: { org: user.org_id },
    }).catch(() => undefined);
    noStore(res);
    return res.status(201).json(session);
  });

  app.post('/v1/auth/password/change', async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized', message: 'Bearer token required' });
    let claims: any;
    try {
      claims = verifyAccess(h.slice(7));
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
    if (claims.kind && claims.kind !== 'user') {
      return res.status(403).json({ error: 'password_change_requires_user', message: 'Only a user account can change a password' });
    }
    const schema = z.object({ currentPassword: z.string().max(PASSWORD_MAX), newPassword: z.string().max(PASSWORD_MAX) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const user = await getUserById(claims.sub);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (!user.password_hash) {
      return res.status(409).json({ error: 'password_not_set', message: 'This account has no password (OIDC or dev login). Use reset to set one.' });
    }
    if (!(await verifyPassword(parsed.data.currentPassword, user.password_hash))) {
      return res.status(401).json({ error: 'invalid_credentials', message: 'Current password is incorrect' });
    }
    const policyErr = passwordPolicyError(parsed.data.newPassword, user.email);
    if (policyErr) return res.status(400).json({ error: 'weak_password', message: policyErr });
    if (parsed.data.newPassword === parsed.data.currentPassword) {
      return res.status(400).json({ error: 'password_unchanged', message: 'The new password must be different from the current password.' });
    }
    await setUserPassword(user.id, await hashPassword(parsed.data.newPassword));
    const revoked = await revokeAllRefresh(user.id);
    const revokedKeys = await revokeApiKeysForUser(user.id);
    await logAudit({
      actor_type: 'user', actor_id: user.id, action: 'iam:password:change', resource: `user:${user.id}`,
      decision: true, context: { org: user.org_id, revokedSessions: revoked, revokedApiKeys: revokedKeys },
    }).catch(() => undefined);
    noStore(res);
    res.json({ ok: true, revokedSessions: revoked, revokedApiKeys: revokedKeys, mustChangePassword: false });
  });

  app.post('/v1/auth/password/forgot', async (req, res) => {
    const schema = z.object({
      email: z.string().trim().toLowerCase().email().max(320),
      orgSlug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/).nullish(),
    });
    const parsed = schema.safeParse(req.body);
    // Always 202: never reveal whether the account exists.
    if (!parsed.success) return res.status(202).json({ ok: true });
    const org = await getOrgBySlug(parsed.data.orgSlug || 'acme');
    const user = org ? await findUserByOrgEmail(org.id, parsed.data.email) : null;
    let token: string | undefined;
    if (user?.password_hash) {
      const t = newOneTimeToken('reset');
      await storeOneTimeToken(user.id, t.hash, 'reset', resetTokenExpiry());
      token = t.value;
      await logAudit({
        actor_type: 'user', actor_id: user.id, action: 'iam:password:forgot', resource: `user:${user.id}`,
        decision: true, context: { org: user.org_id },
      }).catch(() => undefined);
    }
    noStore(res);
    res.status(202).json({ ok: true, ...(token && exposesLifecycleTokens() ? { resetToken: token } : {}) });
  });

  app.post('/v1/auth/password/reset', async (req, res) => {
    const schema = z.object({
      token: z.string().min(10).max(512),
      newPassword: z.string().min(1).max(PASSWORD_MAX),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    let userId: string | null = null;
    for (const hash of hashCandidates(parsed.data.token)) {
      userId = await consumeOneTimeToken(hash, 'reset');
      if (userId) break;
    }
    if (!userId) return res.status(400).json({ error: 'invalid_reset_token', message: 'Reset token is invalid, expired or already used' });
    const user = await getUserById(userId);
    if (!user) return res.status(400).json({ error: 'invalid_reset_token' });
    const policyErr = passwordPolicyError(parsed.data.newPassword, user.email);
    if (policyErr) return res.status(400).json({ error: 'weak_password', message: policyErr });
    if (user.password_hash && await verifyPassword(parsed.data.newPassword, user.password_hash)) {
      return res.status(400).json({ error: 'password_unchanged', message: 'The new password must be different from the current password.' });
    }
    await setUserPassword(user.id, await hashPassword(parsed.data.newPassword));
    const revoked = await revokeAllRefresh(user.id);
    const revokedKeys = await revokeApiKeysForUser(user.id);
    await logAudit({
      actor_type: 'user', actor_id: user.id, action: 'iam:password:reset', resource: `user:${user.id}`,
      decision: true, context: { org: user.org_id, revokedSessions: revoked, revokedApiKeys: revokedKeys },
    }).catch(() => undefined);
    noStore(res);
    res.json({ ok: true, revokedSessions: revoked, revokedApiKeys: revokedKeys, mustChangePassword: false });
  });

  app.post('/v1/auth/email/verify', async (req, res) => {
    const token = typeof (req.body || {}).token === 'string' ? (req.body || {}).token : '';
    if (!token) return res.status(400).json({ error: 'token_required' });
    let userId: string | null = null;
    for (const hash of hashCandidates(token)) {
      userId = await consumeOneTimeToken(hash, 'verify');
      if (userId) break;
    }
    if (!userId) return res.status(400).json({ error: 'invalid_verify_token', message: 'Verification token is invalid, expired or already used' });
    await markEmailVerified(userId);
    noStore(res);
    res.json({ ok: true, emailVerified: true });
  });

  app.post('/v1/auth/email/verify/request', async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
    let claims: any;
    try {
      claims = verifyAccess(h.slice(7));
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
    const user = await getUserById(claims.sub);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (user.email_verified) return res.json({ ok: true, emailVerified: true });
    const t = newOneTimeToken('verify');
    await storeOneTimeToken(user.id, t.hash, 'verify', verifyTokenExpiry());
    noStore(res);
    res.json({ ok: true, ...(exposesLifecycleTokens() ? { emailVerificationToken: t.value } : {}) });
  });

  app.get('/v1/auth/sessions', async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
    let claims: any;
    try {
      claims = verifyAccess(h.slice(7));
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
    const sessions = await listRefreshSessions(claims.sub);
    noStore(res);
    res.json(sessions);
  });

  app.delete('/v1/auth/sessions/:id', async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
    let claims: any;
    try {
      claims = verifyAccess(h.slice(7));
    } catch {
      return res.status(401).json({ error: 'invalid_token' });
    }
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const ok = await revokeRefreshById(claims.sub, req.params.id);
    if (!ok) return res.status(404).json({ error: 'session_not_found' });
    res.json({ ok: true });
  });

  /**
   * Delegated token exchange (issue #22): a Tier-2 service credential gets a
   * short-lived token bound to one user/org/account, with an audience and a
   * scopes subset. Cross-tenant targets are refused and every exchange is
   * audit-logged.
   */
  app.post('/v1/auth/exchange', async (req, res) => {
    const caller = await resolveServiceIdentity(req);
    if (!caller.ok) return res.status(caller.status).json({ error: caller.error, message: caller.message });
    const schema = z.object({
      userId: z.string().uuid(),
      accountId: z.string().uuid().nullish(),
      orgId: z.string().uuid().nullish(),
      scopes: z.array(z.string().min(1).max(200)).max(100).optional(),
      audience: z.string().min(1).max(200).nullish(),
      ttlSeconds: z.number().int().min(60).max(3600).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { userId, accountId, orgId, scopes: requested, audience, ttlSeconds } = parsed.data;

    if (!caller.orgId) return res.status(403).json({ error: 'caller_org_unbound', message: 'The calling credential has no organization binding' });
    const user = await getUserById(userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (user.active === false) return res.status(403).json({ error: 'account_deactivated', message: 'The target account is deactivated' });
    const targetOrg = await getOrgById(user.org_id);
    if (!targetOrg || targetOrg.status === 'suspended') {
      return res.status(403).json({ error: 'org_suspended', message: 'The target organization is suspended or missing' });
    }

    // Target tenant binding: the caller's account/org decides what is reachable.
    const account = await getAccountById(accountId || caller.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    if (caller.orgId && account.org_id !== caller.orgId) {
      return res.status(403).json({ error: 'cross_tenant', message: 'Target account belongs to another organization' });
    }
    if (orgId && orgId !== account.org_id) {
      return res.status(403).json({ error: 'cross_tenant', message: 'orgId does not match the target account' });
    }
    if (user.org_id !== account.org_id) {
      return res.status(403).json({ error: 'cross_tenant', message: 'Target user belongs to another organization' });
    }

    const scopes = requested === undefined ? caller.scopes.slice() : requested;
    if (!scopesSubset(scopes, caller.scopes)) {
      return res.status(403).json({ error: 'scope_escalation', message: 'Cannot delegate scopes the caller does not hold' });
    }

    const { token, expiresIn } = signDelegated({
      userId: user.id,
      ver: Number(user.auth_version) || 0,
      org: user.org_id,
      account: account.id,
      scopes,
      actor: caller.id,
      actorKind: caller.kind,
      audience: audience || undefined,
      ttlSeconds,
    });
    await logAudit({
      actor_type: caller.kind,
      actor_id: caller.id,
      action: 'iam:token:exchange',
      resource: `user:${user.id}`,
      decision: true,
      context: {
        org: user.org_id,
        callerOrg: caller.orgId || user.org_id,
        account: account.id,
        targetUser: user.id,
        scopes,
        ...(audience ? { audience } : {}),
        ttlSeconds: expiresIn,
      },
    }).catch(() => undefined);
    noStore(res);
    res.json({
      accessToken: token,
      expiresIn,
      tokenType: 'Bearer',
      delegated: true,
      userId: user.id,
      orgId: user.org_id,
      accountId: account.id,
      scopes,
      ...(audience ? { audience } : {}),
    });
  });

  // Refresh xoay vòng NGUYÊN TỬ: consume+revoke 1 bước → replay/race đều rớt.
  // Reuse signal: one rotated token presented again revokes the whole family,
  // because two valid holders means the token leaked. A token revoked by
  // logout/admin action is NOT a reuse signal: its replay returns 401 but must
  // not kill the user's other sessions.
  app.post('/v1/auth/refresh', async (req, res) => {
    const { refreshToken } = (req.body || {}) as any;
    if (!refreshToken) return res.status(400).json({ error: 'invalid_refresh_token', message: 'refreshToken required' });
    const rec = await consumeAndRevokeRefresh(refreshToken);
    if (!rec) {
      const owner = await findRefreshOwner(refreshToken).catch(() => null);
      if (owner?.consumed_at) {
        // A consumed token presented again is a reuse signal. Revoke the whole
        // token family (and bump auth_version for access tokens) instead of
        // only logging; otherwise a stolen token can keep a parallel chain.
        await revokeAllRefresh(owner.user_id).catch(() => 0);
        await logAudit({
          actor_type: 'user', actor_id: owner.user_id, action: 'iam:auth:refresh-reuse',
          resource: `user:${owner.user_id}`, decision: false,
          context: { reason: 'consumed_refresh_token_replayed' },
        }).catch(() => undefined);
        console.warn(`[iam][security] refresh reuse detected for user ${owner.user_id} — all sessions revoked`);
      }
      return res.status(401).json({ error: 'invalid_refresh' });
    }
    const user = await getUserById(rec.user_id).catch(() => null);
    if (!user || user.active === false) return res.status(401).json({ error: 'account_deactivated' });
    const org = await getOrgById(user.org_id);
    if (org && org.status === 'suspended') return orgSuspendedResponse(res);
    const rt = newRefreshToken();
    await storeRefresh(rec.user_id, rt.hash, refreshExpiry(), rec.password_change_required);
    const roles = await rolesForUser(user.id).then((rows) => rows.map((r) => r.slug).slice(0, 50)).catch(() => []);
    const { token, expiresIn } = signAccess({
      sub: user.id, email: user.email, org: user.org_id, ver: Number(user.auth_version) || 0,
      pcr: rec.password_change_required,
      adm: user.is_org_admin === true,
      ...(roles.length ? { roles } : {}),
    });
    noStore(res);
    res.json({ accessToken: token, expiresIn, refreshToken: rt.value, mustChangePassword: rec.password_change_required });
  });

  // Logout: thu hồi refresh token.
  app.post('/v1/auth/logout', async (req, res) => {
    const { refreshToken } = (req.body || {}) as any;
    if (!refreshToken) return res.status(400).json({ error: 'invalid_refresh_token', message: 'refreshToken required' });
    await revokeRefresh(refreshToken);
    res.json({ ok: true });
  });

  // Logout mọi nơi: dùng refreshToken còn hiệu lực để chứng minh sở hữu,
  // rồi thu hồi TẤT CẢ session của chính user đó (không nhận userId tùy ý).
  app.post('/v1/auth/logout-all', async (req, res) => {
    const { refreshToken } = (req.body || {}) as any;
    if (!refreshToken) return res.status(400).json({ error: 'invalid_refresh_token', message: 'refreshToken required' });
    const rec = await consumeRefresh(refreshToken);
    if (!rec) return res.status(401).json({ error: 'invalid_refresh' });
    const revoked = await revokeAllRefresh(rec.user_id);
    res.json({ ok: true, revoked });
  });

  // Who-am-I: user record của chính Bearer token.
  app.get('/v1/auth/me', async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
    try {
      const decoded: any = verifyAccess(h.slice(7));
      const user = await getUserById(decoded.sub);
      if (!user) return res.status(404).json({ error: 'user_not_found' });
      if (user.active === false) return res.status(401).json({ error: 'account_deactivated', message: 'This account has been deactivated.' });
      if (Number(decoded.ver || 0) !== Number(user.auth_version || 0)) {
        return res.status(401).json({ error: 'token_revoked', message: 'This session was revoked. Sign in again.' });
      }
      const meOrg = await getOrgById(user.org_id);
      if (meOrg && meOrg.status === 'suspended') return orgSuspendedResponse(res);
      res.json({ user: publicUser(user), kind: decoded.kind || 'user' });
    } catch (e: any) {
      return res.status(401).json({ error: 'invalid_token', message: e.message });
    }
  });


  // Read only the current credential's effective access to console entry points.
  app.get('/v1/auth/console-access', async (req, res, next) => {
    noStore(res);
    try {
      const bearer = firstHeader(req.headers.authorization as any);
      const selected = req.query.accountId;
      if (selected !== undefined && (typeof selected !== 'string' || !isUuid(selected))) {
        return res.status(400).json({ error: 'invalid_account' });
      }
      if (bearer.startsWith('Bearer ')) {
        let claims: ReturnType<typeof verifyAccess>;
        try { claims = verifyAccess(bearer.slice(7)); }
        catch { return res.status(401).json({ error: 'invalid_token' }); }
        if (!isUserSessionClaims(claims)) return res.status(403).json({ error: 'user_session_required' });
        const status = await claimsUserStatus(claims);
        if (status === 'org_suspended') return orgSuspendedResponse(res);
        if (status === 'password_change_required') return passwordChangeRequiredResponse(res);
        if (status !== 'ok') return res.status(401).json({ error: 'invalid_session' });
        const user = await getUserById(claims.sub);
        if (!user) return res.status(401).json({ error: 'invalid_session' });
        const candidateId = selected || claims.account;
        const account = candidateId ? await getAccountById(candidateId) : null;
        const accountId = account?.org_id === user.org_id ? account?.id : undefined;
        return res.json({ access: await consoleAccess({
          user, orgId: claims.org, account: claims.account, selectedAccount: accountId,
          selectedOrg: user.org_id, scopes: claims.scopes?.length ? claims.scopes : ['*'],
        }) });
      }

      const rawKey = firstHeader(req.headers['x-api-key'] as any);
      const key = rawKey ? await verifyApiKey(rawKey) : null;
      if (!key) return res.status(401).json({ error: 'unauthorized' });
      const account = await getAccountById(key.account_id);
      if (!account || account.status === 'retired') return res.status(401).json({ error: 'invalid_api_key' });
      const org = await getOrgById(account.org_id);
      if (org?.status === 'suspended') return orgSuspendedResponse(res);
      const user = key.user_id ? await getUserById(key.user_id) : null;
      if (key.user_id && (!user || user.active === false)) return res.status(401).json({ error: 'invalid_api_key' });
      return res.json({ access: await consoleAccess({
        user, orgId: account.org_id, account: account.id, selectedAccount: account.id,
        selectedOrg: account.org_id, scopes: key.scopes,
      }) });
    } catch (err) {
      return next(err);
    }
  });

  /** Authorized contexts for the signed-in email. Read-only metadata; no
   *  tokens are minted here. Platform context still requires its own MFA
   *  exchange, and tenant switches revalidate membership server-side. */
  app.get('/v1/auth/contexts', async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
    let claims: any;
    try { claims = verifyAccess(h.slice(7)); } catch { return res.status(401).json({ error: 'invalid_token' }); }
    if (claims.kind && claims.kind !== 'user') return res.status(403).json({ error: 'user_session_required' });
    const user = await getUserById(String(claims.sub));
    if (!user || user.active === false) return res.status(401).json({ error: 'account_deactivated' });
    if (Number(claims.ver || 0) !== Number(user.auth_version || 0)) {
      return res.status(401).json({ error: 'token_revoked', message: 'This session was revoked. Sign in again.' });
    }
    const currentOrg = await getOrgById(user.org_id);
    if (!currentOrg) return res.status(404).json({ error: 'org_not_found' });
    if (currentOrg.status === 'suspended') return orgSuspendedResponse(res);
    const { contexts, current, preferred } = await authorizedContextsFor(user);
    res.json({
      current,
      contexts,
      preferred,
      platformPreferred: preferred?.type === 'platform' && preferred.id !== current?.id,
    });
  });

  app.post('/v1/auth/contexts/switch', loginLimiter, async (req, res) => {
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized' });
    let claims: any;
    try { claims = verifyAccess(h.slice(7)); } catch { return res.status(401).json({ error: 'invalid_token' }); }
    if (claims.kind && claims.kind !== 'user') return res.status(403).json({ error: 'user_session_required' });
    const currentUser = await getUserById(String(claims.sub));
    if (!currentUser || currentUser.active === false) return res.status(401).json({ error: 'account_deactivated' });
    if (Number(claims.ver || 0) !== Number(currentUser.auth_version || 0)) return res.status(401).json({ error: 'token_revoked' });
    const currentOrg = await getOrgById(currentUser.org_id);
    if (!currentOrg) return res.status(404).json({ error: 'org_not_found' });
    if (currentOrg.status === 'suspended') return orgSuspendedResponse(res);
    const parsed = z.object({
      orgId: z.string().uuid(),
      // A context switch is a fresh authentication of the target identity, not
      // an email lookup. The target row's own password is always required.
      password: z.string().max(PASSWORD_MAX).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: 'orgId (uuid) and target password required' });
    const targetOrg = await getOrgById(parsed.data.orgId);
    if (!targetOrg || targetOrg.status === 'suspended') return res.status(404).json({ error: 'org_not_found' });
    if (targetOrg.kind === 'platform') {
      return res.status(409).json({
        error: 'platform_context_login_required',
        message: isGlobalMfaEnabled()
          ? 'Sign in with the platform organization and complete MFA to enter Platform Administration.'
          : 'Sign in with the platform organization to enter Platform Administration.',
        orgSlug: targetOrg.slug,
      });
    }
    const rows = await listUserRowsByEmail(currentUser.email);
    const membership = rows.find((u) => u.org_id === targetOrg.id && u.active !== false);
    // Context discovery returns metadata, not password material. Reload the
    // authoritative identity for authentication (the PostgreSQL projection
    // intentionally omits password_hash).
    const target = membership ? await getUserById(membership.id) : null;
    if (!target || target.active === false || target.org_id !== targetOrg.id
      || target.email.trim().toLowerCase() !== currentUser.email.trim().toLowerCase()) {
      return res.status(403).json({ error: 'context_not_authorized', message: 'No membership for this organization.' });
    }
    if (!target.password_hash) {
      // OIDC-only / invited rows must establish their own session. Never mint
      // one from another row that merely shares the email address.
      return res.status(403).json({
        error: 'target_login_required',
        message: 'Sign in with this organization to establish its session.',
        orgSlug: targetOrg.slug,
      });
    }
    if (typeof parsed.data.password !== 'string' || parsed.data.password.length === 0) {
      return res.status(401).json({ error: 'target_password_required', message: 'Enter the target organization password to switch.' });
    }
    const left = await lockRemaining(target.id);
    if (left > 0) return sendLocked(res, left);
    if (!(await verifyPassword(parsed.data.password, target.password_hash))) {
      const lockedFor = await recordLoginFailure(target.id);
      await logAudit({
        actor_type: 'user', actor_id: target.id, action: 'iam:auth:context-switch', resource: `org:${targetOrg.id}`,
        decision: false, context: { fromOrg: currentUser.org_id, toOrg: targetOrg.id, method: 'password', ...(lockedFor ? { lockedForSeconds: lockedFor } : {}) },
      }).catch(() => undefined);
      return res.status(401).json({ error: 'invalid_credentials', message: 'Email or password is incorrect' });
    }
    // When MFA is enabled globally, the target row's own second factor is
    // mandatory; the caller row's MFA is never proof for another identity.
    if (isGlobalMfaEnabled() && await mfaEnabled(target.id)) return sendMfaChallenge(res, target.id, 'context');
    await clearLoginFailures(target.id);
    const session = await sessionWithContexts(await issueSession(target), target);
    await logAudit({
      actor_type: 'user', actor_id: target.id, action: 'iam:auth:context-switch', resource: `org:${targetOrg.id}`,
      decision: true, context: { fromOrg: currentUser.org_id, toOrg: targetOrg.id, method: 'password' },
    }).catch(() => undefined);
    noStore(res);
    res.json({ ...session, context: { id: `tenant:${targetOrg.id}`, type: 'tenant', orgId: targetOrg.id, slug: targetOrg.slug, name: targetOrg.display_name, role: target.is_org_admin ? 'org_admin' : 'member' } });
  });

  app.get('/v1/auth/verify', async (req, res) => {    const h = firstHeader(req.headers.authorization as any);
    const apiKey = firstHeader(req.headers['x-api-key'] as any);
    if (h.startsWith('Bearer ')) {
      try {
        const decoded: any = verifyAccess(h.slice(7));
        if (decoded.account) {
          const claimAccount = await getAccountById(String(decoded.account));
          if (!claimAccount) {
            return res.status(403).json({ valid: false, error: 'account_not_found' });
          }
          if ((claimAccount.status || 'active') === 'retired') {
            return res.status(403).json({ valid: false, error: 'account_retired', message: 'This account has been retired.' });
          }
        }
        if (decoded.kind === 'exec-delegated') {
          // Execution grants are data-plane-only and die when the execution is
          // completed/released, the runner is disabled/deleted, or they expire.
          const grant = await verifyExecutionDelegation(String(decoded.jti || ''));
          if (!grant
            || grant.user_id !== String(decoded.sub || '')
            || grant.execution_id !== String(decoded.exec || '')
            || grant.runner_id !== String(decoded.runner || '')) {
            return res.status(401).json({ valid: false, error: 'delegation_revoked', message: 'This execution grant was revoked or expired.' });
          }
          // A running execution must not outlive the tenant/owner that
          // authorized it: suspension, deactivation and session revocation
          // take effect on the next data-plane call, not only at grant expiry.
          const grantUser = await getUserById(String(decoded.sub || ''));
          if (!grantUser || grantUser.active === false) {
            return res.status(401).json({ valid: false, error: 'account_deactivated', message: 'This account has been deactivated.' });
          }
          if (Number(decoded.ver || 0) !== Number(grantUser.auth_version || 0)) {
            return res.status(401).json({ valid: false, error: 'token_revoked', message: 'This session was revoked. Sign in again.' });
          }
          const grantOrg = await getOrgById(grantUser.org_id);
          if (grantOrg && grantOrg.status === 'suspended') {
            return res.status(403).json({ valid: false, error: 'org_suspended', message: 'This organization is suspended.' });
          }
        }
        if (decoded.kind !== 'service-account') {
          const user = await getUserById(String(decoded.sub || ''));
          if (!user || user.active === false) {
            return res.status(401).json({ valid: false, error: 'account_deactivated', message: 'This account has been deactivated.' });
          }
          if (Number(decoded.ver || 0) !== Number(user.auth_version || 0)) {
            return res.status(401).json({ valid: false, error: 'token_revoked', message: 'This session was revoked. Sign in again.' });
          }
          const verifyOrg = await getOrgById(user.org_id);
          if (verifyOrg && verifyOrg.status === 'suspended') {
            return res.status(403).json({ valid: false, error: 'org_suspended', message: 'This organization is suspended.' });
          }
          if (isUserSessionClaims(decoded) && decoded.pcr === true) {
            return res.status(403).json({ valid: false, error: 'password_change_required', message: 'Change your initial password before using protected APIs.' });
          }
        } else if (decoded.kind === 'service-account') {
          const sa = await getServiceAccount(String(decoded.sub || ''));
          const account = decoded.account ? await getAccountById(String(decoded.account)) : null;
          const org = account ? await getOrgById(account.org_id) : null;
          if (!sa || sa.revoked_at) return res.status(403).json({ valid: false, error: 'service_account_revoked' });
          if (account && (account.status || 'active') === 'retired') {
            return res.status(403).json({ valid: false, error: 'account_retired', message: 'This account has been retired.' });
          }
          if (!account || !org || org.status === 'suspended') {
            return res.status(403).json({ valid: false, error: 'org_suspended', message: 'This organization is suspended.' });
          }
        }
        let verifiedOrgId = typeof decoded.org === 'string' ? decoded.org : null;
        if (!verifiedOrgId && typeof decoded.account === 'string') {
          verifiedOrgId = (await getAccountById(decoded.account))?.org_id || null;
        }
        if (!verifiedOrgId && typeof decoded.sub === 'string') {
          verifiedOrgId = (await getUserById(decoded.sub))?.org_id || null;
        }
        return res.json({ valid: true, type: 'jwt', claims: decoded, ...(verifiedOrgId ? { org_id: verifiedOrgId } : {}) });
      } catch (e: any) {
        const message = String(e?.message || 'invalid token');
        return res.status(401).json({
          valid: false,
          ...(/expired/i.test(message) ? { error: 'token_expired' } : {}),
          message,
        });
      }
    }
    if (apiKey) {
      const rec = await verifyApiKey(apiKey);
      if (rec) {
        const acc = rec.account_id ? await getAccountById(rec.account_id) : null;
        const keyOrg = acc ? await getOrgById(acc.org_id) : null;
        if (acc && (acc.status || 'active') === 'retired') {
          return res.status(403).json({ valid: false, error: 'account_retired' });
        }
        if (!acc || !keyOrg || keyOrg.status === 'suspended') {
          return res.status(403).json({ valid: false, error: 'org_suspended' });
        }
        return res.json({ valid: true, type: 'apikey', ...rec, org_id: keyOrg.id });
      }
      const runnerKey = await verifyPlatformRunnerKey(apiKey);
      if (runnerKey) {
        return res.json({
          valid: true,
          type: 'platform-runner-key',
          kind: 'platform-runner',
          id: runnerKey.id,
          runner_id: runnerKey.runner_id,
          name: runnerKey.name,
          scopes: runnerKey.scopes,
        });
      }
      return res.status(401).json({ valid: false });
    }
    return res.status(400).json({ error: 'credential_required', message: 'provide Bearer or X-API-Key' });
  });

  // ---------- Organizations ----------
  // Read scoped to the caller's own org (#7): an authenticated principal must
  // not enumerate other tenants. Callers without an org (machine tokens) get [].
  app.get('/v1/orgs', async (req, res) => {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    const query = pageQuery(req, ['slug', 'display_name', 'status', 'created_at'], 'slug');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status.toLowerCase() : '';
    if (status && !['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
    const all = org ? (await listOrganizations()).filter((o) => o.id === org) : [];
    const filtered = filterByQuery(all, query.q, (o) => `${o.slug} ${o.display_name || ''}`)
      .filter((o) => !status || (o.status || 'active') === status);
    const sorted = sortRows(filtered, query, {
      slug: (o) => o.slug,
      display_name: (o) => o.display_name || '',
      status: (o) => o.status || 'active',
      created_at: (o) => o.created_at || '',
    }, (o) => o.id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    res.json(pagePayload(query, sorted.length, page));
  });
  app.get('/v1/orgs/:orgId', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    const org = await getOrgById(req.params.orgId);
    if (!org) return res.status(404).json({ error: 'org_not_found' });
    if (!(await canActForOrg(req, TRUST_STAMPED, req.params.orgId))) {
      return res.status(403).json({ error: 'forbidden', message: 'organization belongs to another tenant' });
    }
    noStore(res);
    res.json(org);
  });

  app.get('/v1/orgs/:orgId/quotas', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    const org = await getOrgById(req.params.orgId);
    if (!org) return res.status(404).json({ error: 'org_not_found' });
    if (!(await canActForOrg(req, TRUST_STAMPED, req.params.orgId))) {
      return res.status(403).json({ error: 'forbidden', message: 'organization belongs to another tenant' });
    }
    const [quotas, overrides] = await Promise.all([
      effectiveQuotasWithUsage(req.params.orgId),
      listOrgQuotas(req.params.orgId),
    ]);
    noStore(res);
    res.json({ orgId: req.params.orgId, quotas, overrides, defaults: quotaDefaults() });
  });

  app.patch('/v1/orgs/:orgId', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    const org = await getOrgById(req.params.orgId);
    if (!org) return res.status(404).json({ error: 'org_not_found' });
    if (org.kind === 'platform') {
      return res.status(403).json({ error: 'platform_org_protected', message: 'the platform organization is managed by the platform control plane' });
    }
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, org.id))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'only an organization administrator can update the organization' });
    }
    const raw = (req.body || {}).displayName;
    if (typeof raw !== 'string') return res.status(400).json({ error: 'invalid_body', message: 'displayName is required' });
    const displayName = sanitizeName(raw);
    if (displayName.length < 2) return res.status(400).json({ error: 'invalid_display_name', message: 'displayName must be at least 2 characters' });
    const updated = await withTransaction(async () => {
      const value = await updateOrganization(org.id, { displayName });
      await auditMutation(req, 'iam:org:update', `org:${org.id}`, { displayName });
      return value;
    });
    res.json(updated);
  });

  app.post('/v1/orgs', async (req, res) => {
    try {
      const schema = z.object({
        slug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/),
        displayName: z.string().trim().min(2).max(200),
      });
      const b = schema.parse(req.body);
      const allowDirect = (process.env.IAM_ALLOW_DIRECT_ORG_CREATE ?? (IS_PROD ? 'false' : 'true')) === 'true';
      if (!allowDirect) {
        return res.status(403).json({
          error: 'platform_org_create_required',
          message: 'organization creation is managed by a platform administrator',
        });
      }
      const created = await withTransaction(async () => {
        const org = await createOrganization(sanitizeName(b.slug, 64), sanitizeName(b.displayName));
        await auditMutation(req, 'iam:org:create', `org:${org.id}`, { slug: org.slug });
        return org;
      });
      res.status(201).json(created);
    } catch (e: any) {
      if (e?.code === 'audit_write_failed' || e?.status === 503) throw e;
      if (e?.code === 'reserved_org_slug' || e?.status === 403) {
        return res.status(403).json({ error: 'reserved_org_slug', message: 'This organization slug is reserved for platform administration.' });
      }
      if (isUniqueViolation(e) || e?.status === 409) {
        return res.status(409).json({ error: 'conflict', message: 'organization slug exists' });
      }
      res.status(400).json({ error: 'invalid_body', message: e.message });
    }
  });

  // ---------- Accounts ----------
  app.get('/v1/orgs/:orgId/accounts', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    if (!(await getOrgById(req.params.orgId))) return res.status(404).json({ error: 'org_not_found' });
    // Tenant guard (#7) — same as the write route.
    if (!(await canActForOrg(req, TRUST_STAMPED, req.params.orgId))) {
      return res.status(403).json({ error: 'forbidden', message: 'organization belongs to another tenant' });
    }
    const query = pageQuery(req, ['slug', 'display_name', 'status'], 'slug');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status.toLowerCase() : '';
    if (status && !['active', 'retired'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
    const filtered = filterByQuery(await listAccounts(req.params.orgId), query.q, (a) => `${a.slug} ${a.display_name || ''}`)
      .filter((a) => !status || (a.status || 'active') === status);
    const sorted = sortRows(filtered, query, {
      slug: (a) => a.slug,
      display_name: (a) => a.display_name || '',
      status: (a) => a.status || 'active',
    }, (a) => a.id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    res.json(pagePayload(query, sorted.length, page));
  });
  app.post('/v1/orgs/:orgId/accounts', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    try {
      const schema = z.object({
        slug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/),
        displayName: z.string().trim().min(2).max(200),
      });
      const b = schema.parse(req.body);
      if (!(await getOrgById(req.params.orgId))) return res.status(404).json({ error: 'org_not_found' });
      if (!(await canActForOrg(req, TRUST_STAMPED, req.params.orgId))) {
        return res.status(403).json({ error: 'forbidden', message: 'organization belongs to another tenant' });
      }
      if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, req.params.orgId, 'iam:account:create'))) return;
      const created = await withTransaction(async () => {
        const account = await createAccount(req.params.orgId, b.slug, sanitizeName(b.displayName));
        await auditMutation(req, 'iam:account:create', `account:${account.id}`, { org: req.params.orgId, slug: account.slug });
        return account;
      });
      res.status(201).json(created);
    } catch (e: any) {
      if (e?.code === 'audit_write_failed' || e?.status === 503) throw e;
      if (isUniqueViolation(e) || e?.status === 409) {
        return res.status(409).json({ error: 'conflict', message: 'account slug exists' });
      }
      res.status(400).json({ error: 'invalid_body', message: e.message });
    }
  });

  app.get('/v1/accounts/:accountId', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id' });
    const account = await getAccountById(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    if (
      !(await canActForAccount(req, TRUST_STAMPED, account.id))
      && !(await callerIsOrgAdmin(req, TRUST_STAMPED, account.org_id))
    ) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const [keys, serviceAccounts] = await Promise.all([
      listApiKeys(account.id),
      listServiceAccounts(account.id),
    ]);
    res.json({
      account,
      apiKeys: keys.length,
      activeApiKeys: keys.filter((key) => !key.revoked_at).length,
      serviceAccounts: serviceAccounts.length,
      activeServiceAccounts: serviceAccounts.filter((sa) => !sa.revoked_at).length,
    });
  });

  app.patch('/v1/accounts/:accountId', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    const account = await getAccountById(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, account.org_id))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'only an organization administrator can update an account' });
    }
    const raw = (req.body || {}).displayName;
    if (typeof raw !== 'string') return res.status(400).json({ error: 'invalid_body', message: 'displayName is required' });
    const displayName = sanitizeName(raw);
    if (displayName.length < 2) return res.status(400).json({ error: 'invalid_display_name', message: 'displayName must be at least 2 characters' });
    const updated = await withTransaction(async () => {
      const value = await updateAccount(account.id, { displayName });
      await auditMutation(req, 'iam:account:update', `account:${account.id}`, { displayName });
      return value;
    });
    res.json(updated);
  });

  app.post('/v1/accounts/:accountId/retire', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id' });
    const account = await getAccountById(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, account.org_id))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'only an organization administrator can retire an account' });
    }
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).trim().slice(0, 500) : '';
    if (reason.length < 3) return res.status(400).json({ error: 'reason_required', message: 'A retirement reason is required.' });
    const result = await withTransaction(async () => {
      const updated = await setAccountStatus(account.id, 'retired', String((await resolveCallerUser(req, TRUST_STAMPED)) || ''), reason);
      let revokedKeys = 0;
      for (const key of await listApiKeys(account.id)) {
        if (!key.revoked_at && await revokeApiKey(key.id)) revokedKeys += 1;
      }
      let revokedServiceAccounts = 0;
      for (const sa of await listServiceAccounts(account.id)) {
        if (!sa.revoked_at && await revokeServiceAccount(sa.id)) revokedServiceAccounts += 1;
      }
      await auditMutation(req, 'iam:account:retire', `account:${account.id}`, {
        org: account.org_id, reason, revokedKeys, revokedServiceAccounts,
      });
      return { account: updated, revokedKeys, revokedServiceAccounts };
    });
    res.json({ ok: true, ...result });
  });

  app.post('/v1/accounts/:accountId/reactivate', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id' });
    const account = await getAccountById(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, account.org_id))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'only an organization administrator can reactivate an account' });
    }
    const updated = await withTransaction(async () => {
      const row = await setAccountStatus(account.id, 'active', String((await resolveCallerUser(req, TRUST_STAMPED)) || ''), '');
      await auditMutation(req, 'iam:account:reactivate', `account:${account.id}`, { org: account.org_id });
      return row;
    });
    res.json({ ok: true, account: updated, note: 'revoked credentials are not restored' });
  });

  // ---------- Users ----------
  app.post('/v1/orgs/:orgId/users', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    const schema = z.object({
      email: z.string().trim().toLowerCase().email().max(320),
      // nullish (not just optional): SDKs often serialize missing fields as
      // explicit null (e.g. Python display_name=None) — accept both.
      displayName: z.string().trim().max(200).nullish(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    if (!(await getOrgById(req.params.orgId))) return res.status(404).json({ error: 'org_not_found' });
    const { email, displayName } = parsed.data;
    if (!(await canActForOrg(req, TRUST_STAMPED, req.params.orgId))) {
      return res.status(403).json({ error: 'forbidden', message: 'organization belongs to another tenant' });
    }
    if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, req.params.orgId, 'iam:user:create'))) return;
    const result = await withTransaction(async () => {
      const created = await upsertUser(req.params.orgId, email, displayName ? sanitizeName(displayName) : undefined);
      const inviteToken = await issueInvite(created);
      await auditMutation(req, 'iam:user:create', `user:${created.id}`, { org: req.params.orgId, email, inviteIssued: !!inviteToken });
      return { created, inviteToken };
    });
    noStore(res);
    res.status(201).json({ ...publicUser(result.created), inviteToken: result.inviteToken });
  });

  app.get('/v1/orgs/:orgId/users', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id', message: 'orgId must be a UUID' });
    if (!(await getOrgById(req.params.orgId))) return res.status(404).json({ error: 'org_not_found' });
    // Tenant guard (#7) — same as the write route.
    if (!(await canActForOrg(req, TRUST_STAMPED, req.params.orgId))) {
      return res.status(403).json({ error: 'forbidden', message: 'organization belongs to another tenant' });
    }
    const query = pageQuery(req, ['email', 'display_name', 'active', 'is_org_admin'], 'email');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const activeRaw = req.query.active;
    const active = activeRaw === undefined ? undefined : String(activeRaw) === 'true';
    if (activeRaw !== undefined && !['true', 'false'].includes(String(activeRaw).toLowerCase())) {
      return res.status(400).json({ error: 'invalid_active' });
    }
    const adminRaw = req.query.isOrgAdmin;
    const isOrgAdmin = adminRaw === undefined ? undefined : String(adminRaw) === 'true';
    if (adminRaw !== undefined && !['true', 'false'].includes(String(adminRaw).toLowerCase())) {
      return res.status(400).json({ error: 'invalid_isOrgAdmin' });
    }
    const filtered = filterByQuery(await listUsers(req.params.orgId), query.q, (u) => `${u.email} ${u.display_name || ''}`)
      .filter((u) => active === undefined || (u.active !== false) === active)
      .filter((u) => isOrgAdmin === undefined || !!u.is_org_admin === isOrgAdmin);
    const sorted = sortRows(filtered, query, {
      email: (u) => u.email,
      display_name: (u) => u.display_name || '',
      active: (u) => u.active !== false,
      is_org_admin: (u) => !!u.is_org_admin,
    }, (u) => u.id);
    const page = sorted.slice(query.offset, query.offset + query.limit).map(publicUser);
    res.json(pagePayload(query, sorted.length, page));
  });

  // ---------- Roles & Policies (AWS-style) ----------
  const SLUG_RE = /^[a-z0-9-]{1,64}$/;
  app.post('/v1/accounts/:accountId/roles', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    const { slug, description } = (req.body || {}) as any;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
      return res.status(400).json({ error: 'invalid_slug', message: 'slug must match ^[a-z0-9-]{1,64}$' });
    }
    // null ≡ absent for optional fields (SDKs serialize missing values as null).
    if (description != null && (typeof description !== 'string' || description.length > 500)) {
      return res.status(400).json({ error: 'invalid_description', message: 'description ≤500 chars' });
    }
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const orgId = await orgForAccount(req.params.accountId);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:role:create'))) return;
    const created = await withTransaction(async () => {
      const role = await createRole(req.params.accountId, slug, sanitizeName(description || ''));
      await auditMutation(req, 'iam:role:create', `role:${role.id}`, { account: req.params.accountId, slug });
      return role;
    });
    res.status(201).json(created);
  });

  app.get('/v1/accounts/:accountId/roles', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    // Tenant guard (#7) — same as the write route.
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const query = pageQuery(req, ['slug', 'description'], 'slug');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const filtered = filterByQuery(await listRoles(req.params.accountId), query.q, (r) => `${r.slug} ${r.description || ''}`);
    const sorted = sortRows(filtered, query, {
      slug: (r) => r.slug,
      description: (r) => r.description || '',
    }, (r) => r.id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    res.json(pagePayload(query, sorted.length, page));
  });

  // Policies attached to one role (management UI + attach verification).
  app.get('/v1/roles/:roleId/policies', async (req, res) => {
    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    const role = await getRoleById(req.params.roleId);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    // Tenant guard (#7): policy documents are tenant data.
    if (!(await canActForAccount(req, TRUST_STAMPED, role.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'role belongs to another tenant' });
    }
    res.json(await policiesForRole(req.params.roleId));
  });

  app.patch('/v1/roles/:roleId', async (req, res) => {
    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    const role = await getRoleById(req.params.roleId);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, role.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'role belongs to another tenant' });
    }
    if (typeof (req.body || {}).description !== 'string') {
      return res.status(400).json({ error: 'invalid_body', message: 'description is required' });
    }
    const description = sanitizeName(String((req.body || {}).description), 500);
    const orgId = await orgForAccount(role.account_id);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:role:update'))) return;
    const updated = await withTransaction(async () => {
      const value = await updateRole(role.id, { description });
      await auditMutation(req, 'iam:role:update', `role:${role.id}`, { account: role.account_id });
      return value;
    });
    res.json(updated);
  });

  app.delete('/v1/roles/:roleId', async (req, res) => {    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    const role = await getRoleById(req.params.roleId);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, role.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'role belongs to another tenant' });
    }
    const orgId = await orgForAccount(role.account_id);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:role:delete'))) return;
    const ok = await withTransaction(async () => {
      const deleted = await deleteRole(req.params.roleId);
      if (!deleted) return false;
      await auditMutation(req, 'iam:role:delete', `role:${req.params.roleId}`, { account: role.account_id });
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'role_not_found' });
    res.json({ ok: true });
  });

  app.post('/v1/accounts/:accountId/policies', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    const { slug, description, managed } = (req.body || {}) as any;
    let { document } = (req.body || {}) as any;
    // `managed: "ReadOnlyAccess"` instantiates a managed policy in this account.
    if (managed != null) {
      if (typeof managed !== 'string' || !Object.prototype.hasOwnProperty.call(MANAGED_POLICIES, managed)) {
        return res.status(400).json({ error: 'invalid_managed_policy', message: `managed must be one of ${Object.keys(MANAGED_POLICIES).join(', ')}` });
      }
      if (document) return res.status(400).json({ error: 'invalid_body', message: 'send either document or managed, not both' });
      document = MANAGED_POLICIES[managed].document;
    }
    if (!slug || !document) return res.status(400).json({ error: 'slug+document required' });
    if (typeof slug !== 'string' || !/^[a-z0-9-]{1,64}$/.test(slug)) {
      return res.status(400).json({ error: 'invalid_slug', message: 'slug must match ^[a-z0-9-]{1,64}$' });
    }
    const docErr = validatePolicyDocument(document);
    if (docErr) return res.status(400).json({ error: 'invalid_document', message: docErr });
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const orgId = await orgForAccount(req.params.accountId);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:policy:create'))) return;
    const desc = description || (managed ? `${managed} (managed): ${MANAGED_POLICIES[managed].description}` : '');
    const created = await withTransaction(async () => {
      const policy = await createPolicy(req.params.accountId, slug, sanitizeName(desc), document);
      await auditMutation(req, 'iam:policy:create', `policy:${policy.id}`, { account: req.params.accountId, slug, ...(managed ? { managed } : {}) });
      return policy;
    });
    res.status(201).json(created);
  });

  app.get('/v1/accounts/:accountId/policies', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    // Tenant guard (#7) — same as the write route.
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const query = pageQuery(req, ['slug', 'description'], 'slug');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const filtered = filterByQuery(await listPolicies(req.params.accountId), query.q, (p) => `${p.slug} ${p.description || ''}`);
    const sorted = sortRows(filtered, query, {
      slug: (p) => p.slug,
      description: (p) => p.description || '',
    }, (p) => p.id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    res.json(pagePayload(query, sorted.length, page));
  });

  app.patch('/v1/policies/:policyId', async (req, res) => {
    if (!isUuid(req.params.policyId)) return res.status(400).json({ error: 'invalid_id', message: 'policyId must be a UUID' });
    const policy = await getPolicyById(req.params.policyId);
    if (!policy) return res.status(404).json({ error: 'policy_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, policy.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'policy belongs to another tenant' });
    }
    const body = (req.body || {}) as any;
    const patch: { description?: string; document?: any } = {};
    if (body.description !== undefined) {
      if (typeof body.description !== 'string') return res.status(400).json({ error: 'invalid_body', message: 'description must be a string' });
      patch.description = sanitizeName(body.description, 500);
    }
    if (body.document !== undefined) {
      const docErr = validatePolicyDocument(body.document);
      if (docErr) return res.status(400).json({ error: 'invalid_document', message: docErr });
      patch.document = body.document;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'invalid_body', message: 'send description and/or document' });
    const orgId = await orgForAccount(policy.account_id);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:policy:update'))) return;
    const updated = await withTransaction(async () => {
      const value = await updatePolicy(policy.id, patch);
      await auditMutation(req, 'iam:policy:update', `policy:${policy.id}`, {
        account: policy.account_id,
        ...(patch.document !== undefined ? { documentUpdated: true } : {}),
      });
      return value;
    });
    res.json(updated);
  });

  app.delete('/v1/policies/:policyId', async (req, res) => {
    if (!isUuid(req.params.policyId)) return res.status(400).json({ error: 'invalid_id', message: 'policyId must be a UUID' });
    const pol = await getPolicyById(req.params.policyId);
    if (!pol) return res.status(404).json({ error: 'policy_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, pol.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'policy belongs to another tenant' });
    }
    const orgId = await orgForAccount(pol.account_id);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:policy:delete'))) return;
    const ok = await withTransaction(async () => {
      const deleted = await deletePolicy(req.params.policyId);
      if (!deleted) return false;
      await auditMutation(req, 'iam:policy:delete', `policy:${req.params.policyId}`, { account: pol.account_id });
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'policy_not_found' });
    res.json({ ok: true });
  });

  app.post('/v1/roles/:roleId/attach', async (req, res) => {
    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    if (!req.body?.policyId) return res.status(400).json({ error: 'invalid_policyId', message: 'policyId required' });
    if (typeof req.body.policyId !== 'string' || !isUuid(req.body.policyId)) {
      return res.status(400).json({ error: 'invalid_policyId', message: 'policyId must be a UUID' });
    }
    const [role, pol] = await Promise.all([getRoleById(req.params.roleId), getPolicyById(req.body.policyId)]);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    if (!pol) return res.status(404).json({ error: 'policy_not_found' });
    // Cross-tenant guard: a policy from account A must never land on a role in account B.
    if (role.account_id !== pol.account_id) {
      return res.status(403).json({ error: 'cross_account', message: 'policy and role belong to different accounts' });
    }
    if (!(await canActForAccount(req, TRUST_STAMPED, role.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'role belongs to another tenant' });
    }
    const orgId = await orgForAccount(role.account_id);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:policy:attach'))) return;
    await withTransaction(async () => {
      await attachPolicy(req.params.roleId, req.body.policyId);
      await auditMutation(req, 'iam:policy:attach', `role:${req.params.roleId}`, { policyId: req.body.policyId, account: role.account_id });
    });
    res.json({ ok: true });
  });
  app.delete('/v1/roles/:roleId/policies/:policyId', async (req, res) => {
    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    if (!isUuid(req.params.policyId)) return res.status(400).json({ error: 'invalid_id', message: 'policyId must be a UUID' });
    const role = await getRoleById(req.params.roleId);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    const pol = await getPolicyById(req.params.policyId);
    if (!pol) return res.status(404).json({ error: 'policy_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, role.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'role belongs to another tenant' });
    }
    const orgId = await orgForAccount(role.account_id);
    if (!orgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, orgId, 'iam:policy:detach'))) return;
    await withTransaction(async () => {
      await detachPolicy(req.params.roleId, req.params.policyId);
      await auditMutation(req, 'iam:policy:detach', `role:${req.params.roleId}`, { policyId: req.params.policyId, account: role.account_id });
    });
    res.json({ ok: true });
  });
  app.post('/v1/users/:userId/assign', async (req, res) => {
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    if (!req.body?.roleId) return res.status(400).json({ error: 'invalid_roleId', message: 'roleId required' });
    if (typeof req.body.roleId !== 'string' || !isUuid(req.body.roleId)) {
      return res.status(400).json({ error: 'invalid_roleId', message: 'roleId must be a UUID' });
    }
    const [user, role] = await Promise.all([getUserById(req.params.userId), getRoleById(req.body.roleId)]);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    // Cross-tenant guard: the role's account must live in the user's org.
    const acc = await getAccountById(role.account_id);
    if (!acc || acc.org_id !== user.org_id) {
      return res.status(403).json({ error: 'cross_org', message: "role's account is outside the user's organization" });
    }
    if (!(await canActForOrg(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'user belongs to another tenant' });
    }
    if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, user.org_id, 'iam:role:assign'))) return;
    await withTransaction(async () => {
      await assignRole(req.params.userId, req.body.roleId);
      await auditMutation(req, 'iam:role:assign', `user:${req.params.userId}`, { roleId: req.body.roleId, org: user.org_id });
    });
    res.json({ ok: true });
  });
  app.delete('/v1/users/:userId/roles/:roleId', async (req, res) => {
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    const role = await getRoleById(req.params.roleId);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    if (!(await canActForOrg(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'user belongs to another tenant' });
    }
    if (!(await requireSensitiveMutation(req, res, TRUST_STAMPED, user.org_id, 'iam:role:unassign'))) return;
    await withTransaction(async () => {
      await unassignRole(req.params.userId, req.params.roleId);
      await auditMutation(req, 'iam:role:unassign', `user:${req.params.userId}`, { roleId: req.params.roleId, org: user.org_id });
    });
    res.json({ ok: true });
  });

  // ---------- Authorize (policy evaluation) ----------
  // context: caller cung cấp thêm (vd {hour, sourceIp}); server luôn ép
  // user/org/email từ DB (caller không override được) để Condition đáng tin.
  // Central enforcement (gateway → IAM). Decides for the verified principal the
  // gateway authenticated; deny decisions are audited. Gateway-only route.
  const principalSchema = z.object({
    principal: z.object({
      kind: z.enum(['user', 'service-account', 'apikey']),
      // Any verified JWT subject; non-UUID subjects resolve to unknown-principal (deny), never 400.
      sub: z.string().min(1).max(128).nullish(),
      org: z.string().max(128).nullish(),
      account: z.string().max(128).nullish(),
      scopes: z.array(z.string().min(1).max(200)).max(100).nullish(),
      keyId: z.string().uuid().nullish(),
    }),
    action: z.string().min(1).max(512),
    resource: z.string().min(1).max(2048),
    context: z.record(z.string(), z.unknown()).nullish(),
  });
  app.post('/internal/authorize', async (req, res) => {
    const parsed = principalSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { principal, action, resource, context } = parsed.data;
    const p: PrincipalInput = {
      kind: principal.kind,
      sub: principal.sub || undefined,
      org: principal.org || undefined,
      account: principal.account || undefined,
      scopes: principal.scopes || undefined,
      keyId: principal.keyId || undefined,
    };
    const d = await decideForPrincipal(p, action, resource, capContext(context));
    if (!d.allowed) {
      // Attribute the row to the identity's own tenant so org-scoped
      // GET /v1/audit shows the denial to that org's admins.
      const account = d.account || p.account;
      const org = d.org || p.org || (account && isUuid(account) ? (await getAccountById(account))?.org_id : undefined);
      await logAudit({
        actor_type: p.kind, actor_id: d.principal, action, resource, decision: false,
        context: { reason: d.reason, enforcement: 'gateway', ...(org ? { org } : {}), ...(account ? { account } : {}) },
      }).catch(() => undefined);
    }
    noStore(res);
    res.json(d);
  });

  // AWS-style managed policies (read-only catalog; copy one into an account
  // with POST /v1/accounts/:accountId/policies {slug, managed}).
  app.get('/v1/managed-policies', (_req, res) => {
    res.json(managedPolicyList());
  });

  app.post('/v1/authorize', async (req, res) => {
    const { userId, action, resource, context } = (req.body || {}) as any;
    if (!userId || !action || !resource) return res.status(400).json({ error: 'userId+action+resource required' });
    if (typeof userId !== 'string' || !isUuid(userId)) return res.status(400).json({ error: 'invalid_userId', message: 'userId must be a UUID' });
    if (typeof action !== 'string' || action.length > 512 || typeof resource !== 'string' || resource.length > 2048) {
      return res.status(400).json({ error: 'invalid_action_resource', message: 'action ≤512 chars, resource ≤2048 chars' });
    }
    const docs = await policiesForUser(userId);
    const user = await getUserById(userId);
    const callerOrg = await resolveCallerOrg(req, TRUST_STAMPED);
    const callerUser = await resolveCallerUser(req, TRUST_STAMPED);
    // Target-tenant guard (#23): never evaluate (or audit-log) a user outside
    // the caller's organization. Machine credentials have no org → refused.
    if (!callerOrg) {
      return res.status(403).json({ error: 'forbidden', message: 'authorize requires an organization context' });
    }
    if (!user || user.org_id !== callerOrg) {
      return res.status(403).json({ error: 'cross_tenant', message: 'target user belongs to another tenant' });
    }
    const ctx = { ...capContext(context), user: userId, org: user.org_id, email: user.email };
    const verdict = evaluatePolicies(docs, { action, resource }, ctx);
    // Audit rows are scoped to the CALLER's org, never the target's (#23).
    await logAudit({
      actor_type: 'user', actor_id: userId, action, resource, decision: verdict.allowed,
      context: { ...ctx, callerOrg, ...(callerUser ? { callerUser } : {}) },
    }).catch(() => undefined);
    res.json({ allowed: verdict.allowed, matchedBy: verdict.matchedBy, evaluatedPolicies: docs.length });
  });

  // Dry-run simulator (không cần user): đánh giá documents inline, như AWS IAM Policy Simulator.
  app.post('/v1/authorize/dry-run', async (req, res) => {
    const { documents, action, resource, context } = (req.body || {}) as any;
    if (!Array.isArray(documents) || !action || !resource) {
      return res.status(400).json({ error: 'documents[]+action+resource required' });
    }
    if (documents.length > 20) return res.status(400).json({ error: 'too_many_documents', message: 'max 20 documents per dry-run' });
    if (typeof action !== 'string' || action.length > 512 || typeof resource !== 'string' || resource.length > 2048) {
      return res.status(400).json({ error: 'invalid_action_resource', message: 'action ≤512 chars, resource ≤2048 chars' });
    }
    for (const d of documents) {
      const docErr = validatePolicyDocument(d);
      if (docErr) return res.status(400).json({ error: 'invalid_document', message: docErr });
    }
    const capped = capContext(context);
    const verdict = evaluatePolicies(documents, { action, resource }, capped);
    // Dry-run rows belong to the caller's org (#7): no userId target exists,
    // so record caller identity for the audit view and its scoping filter.
    const callerOrg = await resolveCallerOrg(req, TRUST_STAMPED);
    const callerUser = await resolveCallerUser(req, TRUST_STAMPED);
    await logAudit({
      actor_type: 'dry-run', actor_id: callerUser || '', action, resource, decision: verdict.allowed,
      context: { ...capped, ...(callerOrg ? { callerOrg } : {}), ...(callerUser ? { callerUser } : {}) },
    }).catch(() => undefined);
    res.json({ allowed: verdict.allowed, matchedBy: verdict.matchedBy, evaluatedPolicies: documents.length });
  });

  // Audit log (đọc). Tenant-scoped (#7): only rows that targeted the caller's
  // org (context.org) or were triggered by the caller's org (context.callerOrg,
  // dry-runs). Callers without an org (machine tokens) see nothing.
  app.get('/v1/audit/export', async (req, res) => {
    const rawLimit = Number(req.query.limit || 10_000);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 10_000) {
      return res.status(400).json({ error: 'invalid_limit', message: 'limit must be an integer 1..10000' });
    }
    const actor = (req.query.actor as string) || undefined;
    if (actor !== undefined && !isUuid(actor)) return res.status(400).json({ error: 'invalid_actor', message: 'actor must be a UUID' });
    const action = typeof req.query.action === 'string' && req.query.action.trim() ? req.query.action.trim().slice(0, 200) : undefined;
    const resource = typeof req.query.resource === 'string' && req.query.resource.trim() ? req.query.resource.trim().slice(0, 512) : undefined;
    const parseTime = (v: unknown): Date | undefined | 'invalid' => {
      if (v === undefined || v === '') return undefined;
      const d = new Date(String(v));
      return Number.isFinite(d.getTime()) ? d : 'invalid';
    };
    const from = parseTime(req.query.from);
    const to = parseTime(req.query.to);
    if (from === 'invalid' || to === 'invalid') {
      return res.status(400).json({ error: 'invalid_time', message: 'from/to must be valid ISO timestamps' });
    }
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) return res.status(403).json({ error: 'org_required', message: 'an organization-scoped credential is required' });
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, org))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'audit access requires an organization administrator' });
    }
    const rows: any[] = [];
    for (let offset = 0; offset < rawLimit; offset += 200) {
      const page = await queryAudit({
        limit: Math.min(200, rawLimit - offset), offset, actor, orgId: org, action, resource, from, to,
      });
      rows.push(...page);
      if (page.length < 200) break;
    }
    const ndjson = rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
    const secret = process.env.AUDIT_EXPORT_SECRET || process.env.SYNAPSEONE_INTERNAL_SECRET || 'dev-audit-export-secret';
    const digest = createHmac('sha256', secret).update(ndjson).digest('hex');
    noStore(res);
    res.setHeader('content-type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="audit-${org}.ndjson"`);
    res.setHeader('x-audit-digest', `hmac-sha256=${digest}`);
    res.setHeader('x-audit-count', String(rows.length));
    res.send(ndjson);
  });

  // ---------- Digital signatures (Tier-1 platform primitive) ----------
  // Private keys stay inside IAM; Tier-2/3 call this API to sign a payload or
  // a SHA-256 digest. Key lifecycle is administrative, signing is ordinary
  // write authority within the caller's organization. Rate-limit the whole
  // namespace: verify is a hot path for receiving products and sign is an
  // authorization-bearing mutation.
  const signingLimiter = expressRateLimit({
    windowMs: 60_000,
    limit: Math.max(1, Math.floor(Number(process.env.IAM_SIGNING_RATE_LIMIT_PER_MIN) || 600)),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Too many signing requests, slow down' },
  });
  const signingKeyView = (key: SigningKeyRecord) => ({
    id: key.id,
    name: key.name,
    version: key.version,
    algorithm: key.algorithm,
    status: key.status,
    publicKeyPem: key.public_key_pem,
    fingerprint: key.fingerprint,
    metadata: key.metadata,
    ...(key.created_by ? { createdBy: key.created_by } : {}),
    createdAt: key.created_at,
    ...(key.rotated_at ? { rotatedAt: key.rotated_at } : {}),
    ...(key.revoked_at ? { revokedAt: key.revoked_at } : {}),
    ...(key.revoked_by ? { revokedBy: key.revoked_by } : {}),
    ...(key.revoke_reason ? { revokeReason: key.revoke_reason } : {}),
  });
  const signingSignatureView = (record: SigningSignatureRecord) => ({
    id: record.id,
    keyId: record.key_id,
    payloadType: record.payload_type,
    payloadHash: record.payload_hash,
    ...(record.purpose ? { purpose: record.purpose } : {}),
    signedAt: record.signed_at,
    timestampStatus: record.timestamp_status || 'none',
    ...(record.timestamp_gen_time ? { timestampGenTime: record.timestamp_gen_time } : {}),
    ...(record.timestamp_tsa ? { timestampTsa: record.timestamp_tsa } : {}),
    signerKind: record.signer_kind,
    ...(record.signer_user_id ? { signerUserId: record.signer_user_id } : {}),
    ...(record.signer_account_id ? { signerAccountId: record.signer_account_id } : {}),
    envelope: record.envelope,
    createdAt: record.created_at,
  });
  async function signingOrg(req: express.Request, res: express.Response): Promise<string | null> {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) {
      res.status(403).json({ error: 'org_required', message: 'an organization-scoped credential is required' });
      return null;
    }
    return org;
  }
  async function callerManagesSigning(req: express.Request, org: string): Promise<boolean> {
    if (await callerIsOrgAdmin(req, TRUST_STAMPED, org)) return true;
    // A process credential scoped to the org may provision/rotate keys during
    // automated deployment. Ordinary user JWTs (which also carry `*`) do not
    // qualify: they must be an organization administrator.
    if (!callerIsMachineCredential(req, TRUST_STAMPED)) return false;
    const scopes = await resolveCallerScopes(req, TRUST_STAMPED);
    return scopes.includes('*') || scopes.includes('signing:admin');
  }
  async function callerWritesSigning(req: express.Request): Promise<boolean> {
    const scopes = await resolveCallerScopes(req, TRUST_STAMPED);
    return scopes.includes('*') || scopes.includes('write') || scopes.includes('*:write')
      || scopes.includes('signing:write') || scopes.includes('signing:*');
  }

  app.post('/v1/signing/keys', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    if (!(await callerManagesSigning(req, org))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'signing key lifecycle requires an organization administrator' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(name)) {
      return res.status(400).json({ error: 'invalid_name', message: 'name must match ^[A-Za-z0-9._:-]{1,64}$' });
    }
    let material;
    try {
      material = generateKeyMaterial(body.algorithm ?? 'ed25519');
    } catch (error: any) {
      return res.status(400).json({ error: 'invalid_algorithm', message: error?.message || 'unsupported algorithm' });
    }
    const metadata = body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
      ? body.metadata as Record<string, unknown> : {};
    if (JSON.stringify(metadata).length > 4096) {
      return res.status(400).json({ error: 'metadata_too_large', message: 'metadata must be at most 4 KB' });
    }
    const id = randomUUID();
    const createdBy = (await resolveCallerUser(req, TRUST_STAMPED)) || undefined;
    try {
      const key = await withTransaction(async () => {
        const record = await createSigningKeyRecord({
          id, orgId: org, name, algorithm: material.algorithm,
          publicKeyPem: material.publicKeyPem,
          encryptedPrivateKey: sealPrivateKey(material.privateKeyPem, id),
          fingerprint: material.fingerprint, metadata, createdBy,
        });
        await auditMutation(req, 'signing:key:create', `signing-key:${record.id}`, {
          org, name, algorithm: record.algorithm, version: record.version, fingerprint: record.fingerprint,
        });
        return record;
      });
      noStore(res);
      res.status(201).json(signingKeyView(key));
    } catch (error: any) {
      if (error?.status === 409 || /duplicate key|unique/i.test(String(error?.message || ''))) {
        return res.status(409).json({ error: 'key_name_conflict', message: 'an active key with this name already exists; rotate it instead' });
      }
      throw error;
    }
  });

  app.get('/v1/signing/keys', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status.toLowerCase() : undefined;
    if (status && !['active', 'retired', 'revoked'].includes(status)) {
      return res.status(400).json({ error: 'invalid_status', message: 'status must be active, retired or revoked' });
    }
    const name = typeof req.query.name === 'string' && req.query.name ? req.query.name.trim().slice(0, 64) : undefined;
    const limit = Number(req.query.limit || 50);
    const offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset' });
    }
    const result = await listSigningKeyRecords(org, { name, status, limit, offset });
    noStore(res);
    res.json({ items: result.items.map(signingKeyView), total: result.total, limit, offset });
  });

  app.get('/v1/signing/keys/:id', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const key = await getSigningKeyRecord(org, req.params.id);
    if (!key) return res.status(404).json({ error: 'key_not_found' });
    noStore(res);
    res.json(signingKeyView(key));
  });

  app.post('/v1/signing/keys/:id/rotate', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    if (!(await callerManagesSigning(req, org))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'signing key lifecycle requires an organization administrator' });
    }
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const existing = await getSigningKeyRecord(org, req.params.id);
    if (!existing) return res.status(404).json({ error: 'key_not_found' });
    const body = (req.body || {}) as Record<string, unknown>;
    let material;
    try {
      material = generateKeyMaterial(body.algorithm ?? existing.algorithm);
    } catch (error: any) {
      return res.status(400).json({ error: 'invalid_algorithm', message: error?.message || 'unsupported algorithm' });
    }
    const newKeyId = randomUUID();
    const createdBy = (await resolveCallerUser(req, TRUST_STAMPED)) || undefined;
    const rotated = await withTransaction(async () => {
      const record = await rotateSigningKeyRecord({
        orgId: org, id: existing.id, newKeyId, algorithm: material.algorithm,
        publicKeyPem: material.publicKeyPem,
        encryptedPrivateKey: sealPrivateKey(material.privateKeyPem, newKeyId),
        fingerprint: material.fingerprint, createdBy,
      });
      if (record) {
        await auditMutation(req, 'signing:key:rotate', `signing-key:${record.id}`, {
          org, name: record.name, version: record.version, rotatedFrom: existing.id, fingerprint: record.fingerprint,
        });
      }
      return record;
    });
    if (!rotated) return res.status(409).json({ error: 'key_not_active', message: 'only an active key can be rotated' });
    noStore(res);
    res.status(201).json(signingKeyView(rotated));
  });

  app.post('/v1/signing/keys/:id/revoke', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    if (!(await callerManagesSigning(req, org))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'signing key lifecycle requires an organization administrator' });
    }
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const body = (req.body || {}) as Record<string, unknown>;
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : 'revoked by operator';
    const actor = (await resolveCallerUser(req, TRUST_STAMPED)) || 'service';
    const revoked = await withTransaction(async () => {
      const record = await revokeSigningKeyRecord(org, req.params.id, actor, reason);
      if (record) {
        await auditMutation(req, 'signing:key:revoke', `signing-key:${record.id}`, { org, reason });
      }
      return record;
    });
    if (!revoked) return res.status(409).json({ error: 'key_not_revocable', message: 'key is missing or already revoked' });
    noStore(res);
    res.json(signingKeyView(revoked));
  });

  app.post('/v1/signing/sign', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    if (!(await callerWritesSigning(req))) {
      return res.status(403).json({ error: 'insufficient_scope', message: 'signing requires write authority' });
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const keyId = body.keyId === undefined ? undefined : String(body.keyId);
    const keyName = body.keyName === undefined ? undefined : String(body.keyName).trim();
    if (keyId && !isUuid(keyId)) return res.status(400).json({ error: 'invalid_keyId', message: 'keyId must be a UUID' });
    if (keyId && keyName) return res.status(400).json({ error: 'invalid_request', message: 'provide keyId or keyName, not both' });
    const key = keyId
      ? await getSigningKeyRecord(org, keyId)
      : await findActiveSigningKeyByName(org, keyName || 'default');
    if (!key) return res.status(404).json({ error: 'key_not_found', message: 'signing key not found' });
    if (key.status === 'revoked') return res.status(409).json({ error: 'key_revoked', message: 'signing key is revoked' });
    if (key.status !== 'active') return res.status(409).json({ error: 'key_not_active', message: 'signing key is retired; use its successor' });
    let payload;
    try {
      payload = describePayload(body);
    } catch (error: any) {
      return res.status(400).json({ error: 'invalid_payload', message: error?.message || 'invalid payload' });
    }
    const purpose = body.purpose === undefined ? undefined : String(body.purpose).trim().slice(0, 300);
    const signerUserId = (await resolveCallerUser(req, TRUST_STAMPED)) || undefined;
    const signerAccount = (await resolveCallerAccounts(req, TRUST_STAMPED))?.[0];
    const signatureId = newSignatureId();
    try {
      const envelope = buildEnvelope({
        id: signatureId,
        key,
        signer: {
          kind: signerUserId ? 'user' : 'service',
          orgId: org,
          ...(signerUserId ? { userId: signerUserId } : {}),
          ...(signerAccount ? { accountId: signerAccount } : {}),
        },
        payload: payload as { payloadType: SignaturePayloadType; payloadHash: string },
        purpose,
      });
      let timestamp: TimestampInfo = { type: 'RFC3161', status: 'none' };
      if (tsaRequired() && !tsaConfigured()) {
        return res.status(503).json({ error: 'timestamp_required', message: 'SIGNING_TSA_REQUIRED is enabled but SIGNING_TSA_URL is not configured' });
      }
      if (tsaConfigured()) {
        try {
          timestamp = await requestTimestamp(envelope.signature);
        } catch (error: any) {
          const code = error instanceof TimestampError ? error.code : 'tsa_unavailable';
          timestamp = { type: 'RFC3161', status: 'failed', error: code };
          if (tsaRequired()) {
            return res.status(503).json({ error: 'timestamp_required', message: 'a trusted timestamp could not be obtained', code });
          }
        }
      }
      const stampedEnvelope: SignatureEnvelope = { ...envelope, timestamp };
      const keyStatus = await withTransaction(async () => {
        // Fetch the TSA token before locking so slow TSA responses cannot delay revocation.
        const current = await getSigningKeyRecord(org, key.id, true);
        if (current?.status !== 'active') return current?.status || 'missing';
        await createSigningSignatureRecord({
          id: signatureId,
          org_id: org,
          key_id: key.id,
          payload_type: stampedEnvelope.payloadType,
          payload_hash: stampedEnvelope.payloadHash,
          ...(stampedEnvelope.purpose ? { purpose: stampedEnvelope.purpose } : {}),
          envelope: stampedEnvelope as unknown as Record<string, unknown>,
          signed_at: stampedEnvelope.signedAt,
          timestamp_status: timestamp.status,
          ...(timestamp.genTime ? { timestamp_gen_time: timestamp.genTime } : {}),
          ...(timestamp.tsa ? { timestamp_tsa: timestamp.tsa } : {}),
          ...(signerUserId ? { signer_user_id: signerUserId } : {}),
          ...(signerAccount ? { signer_account_id: signerAccount } : {}),
          signer_kind: stampedEnvelope.signer.kind,
          created_at: new Date().toISOString(),
        });
        await auditMutation(req, 'signing:sign', `signature:${signatureId}`, {
          org, keyId: key.id, keyVersion: key.version, payloadType: stampedEnvelope.payloadType,
          payloadHash: stampedEnvelope.payloadHash, purpose, timestampStatus: timestamp.status,
          ...(timestamp.genTime ? { timestampGenTime: timestamp.genTime } : {}),
        });
        return 'active';
      });
      if (keyStatus === 'revoked') return res.status(409).json({ error: 'key_revoked', message: 'signing key is revoked' });
      if (keyStatus !== 'active') return res.status(409).json({ error: 'key_not_active', message: 'signing key is no longer active; use its successor' });
      noStore(res);
      // The sign response is the envelope itself: clients can POST it straight
      // back to /verify. The immutable audit record is available by id.
      res.status(201).json(stampedEnvelope);
    } catch (error: any) {
      console.error('[iam][signing] sign failed:', error?.message || error);
      return res.status(500).json({ error: 'signing_failed', message: 'the signature could not be produced' });
    }
  });

  app.post('/v1/signing/verify', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    const body = (req.body || {}) as Record<string, unknown>;
    const wrapped = Object.prototype.hasOwnProperty.call(body, 'envelope');
    const parsed = validateEnvelope(wrapped ? body.envelope : body);
    if ('error' in parsed) {
      return res.status(400).json({ valid: false, error: 'invalid_envelope', message: parsed.error });
    }
    const envelope = parsed.envelope;
    if (!isUuid(envelope.keyId)) return res.status(400).json({ valid: false, error: 'invalid_envelope', message: 'invalid keyId' });
    const key = await getSigningKeyRecord(org, envelope.keyId);
    if (!key) return res.status(404).json({ valid: false, error: 'key_not_found' });
    if (key.algorithm !== envelope.algorithm) {
      return res.json({ valid: false, trusted: false, reason: 'algorithm_mismatch', keyStatus: key.status });
    }
    const record = await getSigningSignatureRecord(org, envelope.id);
    if (!record || record.key_id !== envelope.keyId || record.payload_hash !== envelope.payloadHash) {
      return res.status(404).json({ valid: false, error: 'signature_not_found' });
    }
    let suppliedHash: string | undefined;
    if (wrapped && (body.payload !== undefined || body.payloadText !== undefined || body.payloadBase64 !== undefined || body.payloadHash !== undefined)) {
      try {
        suppliedHash = describePayload(body).payloadHash;
      } catch (error: any) {
        return res.status(400).json({ valid: false, error: 'invalid_payload', message: error?.message || 'invalid payload' });
      }
    }
    const verdict = verifyEnvelope(envelope, key.public_key_pem, {
      ...(suppliedHash ? { payloadHash: suppliedHash } : {}),
    });
    const recordedTimestamp = (record.envelope as unknown as SignatureEnvelope).timestamp;
    const timestamp = await verifyTimestamp(envelope.signature, envelope.timestamp, recordedTimestamp);
    const timestampValid = timestamp.status === 'valid';
    const timestampMs = timestamp.genTime ? Date.parse(timestamp.genTime) : Number.NaN;
    const revokedMs = key.revoked_at ? Date.parse(key.revoked_at) : Number.NaN;
    let trusted = false;
    let reason = verdict.reason;
    if (!verdict.valid) {
      // Cryptographic failure wins over timestamp policy.
    } else if (key.status === 'revoked') {
      // A revoked key is only historically trustworthy when a valid TSA token
      // proves the signature existed before the revocation moment.
      if (!timestampValid || !Number.isFinite(timestampMs)) {
        reason = 'key_revoked_without_valid_timestamp';
      } else if (!Number.isFinite(revokedMs)) {
        reason = 'key_revoked_without_revocation_time';
      } else if (timestampMs >= revokedMs) {
        reason = 'timestamp_after_revocation';
      } else {
        trusted = true;
      }
    } else if (timestamp.status === 'invalid') {
      // A token exists but does not verify against the signature. Treat that
      // as evidence tampering, even when timestamps are optional.
      reason = 'timestamp_invalid';
    } else if (tsaRequired() && !timestampValid) {
      reason = 'timestamp_required';
    } else {
      // Optional TSA: a network outage leaves the signature valid but without
      // trusted time; a revoked key still requires a valid token above.
      trusted = true;
    }
    noStore(res);
    res.json({
      valid: verdict.valid,
      trusted,
      ...(reason ? { reason } : {}),
      keyId: envelope.keyId,
      keyStatus: key.status,
      keyFingerprint: key.fingerprint,
      payloadHash: envelope.payloadHash,
      signedAt: envelope.signedAt,
      signer: envelope.signer,
      timestampStatus: timestamp.status,
      timestampValid,
      ...(timestamp.genTime ? { timestampGenTime: timestamp.genTime } : {}),
      ...(timestamp.tsa ? { timestampTsa: timestamp.tsa } : {}),
      ...(timestamp.messageImprint ? { timestampMessageImprint: timestamp.messageImprint } : {}),
      ...(timestamp.error ? { timestampError: timestamp.error } : {}),
    });
  });

  app.get('/v1/signing/signatures', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    const keyId = typeof req.query.keyId === 'string' && req.query.keyId ? req.query.keyId : undefined;
    if (keyId && !isUuid(keyId)) return res.status(400).json({ error: 'invalid_keyId' });
    let payloadHash: string | undefined;
    if (typeof req.query.payloadHash === 'string' && req.query.payloadHash) {
      try { payloadHash = normalizePayloadHash(req.query.payloadHash); }
      catch { return res.status(400).json({ error: 'invalid_payloadHash' }); }
    }
    const limit = Number(req.query.limit || 50);
    const offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return res.status(400).json({ error: 'invalid_page' });
    }
    const timestampStatus = typeof req.query.timestampStatus === 'string' && req.query.timestampStatus
      ? req.query.timestampStatus.toLowerCase() : undefined;
    if (timestampStatus && !['none', 'valid', 'invalid', 'failed'].includes(timestampStatus)) {
      return res.status(400).json({ error: 'invalid_timestampStatus' });
    }
    const result = await listSigningSignatureRecords(org, { keyId, payloadHash, timestampStatus, limit, offset });
    noStore(res);
    res.json({ items: result.items.map(signingSignatureView), total: result.total, limit, offset });
  });

  app.get('/v1/signing/signatures/:id', signingLimiter, async (req, res) => {
    const org = await signingOrg(req, res);
    if (!org) return;
    if (!/^sig_[A-Za-z0-9-]{1,80}$/.test(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const record = await getSigningSignatureRecord(org, req.params.id);
    if (!record) return res.status(404).json({ error: 'signature_not_found' });
    noStore(res);
    res.json(signingSignatureView(record));
  });

  app.get('/v1/audit', async (req, res) => {
    const limit = Number(req.query.limit || 50);
    const offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      return res.status(400).json({ error: 'invalid_limit', message: 'limit must be an integer 1..200' });
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return res.status(400).json({ error: 'invalid_offset', message: 'offset must be an integer 0..100000' });
    }
    const actor = (req.query.actor as string) || undefined;
    if (actor !== undefined && !isUuid(actor)) return res.status(400).json({ error: 'invalid_actor', message: 'actor must be a UUID' });
    const rawAllowed = req.query.allowed;
    const allowed = rawAllowed === undefined ? undefined : String(rawAllowed).toLowerCase() === 'true';
    if (rawAllowed !== undefined && !['true', 'false'].includes(String(rawAllowed).toLowerCase())) {
      return res.status(400).json({ error: 'invalid_allowed', message: 'allowed must be true or false' });
    }
    const action = typeof req.query.action === 'string' && req.query.action.trim() ? req.query.action.trim().slice(0, 200) : undefined;
    const resource = typeof req.query.resource === 'string' && req.query.resource.trim() ? req.query.resource.trim().slice(0, 512) : undefined;
    const parseTime = (v: unknown): Date | undefined | 'invalid' => {
      if (v === undefined || v === '') return undefined;
      const d = new Date(String(v));
      return Number.isFinite(d.getTime()) ? d : 'invalid';
    };
    const from = parseTime(req.query.from);
    const to = parseTime(req.query.to);
    if (from === 'invalid' || to === 'invalid') {
      return res.status(400).json({ error: 'invalid_time', message: 'from/to must be valid ISO timestamps' });
    }
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) return res.status(403).json({ error: 'org_required', message: 'audit access requires an organization' });
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, org))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'audit access requires an organization administrator' });
    }
    noStore(res);
    const filter = { actor, allowed, orgId: org, action, resource, from, to };
    // Org/admin authorization above is primary-side. Only the final audit
    // list/count SELECTs may use the optional read replica.
    const items = await queryAuditRead({ limit, offset, ...filter });
    const paged = ['1', 'true', 'yes'].includes(String(req.query.paged ?? '').toLowerCase());
    if (!paged) return res.json(items);
    const total = await countAuditRead(filter);
    res.json({
      items, total, limit, offset,
      nextOffset: offset + items.length < total ? offset + items.length : null,
    });
  });

  // ---------- API keys ----------
  app.post('/v1/accounts/:accountId/keys', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    const { userId, name, scopes, expiresInSeconds } = (req.body || {}) as any;
    // null ≡ absent for optional fields (SDKs serialize missing values as null).
    // Format checks first (400); existence checks (404) after the body 400s.
    if (userId != null && (typeof userId !== 'string' || !isUuid(userId))) {
      return res.status(400).json({ error: 'invalid_userId', message: 'userId must be a UUID' });
    }
    const keyName = name || 'default';
    if (typeof keyName !== 'string' || keyName.length === 0 || keyName.length > 100) {
      return res.status(400).json({ error: 'invalid_name', message: 'name must be 1..100 chars' });
    }
    // Least privilege by default: an omitted scope list is read-only, never '*'.
    const keyScopes: string[] = scopes ?? ['*:read'];
    if (!Array.isArray(keyScopes) || keyScopes.length === 0 || keyScopes.length > 100 ||
        keyScopes.some((s) => typeof s !== 'string' || s.length === 0 || s.length > 200)) {
      return res.status(400).json({ error: 'invalid_scopes', message: 'scopes must be 1..100 non-empty strings ≤200 chars' });
    }
    if (expiresInSeconds != null && (!Number.isInteger(expiresInSeconds) || expiresInSeconds <= 0 || expiresInSeconds > 315360000)) {
      return res.status(400).json({ error: 'invalid_expiry', message: 'expiresInSeconds must be 1..315360000' });
    }
    if (userId != null && !(await getUserById(userId))) return res.status(404).json({ error: 'user_not_found' });
    const exp = expiresInSeconds ? new Date(Date.now() + expiresInSeconds * 1000) : null;
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const keyOrgId = await orgForAccount(req.params.accountId);
    if (!keyOrgId) return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    const callerUserId = await resolveCallerUser(req, TRUST_STAMPED);
    // Account-level keys (no user owner) are administrative. Self-bound keys
    // are allowed for ordinary members; binding another user is checked below.
    if (!userId && !(await requireSensitiveMutation(req, res, TRUST_STAMPED, keyOrgId, 'iam:key:create-account'))) return;
    // Scope narrowing (#23): a credential can never mint authority it lacks.
    const callerScopes = await resolveCallerScopes(req, TRUST_STAMPED);
    if (!scopesSubset(keyScopes, callerScopes)) {
      return res.status(403).json({ error: 'scope_escalation', message: 'Cannot mint scopes the caller does not hold' });
    }
    // An optional userId binding must live in the key's account org, and an
    // owner other than the caller is an administrator-only operation. This
    // prevents a member from minting a key that inherits an org admin's
    // policies (privilege escalation).
    let ownerTarget: User | null = null;
    if (userId != null) {
      ownerTarget = await getUserById(userId);
      const acc = await getAccountById(req.params.accountId);
      if (!ownerTarget || !acc || ownerTarget.org_id !== acc.org_id) {
        return res.status(403).json({ error: 'cross_tenant', message: 'userId is outside the account organization' });
      }
      if (!callerUserId) {
        return res.status(403).json({ error: 'user_owner_required', message: 'only a user session can bind an API key to a user' });
      }
      if (userId !== callerUserId && !(await callerIsOrgAdmin(req, TRUST_STAMPED, ownerTarget.org_id))) {
        return res.status(403).json({ error: 'key_owner_forbidden', message: 'only an organization administrator can create a key for another user' });
      }    }
    const k = await withTransaction(async () => {
      const key = await createApiKeyRecord(req.params.accountId, userId || null, keyName, keyScopes, exp);
      await auditMutation(req, 'iam:key:create', `account:${req.params.accountId}`, {
        org: keyOrgId, account: req.params.accountId, keyId: key.id, scopes: keyScopes, ownerUserId: userId || null,
      });
      return key;
    });
    noStore(res);
    res.status(201).json({ id: k.id, apiKey: k.value, prefix: k.prefix, warning: 'Save this apiKey now — it is shown only once.' });
  });

  app.get('/v1/accounts/:accountId/keys', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    // Tenant binding (same as SA-token mint): key metadata may only be
    // enumerated by callers of the owning tenant.
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const query = pageQuery(req, ['name', 'prefix', 'user_id', 'created_at', 'last_used_at'], 'created_at');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status.toLowerCase() : '';
    if (status && !['active', 'revoked', 'expired'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
    const now = Date.now();
    const keyStatus = (k: any) => k.revoked_at ? 'revoked' : (k.expires_at && Date.parse(k.expires_at) <= now ? 'expired' : 'active');
    const filtered = filterByQuery(await listApiKeys(req.params.accountId), query.q, (k) => `${k.name || ''} ${k.prefix || ''} ${k.user_id || ''}`)
      .filter((k) => !status || keyStatus(k) === status);
    const sorted = sortRows(filtered, query, {
      name: (k) => k.name || '',
      prefix: (k) => k.prefix || '',
      user_id: (k) => k.user_id || '',
      created_at: (k) => k.created_at || '',
      last_used_at: (k) => k.last_used_at || '',
    }, (k) => k.id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    res.json(pagePayload(query, sorted.length, page));
  });

  app.get('/v1/keys/:id', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const record = await findApiKeyById(req.params.id);
    if (!record) return res.status(404).json({ error: 'key_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, record.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'key belongs to another tenant' });
    }
    const view = (await listApiKeys(record.account_id)).find((key) => key.id === req.params.id);
    res.json(view || { id: req.params.id, account_id: record.account_id, name: record.name, scopes: record.scopes, expires_at: record.expires_at, revoked_at: record.revoked_at });
  });

  app.post('/v1/keys/verify', async (req, res) => {
    if (hasEndUserCredential(req)) {
      return res.status(403).json({ error: 'forbidden', message: 'internal endpoint: end-user credentials are not accepted' });
    }
    const presented = String((req.body || {}).apiKey || '');
    const rec = await verifyApiKey(presented);
    if (rec) {
      // Include the owning org: the gateway uses this for usage attribution (#28).
      const acc = rec.account_id ? await getAccountById(rec.account_id) : null;
      const keyOrg = acc ? await getOrgById(acc.org_id) : null;
      if (acc && (acc.status || 'active') === 'retired') {
        return res.status(403).json({ valid: false, error: 'account_retired' });
      }
      if (!acc || !keyOrg || keyOrg.status === 'suspended') {
        return res.status(403).json({ valid: false, error: 'org_suspended' });
      }
      return res.json({ valid: true, ...rec, ...(acc?.org_id ? { org_id: acc.org_id } : {}) });
    }
    // Platform (owner-scoped) runner key: no tenant binding. The gateway stamps
    // kind=platform-runner and the bound runner id; workflow-service only
    // accepts it on the runner protocol and queue paths.
    const runnerKey = await verifyPlatformRunnerKey(presented);
    if (!runnerKey) return res.status(401).json({ valid: false });
    res.json({
      valid: true,
      kind: 'platform-runner',
      id: runnerKey.id,
      runner_id: runnerKey.runner_id,
      name: runnerKey.name,
      scopes: runnerKey.scopes,
    });
  });

  app.delete('/v1/keys/:id', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const rec = await findApiKeyById(req.params.id);
    if (!rec) return res.status(404).json({ error: 'key_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, rec.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'key belongs to another tenant' });
    }
    const keyOrgId = await orgForAccount(rec.account_id);
    if (!keyOrgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, keyOrgId, 'iam:key:revoke'))) return;
    const ok = await withTransaction(async () => {
      const revoked = await revokeApiKey(req.params.id);
      if (!revoked) return false;
      await auditMutation(req, 'iam:key:revoke', `key:${req.params.id}`, { account: rec.account_id });
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'key_not_found' });
    res.json({ ok: true });
  });

  // Rotate: cấp key mới cùng owner/scopes, key cũ còn sống `graceSeconds`
  // (mặc định 0 = thu hồi ngay; tối đa 7 ngày) để deploy không gián đoạn.
  app.post('/v1/keys/:id/rotate', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const grace = (req.body || {}).graceSeconds ?? 0;
    if (!Number.isInteger(grace) || grace < 0 || grace > 604800) {
      return res.status(400).json({ error: 'invalid_grace', message: 'graceSeconds must be an integer 0..604800' });
    }
    const rec = await findApiKeyById(req.params.id);
    if (!rec) return res.status(404).json({ error: 'key_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, rec.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'key belongs to another tenant' });
    }
    const keyOrgId = await orgForAccount(rec.account_id);
    if (!keyOrgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, keyOrgId, 'iam:key:rotate'))) return;
    const next = await rotateApiKey(req.params.id, grace);
    if (!next) return res.status(409).json({ error: 'key_inactive', message: 'revoked or expired keys cannot be rotated' });
    noStore(res);
    res.status(201).json({
      id: next.id, apiKey: next.value, prefix: next.prefix,
      rotatedFrom: req.params.id, oldKeyExpiresAt: next.oldKeyExpiresAt,
      warning: 'Save this apiKey now — it is shown only once.',
    });
  });

  // ---------- Service accounts (machine identity) ----------
  app.post('/v1/accounts/:accountId/service-accounts', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    const { slug, description } = (req.body || {}) as any;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
      return res.status(400).json({ error: 'invalid_slug', message: 'slug must match ^[a-z0-9-]{1,64}$' });
    }
    // null ≡ absent for optional fields (SDKs serialize missing values as null).
    if (description != null && (typeof description !== 'string' || description.length > 500)) {
      return res.status(400).json({ error: 'invalid_description', message: 'description ≤500 chars' });
    }
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const saOrgId = await orgForAccount(req.params.accountId);
    if (!saOrgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, saOrgId, 'iam:service-account:create'))) return;
    const created = await withTransaction(async () => {
      const sa = await createServiceAccount(req.params.accountId, slug, sanitizeName(description || ''));
      await auditMutation(req, 'iam:service-account:create', `service-account:${sa.id}`, { account: req.params.accountId, slug });
      return sa;
    });
    res.status(201).json(created);
  });

  app.get('/v1/accounts/:accountId/service-accounts', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id', message: 'accountId must be a UUID' });
    if (!(await getAccountById(req.params.accountId))) return res.status(404).json({ error: 'account_not_found' });
    // Tenant guard (#7) — same as the write route.
    if (!(await canActForAccount(req, TRUST_STAMPED, req.params.accountId))) {
      return res.status(403).json({ error: 'forbidden', message: 'account belongs to another tenant' });
    }
    const query = pageQuery(req, ['slug', 'description', 'status'], 'slug');
    if (!query) return res.status(400).json({ error: 'invalid_page', message: 'invalid limit/offset/sort/order' });
    const status = typeof req.query.status === 'string' && req.query.status ? req.query.status.toLowerCase() : '';
    if (status && !['active', 'revoked'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
    const filtered = filterByQuery(await listServiceAccounts(req.params.accountId), query.q, (s) => `${s.slug} ${s.description || ''}`)
      .filter((s) => !status || (s.revoked_at ? 'revoked' : 'active') === status);
    const sorted = sortRows(filtered, query, {
      slug: (s) => s.slug,
      description: (s) => s.description || '',
      status: (s) => s.revoked_at ? 'revoked' : 'active',
    }, (s) => s.id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    res.json(pagePayload(query, sorted.length, page));
  });

  app.get('/v1/service-accounts/:id', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'service account id must be a UUID' });
    const sa = await getServiceAccount(req.params.id);
    if (!sa) return res.status(404).json({ error: 'service_account_not_found' });
    if (!(await canActForAccount(req, TRUST_STAMPED, sa.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'service account belongs to another tenant' });
    }
    const roles = await rolesForServiceAccount(sa.id);
    res.json({ ...sa, roles });
  });

  // Cấp JWT cho service account (kind=service-account, mang account scope).
  // Hardening (#8): scopes are never silently widened.
  //  - omitted → the caller's own scopes (may be [], i.e. a token with no
  //    authority — never '*' derived from thin air);
  //  - explicit → must be a subset of the caller's scopes unless the caller
  //    holds '*' (a limited credential can only delegate what it has);
  //  - callers whose scopes are empty can never mint '*'.
  // Tenant binding: the caller must belong to the SA's account — otherwise any
  // authenticated principal could mint tokens for any account's SA.
  app.post('/v1/service-accounts/:id/token', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'service account id must be a UUID' });
    // Caller scopes: stamped header only when trusted — otherwise derive from
    // the verified credential itself (dev callers can't spoof their way to '*').
    let callerScopes: string[] = [];
    const stamped = firstHeader((req.headers['x-synapseone-scopes'] ?? req.headers['x-synapsedx-scopes']) as any);
    if (TRUST_STAMPED && stamped) {
      callerScopes = stamped.split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      const h = firstHeader(req.headers.authorization as any);
      if (h.startsWith('Bearer ')) {
        try {
          callerScopes = verifyAccess(h.slice(7)).scopes || [];
        } catch {
          callerScopes = [];
        }
      } else {
        const apiKey = firstHeader(req.headers['x-api-key'] as any);
        if (apiKey) {
          try {
            callerScopes = (await verifyApiKey(apiKey))?.scopes || [];
          } catch {
            callerScopes = [];
          }
        }
      }
    }
    const requested = (req.body || {}).scopes;
    const scopes: string[] = requested === undefined || requested === null ? callerScopes.slice() : requested;
    if (!Array.isArray(scopes) || scopes.length > 100 ||
        scopes.some((s) => typeof s !== 'string' || s.length === 0 || s.length > 200)) {
      return res.status(400).json({ error: 'invalid_scopes', message: 'scopes must be up to 100 non-empty strings ≤200 chars' });
    }
    const sa = await getServiceAccount(req.params.id);
    if (!sa) return res.status(404).json({ error: 'service_account_not_found' });
    const saAccount = await getAccountById(sa.account_id);
    const saOrg = saAccount ? await getOrgById(saAccount.org_id) : null;
    if (sa.revoked_at) return res.status(403).json({ error: 'service_account_revoked' });
    if (!saOrg || saOrg.status === 'suspended') return orgSuspendedResponse(res);
    if (!(await canActForAccount(req, TRUST_STAMPED, sa.account_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'service account belongs to another tenant' });
    }
    const saOrgId = await orgForAccount(sa.account_id);
    if (!saOrgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, saOrgId, 'iam:service-account:token'))) return;
    const callerHasWildcard = callerScopes.includes('*');
    if (!callerHasWildcard && scopes.some((s) => !callerScopes.includes(s))) {
      return res.status(403).json({ error: 'scope_escalation', message: 'Cannot mint scopes the caller does not hold' });
    }
    const { token, expiresIn } = signAccess({ sub: sa.id, account: sa.account_id, scopes, kind: 'service-account' });
    await auditMutation(req, 'iam:token:mint', `service-account:${sa.id}`, { account: sa.account_id, scopes });
    noStore(res);
    res.json({ accessToken: token, expiresIn, serviceAccount: sa });
  });

  // Service-account roles: quyền của machine identity đến từ role/policy như
  // user (role phải cùng account với SA). SA chưa có role → chỉ giới hạn bởi scopes.
  async function saForCaller(req: express.Request, res: express.Response) {
    if (!isUuid(req.params.id)) { res.status(400).json({ error: 'invalid_id', message: 'service account id must be a UUID' }); return null; }
    const sa = await getServiceAccount(req.params.id);
    if (!sa) { res.status(404).json({ error: 'service_account_not_found' }); return null; }
    if (!(await canActForAccount(req, TRUST_STAMPED, sa.account_id))) {
      res.status(403).json({ error: 'forbidden', message: 'service account belongs to another tenant' });
      return null;
    }
    return sa;
  }
  app.get('/v1/service-accounts/:id/roles', async (req, res) => {
    const sa = await saForCaller(req, res);
    if (!sa) return;
    res.json(await rolesForServiceAccount(sa.id));
  });
  app.post('/v1/service-accounts/:id/roles', async (req, res) => {
    const roleId = (req.body || {}).roleId;
    if (typeof roleId !== 'string' || !isUuid(roleId)) return res.status(400).json({ error: 'invalid_roleId', message: 'roleId must be a UUID' });
    const sa = await saForCaller(req, res);
    if (!sa) return;
    const role = await getRoleById(roleId);
    if (!role) return res.status(404).json({ error: 'role_not_found' });
    if (role.account_id !== sa.account_id) {
      return res.status(403).json({ error: 'cross_account', message: "role must belong to the service account's account" });
    }
    const saOrgId = await orgForAccount(sa.account_id);
    if (!saOrgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, saOrgId, 'iam:service-account:role:assign'))) return;
    await withTransaction(async () => {
      await assignRoleToServiceAccount(sa.id, roleId);
      await auditMutation(req, 'iam:service-account:role:assign', `service-account:${sa.id}`, { roleId, account: sa.account_id });
    });
    res.json({ ok: true });
  });
  app.delete('/v1/service-accounts/:id/roles/:roleId', async (req, res) => {
    if (!isUuid(req.params.roleId)) return res.status(400).json({ error: 'invalid_id', message: 'roleId must be a UUID' });
    const sa = await saForCaller(req, res);
    if (!sa) return;
    const saOrgId = await orgForAccount(sa.account_id);
    if (!saOrgId || !(await requireSensitiveMutation(req, res, TRUST_STAMPED, saOrgId, 'iam:service-account:role:unassign'))) return;
    const ok = await withTransaction(async () => {
      const removed = await unassignRoleFromServiceAccount(sa.id, req.params.roleId);
      if (!removed) return false;
      await auditMutation(req, 'iam:service-account:role:unassign', `service-account:${sa.id}`, { roleId: req.params.roleId, account: sa.account_id });
      return true;
    });
    if (!ok) return res.status(404).json({ error: 'assignment_not_found' });
    res.json({ ok: true });
  });

  app.patch('/v1/users/:userId', async (req, res) => {
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    const caller = await resolveCallerUser(req, TRUST_STAMPED);
    const self = caller === user.id;
    if (!self && !(await callerIsOrgAdmin(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'only the user or an organization administrator can update this profile' });
    }
    const raw = (req.body || {}).displayName;
    if (typeof raw !== 'string') return res.status(400).json({ error: 'invalid_body', message: 'displayName is required' });
    const displayName = sanitizeName(raw);
    if (displayName.length < 2) return res.status(400).json({ error: 'invalid_display_name', message: 'displayName must be at least 2 characters' });
    const updated = await withTransaction(async () => {
      await updateUserProfile(user.id, { displayName });
      await auditMutation(req, 'iam:user:update', `user:${user.id}`, { displayName, self });
      return getUserById(user.id);
    });
    res.json(updated ? publicUser(updated) : { ok: true });
  });

  // Org administrators: only an existing admin of the same org may grant or
  // revoke; the last admin cannot demote themself (org would be unmanageable).
  app.put('/v1/users/:userId/org-admin', async (req, res) => {
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    const flag = (req.body || {}).isOrgAdmin;
    if (typeof flag !== 'boolean') return res.status(400).json({ error: 'invalid_body', message: 'isOrgAdmin (boolean) required' });
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (!(await canActForOrg(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'user belongs to another tenant' });
    }
    if (!(await callerIsOrgAdmin(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'org_admin_required', message: 'only an organization administrator can change administrators' });
    }
    const guarded = await setOrgAdminGuarded(user.id, flag);
    if (!guarded.ok) {
      if (guarded.reason === 'last_admin') {
        return res.status(409).json({ error: 'last_admin', message: 'an organization needs at least one active administrator' });
      }
      return res.status(404).json({ error: 'user_not_found' });
    }
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).slice(0, 500) : '';
    const updated = await withTransaction(async () => {
      await auditMutation(req, 'iam:user:org-admin', `user:${user.id}`, {
        org: user.org_id,
        targetUserId: user.id,
        oldValue: !!user.is_org_admin,
        newValue: flag,
        ...(reason ? { reason } : {}),
      });
      return guarded.user;
    });
    res.json(updated ? publicUser(updated) : { ok: true });
  });

  // Lost authenticator: an org administrator removes the user's second
  // factor (the user enrols again) and clears any login lockout.
  app.delete('/v1/users/:userId/mfa', mfaLimiter, async (req, res) => {
    const user = await orgAdminTarget(req, res, TRUST_STAMPED);
    if (!user) return;
    const removed = await withTransaction(async () => {
      const had = await removeMfa(user.id);
      await clearLoginFailures(user.id);
      // A stolen session must not survive a second-factor reset.
      await revokeAllRefresh(user.id);
      await revokeApiKeysForUser(user.id);
      await auditMutation(req, 'iam:mfa:reset', `user:${user.id}`, { org: user.org_id, removed: had });
      return had;
    });
    res.json({ ok: true, removed });
  });

  app.post('/v1/users/:userId/unlock', mfaLimiter, async (req, res) => {
    const user = await orgAdminTarget(req, res, TRUST_STAMPED);
    if (!user) return;
    await withTransaction(async () => {
      await clearLoginFailures(user.id);
      await auditMutation(req, 'iam:user:unlock', `user:${user.id}`, { org: user.org_id });
    });
    res.json({ ok: true });
  });

  // Liệt kê policy của user (hữu ích khi debug authorize).
  app.get('/v1/users/:userId/policies', async (req, res) => {
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    // Tenant guard (#7): policy documents of another org's user are off-limits.
    if (!(await canActForOrg(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'user belongs to another tenant' });
    }
    res.json(await policiesForUser(req.params.userId));
  });

  // Roles assigned to one user (management UI + assign verification).
  app.get('/v1/users/:userId/roles', async (req, res) => {
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id', message: 'userId must be a UUID' });
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    // Tenant guard (#7) — same as assign/unassign.
    if (!(await canActForOrg(req, TRUST_STAMPED, user.org_id))) {
      return res.status(403).json({ error: 'forbidden', message: 'user belongs to another tenant' });
    }
    res.json(await rolesForUser(req.params.userId));
  });

  // ---------- Data-plane mutation audit ingest (#32) ----------
  // Internal services post one event per write. Tenant identity comes from the
  // gateway-stamped headers those services received; the shared internal secret
  // authenticates the producer. Context is sanitised so a producer cannot spoof
  // the org/callerOrg scoping keys or smuggle unbounded payloads.
  const AUDIT_RESERVED_CONTEXT = new Set(['org', 'callerOrg', 'account', 'actor', 'actorId']);
  const AUDIT_SENSITIVE_KEY = /(pass|secret|token|key|credential|auth|email|phone|session)/i;
  function sanitizeAuditContext(input: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
    let count = 0;
    for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
      if (count >= 20) break;
      const key = String(rawKey).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
      if (!key || AUDIT_RESERVED_CONTEXT.has(key)) continue;
      if (AUDIT_SENSITIVE_KEY.test(key)) {
        out[key] = '***';
        count++;
        continue;
      }
      if (rawValue === null || ['string', 'number', 'boolean'].includes(typeof rawValue)) {
        out[key] = typeof rawValue === 'string' ? rawValue.slice(0, 256) : rawValue;
        count++;
        continue;
      }
      // One level of nesting (the audit client sends `params: {id, collection}`).
      if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
        const nested: Record<string, string> = {};
        let nestedCount = 0;
        for (const [nk, nv] of Object.entries(rawValue as Record<string, unknown>)) {
          if (nestedCount >= 20) break;
          const cleanKey = String(nk).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32);
          if (!cleanKey || ['string', 'number', 'boolean'].includes(typeof nv) === false && nv !== null) continue;
          nested[cleanKey] = AUDIT_SENSITIVE_KEY.test(cleanKey) ? '***' : String(nv ?? '').slice(0, 128);
          nestedCount++;
        }
        out[key] = nested;
        count++;
      }
    }
    return out;
  }

  const auditIngestSchema = z.object({
    events: z.array(z.object({
      actorType: z.enum(['user', 'service', 'apikey', 'anonymous']),
      actorId: z.string().max(320).optional().default(''),
      orgId: z.string().max(128).regex(/^[A-Za-z0-9._:@+-]*$/).nullish(),
      accountId: z.string().max(128).regex(/^[A-Za-z0-9._:@+-]*$/).nullish(),
      action: z.string().min(1).max(200),
      resource: z.string().max(512).optional().default(''),
      result: z.enum(['allowed', 'denied', 'error']),
      statusCode: z.number().int().min(100).max(599),
      requestId: z.string().max(128).optional().default(''),
      context: z.record(z.string(), z.unknown()).optional(),
    })).min(1).max(200),
  });
  app.post('/v1/audit/ingest', async (req, res) => {
    if (INTERNAL_SECRET) {
      const got = firstHeader((req.headers['x-synapseone-internal'] ?? req.headers['x-synapsedx-internal']) as any);
      if (!got || !secretsEqual(got, INTERNAL_SECRET)) {
        return res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid internal credential' });
      }
    }
    if (hasEndUserCredential(req)) {
      return res.status(403).json({ error: 'forbidden', message: 'internal endpoint: end-user credentials are not accepted' });
    }
    const parsed = auditIngestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    }
    let accepted = 0;
    for (const e of parsed.data.events) {
      const org = e.orgId || null;
      await logAudit({
        actor_type: e.actorType,
        actor_id: e.actorId || '',
        action: e.action,
        resource: e.resource || '',
        // `decision` is the historical boolean; `result` keeps denied vs error.
        decision: e.result === 'allowed',
        org_id: org,
        context: {
          ...(org ? { org } : {}),
          ...(e.accountId ? { account: e.accountId } : {}),
          ...(e.requestId ? { requestId: e.requestId } : {}),
          result: e.result,
          statusCode: e.statusCode,
          ...sanitizeAuditContext(e.context),
        },
      }).catch(() => undefined);
      accepted++;
    }
    noStore(res);
    res.status(202).json({ ok: true, accepted });
  });

  // ---------- Usage analytics (gateway request telemetry) ----------
  // Machine-to-machine ingest. The general auth gate is bypassed for this path
  // (the gateway has no user credential); the shared internal secret is the
  // authenticator. Without a configured secret this is dev-only (IAM is only
  // reachable on the internal network / published localhost dev port).
  const usageIngestSchema = z.object({
    events: z
      .array(
        z.object({
          createdAt: z.string().max(64).optional(),
          requestId: z.string().max(128).optional(),
          feature: z.string().regex(/^[a-z0-9-]{1,64}$/),
          route: z.string().min(1).max(200),
          method: z.string().min(1).max(16),
          path: z.string().max(2000).optional(),
          status: z.number().int().min(100).max(599),
          durationMs: z.number().int().min(0).max(3_600_000),
          authKind: z.string().max(32).optional(),
          orgId: z.string().uuid().nullish(),
          accountId: z.string().uuid().nullish(),
          userId: z.string().uuid().nullish(),
          promptTokens: z.number().int().min(0).max(100_000_000).nullish(),
          completionTokens: z.number().int().min(0).max(100_000_000).nullish(),
          totalTokens: z.number().int().min(0).max(200_000_000).nullish(),
          model: z.string().max(200).nullish(),
          error: z.string().max(500).nullish(),
        }),
      )
      .min(1)
      .max(500),
  });
  app.post('/v1/usage/ingest', async (req, res) => {
    if (INTERNAL_SECRET) {
      const got = firstHeader((req.headers['x-synapseone-internal'] ?? req.headers['x-synapsedx-internal']) as any);
      if (!got || !secretsEqual(got, INTERNAL_SECRET)) {
        return res.status(401).json({ error: 'unauthorized', message: 'Missing or invalid internal credential' });
      }
    }
    if (hasEndUserCredential(req)) {
      return res.status(403).json({ error: 'forbidden', message: 'internal endpoint: end-user credentials are not accepted' });
    }
    const parsed = usageIngestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    }
    const accepted = await ingestUsageEvents(parsed.data.events);
    noStore(res);
    res.status(202).json({ ok: true, accepted });
  });

  app.get('/v1/usage/summary', async (req, res) => {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) {
      return res.status(403).json({ error: 'forbidden', message: 'usage analytics requires an organization context' });
    }
    const parsed = parseUsageFilter(req);
    if (!parsed.filter) {
      return res.status(400).json({ error: 'invalid_query', message: parsed.error });
    }
    noStore(res);
    res.json(await usageSummary({ ...parsed.filter, orgId: org }));
  });

  app.get('/v1/usage/events', async (req, res) => {
    const org = await resolveCallerOrg(req, TRUST_STAMPED);
    if (!org) {
      return res.status(403).json({ error: 'forbidden', message: 'usage analytics requires an organization context' });
    }
    const parsed = parseUsageFilter(req);
    if (!parsed.filter) {
      return res.status(400).json({ error: 'invalid_query', message: parsed.error });
    }
    noStore(res);
    res.json(await listUsageEvents({ ...parsed.filter, orgId: org }));
  });

  // ---------- Public VIC Hackathon registration ----------
  app.post('/v1/hackathon/registrations', async (req, res) => {
    noStore(res);
    if (Date.now() >= hackathonCloseAt()) {
      return res.status(410).json({ error: 'registration_closed', message: 'Đã hết thời hạn đăng ký VIC Hackathon #1.' });
    }
    const parsed = publicHackathonRegistrationSchema.safeParse(req.body);
    if (!parsed.success || parsed.data.website) {
      return res.status(400).json({ error: 'invalid_body', message: parsed.success ? 'Invalid submission' : parsed.error.message });
    }
    const b = parsed.data;
    if (!validHackathonMemberShape(b)) {
      return res.status(400).json({ error: 'invalid_body', message: 'Thông tin thành viên, năm học và kỹ năng chưa phù hợp với loại đăng ký.' });
    }
    const values = sanitizedHackathonInput(b);
    if (!values) {
      return res.status(400).json({ error: 'invalid_body', message: 'Tên đội hoặc thành viên không hợp lệ.' });
    }
    const maxRegistrations = Math.max(1, Number(process.env.HACKATHON_MAX_REGISTRATIONS) || 500);
    try {
      const registration = await createHackathonRegistration(values, maxRegistrations);
      return res.status(201).json({
        registration,
        message: b.registrationType === 'individual'
          ? 'Đăng ký solo/cá nhân thành công! Ban tổ chức sẽ liên hệ để hỗ trợ ghép đội nếu cần.'
          : 'Đăng ký thành công! Ban tổ chức sẽ liên hệ qua email đã đăng ký.',
      });
    } catch (e: any) {
      if (isUniqueViolation(e)) {
        return res.status(409).json({ error: 'registration_exists', message: 'Tên đội hoặc email đăng ký đã được sử dụng.' });
      }
      if (e?.code === 'hackathon_full') {
        return res.status(409).json({ error: 'registration_full', message: 'Số lượng đơn đăng ký đã đủ. Vui lòng liên hệ ban tổ chức.' });
      }
      throw e;
    }
  });

  // ---------- Platform Super Admin control plane ----------
  // These routes are served by IAM but only accept a dedicated platform-admin
  // token (kind=platform-admin, aud=synapseone-platform-admin). They never
  // accept tenant JWTs, API keys, or service-account tokens as a platform
  // session. The gateway route lives at /v1/platform.

  app.post('/v1/platform/session', mfaLimiter, async (req, res) => {
    if (!platformFeatureEnabled()) return res.status(404).json({ error: 'not_found' });
    const h = firstHeader(req.headers.authorization as any);
    if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'unauthorized', message: 'user Bearer token required' });
    let claims: any;
    try { claims = verifyAccess(h.slice(7)); } catch { return res.status(401).json({ error: 'invalid_token' }); }
    if (claims.kind && claims.kind !== 'user') {
      await auditPlatformDenied(req, String(claims.sub || ''), null, 'platform:session:exchange', 'non_user_credential');
      return res.status(403).json({ error: 'platform_session_requires_user', message: 'sign in as a user before opening the platform console' });
    }
    const user = await getUserById(claims.sub);
    if (!user || user.active === false) {
      await auditPlatformDenied(req, String(claims.sub || ''), user?.org_id || null, 'platform:session:exchange', 'account_inactive');
      return res.status(403).json({ error: 'platform_admin_inactive' });
    }
    if (Number(claims.ver || 0) !== Number(user.auth_version || 0)) {
      await auditPlatformDenied(req, user.id, user.org_id, 'platform:session:exchange', 'session_revoked');
      return res.status(401).json({ error: 'token_revoked', message: 'This session was revoked. Sign in again.' });
    }
    if (isUserSessionClaims(claims) && claims.pcr === true) {
      await auditPlatformDenied(req, user.id, user.org_id, 'platform:session:exchange', 'password_change_required');
      return passwordChangeRequiredResponse(res);
    }
    // Platform privileges are bound to the caller's own user row. A tenant row
    // that merely shares the platform account's email can never exchange into
    // the platform organization.
    const identity = await resolvePlatformIdentity(user);
    if (identity.status !== 'ok') {
      const reason = identity.status === 'platform_admin_required' ? 'not_platform_admin' : identity.status;
      await auditPlatformDenied(req, user.id, user.org_id, 'platform:session:exchange', reason);
      if (identity.status === 'platform_org_required') {
        return res.status(403).json({ error: 'platform_admin_org_required', message: 'platform administrators must belong to the platform organization' });
      }
      return res.status(403).json({ error: 'platform_admin_required' });
    }
    const requireMfa = platformMfaRequired();
    if (requireMfa && !(await mfaEnabled(user.id))) {
      await auditPlatformDenied(req, user.id, user.org_id, 'platform:session:exchange', 'mfa_not_enabled');
      return res.status(403).json({ error: 'platform_mfa_required', message: 'enable TOTP MFA on the platform organization account before using the platform console' });
    }
    const parsed = z.object({
      code: z.string().trim().max(16).nullish(),
      recoveryCode: z.string().trim().max(32).nullish(),
    }).safeParse(req.body);
    // The login flow already completed MFA moments ago in the common case.
    // Reuse that signed proof instead of asking for a second consecutive OTP.
    const freshLoginMfa = requireMfa && hasFreshLoginMfa(claims);
    if (requireMfa && !freshLoginMfa) {
      const locked = await lockRemaining(user.id);
      if (locked > 0) return res.status(429).json({ error: 'account_locked', message: 'too many failed verification attempts', retryAfter: locked });
      if (!parsed.success || (!parsed.data.code && !parsed.data.recoveryCode)) {
        await auditPlatformDenied(req, user.id, user.org_id, 'platform:session:exchange', 'fresh_mfa_required');
        return res.status(403).json({ error: 'platform_mfa_required', message: 'enter a fresh authenticator code to open the platform console' });
      }
      const check = await checkSecondFactor(user.id, parsed.data);
      if (!check.ok) {
        const lockedFor = await recordLoginFailure(user.id);
        await auditPlatformDenied(req, user.id, user.org_id, 'platform:session:exchange', 'invalid_mfa_code');
        return res.status(401).json({
          error: 'invalid_mfa_code',
          message: 'The verification code is incorrect',
          ...(lockedFor ? { lockedForSeconds: lockedFor } : {}),
        });
      }
    }
    const session = signPlatformAccess({ userId: user.id, role: identity.admin.role, ver: Number(user.auth_version) || 0 });
    await auditPlatformAction(req, user.id, 'platform:session:exchange', identity.org.id, {
      role: identity.admin.role,
      mfa: freshLoginMfa ? 'fresh_login' : requireMfa ? 'code' : 'disabled',
    });
    noStore(res);
    return res.json({
      accessToken: session.token,
      expiresIn: session.expiresIn,
      role: identity.admin.role,
      user: publicUser(user),
      mfa: { enabled: isGlobalMfaEnabled() && await mfaEnabled(user.id), available: isGlobalMfaEnabled() },
      mfaRequired: requireMfa,
      stepUpRequired: platformStepUpRequired(),
    });
  });

  app.post('/v1/platform/step-up', mfaLimiter, async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isGlobalMfaEnabled()) {
      await auditPlatformDenied(req, ctx.user.id, ctx.user.org_id, 'platform:step-up', 'mfa_disabled');
      return sendMfaDisabled(res);
    }
    const parsed = z.object({
      code: z.string().trim().max(16).nullish(),
      recoveryCode: z.string().trim().max(32).nullish(),
      action: z.string().trim().max(64),
    }).safeParse(req.body);
    if (!parsed.success || (!parsed.data.code && !parsed.data.recoveryCode)) {
      return res.status(400).json({ error: 'invalid_body', message: 'code or recoveryCode required' });
    }
    if (!PLATFORM_STEP_UP_ACTIONS.has(parsed.data.action)) {
      return res.status(400).json({ error: 'invalid_step_up_action', message: 'unknown step-up action' });
    }
    const sessionJti = String(ctx.claims?.jti || '');
    if (!sessionJti) return res.status(403).json({ error: 'platform_session_required', message: 'obtain a fresh platform session' });
    const locked = await lockRemaining(ctx.user.id);
    if (locked > 0) return res.status(429).json({ error: 'account_locked', message: 'too many failed verification attempts', retryAfter: locked });
    const result = await checkSecondFactor(ctx.user.id, { code: parsed.data.code, recoveryCode: parsed.data.recoveryCode });
    if (!result.ok) {
      const lockedFor = await recordLoginFailure(ctx.user.id);
      await auditPlatformDenied(req, ctx.user.id, ctx.user.org_id, parsed.data.action, 'invalid_step_up_code');
      return res.status(401).json({
        error: 'invalid_mfa_code',
        message: 'The verification code is incorrect',
        ...(lockedFor ? { lockedForSeconds: lockedFor } : {}),
      });
    }
    const step = signPlatformStepUp({
      userId: ctx.user.id,
      role: ctx.admin.role,
      sessionJti,
      action: parsed.data.action,
    });
    await registerPlatformStepUp({
      jti: step.jti,
      userId: ctx.user.id,
      sessionJti,
      action: parsed.data.action,
      expiresAt: new Date(Date.now() + step.expiresIn * 1000),
    });
    await auditPlatformAction(req, ctx.user.id, 'platform:step-up', ctx.user.org_id, { action: parsed.data.action });
    noStore(res);
    return res.json({ stepUpToken: step.token, expiresIn: step.expiresIn, action: parsed.data.action });
  });

  app.get('/v1/platform/me', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    noStore(res);
    res.json({
      user: publicUser(ctx.user),
      role: ctx.admin.role,
      mfa: { enabled: isGlobalMfaEnabled() && await mfaEnabled(ctx.user.id), available: isGlobalMfaEnabled() },
      mfaRequired: platformMfaRequired(),
      stepUpRequired: platformStepUpRequired(),
      platformOrgId: ctx.user.org_id,
    });
  });

  app.get('/v1/platform/overview', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const range = parsePlatformRange(req, res, 24);
    if (!range) return;
    const [counts, usage, audit] = await Promise.all([
      getPlatformOverviewCounts(),
      usageSummary({ from: range.from, to: range.to }),
      platformAuditStats(range.from, range.to),
    ]);
    noStore(res);
    res.json({
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      tenancy: counts,
      usage: usage.totals,
      audit,
    });
  });

  app.get('/v1/platform/hackathon/registrations', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'invalid_limit' });
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: 'invalid_offset' });
    const status = String(req.query.status || '').trim();
    if (status && !['pending', 'approved', 'rejected'].includes(status)) return res.status(400).json({ error: 'invalid_status' });
    const out = await listHackathonRegistrations({
      status: status || undefined,
      q: String(req.query.q || '').trim().slice(0, 200),
      limit,
      offset,
    });
    noStore(res);
    res.json({ ...out, limit, offset });
  });

  app.get('/v1/platform/hackathon/match-suggestions', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const out = await suggestHackathonTeams();
    noStore(res);
    res.json(out);
  });

  app.get('/v1/platform/hackathon/registrations/:id', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const registration = await getHackathonRegistration(req.params.id);
    if (!registration) return res.status(404).json({ error: 'not_found' });
    noStore(res);
    res.json({ registration });
  });

  app.put('/v1/platform/hackathon/registrations/:id', platformMutationLimiter, async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const parsed = adminHackathonRegistrationSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const b = parsed.data;
    if (!validHackathonMemberShape(b)) {
      return res.status(400).json({ error: 'invalid_body', message: 'Thông tin thành viên, năm học và kỹ năng chưa phù hợp với loại đăng ký.' });
    }
    const existing = await getHackathonRegistration(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    const values = sanitizedHackathonInput(b);
    if (!values) {
      return res.status(400).json({ error: 'invalid_body', message: 'Tên đội hoặc thành viên không hợp lệ.' });
    }
    if (!(await requirePlatformStepUp(req, res, ctx, 'hackathon:update'))) return;
    try {
      const registration = await withTransaction(async () => {
        const updated = await updateHackathonRegistration(req.params.id, values, b.expectedUpdatedAt);
        if (!updated) return null;
        const comparisons: Array<[string, unknown, unknown]> = [
          ['registrationType', existing.registrationType, updated.registrationType],
          ['teamName', existing.teamName, updated.teamName],
          ['captainName', existing.captainName, updated.captainName],
          ['captainEmail', existing.captainEmail, updated.captainEmail],
          ['captainPhone', existing.captainPhone, updated.captainPhone],
          ['captainStudentId', existing.captainStudentId, updated.captainStudentId],
          ['members', existing.memberNames.slice(1), updated.memberNames.slice(1)],
          ['memberYears', existing.memberYears, updated.memberYears],
          ['memberSkills', existing.memberSkills, updated.memberSkills],
          ['projectIdea', existing.projectIdea, updated.projectIdea],
        ];
        await auditPlatformAction(req, ctx.user.id, 'platform:hackathon:update', null, {
          registrationId: updated.id,
          previousTeamName: existing.teamName,
          teamName: updated.teamName,
          changedFields: comparisons.filter(([, before, after]) => JSON.stringify(before) !== JSON.stringify(after)).map(([field]) => field),
        });
        return updated;
      });
      if (!registration) return res.status(404).json({ error: 'not_found' });
      noStore(res);
      res.json({ registration });
    } catch (e: any) {
      if (isUniqueViolation(e)) {
        return res.status(409).json({ error: 'registration_exists', message: 'Tên đội hoặc email đăng ký đã được sử dụng.' });
      }
      if (e?.code === 'hackathon_conflict') {
        return res.status(409).json({ error: 'registration_conflict', message: 'Đơn đã được admin khác sửa. Vui lòng tải lại thông tin và kiểm tra lại trước khi lưu.' });
      }
      throw e;
    }
  });

  app.patch('/v1/platform/hackathon/registrations/:id', platformMutationLimiter, async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const parsed = z.object({
      status: z.enum(['pending', 'approved', 'rejected']),
      reviewNote: z.string().trim().max(1000).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    if (!(await requirePlatformStepUp(req, res, ctx, 'hackathon:review'))) return;
    const registration = await reviewHackathonRegistration({
      id: req.params.id,
      status: parsed.data.status,
      reviewNote: parsed.data.reviewNote || undefined,
      reviewedBy: ctx.user.id,
    });
    if (!registration) return res.status(404).json({ error: 'not_found' });
    await auditPlatformAction(req, ctx.user.id, 'platform:hackathon:review', null, {
      registrationId: registration.id,
      teamName: registration.teamName,
      status: registration.status,
    });
    noStore(res);
    res.json({ registration });
  });

  app.post('/v1/platform/hackathon/registrations/:id/api-key-sent', platformMutationLimiter, async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'hackathon:api-key-sent'))) return;
    const existing = await getHackathonRegistration(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not_found' });
    if (existing.status !== 'approved') {
      return res.status(409).json({ error: 'registration_not_approved', message: 'Chỉ đội đã được duyệt mới có thể nhận API key.' });
    }
    const registration = await markHackathonApiKeySent(req.params.id);
    await auditPlatformAction(req, ctx.user.id, 'platform:hackathon:api-key-sent', null, {
      registrationId: registration!.id,
      teamName: registration!.teamName,
    });
    noStore(res);
    res.json({ registration });
  });

  app.get('/v1/platform/orgs', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'invalid_limit' });
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: 'invalid_offset' });
    const out = await listPlatformOrganizations({ q: String(req.query.q || ''), limit, offset });
    noStore(res);
    res.json({ ...out, limit, offset });
  });

  app.post('/v1/platform/orgs', async (req, res) => {
    // Creating a tenant mints its first administrator. Only a platform owner
    // may do that; an operator must not be able to create (and then redeem)
    // a tenant-admin invite they control.
    const ctx = await currentPlatformAdmin(req, res, 'owner');
    if (!ctx) return;
    const parsed = z.object({
      slug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/),
      displayName: z.string().trim().min(2).max(200),
      adminEmail: z.string().trim().toLowerCase().email().max(320),
      adminDisplayName: z.string().trim().max(200).nullish(),
      reason: z.string().trim().max(500).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const b = parsed.data;
    if (b.slug.toLowerCase() === (process.env.PLATFORM_ORG_SLUG || 'synapseone-platform').toLowerCase()) {
      return res.status(403).json({ error: 'reserved_org_slug', message: 'this slug is reserved for the platform organization' });
    }
    if (await getOrgBySlug(b.slug)) return res.status(409).json({ error: 'conflict', message: 'organization slug exists' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:create'))) return;
    const result = await withTransaction(async () => {
      const { organization: created, admin } = await createOrganizationWithAdmin(
        sanitizeName(b.slug, 64),
        sanitizeName(b.displayName),
        b.adminEmail,
        b.adminDisplayName ? sanitizeName(b.adminDisplayName) : undefined,
      );
      const inviteToken = await issueInvite(admin);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:create', created.id, {
        slug: created.slug,
        adminUserId: admin.id,
        adminEmail: b.adminEmail,
        ...(b.reason ? { reason: b.reason } : {}),
      });
      return { created, admin, inviteToken };
    });
    noStore(res);
    res.status(201).json({
      organization: result.created,
      admin: publicUser(result.admin),
      ...(result.inviteToken ? { inviteToken: result.inviteToken } : {}),
    });
  });

  app.post('/v1/platform/orgs/:orgId/accounts', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const parsed = z.object({
      slug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/),
      displayName: z.string().trim().min(2).max(200),
      reason: z.string().trim().max(500).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:account:create'))) return;
    try {
      const account = await withTransaction(async () => {
        const created = await createAccount(org.id, parsed.data.slug, sanitizeName(parsed.data.displayName));
        await auditPlatformAction(req, ctx.user.id, 'platform:org:account:create', org.id, {
          accountId: created.id,
          slug: created.slug,
          ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        });
        return created;
      });
      noStore(res);
      res.status(201).json(account);
    } catch (e: any) {
      if (e?.code === 'audit_write_failed' || e?.status === 503) throw e;
      if (isUniqueViolation(e) || e?.status === 409) return res.status(409).json({ error: 'conflict', message: 'account slug exists' });
      return res.status(400).json({ error: 'invalid_body', message: e.message });
    }
  });

  app.get('/v1/platform/orgs/:orgId', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const out = await getPlatformOrganization(req.params.orgId);
    if (!out) return res.status(404).json({ error: 'org_not_found' });
    noStore(res);
    res.json(out);
  });


  // Tenant keys may hold any known tenant-service permission, never platform
  // administration permissions. Keep one catalog for validation and Console so
  // the UI cannot offer a scope the API would reject.
  const TENANT_KEY_SCOPE_OPTIONS = [
    '*', '*:read', '*:write',
    'iam:read', 'iam:write', 'iam:*',
    'base:read', 'base:write', 'base:*',
    'search:read', 'search:*',
    'lds:read', 'lds:write', 'lds:*',
    'faststore:read', 'faststore:write', 'faststore:*',
    'queue:read', 'queue:write', 'queue:*',
    'stream:read', 'stream:write', 'stream:*',
    'storage:read', 'storage:write', 'storage:*',
    'ocs:read', 'ocs:write', 'ocs:*',
    'warehouse:read', 'warehouse:write', 'warehouse:*',
    'lakehouse:read', 'lakehouse:write', 'lakehouse:*',
    'workflow:read', 'workflow:write', 'workflow:*', 'workflow:Execute',
    'inference:read', 'inference:write', 'inference:*', 'inference:Invoke',
    'ai:read', 'ai:write', 'ai:*', 'ai:Invoke',
    'secrets:read', 'secrets:write', 'secrets:*',
    'notifications:read', 'notifications:write', 'notifications:*',
    'dns:read', 'dns:write', 'dns:*',
    'tunnel:read', 'tunnel:write', 'tunnel:*',
  ] as const;
  const TENANT_SCOPE_ALLOWLIST = new Set<string>(TENANT_KEY_SCOPE_OPTIONS);
  const MAX_TENANT_KEY_SCOPES = TENANT_KEY_SCOPE_OPTIONS.length;
  function platformKeyScopesValid(scopes: unknown): scopes is string[] {
    return Array.isArray(scopes) && scopes.length > 0 && scopes.length <= MAX_TENANT_KEY_SCOPES
      && scopes.every((scope) => typeof scope === 'string' && TENANT_SCOPE_ALLOWLIST.has(scope));
  }

  app.get('/v1/platform/orgs/:orgId/resources', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const out = await getPlatformOrganizationResources(req.params.orgId);
    if (!out) return res.status(404).json({ error: 'org_not_found' });
    const [quotas, quotaEffective] = await Promise.all([
      listOrgQuotas(req.params.orgId),
      effectiveQuotasWithUsage(req.params.orgId),
    ]);
    const owners = new Map<string, any>((out.users || []).map((user: any) => [user.id, user]));
    for (const key of out.keys || []) {
      const owner = owners.get(key.user_id);
      key.owner_email = owner?.email || null;
      key.owner_name = owner?.display_name || null;
    }
    noStore(res);
    res.json({ ...out, quotas, quotaEffective, quotaDefaults: quotaDefaults(), keyScopeOptions: TENANT_KEY_SCOPE_OPTIONS });
  });

  app.get('/v1/platform/orgs/:orgId/audit', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.min(Math.max(Number(req.query.offset) || 0, 0), 100_000);
    noStore(res);
    res.json(await queryAudit({ orgId: org.id, limit, offset }));
  });

  app.post('/v1/platform/orgs/:orgId/suspend', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org) return res.status(404).json({ error: 'org_not_found' });
    if ((org.kind || 'tenant') === 'platform' || org.slug === (process.env.PLATFORM_ORG_SLUG || 'synapseone-platform')) {
      return res.status(403).json({ error: 'platform_org_protected', message: 'The platform organization cannot be suspended.' });
    }
    if ((org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).trim().slice(0, 500) : '';
    if (reason.length < 3) return res.status(400).json({ error: 'reason_required', message: 'A suspension reason is required.' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:suspend'))) return;
    const result = await withTransaction(async () => {
      const users = await listUsers(org.id);
      let revoked = 0;
      for (const u of users) {
        revoked += await revokeAllRefresh(u.id);
        await revokeApiKeysForUser(u.id);
      }
      const accounts = await listAccounts(org.id);
      for (const account of accounts) {
        for (const key of await listApiKeys(account.id)) {
          if (!key.revoked_at) await revokeApiKey(key.id);
        }
      }
      const updated = await setOrganizationStatus(org.id, 'suspended', ctx.user.id, reason);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:suspend', org.id, { slug: org.slug, reason, users: users.length, revoked });
      return { organization: updated, revoked };
    });
    res.json({ ok: true, ...result });
  });

  app.post('/v1/platform/orgs/:orgId/reactivate', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:reactivate'))) return;
    const updated = await withTransaction(async () => {
      const row = await setOrganizationStatus(org.id, 'active', ctx.user.id, '');
      await auditPlatformAction(req, ctx.user.id, 'platform:org:reactivate', org.id, { slug: org.slug });
      return row;
    });
    res.json({ ok: true, organization: updated });
  });

  app.post('/v1/platform/orgs/:orgId/roles', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    const parsed = z.object({
      accountId: z.string().uuid(),
      slug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/),
      description: z.string().trim().max(500).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const account = await getAccountById(parsed.data.accountId);
    if (!account || account.org_id !== org.id) return res.status(403).json({ error: 'cross_org', message: 'account is outside the organization' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:role:create'))) return;
    const created = await withTransaction(async () => {
      const role = await createRole(account.id, parsed.data.slug, sanitizeName(parsed.data.description || ''));
      await auditPlatformAction(req, ctx.user.id, 'platform:org:role:create', org.id, { accountId: account.id, roleId: role.id, slug: role.slug });
      return role;
    });
    res.status(201).json(created);
  });

  app.post('/v1/platform/orgs/:orgId/policies', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    const parsed = z.object({
      accountId: z.string().uuid(),
      slug: z.string().trim().regex(/^[a-z0-9-]{1,64}$/),
      description: z.string().trim().max(500).nullish(),
      document: z.any(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const docErr = validatePolicyDocument(parsed.data.document);
    if (docErr) return res.status(400).json({ error: 'invalid_document', message: docErr });
    const account = await getAccountById(parsed.data.accountId);
    if (!account || account.org_id !== org.id) return res.status(403).json({ error: 'cross_org', message: 'account is outside the organization' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:policy:create'))) return;
    const created = await withTransaction(async () => {
      const policy = await createPolicy(account.id, parsed.data.slug, sanitizeName(parsed.data.description || ''), parsed.data.document);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:policy:create', org.id, { accountId: account.id, policyId: policy.id, slug: policy.slug });
      return policy;
    });
    res.status(201).json(created);
  });

  // ---------- Super admin: tenant API-key issuance and rotation ----------
  // Plaintext is returned only by create/rotate. Every listing is metadata-only.
  app.post('/v1/platform/orgs/:orgId/keys', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const parsed = z.object({
      accountId: z.string().uuid(),
      name: z.string().trim().min(1).max(100).nullish(),
      scopes: z.array(z.string().trim().min(1).max(200)).min(1).max(MAX_TENANT_KEY_SCOPES),
      expiresInDays: z.number().int().min(1).max(3650).nullish(),
      expiresAt: z.string().trim().max(64).nullish(),
      reason: z.string().trim().max(500).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const body = parsed.data;
    if (!platformKeyScopesValid(body.scopes)) {
      return res.status(400).json({ error: 'invalid_scopes', message: 'scopes must be known tenant service scopes; platform:* is never allowed' });
    }
    if (body.expiresAt && body.expiresInDays) return res.status(400).json({ error: 'invalid_expiry', message: 'use expiresAt or expiresInDays, not both' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    if (org.status === 'suspended') return res.status(409).json({ error: 'org_suspended', message: 'suspended organizations cannot receive new keys' });
    const account = await getAccountById(body.accountId);
    if (!account || account.org_id !== req.params.orgId) return res.status(404).json({ error: 'account_not_found', message: 'account is not in this organization' });
    if ((account.status || 'active') === 'retired') return res.status(409).json({ error: 'account_retired', message: 'retired accounts cannot receive new keys' });
    let expiresAt: Date | null = null;
    if (body.expiresAt) {
      const timestamp = Date.parse(body.expiresAt);
      if (!Number.isFinite(timestamp) || timestamp <= Date.now()) return res.status(400).json({ error: 'invalid_expiry', message: 'expiresAt must be a future ISO timestamp' });
      expiresAt = new Date(timestamp);
    } else if (body.expiresInDays) {
      expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000);
    }
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:key:create'))) return;
    const created = await withTransaction(async () => {
      const key = await createApiKeyRecord(account.id, null, body.name || 'platform-issued', body.scopes, expiresAt);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:key:create', req.params.orgId, {
        accountId: account.id, keyId: key.id, scopes: body.scopes, ...(body.reason ? { reason: body.reason } : {}),
      });
      return key;
    });
    noStore(res);
    res.status(201).json({
      id: created.id, apiKey: created.value, prefix: created.prefix,
      accountId: account.id, orgId: req.params.orgId, scopes: body.scopes,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
      warning: 'Save this apiKey now — it is shown only once.',
    });
  });

  app.post('/v1/platform/orgs/:orgId/keys/:keyId/rotate', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId) || !isUuid(req.params.keyId)) return res.status(400).json({ error: 'invalid_id' });
    const parsed = z.object({
      graceSeconds: z.number().int().min(0).max(604800).nullish(),
      reason: z.string().trim().max(500).nullish(),
    }).safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const key = await findApiKeyById(req.params.keyId);
    if (!key) return res.status(404).json({ error: 'key_not_found' });
    const account = await getAccountById(key.account_id);
    if (!account || account.org_id !== req.params.orgId) return res.status(404).json({ error: 'key_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:key:rotate'))) return;
    const rotated = await withTransaction(async () => {
      const next = await rotateApiKey(req.params.keyId, parsed.data.graceSeconds ?? 0);
      if (next) {
        await auditPlatformAction(req, ctx.user.id, 'platform:org:key:rotate', req.params.orgId, {
          keyId: req.params.keyId, successorId: next.id, accountId: account.id,
          graceSeconds: parsed.data.graceSeconds ?? 0, ...(parsed.data.reason ? { reason: parsed.data.reason } : {}),
        });
      }
      return next;
    });
    if (!rotated) return res.status(409).json({ error: 'key_inactive', message: 'revoked or expired keys cannot be rotated' });
    noStore(res);
    res.status(201).json({
      id: rotated.id, apiKey: rotated.value, prefix: rotated.prefix,
      orgId: req.params.orgId, accountId: account.id,
      rotatedFrom: req.params.keyId, oldKeyExpiresAt: rotated.oldKeyExpiresAt,
      warning: 'Save this apiKey now — it is shown only once.',
    });
  });

  // ---------- Super admin: organization service quotas ----------
  app.get('/v1/platform/quotas/defaults', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    noStore(res);
    res.json({ defaults: quotaDefaults() });
  });

  app.get('/v1/platform/quotas', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const service = typeof req.query.service === 'string' ? req.query.service : undefined;
    if (service && !isQuotaService(service)) return res.status(400).json({ error: 'invalid_service', message: 'service must be one of ai, inference, workflow, base, ocs, faststore' });
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !Number.isInteger(offset) || offset < 0 || offset > 100_000) {
      return res.status(400).json({ error: 'invalid_page', message: 'limit must be 1..200 and offset 0..100000' });
    }
    const out = await listAllQuotas({
      ...(service ? { service } : {}),
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      limit, offset,
    });
    const items = await attachQuotaUsageToItems(out.items);
    noStore(res);
    res.json({ ...out, items, limit, offset, nextOffset: offset + items.length < out.total ? offset + items.length : null });
  });

  app.get('/v1/platform/orgs/:orgId/quotas', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    const [quotas, overrides] = await Promise.all([effectiveQuotasWithUsage(req.params.orgId), listOrgQuotas(req.params.orgId)]);
    noStore(res);
    res.json({ orgId: req.params.orgId, quotas, overrides, defaults: quotaDefaults() });
  });

  app.put('/v1/platform/orgs/:orgId/quotas', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const parsed = z.object({
      service: z.string().trim().min(1).max(32),
      requestsPerMin: z.number().int().min(1).max(100_000).nullish(),
      requestsPer5h: z.number().int().min(1).max(1_000_000_000).nullish(),
      requestsPerDay: z.number().int().min(1).max(1_000_000_000).nullish(),
      tokensPerDay: z.number().int().min(1).max(1_000_000_000).nullish(),
      executionsPerHour: z.number().int().min(1).max(1_000_000).nullish(),
      concurrentExecutions: z.number().int().min(1).max(1000).nullish(),
      storageQuotaBytes: z.number().int().min(1_024).max(1024 ** 4).nullish(),
      unlimited: z.boolean().optional(),
      reason: z.string().trim().max(500).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const body = parsed.data;
    if (!isQuotaService(body.service)) return res.status(400).json({ error: 'invalid_service', message: 'service must be one of ai, inference, workflow, base, ocs, faststore' });
    const quotaKeys = ['requestsPerMin', 'requestsPer5h', 'requestsPerDay', 'tokensPerDay', 'executionsPerHour', 'concurrentExecutions', 'storageQuotaBytes'] as const;
    if (body.unlimited === undefined && !quotaKeys.some((key) => body[key] != null) && body.storageQuotaBytes === undefined) return res.status(400).json({ error: 'empty_quota', message: 'at least one non-null quota field or unlimited flag is required; use DELETE to reset the service' });
    if (!['ai', 'inference'].includes(body.service) && body.tokensPerDay != null) return res.status(400).json({ error: 'invalid_field', message: 'tokensPerDay only applies to ai and inference' });
    if (body.service !== 'workflow' && (body.executionsPerHour != null || body.concurrentExecutions != null)) return res.status(400).json({ error: 'invalid_field', message: 'executionsPerHour/concurrentExecutions only apply to workflow' });
    if (body.service !== 'ocs' && body.storageQuotaBytes !== undefined) return res.status(400).json({ error: 'invalid_field', message: 'storageQuotaBytes only applies to ocs' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:quota:update'))) return;
    const fields = {
      ...Object.fromEntries(quotaKeys
        .filter((key) => body[key] !== undefined)
        .map((key) => [key, body[key]])),
      ...(body.unlimited === undefined ? {} : { unlimited: body.unlimited }),
    };
    const saved = await withTransaction(async () => {
      const row = await upsertOrgQuota(req.params.orgId, body.service as QuotaService, fields, ctx.user.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:quota:update', req.params.orgId, {
        service: body.service, ...fields, ...(body.reason ? { reason: body.reason } : {}),
      });
      return row;
    });
    noStore(res);
    res.json({ ok: true, quota: saved, effective: await getEffectiveQuota(req.params.orgId, body.service as QuotaService) });
  });

  app.delete('/v1/platform/orgs/:orgId/quotas/:service', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    if (!isQuotaService(req.params.service)) return res.status(400).json({ error: 'invalid_service', message: 'service must be one of ai, inference, workflow, base, ocs, faststore' });
    const org = await getOrgById(req.params.orgId);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'org_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:quota:update'))) return;
    const removed = await withTransaction(async () => {
      const ok = await deleteOrgQuota(req.params.orgId, req.params.service as QuotaService);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:quota:reset', req.params.orgId, { service: req.params.service });
      return ok;
    });
    if (!removed) return res.status(404).json({ error: 'quota_not_found', message: 'no override set for this service' });
    noStore(res);
    res.json({ ok: true, effective: await getEffectiveQuota(req.params.orgId, req.params.service as QuotaService) });
  });

  app.post('/v1/platform/orgs/:orgId/keys/:keyId/revoke', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId) || !isUuid(req.params.keyId)) return res.status(400).json({ error: 'invalid_id' });
    const key = await findApiKeyById(req.params.keyId);
    if (!key) return res.status(404).json({ error: 'key_not_found' });
    const account = await getAccountById(key.account_id);
    if (!account || account.org_id !== req.params.orgId) return res.status(404).json({ error: 'key_not_found' });
    if (key.revoked_at) return res.status(409).json({ error: 'key_already_revoked' });
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).trim().slice(0, 500) : '';
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:key:revoke'))) return;
    const ok = await withTransaction(async () => {
      const revoked = await revokeApiKey(req.params.keyId);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:key:revoke', req.params.orgId, { keyId: req.params.keyId, accountId: account.id, ...(reason ? { reason } : {}) });
      return revoked;
    });
    if (!ok) return res.status(409).json({ error: 'key_already_revoked' });
    res.json({ ok: true });
  });

  app.post('/v1/platform/orgs/:orgId/service-accounts/:id/revoke', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.orgId) || !isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id' });
    const sa = await getServiceAccount(req.params.id);
    if (!sa) return res.status(404).json({ error: 'service_account_not_found' });
    const account = await getAccountById(sa.account_id);
    if (!account || account.org_id !== req.params.orgId) return res.status(404).json({ error: 'service_account_not_found' });
    if (sa.revoked_at) return res.status(409).json({ error: 'service_account_already_revoked' });
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).trim().slice(0, 500) : '';
    if (!(await requirePlatformStepUp(req, res, ctx, 'org:service-account:revoke'))) return;
    const ok = await withTransaction(async () => {
      const revoked = await revokeServiceAccount(sa.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:org:service-account:revoke', req.params.orgId, { serviceAccountId: sa.id, accountId: account.id, ...(reason ? { reason } : {}) });
      return revoked;
    });
    if (!ok) return res.status(409).json({ error: 'service_account_already_revoked' });
    res.json({ ok: true });
  });

  app.get('/v1/platform/accounts', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'invalid_limit' });
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: 'invalid_offset' });
    const orgId = req.query.orgId === undefined ? undefined : String(req.query.orgId);
    if (orgId && !isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    const out = await listPlatformAccounts({ q: String(req.query.q || ''), ...(orgId ? { orgId } : {}), limit, offset });
    noStore(res);
    res.json({ ...out, limit, offset });
  });

  app.get('/v1/platform/users', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'invalid_limit' });
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: 'invalid_offset' });
    const orgId = req.query.orgId === undefined ? undefined : String(req.query.orgId);
    if (orgId !== undefined && !isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    const active = req.query.active === undefined ? undefined : String(req.query.active) === 'true';
    const isOrgAdmin = req.query.isOrgAdmin === undefined ? undefined : String(req.query.isOrgAdmin) === 'true';
    const out = await listPlatformUsers({ q: String(req.query.q || ''), orgId, active, isOrgAdmin, limit, offset });
    noStore(res);
    res.json({ ...out, limit, offset });
  });

  app.get('/v1/platform/users/:userId', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const user = await getUserById(req.params.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    const org = await getOrgById(user.org_id);
    if (!org || (org.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    const [roles, policies, mfa, sessions] = await Promise.all([
      rolesForUser(user.id),
      policiesForUser(user.id),
      getMfa(user.id),
      listRefreshSessions(user.id),
    ]);
    const lockedForSeconds = await lockRemaining(user.id);
    const orgAdminCount = (await listUsers(user.org_id)).filter((u) => u.is_org_admin && u.active !== false).length;
    noStore(res);
    res.json({
      user: { ...publicUser(user), passwordSet: !!user.password_hash },
      organization: org,
      orgAdminCount,
      roles,
      policies: policies.map((document, index) => ({ index, document })),
      mfa: { enabled: !!mfa?.enabled, recoveryCodesRemaining: mfa?.enabled ? mfa.recovery_hashes.length : 0 },
      lockedForSeconds,
      sessions: sessions.map((s) => ({ id: s.id, created_at: s.created_at, expires_at: s.expires_at, revoked_at: s.revoked_at })),
    });
  });

  app.post('/v1/platform/users/:userId/invite', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (target.active === false) return res.status(409).json({ error: 'account_deactivated' });
    if (target.password_hash) return res.status(409).json({ error: 'password_already_set' });
    // A platform operator must not mint and then redeem a tenant activation
    // code: at accept time the code is bearer-only, so that would let an
    // operator take over a tenant account. Only a platform owner (or an
    // explicitly opted-in development deployment) may see tenant codes.
    if (ctx.admin.role !== 'owner' && !exposesLifecycleTokens()) {
      await auditPlatformDenied(req, ctx.user.id, target.org_id, 'platform:user:invite', 'platform_owner_required');
      return res.status(403).json({
        error: 'platform_owner_required',
        message: 'tenant activation codes may only be issued by a platform owner',
      });
    }
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:invite'))) return;
    const inviteToken = await withTransaction(async () => {
      const token = await issueInvite(target);
      await auditPlatformAction(req, ctx.user.id, 'platform:user:invite', target.org_id, { targetUserId: target.id });
      return token;
    });
    noStore(res);
    res.json({ ok: true, ...(inviteToken ? { inviteToken } : {}) });
  });

  app.put('/v1/platform/users/:userId/org-admin', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const flag = (req.body || {}).isOrgAdmin;
    if (typeof flag !== 'boolean') return res.status(400).json({ error: 'invalid_body', message: 'isOrgAdmin (boolean) required' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:org-admin'))) return;
    const guarded = await setOrgAdminGuarded(target.id, flag);
    if (!guarded.ok) {
      if (guarded.reason === 'last_admin') {
        await auditPlatformDenied(req, ctx.user.id, target.org_id, 'user:org-admin', 'last_admin');
        return res.status(409).json({ error: 'last_admin', message: 'an organization needs at least one active administrator' });
      }
      return res.status(404).json({ error: 'user_not_found' });
    }
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).slice(0, 500) : '';
    const updated = await withTransaction(async () => {
      await auditPlatformAction(req, ctx.user.id, 'platform:user:org-admin', target.org_id, {
        targetUserId: target.id, oldValue: !!target.is_org_admin, newValue: flag, ...(reason ? { reason } : {}),
      });
      return guarded.user;
    });
    res.json(updated ? publicUser(updated) : { ok: true });
  });

  app.post('/v1/platform/users/:userId/reset-mfa', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:reset-mfa'))) return;
    const result = await withTransaction(async () => {
      const removed = await removeMfa(target.id);
      await clearLoginFailures(target.id);
      const revoked = await revokeAllRefresh(target.id);
      const revokedKeys = await revokeApiKeysForUser(target.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:user:reset-mfa', target.org_id, { targetUserId: target.id, removed, revoked, revokedKeys });
      return { removed, revoked, revokedKeys };
    });
    res.json({ ok: true, ...result });
  });

  app.post('/v1/platform/users/:userId/unlock', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:unlock'))) return;
    await withTransaction(async () => {
      await clearLoginFailures(target.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:user:unlock', target.org_id, { targetUserId: target.id });
    });
    res.json({ ok: true });
  });

  app.post('/v1/platform/users/:userId/revoke-sessions', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:revoke-sessions'))) return;
    const result = await withTransaction(async () => {
      const revoked = await revokeAllRefresh(target.id);
      const revokedKeys = await revokeApiKeysForUser(target.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:user:revoke-sessions', target.org_id, { targetUserId: target.id, revoked, revokedKeys });
      return { revoked, revokedKeys };
    });
    res.json({ ok: true, ...result });
  });

  app.post('/v1/platform/users/:userId/disable', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:disable'))) return;
    // Disabling the last active organization administrator is equivalent to
    // revoking the last admin: it would leave the tenant without an operator.
    if (target.active !== false && target.is_org_admin) {
      const guarded = await setUserActiveGuarded(target.id, false);
      if (!guarded.ok) {
        if (guarded.reason === 'last_admin') {
          await auditPlatformDenied(req, ctx.user.id, target.org_id, 'user:disable', 'last_admin');
          return res.status(409).json({ error: 'last_admin', message: 'an organization needs at least one active administrator' });
        }
        return res.status(404).json({ error: 'user_not_found' });
      }
    } else {
      const guarded = await setUserActiveGuarded(target.id, false);
      if (!guarded.ok) return res.status(404).json({ error: 'user_not_found' });
    }
    const result = await withTransaction(async () => {
      const revoked = await revokeAllRefresh(target.id);
      const revokedKeys = await revokeApiKeysForUser(target.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:user:disable', target.org_id, { targetUserId: target.id, revoked, revokedKeys });
      return { revoked, revokedKeys };
    });
    res.json({ ok: true, ...result });
  });

  app.post('/v1/platform/users/:userId/enable', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'operator');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetOrg = await getOrgById(target.org_id);
    if (!targetOrg || (targetOrg.kind || 'tenant') !== 'tenant') return res.status(404).json({ error: 'user_not_found' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'user:enable'))) return;
    await withTransaction(async () => {
      await setUserActive(target.id, true);
      await auditPlatformAction(req, ctx.user.id, 'platform:user:enable', target.org_id, { targetUserId: target.id });
    });
    res.json({ ok: true });
  });

  app.get('/v1/platform/usage/summary', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const parsed = parseUsageFilter(req);
    if (!parsed.filter) return res.status(400).json({ error: 'invalid_query', message: parsed.error });
    const orgId = req.query.orgId === undefined ? undefined : String(req.query.orgId);
    if (orgId !== undefined && !isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    noStore(res);
    res.json(await usageSummary({ ...parsed.filter, ...(orgId ? { orgId } : {}) }));
  });

  app.get('/v1/platform/usage/events', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const parsed = parseUsageFilter(req);
    if (!parsed.filter) return res.status(400).json({ error: 'invalid_query', message: parsed.error });
    const orgId = req.query.orgId === undefined ? undefined : String(req.query.orgId);
    if (orgId !== undefined && !isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    noStore(res);
    res.json(await listUsageEvents({ ...parsed.filter, ...(orgId ? { orgId } : {}) }));
  });

  app.get('/v1/platform/audit', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'auditor');
    if (!ctx) return;
    const limit = Number(req.query.limit || 50);
    const offset = Number(req.query.offset || 0);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return res.status(400).json({ error: 'invalid_limit' });
    if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) return res.status(400).json({ error: 'invalid_offset' });
    const actor = typeof req.query.actor === 'string' && req.query.actor ? req.query.actor : undefined;
    if (actor && !isUuid(actor)) return res.status(400).json({ error: 'invalid_actor' });
    const orgId = typeof req.query.orgId === 'string' && req.query.orgId ? req.query.orgId : undefined;
    if (orgId && !isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    const rawAllowed = req.query.allowed;
    const allowed = rawAllowed === undefined ? undefined : String(rawAllowed).toLowerCase() === 'true';
    if (rawAllowed !== undefined && !['true', 'false'].includes(String(rawAllowed).toLowerCase())) {
      return res.status(400).json({ error: 'invalid_allowed' });
    }
    const action = typeof req.query.action === 'string' && req.query.action ? req.query.action.slice(0, 200) : undefined;
    const resource = typeof req.query.resource === 'string' && req.query.resource ? req.query.resource.slice(0, 512) : undefined;
    const from = req.query.from ? new Date(String(req.query.from)) : undefined;
    const to = req.query.to ? new Date(String(req.query.to)) : undefined;
    if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime()))) {
      return res.status(400).json({ error: 'invalid_time' });
    }
    noStore(res);
    // Platform authorization/MFA/session checks above stay on primary; only
    // the audit SELECT is eligible for the optional replica.
    res.json(await queryAuditRead({ limit, offset, actor, allowed, orgId, action, resource, from, to }));
  });

  app.get('/v1/platform/admins', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'owner');
    if (!ctx) return;
    const query = pageQuery(req, ['email', 'display_name', 'role'], 'email');
    if (!query) return res.status(400).json({ error: 'invalid_page' });
    const role = typeof req.query.role === 'string' && req.query.role ? req.query.role.toLowerCase() : '';
    if (role && !['owner', 'operator', 'auditor'].includes(role)) return res.status(400).json({ error: 'invalid_role' });
    const rows = await listPlatformAdmins();
    const enriched = await Promise.all(rows.map(async (a) => {
      const u = await getUserById(a.user_id);
      return { ...a, email: u?.email || '', display_name: u?.display_name || '', active: u?.active !== false };
    }));
    const filtered = filterByQuery(enriched, query.q, (a) => `${a.email} ${a.display_name} ${a.role}`)
      .filter((a) => !role || a.role === role);
    const sorted = sortRows(filtered, query, {
      email: (a) => a.email,
      display_name: (a) => a.display_name,
      role: (a) => a.role,
    }, (a) => a.user_id);
    const page = sorted.slice(query.offset, query.offset + query.limit);
    noStore(res);
    res.json({ items: page, total: sorted.length, limit: query.limit, offset: query.offset, nextOffset: query.offset + page.length < sorted.length ? query.offset + page.length : null });
  });

  app.post('/v1/platform/admins', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'owner');
    if (!ctx) return;
    const role = String((req.body || {}).role || 'auditor');
    if (!['owner', 'operator', 'auditor'].includes(role)) return res.status(400).json({ error: 'invalid_role' });
    if (!(await requirePlatformStepUp(req, res, ctx, 'admin:grant'))) return;
    const email = typeof (req.body || {}).email === 'string' ? String((req.body || {}).email).trim().toLowerCase() : '';
    const userId = typeof (req.body || {}).userId === 'string' ? String((req.body || {}).userId) : '';
    if (email && !z.string().email().max(320).safeParse(email).success) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    const platformOrg = await getOrgBySlug(process.env.PLATFORM_ORG_SLUG || 'synapseone-platform');
    if (!platformOrg || (platformOrg.kind || 'tenant') !== 'platform') {
      return res.status(409).json({ error: 'platform_org_missing', message: 'initialize the platform organization first' });
    }
    let target: User | null = null;
    if (userId) {
      if (!isUuid(userId)) return res.status(400).json({ error: 'invalid_userId' });
      target = await getUserById(userId);
      const org = target ? await getOrgById(target.org_id) : null;
      if (!target || !org || (org.kind || 'tenant') !== 'platform') {
        return res.status(403).json({ error: 'platform_user_required', message: 'platform administrators must be members of the platform organization' });
      }
    } else if (email) {
      target = await findUserByOrgEmail(platformOrg.id, email);
      if (!target) target = await upsertUser(platformOrg.id, email, email);
    } else {
      return res.status(400).json({ error: 'email_or_userId_required' });
    }
    if (target.active === false) {
      return res.status(409).json({ error: 'platform_user_inactive', message: 'the target platform account is inactive' });
    }
    const previous = await getPlatformAdmin(target.id);
    if (previous && !previous.revoked_at && previous.role === 'owner' && role !== 'owner'
        && (await countActivePlatformOwners()) <= 1) {
      await auditPlatformDenied(req, ctx.user.id, target.org_id, 'admin:grant', 'last_owner_demotion');
      return res.status(409).json({ error: 'last_owner', message: 'at least one platform owner must remain' });
    }
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).slice(0, 500) : '';
    const result = await withTransaction(async () => {
      // Re-check and mutate under the platform-owner advisory lock. The outer
      // transaction keeps the role change and its audit record atomic.
      const guarded = await grantPlatformAdminGuarded({
        userId: target.id,
        role: role as PlatformAdmin['role'],
        grantedBy: ctx.user.id,
        reason,
      });
      if (!guarded.ok) return { guardError: guarded.reason } as const;
      const inviteToken = await issueInvite(target);
      await auditPlatformAction(req, ctx.user.id, 'platform:admin:grant', target.org_id, {
        targetUserId: target.id,
        oldRole: previous?.role || null,
        role,
        inviteIssued: !!inviteToken,
        ...(reason ? { reason } : {}),
      });
      return { admin: guarded.admin, inviteToken } as const;
    });
    if ('guardError' in result) {
      const guardError = String((result as any).guardError);
      await auditPlatformDenied(req, ctx.user.id, target.org_id, 'admin:grant', guardError);
      return res.status(409).json({
        error: guardError === 'last_owner' ? 'last_owner' : 'platform_admin_not_found',
        message: guardError === 'last_owner'
          ? 'at least one platform owner must remain'
          : 'platform administrator not found',
      });
    }
    noStore(res);
    res.status(201).json({
      ...result.admin,
      email: target.email,
      display_name: target.display_name || '',
      ...(result.inviteToken ? { inviteToken: result.inviteToken } : {}),
    });
  });

  app.delete('/v1/platform/admins/:userId', async (req, res) => {
    const ctx = await currentPlatformAdmin(req, res, 'owner');
    if (!ctx) return;
    if (!isUuid(req.params.userId)) return res.status(400).json({ error: 'invalid_id' });
    const target = await getUserById(req.params.userId);
    if (!target) return res.status(404).json({ error: 'user_not_found' });
    const targetAdmin = await getPlatformAdmin(target.id);
    if (!targetAdmin || targetAdmin.revoked_at) return res.status(404).json({ error: 'platform_admin_not_found' });
    if (targetAdmin.role === 'owner' && target.active !== false && (await countActivePlatformOwners()) <= 1) {
      await auditPlatformDenied(req, ctx.user.id, target.org_id, 'admin:revoke', 'last_owner');
      return res.status(409).json({ error: 'last_owner', message: 'at least one platform owner must remain' });
    }
    if (!(await requirePlatformStepUp(req, res, ctx, 'admin:revoke'))) return;
    if (targetAdmin.role === 'owner' && target.active !== false && (await countActivePlatformOwners()) <= 1) {
      await auditPlatformDenied(req, ctx.user.id, target.org_id, 'admin:revoke', 'last_owner');
      return res.status(409).json({ error: 'last_owner', message: 'at least one platform owner must remain' });
    }
    const reason = typeof (req.body || {}).reason === 'string' ? String((req.body || {}).reason).slice(0, 500) : '';
    const result = await withTransaction(async () => {
      // Re-check and revoke under the platform-owner advisory lock, so two
      // concurrent revocations cannot both see two owners.
      const guarded = await revokePlatformAdminGuarded(target.id);
      if (!guarded.ok) return { guardedError: guarded.reason } as const;
      const revoked = await revokeAllRefresh(target.id);
      const revokedKeys = await revokeApiKeysForUser(target.id);
      await auditPlatformAction(req, ctx.user.id, 'platform:admin:revoke', target.org_id, {
        targetUserId: target.id,
        revoked,
        revokedKeys,
        previousRole: targetAdmin.role,
        ...(reason ? { reason } : {}),
      });
      return { revoked, revokedKeys };
    });
    if ('guardedError' in result) {
      const guardedError = String((result as any).guardedError);
      await auditPlatformDenied(req, ctx.user.id, target.org_id, 'admin:revoke', guardedError);
      return res.status(guardedError === 'last_owner' ? 409 : 404).json({
        error: guardedError === 'last_owner' ? 'last_owner' : 'platform_admin_not_found',
        message: guardedError === 'last_owner'
          ? 'at least one platform owner must remain'
          : 'platform administrator not found',
      });
    }
    res.json({ ok: true, ...result });
  });

  // One-time bootstrap, called directly over the internal network. No gateway
  // route exists. Requires PLATFORM_BOOTSTRAP_SECRET and an empty platform
  // administrator set.
  // ---------- internal: platform (owner-scoped) runners ----------
  // Workflow-service is the only caller (internal secret + no public gateway
  // route). It has already authorized a platform owner before minting a key or
  // requesting a per-execution delegation.
  const RUNNER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
  // System compute credentials are cross-tenant. Never mint an immortal key:
  // default to 30 days and refuse anything beyond the rotation window.
  const PLATFORM_RUNNER_KEY_DEFAULT_TTL_DAYS = 30;
  const PLATFORM_RUNNER_KEY_MAX_TTL_DAYS = 90;
  const PLATFORM_RUNNER_KEY_MAX_TTL_MS = PLATFORM_RUNNER_KEY_MAX_TTL_DAYS * 86_400_000;

  app.post('/internal/platform-runners/keys', async (req, res) => {
    const parsed = z.object({
      runnerId: z.string().trim().min(1).max(128),
      name: z.string().trim().max(100).optional(),
      scopes: z.array(z.string().min(1).max(80)).max(100).optional(),
      createdBy: z.string().uuid().nullish(),
      expiresAt: z.string().datetime().nullish(),
    }).safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { runnerId, name, scopes: rawScopes, createdBy, expiresAt } = parsed.data;
    if (!RUNNER_ID_RE.test(runnerId)) return res.status(400).json({ error: 'invalid_runner', message: 'runnerId must be 1..128 printable chars' });
    const scopes = normalizePlatformRunnerScopes(rawScopes ?? PLATFORM_RUNNER_DEFAULT_SCOPES);
    if (!scopes) {
      return res.status(400).json({ error: 'invalid_scopes', message: 'platform runner keys may only hold workflow/queue/inference scopes' });
    }
    const now = Date.now();
    const expiry = expiresAt ? new Date(expiresAt) : new Date(now + PLATFORM_RUNNER_KEY_DEFAULT_TTL_DAYS * 86_400_000);
    if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= now) {
      return res.status(400).json({ error: 'invalid_expiry', message: 'expiresAt must be a future timestamp' });
    }
    if (expiry.getTime() - now > PLATFORM_RUNNER_KEY_MAX_TTL_MS + 1000) {
      return res.status(400).json({
        error: 'expiry_too_long',
        message: `platform runner keys must expire within ${PLATFORM_RUNNER_KEY_MAX_TTL_DAYS} days`,
      });
    }
    const key = await createPlatformRunnerKey({
      runnerId,
      name: String(name || `platform-runner-${runnerId}`).slice(0, 100),
      scopes,
      createdBy: createdBy || null,
      expiresAt: expiry,
    });
    await writeAuditStrict({
      actor_type: 'platform-admin',
      actor_id: createdBy || 'platform-runner-service',
      action: 'platform:runner-key:create',
      resource: `runner:${runnerId}`,
      decision: true,
      context: { keyId: key.id, prefix: key.prefix, scopes, expiresAt: expiry.toISOString() },
    }).catch(() => undefined);
    noStore(res);
    res.status(201).json({
      id: key.id,
      apiKey: key.value,
      prefix: key.prefix,
      runnerId,
      scopes,
      expiresAt: expiry.toISOString(),
    });
  });

  app.delete('/internal/platform-runners/keys/:id', async (req, res) => {
    if (!isUuid(req.params.id)) return res.status(400).json({ error: 'invalid_id', message: 'key id must be a UUID' });
    const revoked = await revokePlatformRunnerKey(req.params.id);
    await writeAuditStrict({
      actor_type: 'platform-admin',
      actor_id: 'platform-runner-service',
      action: 'platform:runner-key:revoke',
      resource: `runner-key:${req.params.id}`,
      decision: true,
      context: { revoked },
    }).catch(() => undefined);
    res.json({ ok: true, id: req.params.id, revoked });
  });

  app.delete('/internal/platform-runners/keys/runner/:runnerId', async (req, res) => {
    const runnerId = String(req.params.runnerId || '');
    if (!RUNNER_ID_RE.test(runnerId)) return res.status(400).json({ error: 'invalid_runner' });
    const revoked = await revokePlatformRunnerKeysForRunner(runnerId);
    await writeAuditStrict({
      actor_type: 'platform-admin',
      actor_id: 'platform-runner-service',
      action: 'platform:runner-key:revoke-all',
      resource: `runner:${runnerId}`,
      decision: true,
      context: { revoked },
    }).catch(() => undefined);
    res.json({ ok: true, runnerId, revoked });
  });

  app.get('/internal/platform-runners/keys', async (req, res) => {
    const runnerId = typeof req.query.runnerId === 'string' ? req.query.runnerId : undefined;
    if (runnerId && !RUNNER_ID_RE.test(runnerId)) return res.status(400).json({ error: 'invalid_runner' });
    res.json({ items: await listPlatformRunnerKeys(runnerId) });
  });

  /** Mint the short-lived user delegation used by a platform runner for one
   *  claimed execution. The runner's own key is system-scoped and has no
   *  tenant; this token carries the execution principal's tenant/scopes so
   *  data-plane nodes stay tenant-correct and auditable (`act` = runner). */
  app.post('/internal/platform-runners/delegate', async (req, res) => {
    const parsed = z.object({
      userId: z.string().uuid(),
      runnerId: z.string().trim().min(1).max(128),
      executionId: z.string().trim().min(1).max(128),
      instanceId: z.string().trim().min(1).max(128),
      accountId: z.string().uuid().nullish(),
      scopes: z.array(z.string().min(1).max(200)).max(100).nullish(),
      /** Bound to the runner's persisted lease; 1s is allowed so a 1s lease
       *  cannot mint a 60s data grant. */
      ttlSeconds: z.number().int().min(1).max(300).optional(),
    }).safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const { userId, runnerId, executionId, instanceId, accountId, scopes: requested, ttlSeconds } = parsed.data;
    if (!RUNNER_ID_RE.test(runnerId) || !RUNNER_ID_RE.test(executionId) || !RUNNER_ID_RE.test(instanceId)) {
      return res.status(400).json({ error: 'invalid_id' });
    }
    // Never let a system runner acquire platform-control authority, a wildcard
    // tenant grant, or a data-plane family/action its graph did not declare.
    // Workflow-service derives these scopes from the executions graph; an
    // omitted list is a bug, not an implicit master token.
    const EXEC_SCOPE_FAMILIES = new Set(['base', 'search', 'lds', 'faststore', 'storage', 'ocs', 'warehouse', 'stream', 'notifications', 'inference', 'queue']);
    const EXEC_SCOPE_RE = /^([a-z][a-z0-9-]*):(read|write|\*)$/;
    if (!Array.isArray(requested) || requested.length === 0) {
      return res.status(400).json({ error: 'scopes_required', message: 'execution delegations must declare their data-plane scopes' });
    }
    const scopes: string[] = [];
    for (const raw of requested) {
      const scope = String(raw || '').trim();
      if (!scope) return res.status(400).json({ error: 'invalid_scopes' });
      if (scope === '*' || scope.startsWith('*:') || /^platform:/i.test(scope)) {
        return res.status(403).json({ error: 'platform_scope_forbidden' });
      }
      const m = EXEC_SCOPE_RE.exec(scope);
      if (!m || !EXEC_SCOPE_FAMILIES.has(m[1])) {
        return res.status(403).json({ error: 'exec_scope_forbidden', message: `'${scope}' is not an execution data-plane scope` });
      }
      if (!scopes.includes(scope)) scopes.push(scope);
    }
    const user = await getUserById(userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    if (user.active === false) return res.status(403).json({ error: 'account_deactivated' });
    const org = await getOrgById(user.org_id);
    if (!org || org.status === 'suspended') {
      return res.status(403).json({ error: 'org_suspended', message: 'The target organization is suspended or missing' });
    }
    let account = accountId ? await getAccountById(accountId) : null;
    if (account && account.org_id !== user.org_id) {
      return res.status(403).json({ error: 'cross_tenant', message: 'account does not belong to the target user organization' });
    }
    if (!account) {
      const accounts = await listAccounts(user.org_id);
      account = accounts[0] || null;
    }
    const ttl = Math.min(Math.max(Number(ttlSeconds) || 300, 1), 300);
    const jti = randomUUID();
    const expiresAt = new Date(Date.now() + ttl * 1000);
    await storeExecutionDelegation({
      jti,
      executionId,
      runnerId,
      instanceId,
      userId: user.id,
      orgId: user.org_id,
      accountId: account?.id || null,
      scopes,
      expiresAt,
    });
    const session = signAccess({
      sub: user.id,
      email: user.email,
      org: user.org_id,
      ...(account ? { account: account.id } : {}),
      scopes,
      kind: 'exec-delegated',
      ver: Number(user.auth_version) || 0,
      delegated: true,
      jti,
      exec: executionId,
      runner: runnerId,
      instance: instanceId,
      act: { sub: `platform-runner:${runnerId}`, kind: 'platform-runner', exec: executionId, instance: instanceId },
    }, { expiresIn: ttl, minExpiresIn: 1 });
    await writeAuditStrict({
      actor_type: 'platform-runner',
      actor_id: `platform-runner:${runnerId}`,
      action: 'iam:token:platform-runner-delegate',
      resource: `execution:${executionId}`,
      decision: true,
      org_id: user.org_id,
      context: {
        userId: user.id,
        account: account?.id || null,
        executionId,
        runnerId,
        instanceId,
        jti,
        scopes,
        ttlSeconds: session.expiresIn,
      },
    }).catch(() => undefined);
    noStore(res);
    res.json({
      accessToken: session.token,
      expiresIn: session.expiresIn,
      tokenType: 'Bearer',
      delegated: true,
      kind: 'exec-delegated',
      jti,
      userId: user.id,
      orgId: user.org_id,
      accountId: account?.id || null,
      runnerId,
      instanceId,
      executionId,
      scopes,
    });
  });

  app.post('/internal/platform-runners/delegations/revoke', async (req, res) => {
    const parsed = z.object({
      executionId: z.string().trim().min(1).max(128).optional(),
      runnerId: z.string().trim().min(1).max(128).optional(),
    }).safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    if (!parsed.data.executionId && !parsed.data.runnerId) {
      return res.status(400).json({ error: 'invalid_body', message: 'executionId or runnerId is required' });
    }
    const revoked = await revokeExecutionDelegations(parsed.data);
    await writeAuditStrict({
      actor_type: 'platform-runner',
      actor_id: parsed.data.runnerId ? `platform-runner:${parsed.data.runnerId}` : 'platform-runner-service',
      action: 'iam:token:platform-runner-delegate-revoke',
      resource: parsed.data.executionId ? `execution:${parsed.data.executionId}` : `runner:${parsed.data.runnerId}`,
      decision: true,
      context: { ...parsed.data, revoked },
    }).catch(() => undefined);
    res.json({ ok: true, revoked, ...parsed.data });
  });

  // Internal tenant-status lookup for asynchronous triggers (webhook/cron/
  // queue workers) that have no user credential to verify. The internal gate
  // only admits the shared service secret.
  app.get('/internal/orgs/:orgId/status', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const org = await getOrgById(req.params.orgId);
    if (!org) return res.status(404).json({ error: 'org_not_found' });
    res.json({ id: org.id, slug: org.slug, kind: org.kind || 'tenant', status: org.status || 'active' });
  });

  app.get('/internal/accounts/:accountId/status', async (req, res) => {
    if (!isUuid(req.params.accountId)) return res.status(400).json({ error: 'invalid_id' });
    const account = await getAccountById(req.params.accountId);
    if (!account) return res.status(404).json({ error: 'account_not_found' });
    res.json({ id: account.id, org_id: account.org_id, slug: account.slug, status: account.status || 'active' });
  });

  // ---------- Internal gateway quota contract ----------
  // No /internal/* route exists at the public gateway. The global IAM middleware
  // requires the shared internal secret whenever it is configured.
  app.post('/internal/quota/check', async (req, res) => {
    const input = validateQuotaCheck(req.body);
    if (!input) return res.status(400).json({ error: 'invalid_body', message: 'subject, service and positive integer limits {minute,fiveHour,day} are required' });
    noStore(res);
    try {
      res.json(await getQuotaMeter().check(input));
    } catch {
      res.status(503).json({ error: 'quota_unavailable', message: 'quota store unavailable' });
    }
  });

  app.post('/internal/workflow/execution/check', async (req, res) => {
    const input = validateExecutionAdmission(req.body);
    if (!input) return res.status(400).json({ error: 'invalid_body', message: 'subject and positive integer limits {hour,concurrent} are required' });
    noStore(res);
    try {
      res.json(await getQuotaMeter().admitExecution(input));
    } catch {
      res.status(503).json({ error: 'quota_unavailable', message: 'quota store unavailable' });
    }
  });

  app.post('/internal/workflow/execution/release', async (req, res) => {
    const subject = typeof req.body?.subject === 'string' ? req.body.subject : '';
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(subject) || !/^[A-Za-z0-9-]{1,64}$/.test(token)) {
      return res.status(400).json({ error: 'invalid_body' });
    }
    noStore(res);
    try {
      res.json({ released: await getQuotaMeter().releaseExecution(subject, token) });
    } catch {
      res.status(503).json({ error: 'quota_unavailable', message: 'quota store unavailable' });
    }
  });

  // Distributed per-key mutexes serialize OCS read/modify/write mutations. The
  // global /internal gate authenticates the caller with the shared secret.
  app.post('/internal/storage/lock/acquire', async (req, res) => {
    const input = validateStorageLockAcquire(req.body);
    if (!input) {
      return res.status(400).json({
        error: 'invalid_body',
        message: 'orgId must be a UUID, keyHash 64 lowercase hex characters, token 16..128 URL-safe characters, and ttlSeconds an integer from 5 to 120',
      });
    }
    noStore(res);
    try {
      res.json(await getQuotaMeter().acquireStorageLock(input));
    } catch {
      res.status(503).json({ error: 'quota_unavailable', message: 'lock store unavailable' });
    }
  });

  app.post('/internal/storage/lock/release', async (req, res) => {
    const input = validateStorageLockRelease(req.body);
    if (!input) {
      return res.status(400).json({
        error: 'invalid_body',
        message: 'orgId must be a UUID, keyHash 64 lowercase hex characters, and token 16..128 URL-safe characters',
      });
    }
    noStore(res);
    try {
      res.json({ released: await getQuotaMeter().releaseStorageLock(input) });
    } catch {
      res.status(503).json({ error: 'quota_unavailable', message: 'lock store unavailable' });
    }
  });

  // OCS reserves bytes against one durable, organization-wide counter. The
  // aggregate observed usage seeds a missing counter only; subsequent account
  // namespaces share that counter rather than resetting it.
  app.post('/internal/storage/quota/reserve', async (req, res) => {
    const input = validateStorageQuotaReservation(req.body);
    if (!input) {
      return res.status(400).json({
        error: 'invalid_body',
        message: 'orgId must be a UUID, delta an integer within +/- 1 TiB, and observedUsed a nonnegative safe integer',
      });
    }
    noStore(res);
    try {
      const effective = await getEffectiveQuota(input.orgId, 'ocs');
      if (effective.unlimited) {
        const reserved = await getQuotaMeter().reserveStorage(input, Number.MAX_SAFE_INTEGER);
        return res.json({ ...reserved, unlimited: true, quotaBytes: effective.storageQuotaBytes });
      }
      if (effective.storageQuotaBytes === null) throw new Error('storage_quota_unconfigured');
      res.json(await getQuotaMeter().reserveStorage(input, effective.storageQuotaBytes));
    } catch {
      res.status(503).json({ error: 'quota_unavailable', message: 'quota store unavailable' });
    }
  });

  app.get('/internal/quotas', async (req, res) => {
    const orgId = String(req.query.orgId || '');
    const service = String(req.query.service || '');
    if (!isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    if (!isQuotaService(service)) return res.status(400).json({ error: 'invalid_service', message: 'service must be one of ai, inference, workflow, base, ocs, faststore' });
    const effective = await getEffectiveQuota(orgId, service);
    // Internal-only OCS contract: aggregate existing org and account usage on
    // the first reservation. Retired accounts still hold bytes and must count;
    // authorization prevents new writes with retired credentials.
    const storageAccountIds = service === 'ocs'
      ? (await listAccounts(orgId))
        .map((account) => account.id)
        .sort()
      : undefined;
    noStore(res);
    res.json({
      ...effective,
      ...(storageAccountIds ? { storageAccountIds } : {}),
      defaults: quotaDefaults()[service],
    });
  });

  app.get('/internal/quotas/org/:orgId', async (req, res) => {
    if (!isUuid(req.params.orgId)) return res.status(400).json({ error: 'invalid_id' });
    const [quotas, overrides] = await Promise.all([effectiveQuotas(req.params.orgId), listOrgQuotas(req.params.orgId)]);
    noStore(res);
    res.json({ orgId: req.params.orgId, quotas, overrides, defaults: quotaDefaults() });
  });

  // Legacy token/execution meter retained for existing quota dimensions. Request
  // rate windows use /internal/quota/check instead of this eventually-consistent
  // telemetry. Token propagation remains best-effort (documented limitation).
  app.get('/internal/usage/meter', async (req, res) => {
    const orgId = String(req.query.orgId || '');
    if (!isUuid(orgId)) return res.status(400).json({ error: 'invalid_orgId' });
    noStore(res);
    res.json(await usageMeter(orgId));
  });

  app.post('/internal/platform/bootstrap', async (req, res) => {
    const secret = process.env.PLATFORM_BOOTSTRAP_SECRET || '';
    if (!secret) return res.status(503).json({ error: 'bootstrap_disabled' });
    if (!secretsEqual(firstHeader(req.headers['x-platform-bootstrap-secret'] as any), secret)) {
      return res.status(401).json({ error: 'invalid_bootstrap_secret' });
    }
    const active = (await listPlatformAdmins()).filter((a) => !a.revoked_at);
    if (active.length) return res.status(409).json({ error: 'bootstrap_completed' });
    const parsed = z.object({
      email: z.string().trim().toLowerCase().email().max(320),
      displayName: z.string().trim().max(200).nullish(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const slug = process.env.PLATFORM_ORG_SLUG || 'synapseone-platform';
    let org = await getOrgBySlug(slug);
    if (org && (org.kind || 'tenant') !== 'platform') {
      return res.status(409).json({ error: 'platform_org_conflict', message: 'the reserved slug already belongs to a tenant organization' });
    }
    if (!org) org = await createOrganization(slug, 'SynapseOne Platform', 'platform');
    const user = await upsertUser(org.id, parsed.data.email, parsed.data.displayName ? sanitizeName(parsed.data.displayName) : undefined);
    if (user.active === false) await setUserActive(user.id, true);
    const admin = await grantPlatformAdmin({ userId: user.id, role: 'owner', grantedBy: user.id, reason: 'initial bootstrap' });
    const invited = (await getUserById(user.id)) || user;
    const inviteToken = await issueInvite(invited);
    await writeAuditStrict({
      actor_type: 'platform-bootstrap', actor_id: 'bootstrap', action: 'platform:bootstrap', resource: 'platform',
      decision: true, org_id: org.id, context: { platformAdmin: true, targetUserId: user.id, email: user.email },
    });
    noStore(res);
    res.status(201).json({ organization: org, user: publicUser(invited), admin, inviteToken });
  });

  // Break-glass recovery for a platform administrator who lost their second
  // factor. Called directly over the internal network with a separate secret.
  app.post('/internal/platform/recovery', async (req, res) => {
    const secret = process.env.PLATFORM_RECOVERY_SECRET || '';
    if (!secret) return res.status(503).json({ error: 'recovery_disabled' });
    if (!secretsEqual(firstHeader(req.headers['x-platform-recovery-secret'] as any), secret)) {
      return res.status(401).json({ error: 'invalid_recovery_secret' });
    }
    const parsed = z.object({
      userId: z.string().uuid(),
      action: z.enum(['reset-mfa', 'revoke-sessions']),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid_body', message: parsed.error.message });
    const admin = await getPlatformAdmin(parsed.data.userId);
    if (!admin || admin.revoked_at) return res.status(404).json({ error: 'platform_admin_not_found' });
    const user = await getUserById(parsed.data.userId);
    if (!user) return res.status(404).json({ error: 'user_not_found' });
    let result: any = { ok: true };
    if (parsed.data.action === 'reset-mfa') {
      result.removed = await removeMfa(user.id);
      await clearLoginFailures(user.id);
      // A break-glass reset must not leave an attacker's existing session
      // alive. Bump auth_version and revoke every refresh token as well.
      result.revoked = await revokeAllRefresh(user.id);
    } else {
      result.revoked = await revokeAllRefresh(user.id);
    }
    await writeAuditStrict({
      actor_type: 'platform-recovery', actor_id: 'recovery', action: `platform:recovery:${parsed.data.action}`,
      resource: `user:${user.id}`, decision: true, org_id: user.org_id,
      context: { platformAdmin: true, targetUserId: user.id, action: parsed.data.action },
    });
    noStore(res);
    res.json(result);
  });

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // Malformed JSON body (express.json SyntaxError): 400, not 500 — and never
    // leak the parse offset into logs clients can probe.
    if (err?.status === 400 || err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && /JSON/i.test(err.message))) {
      return res.status(400).json({ error: 'invalid_json', message: 'Request body is not valid JSON' });
    }
    if (err?.status === 413 || err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large', message: 'Request body exceeds the size limit' });
    }
    if (err?.code === 'audit_write_failed') {
      return res.status(503).json({ error: 'audit_write_failed', message: 'The administrative audit record could not be persisted; the request was not acknowledged.' });
    }
    if (isUniqueViolation(err) || err?.status === 409) {
      return res.status(409).json({ error: 'conflict', message: 'duplicate slug' });
    }
    // Malformed UUID in Postgres (invalid_text_representation): 400, not 500.
    if (err?.code === '22P02' || err?.cause?.code === '22P02' || /invalid_text_representation|invalid input syntax for.*uuid/i.test(err?.message || '')) {
      return res.status(400).json({ error: 'invalid_id', message: 'malformed UUID' });
    }
    // Race check-then-insert (id bị xóa giữa chừng) → FK violation → 404, không 500.
    if (err?.code === '23503' || /foreign key|violates foreign/i.test(err?.message || '')) {
      return res.status(404).json({ error: 'invalid_reference', message: 'referenced id does not exist' });
    }
    console.error('[iam] unhandled:', err?.message || err);
    res.status(500).json({ error: 'internal' });
  });
  return app;
}

if (require.main === module) {
  ensureTables()
    .then(() => {
      const app = createApp();
      const server = app.listen(PORT, () => console.log(`[iam] listening on :${PORT} db=${useDb() ? 'postgres' : 'memory'}`));
      const shutdown = () => {
        console.log('[iam] shutting down...');
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 8000).unref();
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((e: any) => {
      // Never listen against a missing/half-applied schema or invalid prod config.
      console.error('[iam][fatal] startup failed:', e?.message || e);
      process.exit(1);
    });
}
