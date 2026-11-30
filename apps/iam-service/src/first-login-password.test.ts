// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Mandatory first-login password change for invited and SCIM-provisioned users.
 * Exercises the real Express routes against the in-memory IAM backend.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from './index';
import {
  createAccount,
  createOrganization,
  createServiceAccount,
  getUserById,
  grantPlatformAdmin,
  setUserPassword,
  upsertUser,
} from './db';
import { hashPassword } from './passwords';
import { createScimToken } from './scim';
import {
  consumeRefresh,
  createApiKeyRecord,
  signAccess,
  signDelegated,
  signPlatformAccess,
  verifyAccess,
  verifyApiKey,
} from './tokens';

const INTERNAL = 'first-login-password-test-secret';
const PLATFORM_SLUG = `first-login-platform-${Date.now()}`;
const INITIAL_PASSWORD = 'InitialPassword!2345';
const CHANGED_PASSWORD = 'ChangedPassword!3456';
const RESET_PASSWORD = 'ResetPassword!4567';
const savedEnv: Record<string, string | undefined> = {};
const envKeys = [
  'NODE_ENV', 'DATABASE_URL', 'SYNAPSEONE_INTERNAL_SECRET',
  'IAM_ALLOW_DEV_LOGIN', 'IAM_ALLOW_OIDC_DEMO_CALLBACK', 'IAM_EXPOSE_LIFECYCLE_TOKENS',
  'IAM_SENSITIVE_MUTATION_MODE', 'SYNAPSEONE_MFA_ENABLED',
  'PLATFORM_ADMIN_ENABLED', 'PLATFORM_ADMIN_REQUIRE_MFA', 'PLATFORM_ADMIN_REQUIRE_STEP_UP',
  'PLATFORM_ORG_SLUG',
];

let server: Server;
let directServer: Server;
let base = '';
let directBase = '';

