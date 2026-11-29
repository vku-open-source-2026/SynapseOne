// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUOTA_SERVICES, deleteOrgQuota, effectiveQuotas, getEffectiveQuota, quotaDefaults, upsertOrgQuota,
} from './quotas';

const envKeys = [
  'AI_QUOTA_REQUESTS_PER_MIN', 'AI_QUOTA_REQUESTS_PER_5H', 'AI_QUOTA_REQUESTS_PER_DAY',
  'INFERENCE_QUOTA_REQUESTS_PER_MIN', 'INFERENCE_QUOTA_REQUESTS_PER_5H', 'INFERENCE_QUOTA_REQUESTS_PER_DAY',
  'WORKFLOW_QUOTA_REQUESTS_PER_MIN', 'WORKFLOW_QUOTA_REQUESTS_PER_5H', 'WORKFLOW_QUOTA_REQUESTS_PER_DAY',
  'BASE_QUOTA_REQUESTS_PER_MIN', 'BASE_QUOTA_REQUESTS_PER_5H', 'BASE_QUOTA_REQUESTS_PER_DAY',
  'OCS_QUOTA_REQUESTS_PER_MIN', 'OCS_QUOTA_REQUESTS_PER_5H', 'OCS_QUOTA_REQUESTS_PER_DAY',
  'FASTSTORE_QUOTA_REQUESTS_PER_MIN', 'FASTSTORE_QUOTA_REQUESTS_PER_5H', 'FASTSTORE_QUOTA_REQUESTS_PER_DAY',
  'STORAGE_TENANT_QUOTA_BYTES',
];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of envKeys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('organization quota defaults', () => {
  it('keeps existing AI/inference/workflow defaults and adds all data services', () => {
    const defaults = quotaDefaults();
    assert.deepEqual(Object.keys(defaults), ['ai', 'inference', 'workflow', 'base', 'ocs', 'faststore']);
    assert.equal(defaults.ai.requestsPerMin, 30);
    assert.equal(defaults.inference.requestsPerMin, 10);
    assert.equal(defaults.inference.requestsPer5h, 100);
    assert.equal(defaults.inference.requestsPerDay, 200);
    assert.equal(defaults.workflow.requestsPerMin, 120);
    assert.equal(defaults.workflow.executionsPerHour, 1_000);
    assert.equal(defaults.workflow.concurrentExecutions, 10);
    for (const service of ['base', 'ocs', 'faststore'] as const) {
      assert.equal(defaults[service].requestsPerMin, 120);
      assert.equal(defaults[service].requestsPer5h, 36_000);
      assert.equal(defaults[service].requestsPerDay, 172_800);
      assert.equal(defaults[service].tokensPerDay, null);
      assert.equal(defaults[service].executionsPerHour, null);
      assert.equal(defaults[service].concurrentExecutions, null);
      assert.equal(defaults[service].unlimited, false);
    }
    assert.equal(defaults.ocs.storageQuotaBytes, 5 * 1024 ** 3);
    assert.equal(defaults.base.storageQuotaBytes, null);
    assert.equal(defaults.faststore.storageQuotaBytes, null);
  });

  it('derives five-hour/day request defaults from each effective minute value', () => {
    process.env.BASE_QUOTA_REQUESTS_PER_MIN = '7';
    process.env.OCS_QUOTA_REQUESTS_PER_MIN = '9';
    process.env.FASTSTORE_QUOTA_REQUESTS_PER_MIN = '11';
    process.env.OCS_QUOTA_REQUESTS_PER_5H = '1234';
    const defaults = quotaDefaults();
    assert.equal(defaults.base.requestsPer5h, 2_100);
    assert.equal(defaults.base.requestsPerDay, 10_080);
    assert.equal(defaults.ocs.requestsPerMin, 9);
    assert.equal(defaults.ocs.requestsPer5h, 1_234);
    assert.equal(defaults.ocs.requestsPerDay, 12_960);
    assert.equal(defaults.faststore.requestsPer5h, 3_300);
    assert.equal(defaults.faststore.requestsPerDay, 15_840);
  });

  it('clamps the OCS tenant-byte default to 1 KiB..1 TiB', () => {
    process.env.STORAGE_TENANT_QUOTA_BYTES = '1';
    assert.equal(quotaDefaults().ocs.storageQuotaBytes, 1_024);
    process.env.STORAGE_TENANT_QUOTA_BYTES = String(1024 ** 4 + 1);
    assert.equal(quotaDefaults().ocs.storageQuotaBytes, 1024 ** 4);
    process.env.STORAGE_TENANT_QUOTA_BYTES = 'invalid';
    assert.equal(quotaDefaults().ocs.storageQuotaBytes, 5 * 1024 ** 3);
  });
});

describe('organization quota overrides', () => {
  it('returns effective values for every supported service', async () => {
    const orgId = randomUUID();
    const quotas = await effectiveQuotas(orgId);
    assert.deepEqual(Object.keys(quotas), QUOTA_SERVICES);
    assert.equal(quotas.base.requestsPerMin, 120);
    assert.equal(quotas.ocs.storageQuotaBytes, 5 * 1024 ** 3);
    assert.equal(quotas.faststore.storageQuotaBytes, null);
  });

  it('preserves sparse OCS updates, unlimited and explicit storage inheritance', async () => {
    const orgId = randomUUID();
    await upsertOrgQuota(orgId, 'ocs', {
      requestsPerMin: 5, storageQuotaBytes: 1_024, unlimited: true,
    }, 'quota-test');
    const sparse = await upsertOrgQuota(orgId, 'ocs', { requestsPerDay: 7 }, 'quota-test');
    assert.equal(sparse.requests_per_min, 5);
    assert.equal(sparse.storage_quota_bytes, 1_024);
    assert.equal(sparse.unlimited, true);
    const effective = await getEffectiveQuota(orgId, 'ocs');
    assert.equal(effective.requestsPerDay, 7);
    assert.equal(effective.storageQuotaBytes, 1_024);
    assert.equal(effective.overrides.storageQuotaBytes, true);
    assert.equal(effective.unlimited, true);

    await upsertOrgQuota(orgId, 'ocs', { storageQuotaBytes: null, unlimited: false }, 'quota-test');
    const inherited = await getEffectiveQuota(orgId, 'ocs');
    assert.equal(inherited.storageQuotaBytes, 5 * 1024 ** 3);
    assert.equal(inherited.overrides.storageQuotaBytes, false);
    assert.equal(inherited.requestsPerMin, 5, 'clearing storage must not clear unrelated sparse fields');
    assert.equal(inherited.unlimited, false);
    assert.equal(await deleteOrgQuota(orgId, 'ocs'), true);
  });
});
