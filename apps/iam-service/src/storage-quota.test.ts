// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import Redis from 'ioredis';
import { createApp } from './index';
import { createAccount, createOrganization, setAccountStatus } from './db';
import { getEffectiveQuota, upsertOrgQuota } from './quotas';
import {
  QuotaMeter, STORAGE_RESERVATION_MAX_DELTA_BYTES, STORAGE_RESERVE_LUA, storageLockKey, storageQuotaKey,
  validateStorageLockAcquire, validateStorageQuotaReservation, type StorageQuotaReservationInput,
} from './quota-meter';

describe('organization storage reservation validation and meter contract', () => {
  const valid: StorageQuotaReservationInput = {
    orgId: randomUUID(),
    delta: 0,
    observedUsed: 0,
  };

  it('accepts bounded signed deltas and nonnegative safe observed usage', () => {
    assert.deepEqual(validateStorageQuotaReservation(valid), valid);
    assert.deepEqual(validateStorageQuotaReservation({
      ...valid,
      delta: STORAGE_RESERVATION_MAX_DELTA_BYTES,
      observedUsed: Number.MAX_SAFE_INTEGER,
    }), { ...valid, delta: STORAGE_RESERVATION_MAX_DELTA_BYTES, observedUsed: Number.MAX_SAFE_INTEGER });
    assert.deepEqual(validateStorageQuotaReservation({ ...valid, delta: -STORAGE_RESERVATION_MAX_DELTA_BYTES }), {
      ...valid,
      delta: -STORAGE_RESERVATION_MAX_DELTA_BYTES,
    });
  });

  it('rejects malformed organizations, deltas and observed usage without coercion', () => {
    for (const body of [
      null,
      [],
      { ...valid, orgId: 'not-a-uuid' },
      { ...valid, delta: STORAGE_RESERVATION_MAX_DELTA_BYTES + 1 },
      { ...valid, delta: -STORAGE_RESERVATION_MAX_DELTA_BYTES - 1 },
      { ...valid, delta: 1.5 },
      { ...valid, delta: '1' },
      { ...valid, delta: Number.NaN },
      { ...valid, delta: Number.POSITIVE_INFINITY },
      { ...valid, observedUsed: -1 },
      { ...valid, observedUsed: 1.5 },
      { ...valid, observedUsed: Number.MAX_SAFE_INTEGER + 1 },
      { ...valid, observedUsed: '0' },
      { orgId: valid.orgId, delta: 1 },
    ]) {
      assert.equal(validateStorageQuotaReservation(body), null, JSON.stringify(body));
    }
  });

  it('uses the shared OCS key and passes observed usage, delta and limit to Lua', async () => {
    let captured: { script: string; count: number; args: Array<string | number> } | null = null;
    const fake = {
      status: 'ready',
      async eval(script: string, count: number, ...args: Array<string | number>) {
        captured = { script, count, args };
        return [1, '75', '100'];
      },
    };
    const meter = new QuotaMeter(fake);
    assert.deepEqual(await meter.reserveStorage({ ...valid, observedUsed: 50, delta: 25 }, 100), {
      allowed: true,
      unlimited: false,
      usedBytes: 75,
      quotaBytes: 100,
    });
    assert.equal(captured!.script, STORAGE_RESERVE_LUA);
    assert.equal(captured!.count, 1);
    assert.deepEqual(captured!.args, [storageQuotaKey(valid.orgId), '50', '25', '100']);
    assert.equal(meter.health().checks, 1);
    assert.equal(meter.health().allowed, 1);
  });

  it('validates distributed key-lock acquisition bodies', () => {
    const validLock = {
      orgId: randomUUID(), keyHash: 'a'.repeat(64), token: 'lock-token-123456', ttlSeconds: 60,
    };
    assert.deepEqual(validateStorageLockAcquire(validLock), validLock);
    for (const body of [
      null,
      { ...validLock, orgId: 'bad' },
      { ...validLock, keyHash: 'A'.repeat(64) },
      { ...validLock, keyHash: 'a'.repeat(63) },
      { ...validLock, token: 'short' },
      { ...validLock, token: 'bad token with spaces' },
      { ...validLock, ttlSeconds: 4 },
      { ...validLock, ttlSeconds: 121 },
      { ...validLock, ttlSeconds: 1.5 },
    ]) {
      assert.equal(validateStorageLockAcquire(body), null, JSON.stringify(body));
    }
  });

  it('fails explicitly when Valkey is absent, not ready or returns an invalid result', async () => {
    await assert.rejects(() => new QuotaMeter(null).reserveStorage(valid, 100), /quota_store_unavailable/);
    await assert.rejects(() => new QuotaMeter({ status: 'connecting', eval: async () => [] }).reserveStorage(valid, 100), /quota_store_unavailable/);
    await assert.rejects(() => new QuotaMeter({
      status: 'ready',
      eval: async () => [1, 'not-a-number', '100'],
    }).reserveStorage(valid, 100), /quota_store_invalid_response/);
  });
});