async function listen(app: ReturnType<typeof createApp>): Promise<{ server: Server; base: string }> {
  const instance = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => instance.once('listening', () => resolve()));
  const address = instance.address();
  return { server: instance, base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}` };
}

async function call(
  method: string,
  path: string,
  body?: any,
  token?: string,
  extra: Record<string, string> = {},
  target = base,
): Promise<{ status: number; data: any }> {
  const response = await fetch(target + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-synapseone-internal': INTERNAL,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}

function suffix(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function registerOwner(label: string) {
  const id = suffix(label);
  const email = `owner-${id}@example.test`;
  const orgSlug = `owner-${id}`;
  const response = await call('POST', '/v1/auth/register', {
    email, password: CHANGED_PASSWORD, orgSlug, displayName: 'Owner',
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  assert.equal(response.data.mustChangePassword, false);
  return { ...response.data, email, orgSlug };
}

async function inviteMember(owner: Awaited<ReturnType<typeof registerOwner>>, label: string) {
  const id = suffix(label);
  const email = `member-${id}@example.test`;
  const invited = await call('POST', `/v1/orgs/${owner.user.org_id}/users`, { email }, owner.accessToken);
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  assert.equal(invited.data.must_change_password, true);
  const beforeAcceptance = await getUserById(invited.data.id);
  assert.equal(beforeAcceptance?.must_change_password, true);
  assert.equal(beforeAcceptance?.password_hash, undefined);

  const accepted = await call('POST', '/v1/auth/invite/accept', {
    token: invited.data.inviteToken,
    password: INITIAL_PASSWORD,
  });
  assert.equal(accepted.status, 201, JSON.stringify(accepted.data));
  assert.equal(accepted.data.mustChangePassword, true);
  assert.equal(verifyAccess(accepted.data.accessToken).pcr, true);
  return { ...accepted.data, email, invite: invited.data };
}

before(async () => {
  for (const key of envKeys) savedEnv[key] = process.env[key];
  delete process.env.NODE_ENV;
  delete process.env.DATABASE_URL;
  process.env.SYNAPSEONE_INTERNAL_SECRET = INTERNAL;
  process.env.IAM_ALLOW_DEV_LOGIN = 'false';
  process.env.IAM_ALLOW_OIDC_DEMO_CALLBACK = 'true';
  process.env.IAM_EXPOSE_LIFECYCLE_TOKENS = 'true';
  process.env.IAM_SENSITIVE_MUTATION_MODE = 'audit';
  process.env.SYNAPSEONE_MFA_ENABLED = 'false';
  process.env.PLATFORM_ADMIN_ENABLED = 'true';
  process.env.PLATFORM_ADMIN_REQUIRE_MFA = 'false';
  process.env.PLATFORM_ADMIN_REQUIRE_STEP_UP = 'false';
  process.env.PLATFORM_ORG_SLUG = PLATFORM_SLUG;

  const gated = await listen(createApp());
  server = gated.server;
  base = gated.base;

  // A second app captures the no-internal-secret development gate. Both apps
  // share the same in-memory store, so the same JWT exercises both branches.
  delete process.env.SYNAPSEONE_INTERNAL_SECRET;
  const direct = await listen(createApp());
  directServer = direct.server;
  directBase = direct.base;
  process.env.SYNAPSEONE_INTERNAL_SECRET = INTERNAL;
});

after(async () => {
  await Promise.all([
    new Promise<void>((resolve) => server.close(() => resolve())),
    new Promise<void>((resolve) => directServer.close(() => resolve())),
  ]);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('mandatory first-login password change', () => {
  it('keeps self-registration and legacy sessions unaffected by default', async () => {
    const owner = await registerOwner('defaults');
    assert.equal(verifyAccess(owner.accessToken).pcr, false);
    const stored = await getUserById(owner.user.id);
    assert.equal(stored?.must_change_password, false);
    assert.ok(stored?.password_updated_at);

    const legacy = signAccess({
      sub: owner.user.id, email: owner.email, org: owner.user.org_id,
      ver: Number(stored?.auth_version) || 0,
    }).token;
    assert.equal(verifyAccess(legacy).pcr, undefined);
    assert.equal((await call('GET', '/v1/orgs', undefined, legacy)).status, 200);

    const refreshed = await call('POST', '/v1/auth/refresh', { refreshToken: owner.refreshToken });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
    assert.equal(refreshed.data.mustChangePassword, false);
    assert.equal(verifyAccess(refreshed.data.accessToken).pcr, false);
  });

  it('requires a change after invite acceptance and preserves it through refresh', async () => {
    const owner = await registerOwner('invite');
    const member = await inviteMember(owner, 'invite');
    const stored = await getUserById(member.user.id);
    assert.equal(stored?.must_change_password, true);
    assert.ok(stored?.password_updated_at);
    assert.equal((await consumeRefresh(member.refreshToken))?.password_change_required, true);

    for (const target of [base, directBase]) {
      const protectedRoute = await call('GET', '/v1/orgs', undefined, member.accessToken, {}, target);
      assert.equal(protectedRoute.status, 403, JSON.stringify(protectedRoute.data));
      assert.equal(protectedRoute.data.error, 'password_change_required');
    }
    const verify = await call('GET', '/v1/auth/verify', undefined, member.accessToken);
    assert.equal(verify.status, 403, JSON.stringify(verify.data));
    assert.equal(verify.data.valid, false);
    assert.equal(verify.data.error, 'password_change_required');

    // Auth endpoints stay reachable so the user can inspect and change credentials.
    const me = await call('GET', '/v1/auth/me', undefined, member.accessToken);
    assert.equal(me.status, 200, JSON.stringify(me.data));
    assert.equal(me.data.user.must_change_password, true);

    const login = await call('POST', '/v1/auth/login', {
      email: member.email, password: INITIAL_PASSWORD, orgSlug: owner.orgSlug,
    });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.equal(login.data.mustChangePassword, true);
    assert.equal(verifyAccess(login.data.accessToken).pcr, true);

    const refreshed = await call('POST', '/v1/auth/refresh', { refreshToken: member.refreshToken });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.data));
    assert.equal(refreshed.data.mustChangePassword, true);
    assert.equal(verifyAccess(refreshed.data.accessToken).pcr, true);
    assert.equal((await consumeRefresh(refreshed.data.refreshToken))?.password_change_required, true);

    const rotatedAgain = await call('POST', '/v1/auth/refresh', { refreshToken: refreshed.data.refreshToken });
    assert.equal(rotatedAgain.status, 200, JSON.stringify(rotatedAgain.data));
    assert.equal(rotatedAgain.data.mustChangePassword, true);
    assert.equal(verifyAccess(rotatedAgain.data.accessToken).pcr, true);
    assert.equal((await call('GET', '/v1/orgs', undefined, rotatedAgain.data.accessToken)).status, 403);
  });

  it('clears the requirement on password change and revokes old sessions and keys', async () => {
    const owner = await registerOwner('change');
    const member = await inviteMember(owner, 'change');
    const before = await getUserById(member.user.id);
    const account = await createAccount(owner.user.org_id, 'credentials', 'Credentials');
    const key = await createApiKeyRecord(account.id, member.user.id, 'old-key', ['*'], null);
    assert.equal((await verifyApiKey(key.value))?.user_id, member.user.id);
    const keyVerify = await call('GET', '/v1/auth/verify', undefined, undefined, { 'x-api-key': key.value });
    assert.equal(keyVerify.status, 200, JSON.stringify(keyVerify.data));

    const secondLogin = await call('POST', '/v1/auth/login', {
      email: member.email, password: INITIAL_PASSWORD, orgSlug: owner.orgSlug,
    });
    assert.equal(secondLogin.status, 200, JSON.stringify(secondLogin.data));
    const unchanged = await call('POST', '/v1/auth/password/change', {
      currentPassword: INITIAL_PASSWORD, newPassword: INITIAL_PASSWORD,
    }, member.accessToken);
    assert.equal(unchanged.status, 400, JSON.stringify(unchanged.data));
    assert.equal(unchanged.data.error, 'password_unchanged');
    assert.equal((await getUserById(member.user.id))?.must_change_password, true);
    const changed = await call('POST', '/v1/auth/password/change', {
      currentPassword: INITIAL_PASSWORD, newPassword: CHANGED_PASSWORD,
    }, member.accessToken);
    assert.equal(changed.status, 200, JSON.stringify(changed.data));
    assert.ok(changed.data.revokedSessions >= 2);
    assert.equal(changed.data.revokedApiKeys, 1);

    const after = await getUserById(member.user.id);
    assert.equal(after?.must_change_password, false);
    assert.ok(Date.parse(after!.password_updated_at!) >= Date.parse(before!.password_updated_at!));
    assert.equal(await verifyApiKey(key.value), null);
    const revokedAccess = await call('GET', '/v1/orgs', undefined, member.accessToken);
    assert.equal(revokedAccess.status, 401);
    assert.equal(revokedAccess.data.error, 'token_revoked');
    assert.equal((await call('POST', '/v1/auth/refresh', { refreshToken: member.refreshToken })).status, 401);

    const login = await call('POST', '/v1/auth/login', {
      email: member.email, password: CHANGED_PASSWORD, orgSlug: owner.orgSlug,
    });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.equal(login.data.mustChangePassword, false);
    assert.equal(verifyAccess(login.data.accessToken).pcr, false);
    assert.equal((await call('GET', '/v1/orgs', undefined, login.data.accessToken)).status, 200);
    assert.equal((await call('GET', '/v1/auth/verify', undefined, login.data.accessToken)).status, 200);
  });

  it('clears the requirement on password reset and rejects the initial password', async () => {
    const owner = await registerOwner('reset');
    const member = await inviteMember(owner, 'reset');
    const forgot = await call('POST', '/v1/auth/password/forgot', {
      email: member.email, orgSlug: owner.orgSlug,
    });
    assert.equal(forgot.status, 202, JSON.stringify(forgot.data));
    assert.ok(forgot.data.resetToken);
    const unchanged = await call('POST', '/v1/auth/password/reset', {
      token: forgot.data.resetToken, newPassword: INITIAL_PASSWORD,
    });
    assert.equal(unchanged.status, 400, JSON.stringify(unchanged.data));
    assert.equal(unchanged.data.error, 'password_unchanged');
    assert.equal((await getUserById(member.user.id))?.must_change_password, true);
    const forgotAgain = await call('POST', '/v1/auth/password/forgot', {
      email: member.email, orgSlug: owner.orgSlug,
    });
    assert.equal(forgotAgain.status, 202, JSON.stringify(forgotAgain.data));
    const reset = await call('POST', '/v1/auth/password/reset', {
      token: forgotAgain.data.resetToken, newPassword: RESET_PASSWORD,
    });
    assert.equal(reset.status, 200, JSON.stringify(reset.data));
    assert.equal((await getUserById(member.user.id))?.must_change_password, false);
    assert.equal((await call('GET', '/v1/orgs', undefined, member.accessToken)).status, 401);

    const oldPassword = await call('POST', '/v1/auth/login', {
      email: member.email, password: INITIAL_PASSWORD, orgSlug: owner.orgSlug,
    });
    assert.equal(oldPassword.status, 401);
    const login = await call('POST', '/v1/auth/login', {
      email: member.email, password: RESET_PASSWORD, orgSlug: owner.orgSlug,
    });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.equal(login.data.mustChangePassword, false);
    assert.equal((await call('GET', '/v1/orgs', undefined, login.data.accessToken)).status, 200);
  });

  it('marks SCIM-created users and does not clear the flag on profile updates', async () => {
    const owner = await registerOwner('scim');
    const scim = await createScimToken({ orgId: owner.user.org_id, description: 'first-login test' });
    const email = `scim-${suffix('user')}@example.test`;
    const created = await call('POST', '/scim/v2/Users', {
      userName: email, displayName: 'SCIM User', active: true,
    }, scim.token);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal((await getUserById(created.data.id))?.must_change_password, true);

    const patched = await call('PATCH', `/scim/v2/Users/${created.data.id}`, {
      Operations: [{ op: 'replace', path: 'displayName', value: 'SCIM User Updated' }],
    }, scim.token);
    assert.equal(patched.status, 200, JSON.stringify(patched.data));
    assert.equal((await getUserById(created.data.id))?.must_change_password, true);

    const invited = await call('POST', `/v1/orgs/${owner.user.org_id}/users`, { email }, owner.accessToken);
    assert.equal(invited.status, 201, JSON.stringify(invited.data));
    const accepted = await call('POST', '/v1/auth/invite/accept', {
      token: invited.data.inviteToken, password: INITIAL_PASSWORD,
    });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.data));
    assert.equal(accepted.data.mustChangePassword, true);
    assert.equal((await call('GET', '/v1/orgs', undefined, accepted.data.accessToken)).status, 403);
  });

  it('keeps OIDC and passwordless dev sessions exempt, including refresh', async () => {
    const owner = await registerOwner('exempt');
    const member = await inviteMember(owner, 'exempt');
    const oidc = await call('POST', '/v1/auth/oidc/callback', {
      email: member.email, orgSlug: owner.orgSlug,
    });
    assert.equal(oidc.status, 200, JSON.stringify(oidc.data));
    assert.equal(oidc.data.mustChangePassword, false);
    assert.equal(verifyAccess(oidc.data.accessToken).pcr, false);
    assert.equal((await call('GET', '/v1/orgs', undefined, oidc.data.accessToken)).status, 200);
    const oidcRefresh = await call('POST', '/v1/auth/refresh', { refreshToken: oidc.data.refreshToken });
    assert.equal(oidcRefresh.status, 200, JSON.stringify(oidcRefresh.data));
    assert.equal(oidcRefresh.data.mustChangePassword, false);
    assert.equal(verifyAccess(oidcRefresh.data.accessToken).pcr, false);

    process.env.IAM_ALLOW_DEV_LOGIN = 'true';
    try {
      const dev = await call('POST', '/v1/auth/login', { email: member.email, orgSlug: owner.orgSlug });
      assert.equal(dev.status, 200, JSON.stringify(dev.data));
      assert.equal(dev.data.mustChangePassword, false);
      assert.equal(verifyAccess(dev.data.accessToken).pcr, false);
      assert.equal((await call('GET', '/v1/orgs', undefined, dev.data.accessToken)).status, 200);
    } finally {
      process.env.IAM_ALLOW_DEV_LOGIN = 'false';
    }
  });

  it('keeps API keys, service accounts and delegated tokens unaffected', async () => {
    const owner = await registerOwner('machine');
    const member = await inviteMember(owner, 'machine');
    const account = await createAccount(owner.user.org_id, 'machine', 'Machine');
    const key = await createApiKeyRecord(account.id, null, 'account-key', ['*'], null);
    const keyVerify = await call('GET', '/v1/auth/verify', undefined, undefined, { 'x-api-key': key.value });
    assert.equal(keyVerify.status, 200, JSON.stringify(keyVerify.data));
    assert.equal((await call('GET', '/v1/orgs', undefined, undefined, { 'x-api-key': key.value })).status, 200);

    const serviceAccount = await createServiceAccount(account.id, 'automation', 'Automation');
    const machine = signAccess({
      sub: serviceAccount.id, kind: 'service-account', account: account.id, scopes: ['*'], pcr: true,
    }).token;
    const machineVerify = await call('GET', '/v1/auth/verify', undefined, machine);
    assert.equal(machineVerify.status, 200, JSON.stringify(machineVerify.data));
    assert.equal((await call('GET', '/v1/orgs', undefined, machine)).status, 200);

    const target = await getUserById(member.user.id);
    const delegated = signDelegated({
      userId: member.user.id, org: owner.user.org_id, account: account.id,
      scopes: ['base:read'], actor: serviceAccount.id, ver: Number(target?.auth_version) || 0,
    }).token;
    const delegatedVerify = await call('GET', '/v1/auth/verify', undefined, delegated);
    assert.equal(delegatedVerify.status, 200, JSON.stringify(delegatedVerify.data));
    assert.equal((await call('GET', '/v1/orgs', undefined, delegated)).status, 200);
  });

  it('blocks new platform-session exchange for pending users but preserves existing platform tokens', async () => {
    const org = await createOrganization(PLATFORM_SLUG, 'First Login Platform', 'platform');
    const user = await upsertUser(org.id, `platform-${suffix('pending')}@example.test`, 'Pending Platform Owner');
    await grantPlatformAdmin({ userId: user.id, role: 'owner', grantedBy: user.id, reason: 'first-login test' });
    await setUserPassword(user.id, await hashPassword(INITIAL_PASSWORD), { mustChangePassword: true });
    const fresh = await getUserById(user.id);
    assert.equal(fresh?.must_change_password, true);

    const login = await call('POST', '/v1/auth/login', {
      email: fresh!.email, password: INITIAL_PASSWORD, orgSlug: PLATFORM_SLUG,
    });
    assert.equal(login.status, 200, JSON.stringify(login.data));
    assert.equal(login.data.mustChangePassword, true);
    const blocked = await call('POST', '/v1/platform/session', {}, login.data.accessToken);
    assert.equal(blocked.status, 403, JSON.stringify(blocked.data));
    assert.equal(blocked.data.error, 'password_change_required');

    // OIDC is exempt from local-password rotation, including platform exchange.
    const oidc = await call('POST', '/v1/auth/oidc/callback', {
      email: fresh!.email, orgSlug: PLATFORM_SLUG,
    });
    assert.equal(oidc.status, 200, JSON.stringify(oidc.data));
    assert.equal(oidc.data.mustChangePassword, false);
    const oidcExchange = await call('POST', '/v1/platform/session', {}, oidc.data.accessToken);
    assert.equal(oidcExchange.status, 200, JSON.stringify(oidcExchange.data));

    const existing = signPlatformAccess({
      userId: fresh!.id, role: 'owner', ver: Number(fresh?.auth_version) || 0,
    }).token;
    const me = await call('GET', '/v1/platform/me', undefined, existing);
    assert.equal(me.status, 200, JSON.stringify(me.data));
  });
});
