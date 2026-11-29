// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Redis from 'ioredis';
import {
  QuotaMeter, QUOTA_USAGE_READ_LUA, createQuotaRedis, emptyQuotaUsage, executionKeys,
  quotaKeys, quotaWindows, storageQuotaKey, validateQuotaCheck,
  type QuotaCheckInput, type QuotaUsageInput,
} from './quota-meter';

const input: QuotaCheckInput = {
  subject: 'org:00000000-0000-4000-8000-000000000001',
  service: 'ai',
  limits: { minute: 100, fiveHour: 100, day: 100 },
};

describe('fixed quota windows', () => {
  it('uses epoch minute/five-hour buckets and UTC calendar-day buckets', () => {
    const now = Date.parse('2026-11-26T23:59:59.999Z');
    const windows = quotaWindows(now);
    assert.equal(windows[0].bucket, String(Math.floor(now / 1000 / 60) * 60));
    assert.equal(windows[1].bucket, String(Math.floor(now / 1000 / 18_000) * 18_000));
    assert.equal(windows[2].bucket, '2026-11-26');
    assert.equal(new Date(windows[2].resetAtSeconds * 1000).toISOString(), '2026-11-27T00:00:00.000Z');
    assert.equal(quotaWindows(Date.parse('2026-11-27T00:00:00.000Z'))[2].bucket, '2026-11-27');
    assert.ok(windows.every((window) => window.ttlSeconds > 0));
  });

  it('captures Date.now once across keys, TTLs, reset metadata and ARGV', async () => {
    const boundary = Date.parse('2026-11-26T13:00:00.000Z');
    const original = Date.now;
    let samples = 0;
    Date.now = () => (++samples === 1 ? boundary - 1 : boundary);
    let captured: { keys: string[]; args: string[] } | null = null;
    const fake = {
      status: 'ready',
      async eval(_script: string, _count: number, ...args: Array<string | number>) {
        const keys = args.slice(0, 3).map(String);
        const values = args.slice(3).map(String);
        captured = { keys, args: values };
        return [1, 0, 1, values[0], 0, values[6]];
      },
    };
    try {
      await new QuotaMeter(fake).check(input);
      assert.equal(samples, 1, 'production path must sample the clock exactly once');
      const value = captured as unknown as { keys: string[]; args: string[] };
      const minuteStart = Math.floor((boundary - 1) / 1000 / 60) * 60;
      assert.ok(value.keys[0].endsWith(`:minute:${minuteStart}`));
      assert.equal(value.args[3], '2', 'TTL includes the one-second expiry safety margin from the same captured instant');
      assert.equal(value.args[6], String(minuteStart + 60));
      assert.equal(value.args[9], String(Math.floor((boundary - 1) / 1000)));
    } finally {
      Date.now = original;
    }
  });

  it('uses the versioned service/subject/window namespace', () => {
    const keys = quotaKeys(input, Date.parse('2026-11-26T00:00:00.000Z'));
    assert.equal(keys[0], `quota:v1:ai:${input.subject}:minute:${quotaWindows(Date.parse('2026-11-26T00:00:00.000Z'))[0].bucket}`);
    assert.ok(keys[1].includes(':fiveHour:'));
    assert.ok(keys[2].endsWith(':day:2026-11-26'));
  });

  it('namespaces counters independently for Base, OCS and Faststore', () => {
    for (const service of ['base', 'ocs', 'faststore'] as const) {
      const keys = quotaKeys({ ...input, service }, Date.parse('2026-11-26T00:00:00.000Z'));
      assert.ok(keys.every((key) => key.startsWith(`quota:v1:${service}:${input.subject}:`)));
    }
  });

  it('validates subject, service and all three positive integer limits', () => {
    assert.deepEqual(validateQuotaCheck(input), input);
    assert.equal(validateQuotaCheck({ ...input, subject: '../secret' }), null);
    assert.deepEqual(validateQuotaCheck({ ...input, service: 'ocs' }), { ...input, service: 'ocs' });
    assert.deepEqual(validateQuotaCheck({ ...input, service: 'base' }), { ...input, service: 'base' });
    assert.deepEqual(validateQuotaCheck({ ...input, service: 'faststore' }), { ...input, service: 'faststore' });
    assert.equal(validateQuotaCheck({ ...input, service: 'storage' }), null);
    assert.equal(validateQuotaCheck({ ...input, limits: { minute: 1, fiveHour: 1.5, day: 10 } }), null);
    assert.equal(validateQuotaCheck({ ...input, limits: { minute: 1, fiveHour: 10 } }), null);
  });

  it('fails explicitly when Valkey is unavailable', async () => {
    await assert.rejects(() => new QuotaMeter(null).check(input), /quota_store_unavailable/);
  });
});