const valkeyUrl = process.env.IAM_TEST_VALKEY_URL;
describe('atomic Valkey organization storage reservations', { skip: !valkeyUrl }, () => {
  let redis: Redis;
  let meter: QuotaMeter;
  const ownedKeys = new Set<string>();

  const reservation = (quotaBytes: number, values: Partial<StorageQuotaReservationInput> = {}) => {
    const input: StorageQuotaReservationInput = {
      orgId: randomUUID(),
      observedUsed: 0,
      delta: 0,
      ...values,
    };
    ownedKeys.add(storageQuotaKey(input.orgId));
    return meter.reserveStorage(input, quotaBytes);
  };

  before(async () => {
    redis = new Redis(valkeyUrl!, { maxRetriesPerRequest: 0, connectTimeout: 1000 });
    if (redis.status !== 'ready') {
      await new Promise<void>((resolve, reject) => {
        redis.once('ready', () => resolve());
        redis.once('error', reject);
      });
    }
    meter = new QuotaMeter(redis);
  });

  after(async () => {
    // Only remove this suite's random organization keys; never FLUSHDB.
    if (ownedKeys.size) await redis.del(...ownedKeys);
    await redis.quit();
  });

  it('serializes per-key mutation locks and only releases the owner token', async () => {
    const orgId = randomUUID();
    const keyHash = 'b'.repeat(64);
    ownedKeys.add(storageLockKey(orgId, keyHash));
    const first = await meter.acquireStorageLock({ orgId, keyHash, token: 'owner-token-0001', ttlSeconds: 30 });
    assert.equal(first.acquired, true);
    const blocked = await meter.acquireStorageLock({ orgId, keyHash, token: 'owner-token-0002', ttlSeconds: 30 });
    assert.equal(blocked.acquired, false);
    assert.equal(await meter.releaseStorageLock({ orgId, keyHash, token: 'wrong-token-0003' }), false);
    assert.equal(await meter.releaseStorageLock({ orgId, keyHash, token: 'owner-token-0001' }), true);
    const next = await meter.acquireStorageLock({ orgId, keyHash, token: 'owner-token-0002', ttlSeconds: 30 });
    assert.equal(next.acquired, true);
    assert.equal(await meter.releaseStorageLock({ orgId, keyHash, token: 'owner-token-0002' }), true);
  });

  it('tracks unlimited writes against the safe-integer ceiling', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    const result = await meter.reserveStorage({
      orgId, observedUsed: 10, delta: 5,
    }, Number.MAX_SAFE_INTEGER);
    assert.deepEqual(result, {
      allowed: true, unlimited: false, usedBytes: 15, quotaBytes: Number.MAX_SAFE_INTEGER,
    });
  });

  it('initializes from observedUsed, persists without TTL and ignores later observations', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    assert.deepEqual(await meter.reserveStorage({ orgId, observedUsed: 50, delta: 25 }, 100), {
      allowed: true, unlimited: false, usedBytes: 75, quotaBytes: 100,
    });
    assert.equal(await redis.get(key), '75');
    assert.equal(await redis.ttl(key), -1);
    assert.deepEqual(await meter.reserveStorage({ orgId, observedUsed: 999, delta: 5 }, 100), {
      allowed: true, unlimited: false, usedBytes: 80, quotaBytes: 100,
    });
    assert.equal(await redis.get(key), '80');
  });

  it('allows the exact limit and rejects a positive reservation without incrementing', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    assert.equal((await meter.reserveStorage({ orgId, observedUsed: 10, delta: 90 }, 100)).usedBytes, 100);
    assert.deepEqual(await meter.reserveStorage({ orgId, observedUsed: 0, delta: 1 }, 100), {
      allowed: false, unlimited: false, usedBytes: 100, quotaBytes: 100,
    });
    assert.equal(await redis.get(key), '100');
  });

  it('allows zero and negative releases and clamps usage at zero', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    await meter.reserveStorage({ orgId, observedUsed: 20, delta: 10 }, 100);
    assert.equal((await meter.reserveStorage({ orgId, observedUsed: 999, delta: 0 }, 100)).usedBytes, 30);
    assert.equal((await meter.reserveStorage({ orgId, observedUsed: 0, delta: -5 }, 100)).usedBytes, 25);
    assert.equal((await meter.reserveStorage({ orgId, observedUsed: 0, delta: -1000 }, 100)).usedBytes, 0);
    assert.equal(await redis.get(key), '0');
    assert.equal(await redis.ttl(key), -1);
  });

  it('never exceeds the quota under concurrent positive reservations', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    const results = await Promise.all(Array.from({ length: 40 }, () =>
      meter.reserveStorage({ orgId, observedUsed: 0, delta: 1 }, 7)));
    assert.equal(results.filter((result) => result.allowed).length, 7);
    assert.equal(results.filter((result) => !result.allowed).length, 33);
    assert.ok(results.every((result) => result.usedBytes <= 7));
    assert.equal(await redis.get(key), '7');
    assert.equal(await redis.ttl(key), -1);
  });

  it('preserves safe-integer precision in Lua replies and persisted values', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    const initial = await meter.reserveStorage({
      orgId, observedUsed: Number.MAX_SAFE_INTEGER, delta: 0,
    }, Number.MAX_SAFE_INTEGER);
    assert.equal(initial.usedBytes, Number.MAX_SAFE_INTEGER);
    assert.equal(await redis.get(key), String(Number.MAX_SAFE_INTEGER));
    const released = await meter.reserveStorage({
      orgId, observedUsed: 0, delta: -1,
    }, Number.MAX_SAFE_INTEGER);
    assert.equal(released.usedBytes, Number.MAX_SAFE_INTEGER - 1);
    assert.equal(await redis.get(key), String(Number.MAX_SAFE_INTEGER - 1));
  });

  it('rejects a corrupt persisted counter instead of resetting quota accounting', async () => {
    const orgId = randomUUID();
    const key = storageQuotaKey(orgId);
    ownedKeys.add(key);
    await redis.set(key, 'not-a-number');
    await assert.rejects(() => meter.reserveStorage({ orgId, observedUsed: 0, delta: 1 }, 100), /quota_store_invalid_response/);
    assert.equal(await redis.get(key), 'not-a-number');
  });
});

