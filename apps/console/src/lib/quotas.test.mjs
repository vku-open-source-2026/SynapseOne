// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { QUOTA_SERVICES, changedQuotaFields, formatQuotaBytes, quotaFieldApplies, quotaFromRaw, quotaPercent, quotaUsed } from './quotas.js';

describe('organization quota dimensions', () => {
  it('covers all centrally metered services', () => {
    assert.deepEqual(QUOTA_SERVICES, ['ai', 'inference', 'workflow', 'base', 'ocs', 'faststore']);
    for (const service of QUOTA_SERVICES) {
      assert.equal(quotaFieldApplies(service, 'requestsPerMin'), true);
      assert.equal(quotaFieldApplies(service, 'requestsPer5h'), true);
      assert.equal(quotaFieldApplies(service, 'requestsPerDay'), true);
    }
  });

  it('marks token, execution and storage dimensions not applicable outside their service', () => {
    for (const service of QUOTA_SERVICES) {
      assert.equal(quotaFieldApplies(service, 'tokensPerDay'), service === 'ai' || service === 'inference');
      assert.equal(quotaFieldApplies(service, 'executionsPerHour'), service === 'workflow');
      assert.equal(quotaFieldApplies(service, 'concurrentExecutions'), service === 'workflow');
      assert.equal(quotaFieldApplies(service, 'storageQuotaBytes'), service === 'ocs');
      assert.equal(quotaFieldApplies(service, 'storage_quota_bytes'), service === 'ocs');
      assert.equal(quotaFieldApplies(service, 'tokens_per_day'), service === 'ai' || service === 'inference');
      assert.equal(quotaFieldApplies(service, 'executions_per_hour'), service === 'workflow');
      assert.equal(quotaFieldApplies(service, 'concurrent_executions'), service === 'workflow');
    }
  });

  it('preserves sparse updates and allows OCS storage to be cleared explicitly', () => {
    const raw = { requests_per_min: 120, requests_per_5h: null, storage_quota_bytes: 5 * 1024 ** 3 };
    assert.deepEqual(changedQuotaFields({ requestsPerMin: '120', requestsPer5h: '', storageQuotaBytes: '' }, raw, 'ocs'), {
      storageQuotaBytes: null,
    });
    assert.deepEqual(changedQuotaFields({ requestsPerMin: '240', requestsPer5h: '', storageQuotaBytes: '' }, raw, 'ocs'), {
      requestsPerMin: 240,
      storageQuotaBytes: null,
    });
  });

  it('never sends non-applicable dimensions in sparse updates', () => {
    const patch = changedQuotaFields({ tokensPerDay: '10', storageQuotaBytes: '1024', requestsPerMin: '120' }, { requests_per_min: 120 }, 'base');
    assert.deepEqual(patch, {});
    assert.deepEqual(changedQuotaFields({ requestsPerMin: '240' }, { requests_per_min: 120, storage_quota_bytes: 1024 }, 'ocs'), {
      requestsPerMin: 240,
    });
  });

  it('computes usage percentages only for applicable finite dimensions', () => {
    const quota = { service: 'ocs', requestsPerMin: 60, storageQuotaBytes: 1024, usage: { requestsPerMin: 30, storageQuotaBytes: 512, tokensPerDay: 10 } };
    assert.equal(quotaUsed(quota, 'requestsPerMin'), 30);
    assert.equal(quotaPercent(quota, 'requestsPerMin'), 50);
    assert.equal(quotaPercent(quota, 'storageQuotaBytes'), 50);
    assert.equal(quotaUsed(quota, 'tokensPerDay'), null);
    assert.equal(quotaPercent({ ...quota, usage: { requestsPerMin: null } }, 'requestsPerMin'), null);
  });

  it('combines raw overrides with defaults and usage for admin tables', () => {
    const raw = { service: 'ocs', requests_per_min: 60, storage_quota_bytes: null, unlimited: false, usage: { requestsPerMin: 30 } };
    const quota = quotaFromRaw(raw, { ocs: { requestsPerMin: 120, requestsPer5h: 36_000, requestsPerDay: 172_800, storageQuotaBytes: 5 * 1024 ** 3 } });
    assert.equal(quota.requestsPerMin, 60);
    assert.equal(quota.requestsPer5h, 36_000);
    assert.equal(quota.storageQuotaBytes, 5 * 1024 ** 3);
    assert.equal(quota.overrides.requestsPerMin, true);
    assert.equal(quota.overrides.storageQuotaBytes, false);
    assert.equal(quotaPercent(quota, 'requestsPerMin'), 50);
  });

  it('formats the full OCS byte range without losing precision', () => {
    assert.equal(formatQuotaBytes(1024), '1.0 KiB');
    assert.equal(formatQuotaBytes(5 * 1024 ** 3), '5.00 GiB');
    assert.equal(formatQuotaBytes(1024 ** 4), '1.00 TiB');
  });
});
