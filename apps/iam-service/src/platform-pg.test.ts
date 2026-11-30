// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * PostgreSQL-only platform-owner concurrency test. Run explicitly against a
 * disposable database:
 *   DATABASE_URL=postgres://... IAM_TEST_DATABASE_URL=1 \
 *     node --test dist/platform-pg.test.js
 * The default in-memory suite skips it.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import {
  ensureTables,
  getDb,
  createOrganization,
  createAccount,
  upsertUser,
  grantPlatformAdmin,
  revokePlatformAdminGuarded,
  countActivePlatformOwners,
  getOrgBySlug,
  getUserById,
  setUserMustChangePassword,
  setUserPassword,
} from './db';
import { hashPassword } from './passwords';
import { upsertOrgQuota, getEffectiveQuota, listAllQuotas, deleteOrgQuota } from './quotas';
import { createApiKeyRecord, rotateApiKey, verifyApiKey, findApiKeyById, newRefreshToken, storeRefresh, consumeAndRevokeRefresh } from './tokens';

const enabled = process.env.IAM_TEST_DATABASE_URL === '1' && !!process.env.DATABASE_URL;
const savedQuotaEnv: Record<string, string | undefined> = {};
for (const key of ['INFERENCE_QUOTA_REQUESTS_PER_MIN', 'INFERENCE_QUOTA_REQUESTS_PER_5H', 'INFERENCE_QUOTA_REQUESTS_PER_DAY', 'INFERENCE_RATE_LIMIT_PER_MIN', 'OCS_QUOTA_REQUESTS_PER_MIN', 'OCS_QUOTA_REQUESTS_PER_5H', 'OCS_QUOTA_REQUESTS_PER_DAY', 'STORAGE_TENANT_QUOTA_BYTES']) {
  savedQuotaEnv[key] = process.env[key];
  delete process.env[key];
}