describe('internal OCS storage quota HTTP contract', () => {
  const internalSecret = 'storage-quota-test-internal-secret';
  const saved: Record<string, string | undefined> = {};
  const envKeys = [
    'SYNAPSEONE_INTERNAL_SECRET', 'IAM_QUOTA_VALKEY_URL', 'VALKEY_URL', 'REDIS_URL',
    'STORAGE_TENANT_QUOTA_BYTES',
  ];
  let base = '';
  let server: Server | null = null;
  let orgId = '';
  let activeAccountId = '';
  let retiredAccountId = '';

  before(async () => {
    for (const key of envKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.SYNAPSEONE_INTERNAL_SECRET = internalSecret;
    process.env.STORAGE_TENANT_QUOTA_BYTES = '4096';
    const app = createApp();
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const org = await createOrganization(`storage-quota-${randomUUID()}`, 'Storage Quota Test');
    orgId = org.id;
    const active = await createAccount(orgId, 'active', 'Active Account');
    activeAccountId = active.id;
    const retired = await createAccount(orgId, 'retired', 'Retired Account');
    retiredAccountId = retired.id;
    await setAccountStatus(retired.id, 'retired', active.id, 'storage quota test');
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function call(method: string, path: string, body?: unknown, secret: string | null = internalSecret) {
    const response = await fetch(base + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { 'x-synapseone-internal': secret } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() as any, headers: response.headers };
  }

  it('requires the internal secret before validation or quota access', async () => {
    assert.equal((await call('POST', '/internal/storage/quota/reserve', {}, null)).status, 401);
    assert.equal((await call('POST', '/internal/storage/quota/reserve', {}, 'wrong-secret')).status, 401);
  });

  it('returns all storage account IDs for the internal OCS effective response', async () => {
    const ocs = await call('GET', `/internal/quotas?orgId=${orgId}&service=ocs`);
    assert.equal(ocs.status, 200, JSON.stringify(ocs.json));
    assert.equal(ocs.json.storageQuotaBytes, 4096);
    assert.deepEqual(ocs.json.storageAccountIds, [activeAccountId, retiredAccountId].sort());
    assert.equal(ocs.headers.get('cache-control'), 'no-store');
    const other = await call('GET', `/internal/quotas?orgId=${orgId}&service=ai`);
    assert.equal(other.status, 200);
    assert.equal(Object.hasOwn(other.json, 'storageAccountIds'), false);
    assert.equal(Object.hasOwn(await getEffectiveQuota(orgId, 'ocs'), 'storageAccountIds'), false);
  });

  it('validates the reservation body at the HTTP boundary', async () => {
    for (const body of [
      {},
      { orgId: 'bad', delta: 1, observedUsed: 0 },
      { orgId, delta: STORAGE_RESERVATION_MAX_DELTA_BYTES + 1, observedUsed: 0 },
      { orgId, delta: -STORAGE_RESERVATION_MAX_DELTA_BYTES - 1, observedUsed: 0 },
      { orgId, delta: 0.5, observedUsed: 0 },
      { orgId, delta: 1, observedUsed: -1 },
      { orgId, delta: 1, observedUsed: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const response = await call('POST', '/internal/storage/quota/reserve', body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(response.json.error, 'invalid_body');
    }
  });

  it('fails closed for unlimited reservations when the meter is unavailable', async () => {
    const unlimitedOrg = await createOrganization(`storage-unlimited-${randomUUID()}`, 'Unlimited Storage');
    await upsertOrgQuota(unlimitedOrg.id, 'ocs', { unlimited: true, storageQuotaBytes: 8192 });
    const response = await call('POST', '/internal/storage/quota/reserve', {
      orgId: unlimitedOrg.id,
      delta: 1024,
      observedUsed: 0,
    });
    assert.equal(response.status, 503, JSON.stringify(response.json));
  });

  it('returns 503 quota_unavailable when the limited meter has no Valkey', async () => {
    const response = await call('POST', '/internal/storage/quota/reserve', {
      orgId,
      delta: 1,
      observedUsed: 0,
    });
    assert.equal(response.status, 503);
    assert.equal(response.json.error, 'quota_unavailable');
  });
});
