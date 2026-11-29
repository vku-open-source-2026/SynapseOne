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
import {
  QUOTA_SERVICES, effectiveQuotas, type EffectiveQuotaWithUsage, type QuotaService, type QuotaUsage,
} from './quotas';
import {
  emptyQuotaUsage, getQuotaMeter, type QuotaUsageInput,
} from './quota-meter';
import { usageMeter } from './usage';

type TokenUsage = { tokensToday: { ai: number; inference: number } };

export interface QuotaUsageDependencies {
  readUsage(input: QuotaUsageInput, nowMs?: number): Promise<QuotaUsage | null>;
  readTokens(orgId: string): Promise<TokenUsage | null>;
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usageTargetKey(input: QuotaUsageInput): string {
  return `${input.orgId}:${input.service}`;
}

function composeUsage(service: QuotaService, stored: QuotaUsage | null, tokens: TokenUsage | null | undefined): QuotaUsage {
  const value = stored || emptyQuotaUsage();
  return {
    requestsPerMin: value.requestsPerMin,
    requestsPer5h: value.requestsPer5h,
    requestsPerDay: value.requestsPerDay,
    tokensPerDay: service === 'ai'
      ? tokenCount(tokens?.tokensToday?.ai)
      : service === 'inference' ? tokenCount(tokens?.tokensToday?.inference) : null,
    executionsPerHour: service === 'workflow' ? value.executionsPerHour : null,
    concurrentExecutions: service === 'workflow' ? value.concurrentExecutions : null,
    storageQuotaBytes: service === 'ocs' ? value.storageQuotaBytes : null,
  };
}

/** Shared by single-org effective quota responses and the paginated platform
 * override table. Only requested org/service pairs are read, and token metering
 * is deduplicated per organization. */
async function usageForTargets(
  targets: QuotaUsageInput[],
  dependencies: Partial<QuotaUsageDependencies>,
): Promise<Map<string, QuotaUsage>> {
  const uniqueTargets = [...new Map(targets.map((target) => [usageTargetKey(target), target])).values()];
  if (!uniqueTargets.length) return new Map();
  const tokenOrgIds = [...new Set(uniqueTargets
    .filter((target) => target.service === 'ai' || target.service === 'inference')
    .map((target) => target.orgId))];
  const readUsage = dependencies.readUsage
    || ((input: QuotaUsageInput, nowMs?: number) => getQuotaMeter().readUsage(input, nowMs));
  const readTokens = dependencies.readTokens || ((id: string) => usageMeter(id));
  const usageNow = Date.now();
  const [tokenEntries, storedEntries] = await Promise.all([
    Promise.all(tokenOrgIds.map(async (orgId) =>
      [orgId, await readTokens(orgId).catch(() => null)] as const)),
    Promise.all(uniqueTargets.map(async (target) =>
      [usageTargetKey(target), await readUsage(target, usageNow).catch(() => null)] as const)),
  ]);
  const tokensByOrg = new Map(tokenEntries);
  const storedByTarget = new Map(storedEntries);
  const result = new Map<string, QuotaUsage>();
  for (const target of uniqueTargets) {
    const key = usageTargetKey(target);
    result.set(key, composeUsage(target.service, storedByTarget.get(key) || null, tokensByOrg.get(target.orgId)));
  }
  return result;
}

/** Enrich effective quotas for read-only Console/API views. Admission continues
 * to use getEffectiveQuota directly and never depends on usage availability. */
export async function effectiveQuotasWithUsage(
  orgId: string,
  dependencies: Partial<QuotaUsageDependencies> = {},
): Promise<Record<QuotaService, EffectiveQuotaWithUsage>> {
  const targets = QUOTA_SERVICES.map((service) => ({ orgId, service }));
  const [quotas, usage] = await Promise.all([
    effectiveQuotas(orgId),
    usageForTargets(targets, dependencies),
  ]);
  const result = {} as Record<QuotaService, EffectiveQuotaWithUsage>;
  for (const service of QUOTA_SERVICES) {
    result[service] = {
      ...quotas[service],
      usage: usage.get(usageTargetKey({ orgId, service }))!,
    };
  }
  return result;
}

/** Attach usage to an already filtered/paginated override list without extra
 * quota queries or client round trips. */
export async function attachQuotaUsageToItems<T extends { org_id: string; service: QuotaService }>(
  items: T[],
  dependencies: Partial<QuotaUsageDependencies> = {},
): Promise<Array<T & { usage: QuotaUsage }>> {
  const usage = await usageForTargets(items.map((item) => ({
    orgId: item.org_id,
    service: item.service,
  })), dependencies);
  return items.map((item) => ({
    ...item,
    usage: usage.get(usageTargetKey({ orgId: item.org_id, service: item.service }))!,
  }));
}
