// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from './index';
import {
  createOrganization, grantPlatformAdmin, upsertUser,
} from './db';
import { QUOTA_SERVICES, type QuotaUsage, upsertOrgQuota } from './quotas';
import { emptyQuotaUsage, type QuotaUsageInput } from './quota-meter';
import { attachQuotaUsageToItems, effectiveQuotasWithUsage } from './quota-usage';
import { signAccess, signPlatformAccess } from './tokens';
import { ingestUsageEvents } from './usage';

const usageKeys = [
  'requestsPerMin', 'requestsPer5h', 'requestsPerDay', 'tokensPerDay',
  'executionsPerHour', 'concurrentExecutions', 'storageQuotaBytes',
];

function unavailableUsage(): QuotaUsage {
  return {
    requestsPerMin: null,
    requestsPer5h: null,
    requestsPerDay: null,
    tokensPerDay: null,
    executionsPerHour: null,
    concurrentExecutions: null,
    storageQuotaBytes: null,
  };
}

describe('effective quota usage composition and API responses', () => {
  let base = '';
  let server: Server | null = null;
  let orgA = '';
  let orgB = '';
  let orgASlug = '';
  let orgBSlug = '';
  let tenantToken = '';
  let platformToken = '';
  const saved: Record<string, string | undefined> = {};
  const envKeys = [
    'NODE_ENV', 'DATABASE_URL', 'SYNAPSEONE_INTERNAL_SECRET',
    'IAM_QUOTA_VALKEY_URL', 'VALKEY_URL', 'REDIS_URL',
    'PLATFORM_ADMIN_ENABLED', 'PLATFORM_ADMIN_REQUIRE_MFA', 'SYNAPSEONE_MFA_ENABLED',
  ];

  before(async () => {
    for (const key of envKeys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    process.env.PLATFORM_ADMIN_ENABLED = 'true';
    process.env.PLATFORM_ADMIN_REQUIRE_MFA = 'false';
    process.env.SYNAPSEONE_MFA_ENABLED = 'false';

    const tenantA = await createOrganization(`quota-usage-a-${randomUUID()}`, 'Quota Usage A');
    const tenantB = await createOrganization(`quota-usage-b-${randomUUID()}`, 'Quota Usage B');
    orgA = tenantA.id;
    orgB = tenantB.id;
    orgASlug = tenantA.slug;
    orgBSlug = tenantB.slug;
    const userA = await upsertUser(orgA, `usage-a-${randomUUID()}@test.local`);
    const userB = await upsertUser(orgB, `usage-b-${randomUUID()}@test.local`);
    tenantToken = signAccess({
      sub: userA.id, email: userA.email, org: orgA, ver: Number(userA.auth_version) || 0,
    }).token;

    const platformOrg = await createOrganization(`quota-usage-platform-${randomUUID()}`, 'Quota Usage Platform', 'platform');
    const platformUser = await upsertUser(platformOrg.id, `usage-platform-${randomUUID()}@test.local`);
    await grantPlatformAdmin({ userId: platformUser.id, role: 'auditor', reason: 'quota usage test' });
    platformToken = signPlatformAccess({
      userId: platformUser.id, role: 'auditor', ver: Number(platformUser.auth_version) || 0,
    }).token;

    await ingestUsageEvents([
      {
        orgId: orgA, feature: 'ai', route: '/v1/ai/chat', method: 'POST',
        status: 200, durationMs: 1, totalTokens: 123,
      },
      {
        orgId: orgA, feature: 'inference', route: '/v1/inference/chat', method: 'POST',
        status: 200, durationMs: 1, totalTokens: 45,
      },
      {
        orgId: orgB, feature: 'ai', route: '/v1/ai/chat', method: 'POST',
        status: 200, durationMs: 1, totalTokens: 999,
      },
    ]);
    await upsertOrgQuota(orgA, 'ai', { requestsPerMin: 7 }, 'quota-usage-test');
    await upsertOrgQuota(orgA, 'workflow', { executionsPerHour: 5 }, 'quota-usage-test');
    await upsertOrgQuota(orgB, 'ai', { requestsPerMin: 9 }, 'quota-usage-test');
    await upsertOrgQuota(orgB, 'ocs', { storageQuotaBytes: 2_048 }, 'quota-usage-test');

    const app = createApp();
    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    for (const key of envKeys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function call(method: string, path: string, token?: string) {
    const response = await fetch(base + path, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: response.status, json: await response.json() as any, headers: response.headers };
  }

  it('scopes every lookup to the org and enforces service-specific applicable fields', async () => {
    const seen: QuotaUsageInput[] = [];
    const quotas = await effectiveQuotasWithUsage(orgA, {
      readUsage: async (input) => {
        seen.push(input);
        if (input.service === 'workflow') return {
          ...emptyQuotaUsage(),
          requestsPerMin: 1, requestsPer5h: 2, requestsPerDay: 3,
          tokensPerDay: 999,
          executionsPerHour: 4, concurrentExecutions: 5,
          storageQuotaBytes: 999,
        };
        if (input.service === 'ocs') return {
          ...emptyQuotaUsage(),
          requestsPerMin: 6, requestsPer5h: 7, requestsPerDay: 8,
          tokensPerDay: 999,
          executionsPerHour: 999, concurrentExecutions: 999,
          storageQuotaBytes: 1_024,
        };
        if (input.service === 'ai') return {
          ...emptyQuotaUsage(), requestsPerMin: 9, requestsPer5h: 10, requestsPerDay: 11,
        };
        return null;
      },
      readTokens: async (orgId) => orgId === orgA
        ? { tokensToday: { ai: 123, inference: 45 } }
        : { tokensToday: { ai: 999, inference: 0 } },
    });
    assert.deepEqual(seen.map((input) => input.service), QUOTA_SERVICES);
    assert.ok(seen.every((input) => input.orgId === orgA));
    assert.deepEqual(Object.keys(quotas), QUOTA_SERVICES);
    assert.equal(quotas.ai.usage.requestsPerMin, 9);
    assert.equal(quotas.ai.usage.tokensPerDay, 123);
    assert.equal(quotas.inference.usage.tokensPerDay, 45);
    assert.deepEqual(quotas.workflow.usage, {
      requestsPerMin: 1, requestsPer5h: 2, requestsPerDay: 3,
      tokensPerDay: null, executionsPerHour: 4, concurrentExecutions: 5, storageQuotaBytes: null,
    });
    assert.deepEqual(quotas.ocs.usage, {
      requestsPerMin: 6, requestsPer5h: 7, requestsPerDay: 8,
      tokensPerDay: null, executionsPerHour: null, concurrentExecutions: null, storageQuotaBytes: 1_024,
    });
    for (const service of ['base', 'faststore'] as const) {
      assert.deepEqual(quotas[service].usage, unavailableUsage());
      assert.equal(quotas[service].service, service);
      assert.equal(quotas[service].orgId, orgA);
      assert.equal(quotas[service].overridden, false);
      assert.ok(quotas[service].overrides);
    }
  });

  it('returns null token usage when the existing usage meter is unavailable', async () => {
    const quotas = await effectiveQuotasWithUsage(orgA, {
      readUsage: async () => emptyQuotaUsage(),
      readTokens: async () => { throw new Error('usage store unavailable'); },
    });
    assert.equal(quotas.ai.usage.tokensPerDay, null);
    assert.equal(quotas.inference.usage.tokensPerDay, null);
  });

  it('attaches list usage with one lookup per org/service and one token read per org', async () => {
    const items = [
      { id: 'a', org_id: orgA, service: 'ai' as const, requests_per_min: 7 },
      { id: 'b', org_id: orgA, service: 'workflow' as const, executions_per_hour: 5 },
      { id: 'c', org_id: orgB, service: 'ai' as const, requests_per_min: 9 },
    ];
    const usageReads: QuotaUsageInput[] = [];
    const tokenReads: string[] = [];
    const result = await attachQuotaUsageToItems(items, {
      readUsage: async (input) => {
        usageReads.push(input);
        return {
          ...emptyQuotaUsage(),
          requestsPerMin: input.orgId === orgA ? 2 : 3,
          requestsPer5h: 4,
          requestsPerDay: 5,
          ...(input.service === 'workflow' ? { executionsPerHour: 6, concurrentExecutions: 1 } : {}),
        };
      },
      readTokens: async (orgId) => {
        tokenReads.push(orgId);
        return { tokensToday: { ai: orgId === orgA ? 123 : 999, inference: 0 } };
      },
    });
    assert.equal(usageReads.length, 3);
    assert.deepEqual(tokenReads, [orgA, orgB]);
    assert.deepEqual(result.map((item) => item.id), ['a', 'b', 'c']);
    assert.equal(result[0].requests_per_min, 7);
    assert.equal(result[0].usage.requestsPerMin, 2);
    assert.equal(result[0].usage.tokensPerDay, 123);
    assert.equal(result[1].usage.executionsPerHour, 6);
    assert.equal(result[1].usage.tokensPerDay, null);
    assert.equal(result[2].usage.tokensPerDay, 999);
  });

  it('adds the complete usage shape to tenant quotas while preserving existing fields', async () => {
    const response = await call('GET', `/v1/orgs/${orgA}/quotas`, tenantToken);
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.json.orgId, orgA);
    assert.ok(Array.isArray(response.json.overrides));
    assert.ok(response.json.defaults.ai);
    assert.deepEqual(Object.keys(response.json.quotas), QUOTA_SERVICES);
    for (const service of QUOTA_SERVICES) {
      const quota = response.json.quotas[service];
      assert.equal(quota.service, service);
      assert.equal(quota.orgId, orgA);
      assert.deepEqual(Object.keys(quota.usage), usageKeys);
      assert.equal(quota.usage.requestsPerMin, null);
      assert.equal(quota.usage.requestsPer5h, null);
      assert.equal(quota.usage.requestsPerDay, null);
      assert.equal(quota.usage.executionsPerHour, null);
      assert.equal(quota.usage.concurrentExecutions, null);
      assert.equal(quota.usage.storageQuotaBytes, null);
    }
    assert.equal(response.json.quotas.ai.usage.tokensPerDay, 123);
    assert.equal(response.json.quotas.inference.usage.tokensPerDay, 45);
    assert.equal(response.json.quotas.workflow.usage.tokensPerDay, null);
  });

  it('adds the same usage shape to platform quotas and organization resources', async () => {
    const platform = await call('GET', `/v1/platform/orgs/${orgA}/quotas`, platformToken);
    assert.equal(platform.status, 200, JSON.stringify(platform.json));
    assert.deepEqual(platform.json.quotas.ai.usage, {
      ...unavailableUsage(), tokensPerDay: 123,
    });

    const resources = await call('GET', `/v1/platform/orgs/${orgA}/resources`, platformToken);
    assert.equal(resources.status, 200, JSON.stringify(resources.json));
    assert.ok(Array.isArray(resources.json.quotas));
    assert.ok(Array.isArray(resources.json.keyScopeOptions));
    assert.deepEqual(resources.json.quotaEffective, platform.json.quotas);
    for (const service of QUOTA_SERVICES) {
      assert.deepEqual(Object.keys(resources.json.quotaEffective[service].usage), usageKeys);
    }
  });

  it('adds usage to platform override list items without changing search or pagination', async () => {
    const query = encodeURIComponent(orgASlug);
    const first = await call('GET', `/v1/platform/quotas?q=${query}&limit=1&offset=0`, platformToken);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.total, 2);
    assert.equal(first.json.limit, 1);
    assert.equal(first.json.offset, 0);
    assert.equal(first.json.nextOffset, 1);
    assert.equal(first.json.items.length, 1);
    assert.equal(first.json.items[0].org_id, orgA);
    assert.equal(first.json.items[0].org_slug, orgASlug);
    assert.deepEqual(Object.keys(first.json.items[0].usage), usageKeys);

    const second = await call('GET', `/v1/platform/quotas?q=${query}&limit=1&offset=1`, platformToken);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.total, 2);
    assert.equal(second.json.offset, 1);
    assert.equal(second.json.nextOffset, null);
    assert.equal(second.json.items.length, 1);

    const rows = [...first.json.items, ...second.json.items];
    assert.deepEqual(rows.map((row: any) => row.service).sort(), ['ai', 'workflow']);
    const ai = rows.find((row: any) => row.service === 'ai');
    const workflow = rows.find((row: any) => row.service === 'workflow');
    assert.equal(ai.requests_per_min, 7);
    assert.equal(ai.usage.requestsPerMin, null);
    assert.equal(ai.usage.tokensPerDay, 123);
    assert.equal(workflow.executions_per_hour, 5);
    assert.equal(workflow.usage.executionsPerHour, null);
    assert.equal(workflow.usage.tokensPerDay, null);

    const other = await call('GET', `/v1/platform/quotas?service=ai&q=${encodeURIComponent(orgBSlug)}`, platformToken);
    assert.equal(other.status, 200, JSON.stringify(other.json));
    assert.equal(other.json.total, 1);
    assert.equal(other.json.items[0].org_id, orgB);
    assert.equal(other.json.items[0].usage.tokensPerDay, 999);

    assert.equal((await call('GET', `/v1/platform/quotas?q=${query}`)).status, 401);
    assert.equal((await call('GET', `/v1/platform/quotas?q=${query}`, tenantToken)).status, 403);
  });

  it('does not leak another tenant token usage and keeps authorization unchanged', async () => {
    const own = await call('GET', `/v1/orgs/${orgA}/quotas`, tenantToken);
    const other = await call('GET', `/v1/orgs/${orgB}/quotas`, tenantToken);
    assert.equal(own.json.quotas.ai.usage.tokensPerDay, 123);
    assert.equal(other.status, 403);
    assert.equal(Object.hasOwn(other.json, 'quotas'), false);

    const foreignUser = await upsertUser(orgB, `usage-b-other-${randomUUID()}@test.local`);
    const validOtherToken = signAccess({
      sub: foreignUser.id, email: foreignUser.email, org: orgB, ver: Number(foreignUser.auth_version) || 0,
    }).token;
    const otherOwn = await call('GET', `/v1/orgs/${orgB}/quotas`, validOtherToken);
    assert.equal(otherOwn.status, 200);
    assert.equal(otherOwn.json.quotas.ai.usage.tokensPerDay, 999);
    assert.equal(otherOwn.json.quotas.ai.usage.tokensPerDay === own.json.quotas.ai.usage.tokensPerDay, false);

    assert.equal((await call('GET', `/v1/orgs/${orgA}/quotas`)).status, 401);
    assert.equal((await call('GET', `/v1/platform/orgs/${orgA}/quotas`, tenantToken)).status, 403);
  });
});