describe('read-only quota usage lookup', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';
  const now = Date.parse('2026-11-26T23:59:59.999Z');

  it('reads the exact org/service fixed-window buckets without mutating counters', async () => {
    let captured: { script: string; count: number; args: Array<string | number> } | null = null;
    const fake = {
      status: 'ready',
      async eval(script: string, count: number, ...args: Array<string | number>) {
        captured = { script, count, args };
        return ['11', '12', '13'];
      },
    };
    const meter = new QuotaMeter(fake);
    const usage = await meter.readUsage({ orgId, service: 'ai' }, now);
    assert.deepEqual(usage, {
      ...emptyQuotaUsage(), requestsPerMin: 11, requestsPer5h: 12, requestsPerDay: 13,
    });
    const value = captured as unknown as { script: string; count: number; args: Array<string | number> };
    assert.equal(value.script, QUOTA_USAGE_READ_LUA);
    assert.doesNotMatch(value.script, /INCR|SET|ZADD|ZREM|EXPIRE|PERSIST/);
    assert.equal(value.count, 3);
    assert.deepEqual(value.args.slice(0, 3), quotaKeys({ subject: `org:${orgId}`, service: 'ai' }, now));
    assert.ok(String(value.args[0]).startsWith(`quota:v1:ai:org:${orgId}:minute:`));
    assert.ok(String(value.args[1]).includes(':fiveHour:'));
    assert.ok(String(value.args[2]).endsWith(':day:2026-11-26'));
    assert.deepEqual(value.args.slice(3), ['0', '0', String(Math.floor(now / 1000))]);
    assert.deepEqual(meter.health(), {
      configured: true, status: 'ready', checks: 0, allowed: 0, denied: 0, unavailable: 0, lastErrorAt: null,
    });
  });

  it('samples the clock once and selects the new UTC day at the boundary', async () => {
    const boundary = Date.parse('2026-11-27T00:00:00.000Z');
    const original = Date.now;
    let samples = 0;
    let dayKey = '';
    Date.now = () => (++samples === 1 ? boundary - 1 : boundary);
    try {
      await new QuotaMeter({
        status: 'ready',
        async eval(_script: string, count: number, ...args: Array<string | number>) {
          dayKey = String(args[count - 1]);
          return ['0', '0', '0'];
        },
      }).readUsage({ orgId, service: 'base' });
      assert.equal(samples, 1);
      assert.ok(dayKey.endsWith(':day:2026-11-26'));
    } finally {
      Date.now = original;
    }
  });

  it('returns zero for missing request keys and null for non-applicable dimensions', async () => {
    const usage = await new QuotaMeter({
      status: 'ready', eval: async () => ['0', '0', '0'],
    }).readUsage({ orgId, service: 'faststore' }, now);
    assert.deepEqual(usage, {
      ...emptyQuotaUsage(), requestsPerMin: 0, requestsPer5h: 0, requestsPerDay: 0,
    });
  });

  it('keeps a missing OCS storage counter unknown', async () => {
    const usage = await new QuotaMeter({
      status: 'ready', eval: async () => ['0', '0', '0', ''],
    }).readUsage({ orgId, service: 'ocs' }, now);
    assert.equal(usage?.storageQuotaBytes, null);
    assert.deepEqual(usage, {
      ...emptyQuotaUsage(), requestsPerMin: 0, requestsPer5h: 0, requestsPerDay: 0,
    });
  });

  it('reads workflow executionHour and counts only non-stale concurrent leases', async () => {
    let captured: { count: number; args: Array<string | number> } | null = null;
    const usage = await new QuotaMeter({
      status: 'ready',
      async eval(_script: string, count: number, ...args: Array<string | number>) {
        captured = { count, args };
        return ['1', '2', '3', '4', '2'];
      },
    }).readUsage({ orgId, service: 'workflow' }, now);
    assert.deepEqual(usage, {
      ...emptyQuotaUsage(),
      requestsPerMin: 1, requestsPer5h: 2, requestsPerDay: 3,
      executionsPerHour: 4, concurrentExecutions: 2,
    });
    const value = captured as unknown as { count: number; args: Array<string | number> };
    const subject = `org:${orgId}`;
    assert.equal(value.count, 5);
    assert.deepEqual(value.args.slice(0, 3), quotaKeys({ subject, service: 'workflow' }, now));
    assert.deepEqual(value.args.slice(3, 5), executionKeys(subject, Math.floor(now / 1000)));
    assert.deepEqual(value.args.slice(5), ['5', '0', String(Math.floor(now / 1000))]);
  });

  it('reads OCS storageBytes and keeps a missing counter unknown', async () => {
    let captured: { count: number; args: Array<string | number> } | null = null;
    const fake = {
      status: 'ready',
      async eval(_script: string, count: number, ...args: Array<string | number>) {
        captured = { count, args };
        return ['5', '6', '7', String(Number.MAX_SAFE_INTEGER)];
      },
    };
    const usage = await new QuotaMeter(fake).readUsage({ orgId, service: 'ocs' }, now);
    assert.deepEqual(usage, {
      ...emptyQuotaUsage(),
      requestsPerMin: 5, requestsPer5h: 6, requestsPerDay: 7,
      storageQuotaBytes: Number.MAX_SAFE_INTEGER,
    });
    const value = captured as unknown as { count: number; args: Array<string | number> };
    assert.equal(value.count, 4);
    assert.equal(value.args[3], storageQuotaKey(orgId));

    const missing = await new QuotaMeter({
      status: 'ready', eval: async () => ['0', '0', '0', ''],
    }).readUsage({ orgId, service: 'ocs' }, now);
    assert.equal(missing?.storageQuotaBytes, null);
  });

  it('returns null for absent, unavailable or malformed stores without affecting admission health', async () => {
    const input: QuotaUsageInput = { orgId, service: 'ai' };
    const meters = [
      new QuotaMeter(null),
      new QuotaMeter({ status: 'connecting', eval: async () => [] }),
      new QuotaMeter({ status: 'ready', eval: async () => { throw new Error('offline'); } }),
      new QuotaMeter({ status: 'ready', eval: async () => [] }),
      new QuotaMeter({ status: 'ready', eval: async () => ['1', '-1', '2'] }),
      new QuotaMeter({ status: 'ready', eval: async () => ['1', '2.5', '3'] }),
      new QuotaMeter({ status: 'ready', eval: async () => ['1', '2', String(Number.MAX_SAFE_INTEGER + 1)] }),
    ];
    for (const meter of meters) {
      assert.equal(await meter.readUsage(input, now), null);
      assert.equal(meter.health().checks, 0);
      assert.equal(meter.health().unavailable, 0);
    }
    assert.equal(await new QuotaMeter(null).readUsage({ orgId: '../other', service: 'ai' }, now), null);
  });
});