describe('platform owner guards on PostgreSQL', { skip: !enabled }, () => {
  before(async () => {
    await ensureTables();
  });
  after(() => {
    for (const [key, value] of Object.entries(savedQuotaEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('returns the current auth_version so re-login after revocation is valid', async () => {
    const db = getDb()!;
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const org = await createOrganization(`authver-pg-${suffix}`, 'Auth Version PG QA');
    const user = await upsertUser(org.id, `authver-${suffix}@example.test`);
    assert.equal(user.auth_version, 0);
    await db.execute(sql`update users set auth_version = 7 where id = ${user.id}`);
    const again = await upsertUser(org.id, `authver-${suffix}@example.test`);
    assert.equal(again.auth_version, 7, 'upsertUser must project auth_version for issueSession');
  });

  it('applies the consumed_at migration and serializes concurrent owner revocation', async () => {
    const db = getDb()!;
    const column = await db.execute(sql`
      select column_name from information_schema.columns
      where table_name = 'refresh_tokens' and column_name = 'consumed_at'
    `);
    assert.equal(column.rows.length, 1, 'refresh_tokens.consumed_at exists');
    const rotatedColumn = await db.execute(sql`
      select column_name from information_schema.columns
      where table_name = 'api_keys' and column_name = 'rotated_at'
    `);
    assert.equal(rotatedColumn.rows.length, 1, 'api_keys.rotated_at exists');
    const journal = await db.execute(sql`select count(*)::int as n from drizzle.__drizzle_migrations_iam`);
    assert.ok(Number(journal.rows[0].n) >= 23, 'IAM migration journal includes the current migration sequence');
    const storageMigration = await db.execute(sql`
      select created_at from drizzle.__drizzle_migrations_iam where created_at = 1798001000010
    `);
    assert.equal(storageMigration.rows.length, 1, 'IAM migration journal includes the OCS storage quota migration');

    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const baseline = await countActivePlatformOwners();
    const platformOrg = await createOrganization(`platform-pg-${suffix}`, 'Platform PG QA', 'platform');
    const first = await upsertUser(platformOrg.id, `owner-a-${suffix}@example.test`);
    const second = await upsertUser(platformOrg.id, `owner-b-${suffix}@example.test`);
    await grantPlatformAdmin({ userId: first.id, role: 'owner', grantedBy: first.id });
    await grantPlatformAdmin({ userId: second.id, role: 'owner', grantedBy: first.id });
    assert.equal(await countActivePlatformOwners(), baseline + 2);

    const results = await Promise.all([
      revokePlatformAdminGuarded(first.id),
      revokePlatformAdminGuarded(second.id),
    ]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(results.find((result) => !result.ok)?.reason, 'last_owner');
    assert.equal(await countActivePlatformOwners(), baseline + 1);
  });

  it('applies first-login columns with false defaults and preserves the lifecycle flag', async () => {
    const db = getDb()!;
    const columns = await db.execute(sql`
      select table_name, column_name, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public'
        and column_name in ('must_change_password', 'password_change_required')
    `);
    assert.equal(columns.rows.length, 2);
    for (const row of columns.rows) {
      assert.equal(row.is_nullable, 'NO', `${row.table_name}.${row.column_name} is NOT NULL`);
      assert.equal(row.column_default, 'false', `${row.table_name}.${row.column_name} defaults to false`);
    }

    const org = await createOrganization(`first-login-pg-${Date.now()}`, 'First Login PG QA');
    const user = await upsertUser(org.id, `first-login-${Date.now()}@example.test`);
    assert.equal(user.must_change_password, false);
    assert.equal(await setUserMustChangePassword(user.id, true), true);
    assert.equal((await getUserById(user.id))?.must_change_password, true);
    assert.equal((await getUserById(user.id))?.password_updated_at, undefined);

    const initialAt = new Date(Date.now() - 60_000);
    assert.equal(await setUserPassword(user.id, await hashPassword('InitialPassword!2345'), {
      mustChangePassword: true,
      passwordUpdatedAt: initialAt,
    }), true);
    const invited = await getUserById(user.id);
    assert.equal(invited?.must_change_password, true);
    assert.equal(invited?.password_updated_at, initialAt.toISOString());

    assert.equal(await setUserPassword(user.id, await hashPassword('ChangedPassword!3456')), true);
    const changed = await getUserById(user.id);
    assert.equal(changed?.must_change_password, false);
    assert.ok(Date.parse(changed!.password_updated_at!) > initialAt.getTime());

    const required = newRefreshToken();
    await storeRefresh(user.id, required.hash, new Date(Date.now() + 60_000), true);
    assert.equal((await consumeAndRevokeRefresh(required.value))?.password_change_required, true);
    const ordinary = newRefreshToken();
    await storeRefresh(user.id, ordinary.hash, new Date(Date.now() + 60_000));
    assert.equal((await consumeAndRevokeRefresh(ordinary.value))?.password_change_required, false);
  });

  it('persists nullable quota windows and paginates filtered overrides correctly', async () => {
    const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const slug = `quota-pg-${suffix}`;
    const org = await createOrganization(slug, 'Quota PG QA');
    await upsertOrgQuota(org.id, 'ai', {
      requestsPerMin: 11,
      requestsPer5h: null,
      requestsPerDay: 22_000,
      tokensPerDay: null,
    }, 'pg-test');
    const effective = await getEffectiveQuota(org.id, 'ai');
    assert.equal(effective.requestsPerMin, 11);
    assert.equal(effective.requestsPerDay, 22_000);
    assert.equal(effective.requestsPer5h, 30 * 300);
    assert.equal(effective.overrides.requestsPer5h, false);
    assert.equal(effective.overrides.requestsPerDay, true);

    const page = await listAllQuotas({ service: 'ai', q: slug, limit: 1, offset: 0 });
    assert.equal(page.total, 1);
    assert.equal(page.items[0].org_id, org.id);
    assert.equal(page.items[0].requests_per_5h, null);
    assert.equal((await listAllQuotas({ q: 'no-such-quota-org' })).total, 0);
    assert.equal(await deleteOrgQuota(org.id, 'ai'), true);
  });

  it('persists nullable OCS storage bytes as bigint and preserves sparse request updates', async () => {
    const db = getDb()!;
    const column = await db.execute(sql`
      select data_type, is_nullable from information_schema.columns
      where table_schema = 'public' and table_name = 'org_quotas' and column_name = 'storage_quota_bytes'
    `);
    assert.equal(column.rows.length, 1);
    assert.equal(column.rows[0].data_type, 'bigint');
    assert.equal(column.rows[0].is_nullable, 'YES');

    const org = await createOrganization(`ocs-quota-pg-${Date.now()}`, 'OCS Quota PG QA');
    await upsertOrgQuota(org.id, 'ocs', {
      requestsPerMin: 11,
      storageQuotaBytes: 1024 ** 4,
      unlimited: true,
    }, 'pg-test');
    const sparse = await upsertOrgQuota(org.id, 'ocs', { requestsPerDay: 22 }, 'pg-test');
    assert.equal(sparse.storage_quota_bytes, 1024 ** 4);
    assert.equal(sparse.requests_per_min, 11);
    assert.equal(sparse.unlimited, true);
    const effective = await getEffectiveQuota(org.id, 'ocs');
    assert.equal(effective.storageQuotaBytes, 1024 ** 4);
    assert.equal(effective.requestsPerDay, 22);
    assert.equal(effective.overrides.storageQuotaBytes, true);
    assert.equal(effective.unlimited, true);
    const page = await listAllQuotas({ service: 'ocs', q: org.id, limit: 1, offset: 0 });
    assert.equal(page.items[0].storage_quota_bytes, 1024 ** 4);

    await upsertOrgQuota(org.id, 'ocs', { storageQuotaBytes: null, unlimited: false }, 'pg-test');
    const inherited = await getEffectiveQuota(org.id, 'ocs');
    assert.equal(inherited.storageQuotaBytes, 5 * 1024 ** 3);
    assert.equal(inherited.overrides.storageQuotaBytes, false);
    assert.equal(inherited.requestsPerMin, 11);
    assert.equal(inherited.unlimited, false);
    await deleteOrgQuota(org.id, 'ocs');
  });

  it('preserves concurrent partial quota updates without restoring stale fields', async () => {
    const org = await createOrganization(`quota-concurrent-${Date.now()}`, 'Quota Concurrent PG QA');
    await Promise.all([
      upsertOrgQuota(org.id, 'inference', { requestsPerMin: 11 }, 'pg-test'),
      upsertOrgQuota(org.id, 'inference', { requestsPerDay: 22 }, 'pg-test'),
    ]);
    const effective = await getEffectiveQuota(org.id, 'inference');
    assert.equal(effective.requestsPerMin, 11);
    assert.equal(effective.requestsPerDay, 22);
    assert.equal(effective.unlimited, false);
    await deleteOrgQuota(org.id, 'inference');
  });

  it('seeds the acme inference override as unlimited on a fresh database', async () => {
    const acme = await getOrgBySlug('acme');
    assert.ok(acme, 'acme seed organization exists');
    const effective = await getEffectiveQuota(acme.id, 'inference');
    assert.equal(effective.unlimited, true);
    assert.equal(effective.overridden, true);
  });

  it('persists unlimited inference overrides and resets them to defaults', async () => {
    const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const org = await createOrganization(`unlimited-quota-pg-${suffix}`, 'Unlimited Quota PG QA');
    const saved = await upsertOrgQuota(org.id, 'inference', { unlimited: true }, 'pg-test');
    assert.equal(saved.unlimited, true);
    const effective = await getEffectiveQuota(org.id, 'inference');
    assert.equal(effective.unlimited, true);
    assert.equal(effective.requestsPerMin, 10);
    assert.equal(effective.requestsPer5h, 100);
    assert.equal(effective.requestsPerDay, 200);
    const page = await listAllQuotas({ service: 'inference', q: org.id, limit: 1, offset: 0 });
    assert.equal(page.total, 1);
    assert.equal(page.items[0].unlimited, true);
    assert.equal(await deleteOrgQuota(org.id, 'inference'), true);
    const reset = await getEffectiveQuota(org.id, 'inference');
    assert.equal(reset.unlimited, false);
    assert.equal(reset.overridden, false);
  });

  it('rotates API keys exactly once under PostgreSQL concurrency', async () => {
    const org = await createOrganization(`rotate-pg-${Date.now()}`, 'Rotate PG QA');
    const account = await createAccount(org.id, 'prod', 'Production');
    const original = await createApiKeyRecord(account.id, null, 'rotate', ['base:read'], null);
    const results = await Promise.all([rotateApiKey(original.id, 0), rotateApiKey(original.id, 0)]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(await verifyApiKey(original.value), null);
    const winner = results.find(Boolean)!;
    assert.equal((await verifyApiKey(winner.value))?.account_id, account.id);
  });

  it('preserves a non-expiring successor during PostgreSQL grace rotation', async () => {
    const org = await createOrganization(`rotate-null-expiry-pg-${Date.now()}`, 'Rotate Null Expiry PG QA');
    const account = await createAccount(org.id, 'prod', 'Production');
    const original = await createApiKeyRecord(account.id, null, 'permanent', ['*'], null);
    const rotated = await rotateApiKey(original.id, 300);
    assert.ok(rotated);
    assert.equal((await findApiKeyById(rotated.id))?.expires_at, null);
    assert.ok(Date.parse((await findApiKeyById(original.id))!.expires_at!) <= Date.now() + 300_000);
    assert.equal((await verifyApiKey(rotated.value))?.account_id, account.id);
  });

  it('preserves a long successor expiry during short PostgreSQL grace rotation', async () => {
    const org = await createOrganization(`rotate-long-expiry-pg-${Date.now()}`, 'Rotate Long Expiry PG QA');
    const account = await createAccount(org.id, 'prod', 'Production');
    const expiry = new Date(Date.now() + 30 * 86_400_000);
    const original = await createApiKeyRecord(account.id, null, 'long', ['*'], expiry);
    const rotated = await rotateApiKey(original.id, 300);
    assert.ok(rotated);
    assert.equal((await findApiKeyById(rotated.id))?.expires_at, expiry.toISOString());
    assert.ok(Date.parse((await findApiKeyById(original.id))!.expires_at!) <= Date.now() + 300_000);
  });

  it('caps PostgreSQL rotation grace at the original expiry', async () => {
    const org = await createOrganization(`rotate-expiry-pg-${Date.now()}`, 'Rotate Expiry PG QA');
    const account = await createAccount(org.id, 'prod', 'Production');
    const expiry = new Date(Date.now() + 60_000);
    const original = await createApiKeyRecord(account.id, null, 'short', ['*'], expiry);
    const rotated = await rotateApiKey(original.id, 3600);
    assert.ok(rotated);
    assert.equal(Date.parse(rotated.oldKeyExpiresAt), expiry.getTime());
    assert.equal((await findApiKeyById(rotated.id))?.expires_at, expiry.toISOString());
    assert.equal((await findApiKeyById(original.id))?.expires_at, expiry.toISOString());
    assert.equal((await verifyApiKey(original.value))?.account_id, account.id);
  });
});
