// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */

export const QUOTA_SERVICES = ['ai', 'inference', 'workflow', 'base', 'ocs', 'faststore'];

export const QUOTA_FIELDS = [
  ['requestsPerMin', 'requests_per_min', 'Requests/min'],
  ['requestsPer5h', 'requests_per_5h', 'Requests/5h'],
  ['requestsPerDay', 'requests_per_day', 'Requests/day'],
  ['tokensPerDay', 'tokens_per_day', 'Tokens/day'],
  ['executionsPerHour', 'executions_per_hour', 'Flow exec/hour'],
  ['concurrentExecutions', 'concurrent_executions', 'Concurrent flows'],
  ['storageQuotaBytes', 'storage_quota_bytes', 'Storage bytes'],
];

export function quotaFieldApplies(service, field) {
  if (field === 'tokens_per_day') field = 'tokensPerDay';
  if (field === 'executions_per_hour') field = 'executionsPerHour';
  if (field === 'concurrent_executions') field = 'concurrentExecutions';
  if (field === 'storage_quota_bytes') field = 'storageQuotaBytes';
  if (field === 'tokensPerDay') return service === 'ai' || service === 'inference';
  if (field === 'executionsPerHour' || field === 'concurrentExecutions') return service === 'workflow';
  if (field === 'storageQuotaBytes') return service === 'ocs';
  return true;
}

export function formatQuotaBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes)) return '–';
  if (bytes < 1024) return `${bytes.toLocaleString()} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes < 1024 ** 4) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  return `${(bytes / 1024 ** 4).toFixed(2)} TiB`;
}

export function formatQuotaValue(value, field) {
  if (value == null) return 'Unlimited';
  return field === 'storageQuotaBytes' ? formatQuotaBytes(value) : Number(value).toLocaleString();
}

export function quotaUsed(quota, field) {
  if (!quotaFieldApplies(quota?.service, field)) return null;
  const raw = quota?.usage?.[field];
  if (raw == null) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function quotaPercent(quota, field) {
  const used = quotaUsed(quota, field);
  const limit = Number(quota?.[field]);
  if (used == null || !Number.isFinite(limit) || limit <= 0) return null;
  return (used / limit) * 100;
}

export function quotaFromRaw(row, defaults = {}) {
  const service = row?.service;
  const quota = { service, unlimited: row?.unlimited === true, usage: row?.usage, overrides: {} };
  for (const [field, rawField] of QUOTA_FIELDS) {
    quota[field] = row?.[rawField] ?? defaults?.[service]?.[field] ?? null;
    quota.overrides[field] = row?.[rawField] != null;
  }
  return quota;
}

/** Only changed, applicable dimensions are sent; empty explicitly clears an override. */
export function changedQuotaFields(form, rawQuota, service) {
  const value = (input) => (String(input ?? '').trim() === '' ? null : Number(String(input).trim()));
  return Object.fromEntries(QUOTA_FIELDS
    .filter(([field, rawField]) => quotaFieldApplies(service, field)
      && form[field] !== undefined
      && (rawQuota?.[rawField] ?? null) !== value(form[field]))
    .map(([field]) => [field, value(form[field])]));
}