const valkeyUrl = process.env.IAM_TEST_VALKEY_URL;
describe('atomic Valkey multi-window admission', { skip: !valkeyUrl }, () => {
  let redis: Redis;
  let meter: QuotaMeter;
  const now = Date.parse('2026-11-26T12:34:56.000Z');
  const prefix = `quota-test-${randomUUID()}`;
  const ownedKeys = new Set<string>();
  const track = (...keys: string[]) => keys.forEach((key) => ownedKeys.add(key));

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
    // Never FLUSHDB: an opt-in URL may be misconfigured. Delete only keys this
    // suite created, using its random per-run subject prefix.
    if (ownedKeys.size) await redis.del(...ownedKeys);
    await redis.quit();
  });

  it('rejects at the minute limit without incrementing any window', async () => {
    const check: QuotaCheckInput = { ...input, subject: `${prefix}:minute`, limits: { minute: 2, fiveHour: 10, day: 20 } };
    const keys = quotaKeys(check, now);
    track(...keys);
    assert.equal((await meter.check(check, now)).allowed, true);
    assert.equal((await meter.check(check, now)).allowed, true);
    const denied = await meter.check(check, now);
    assert.equal(denied.allowed, false);
    assert.equal(denied.window, 'minute');
    assert.equal(denied.count, 2);
    assert.equal(denied.limit, 2);
    assert.ok(denied.retryAfterSeconds > 0 && denied.retryAfterSeconds <= 60);
    assert.deepEqual(await Promise.all(keys.map((key) => redis.get(key))), ['2', '2', '2']);
  });

  it('binds five-hour and day denials and preserves all counters', async () => {
    const five: QuotaCheckInput = { ...input, subject: `${prefix}:five`, limits: { minute: 100, fiveHour: 2, day: 100 } };
    const fiveKeys = quotaKeys(five, now);
    track(...fiveKeys);
    await meter.check(five, now);
    await meter.check(five, now);
    const deniedFive = await meter.check(five, now);
    assert.equal(deniedFive.allowed, false);
    assert.equal(deniedFive.window, 'fiveHour');
    assert.ok(deniedFive.retryAfterSeconds > 60 && deniedFive.retryAfterSeconds <= 18_000);
    assert.deepEqual(await Promise.all(fiveKeys.map((key) => redis.get(key))), ['2', '2', '2']);

    const day: QuotaCheckInput = { ...input, subject: `${prefix}:day`, limits: { minute: 100, fiveHour: 100, day: 1 } };
    const dayKeys = quotaKeys(day, now);
    track(...dayKeys);
    await meter.check(day, now);
    const deniedDay = await meter.check(day, now);
    assert.equal(deniedDay.allowed, false);
    assert.equal(deniedDay.window, 'day');
    assert.ok(deniedDay.retryAfterSeconds > 0 && deniedDay.retryAfterSeconds <= 86_400);
    assert.deepEqual(await Promise.all(dayKeys.map((key) => redis.get(key))), ['1', '1', '1']);
  });

  it('admits exactly the limit under concurrent requests and sets TTLs', async () => {
    const check: QuotaCheckInput = { ...input, subject: `${prefix}:concurrent`, limits: { minute: 7, fiveHour: 100, day: 100 } };
    const keys = quotaKeys(check, now);
    track(...keys);
    const results = await Promise.all(Array.from({ length: 30 }, () => meter.check(check, now)));
    assert.equal(results.filter((result) => result.allowed).length, 7);
    assert.deepEqual(await Promise.all(keys.map((key) => redis.get(key))), ['7', '7', '7']);
    const ttls = await Promise.all(keys.map((key) => redis.ttl(key)));
    assert.ok(ttls[0] > 0 && ttls[0] <= 60);
    assert.ok(ttls[1] > 60 && ttls[1] <= 18_000);
    assert.ok(ttls[2] > 60 && ttls[2] <= 86_400);
  });

  it('atomically shares execution limits across normal and MCP admissions', async () => {
    const subject = `${prefix}:executions`;
    const hourKey = `quota:v1:workflow:${subject}:executionHour:${Math.floor(now / 1000 / 3600) * 3600}`;
    const concurrentKey = `quota:v1:workflow:${subject}:concurrent`;
    track(hourKey, concurrentKey);
    const limits = { hour: 3, concurrent: 1 };
    const normal = await meter.admitExecution({ subject, limits }, now);
    assert.equal(normal.allowed, true);
    assert.ok(normal.token);
    const mcpConcurrentDenied = await meter.admitExecution({ subject, limits }, now);
    assert.equal(mcpConcurrentDenied.allowed, false);
    assert.equal(mcpConcurrentDenied.window, 'concurrent');
    assert.equal(await meter.releaseExecution(subject, 'not-the-token'), false);
    assert.equal(await meter.releaseExecution(subject, normal.token!), true);
    const mcp = await meter.admitExecution({ subject, limits }, now);
    assert.equal(mcp.allowed, true);
    assert.equal(await meter.releaseExecution(subject, mcp.token!), true);
    const normalAgain = await meter.admitExecution({ subject, limits }, now);
    assert.equal(normalAgain.allowed, true);
    assert.equal(await meter.releaseExecution(subject, normalAgain.token!), true);
    const mcpHourlyDenied = await meter.admitExecution({ subject, limits }, now);
    assert.equal(mcpHourlyDenied.allowed, false);
    assert.equal(mcpHourlyDenied.window, 'hour');
  });

  it('reads real usage without writing and keeps organizations/services isolated', async () => {
    const orgA = randomUUID();
    const orgB = randomUUID();
    const nowSeconds = Math.floor(now / 1000);
    const values: Array<[string, string]> = [];
    const expected: Record<string, { min: number; five: number; day: number }> = {};
    for (const [index, service] of (['ai', 'inference', 'workflow', 'base', 'ocs', 'faststore'] as const).entries()) {
      const counts = { min: index + 1, five: index + 11, day: index + 21 };
      expected[service] = counts;
      const keysA = quotaKeys({ subject: `org:${orgA}`, service }, now);
      const keysB = quotaKeys({ subject: `org:${orgB}`, service }, now);
      track(...keysA, ...keysB);
      values.push(
        [keysA[0], String(counts.min)], [keysA[1], String(counts.five)], [keysA[2], String(counts.day)],
        [keysB[0], '101'], [keysB[1], '102'], [keysB[2], '103'],
      );
    }
    const [hourA, concurrentA] = executionKeys(`org:${orgA}`, nowSeconds);
    const [hourB, concurrentB] = executionKeys(`org:${orgB}`, nowSeconds);
    const storageA = storageQuotaKey(orgA);
    const storageB = storageQuotaKey(orgB);
    track(hourA, concurrentA, hourB, concurrentB, storageA, storageB);
    values.push([hourA, '31'], [hourB, '32'], [storageA, '4096'], [storageB, '8192']);
    await redis.mset(...values.flat());
    await redis.zadd(concurrentA, nowSeconds - 1, 'stale', nowSeconds + 1, 'live-a', nowSeconds + 100, 'live-b');
    await redis.zadd(concurrentB, nowSeconds + 1, 'other-org');

    for (const service of ['ai', 'inference', 'workflow', 'base', 'ocs', 'faststore'] as const) {
      const usage = await meter.readUsage({ orgId: orgA, service }, now);
      const counts = expected[service];
      assert.equal(usage?.requestsPerMin, counts.min, service);
      assert.equal(usage?.requestsPer5h, counts.five, service);
      assert.equal(usage?.requestsPerDay, counts.day, service);
    }
    assert.deepEqual(await meter.readUsage({ orgId: orgA, service: 'workflow' }, now), {
      ...emptyQuotaUsage(),
      requestsPerMin: expected.workflow.min,
      requestsPer5h: expected.workflow.five,
      requestsPerDay: expected.workflow.day,
      executionsPerHour: 31,
      concurrentExecutions: 2,
    });
    assert.equal((await meter.readUsage({ orgId: orgB, service: 'workflow' }, now))?.concurrentExecutions, 1);
    assert.equal((await meter.readUsage({ orgId: orgA, service: 'ocs' }, now))?.storageQuotaBytes, 4096);
    assert.equal((await meter.readUsage({ orgId: orgB, service: 'ocs' }, now))?.storageQuotaBytes, 8192);
    assert.equal(await redis.zcard(concurrentA), 3, 'usage lookup must not prune stale leases');
    assert.equal(await redis.get(hourA), '31');
    assert.equal(await redis.get(storageA), '4096');

    const missingOrg = randomUUID();
    const missingStorageKey = storageQuotaKey(missingOrg);
    track(missingStorageKey);
    assert.deepEqual(await meter.readUsage({ orgId: missingOrg, service: 'ocs' }, now), {
      ...emptyQuotaUsage(), requestsPerMin: 0, requestsPer5h: 0, requestsPerDay: 0, storageQuotaBytes: null,
    });
    assert.equal(await redis.exists(missingStorageKey), 0, 'read-only lookup must not seed storage');
  });

  it('reconnects after a transient connection loss and resumes admission', async () => {
    const recovering = createQuotaRedis(valkeyUrl!);
    const recoveryMeter = new QuotaMeter(recovering);
    try {
      await recovering.connect();
      const check: QuotaCheckInput = { ...input, subject: `${prefix}:recovery`, limits: { minute: 2, fiveHour: 10, day: 20 } };
      const firstNow = Date.now();
      track(...quotaKeys(check, firstNow));
      assert.equal((await recoveryMeter.check(check, firstNow)).allowed, true);
      recovering.stream.destroy();
      const deadline = Date.now() + 8_000;
      while ((recovering.status !== 'ready' || !recovering.stream.writable) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(recovering.status, 'ready', 'capped retry strategy must reconnect');
      assert.equal(recovering.stream.writable, true, 'reconnected stream is writable');
      const secondNow = Date.now();
      track(...quotaKeys(check, secondNow));
      let resumed = false;
      for (let attempt = 0; attempt < 20 && !resumed; attempt++) {
        try {
          resumed = (await recoveryMeter.check(check, secondNow)).allowed;
        } catch (e: any) {
          if (!/Stream isn't writeable/.test(String(e?.message))) throw e;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      assert.equal(resumed, true, 'admission resumes after reconnect');
      assert.ok(recoveryMeter.health().checks >= 2);
    } finally {
      recovering.disconnect();
    }
  });
});
