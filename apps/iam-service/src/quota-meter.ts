// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import { randomUUID } from 'node:crypto';
import Redis, { type RedisOptions } from 'ioredis';
import { isQuotaService, type QuotaService, type QuotaUsage } from './quotas';

export const QUOTA_WINDOWS = ['minute', 'fiveHour', 'day'] as const;
export type QuotaWindow = (typeof QUOTA_WINDOWS)[number];

export interface QuotaLimits {
  minute: number;
  fiveHour: number;
  day: number;
}

export interface QuotaCheckResult {
  allowed: boolean;
  window: QuotaWindow;
  count: number;
  limit: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface QuotaCheckInput {
  subject: string;
  service: QuotaService;
  limits: QuotaLimits;
}

interface WindowBucket {
  window: QuotaWindow;
  bucket: string;
  resetAtSeconds: number;
  ttlSeconds: number;
}

/** Fixed UTC/epoch windows; never sliding windows and never process-local time. */
export function quotaWindows(nowMs = Date.now()): WindowBucket[] {
  const now = Number.isFinite(nowMs) ? Math.floor(nowMs / 1000) : Math.floor(Date.now() / 1000);
  const minute = Math.floor(now / 60) * 60;
  const fiveHour = Math.floor(now / 18_000) * 18_000;
  const day = new Date(now * 1000);
  day.setUTCHours(0, 0, 0, 0);
  const dayStart = Math.floor(day.getTime() / 1000);
  return [
    { window: 'minute', bucket: String(minute), resetAtSeconds: minute + 60, ttlSeconds: minute + 61 - now },
    { window: 'fiveHour', bucket: String(fiveHour), resetAtSeconds: fiveHour + 18_000, ttlSeconds: fiveHour + 18_001 - now },
    {
      window: 'day',
      bucket: day.toISOString().slice(0, 10),
      resetAtSeconds: dayStart + 86_400,
      ttlSeconds: dayStart + 86_401 - now,
    },
  ];
}

export function quotaKeys(input: Pick<QuotaCheckInput, 'subject' | 'service'>, nowMs?: number): string[] {
  return quotaWindows(nowMs).map(({ window, bucket }) =>
    `quota:v1:${input.service}:${input.subject}:${window}:${bucket}`);
}

/**
 * All three counters are read and checked before any INCR. A rejected request
 * therefore consumes no budget in any window. Accepted requests increment all
 * three and refresh TTLs in the same atomic Valkey operation.
 *
 * ARGV: limits[1..3], ttls[4..6], reset epochs[7..9], now epoch[10].
 */
export const QUOTA_CHECK_LUA = `
local counts = {}
local denied = nil
local denied_ratio = -1
for i = 1, 3 do
  local count = tonumber(redis.call('GET', KEYS[i]) or '0')
  local limit = tonumber(ARGV[i])
  counts[i] = count
  if count >= limit then
    local ratio = count / limit
    local reset = tonumber(ARGV[6 + i])
    if denied == nil or ratio > denied_ratio or (ratio == denied_ratio and reset < tonumber(ARGV[6 + denied])) then
      denied = i
      denied_ratio = ratio
    end
  end
end
if denied ~= nil then
  local retry = math.max(1, tonumber(ARGV[6 + denied]) - tonumber(ARGV[10]))
  return {0, denied - 1, counts[denied], ARGV[denied], retry, ARGV[6 + denied]}
end
local selected = 1
local selected_ratio = -1
for i = 1, 3 do
  local count = redis.call('INCR', KEYS[i])
  redis.call('EXPIRE', KEYS[i], ARGV[3 + i])
  counts[i] = count
  local ratio = count / tonumber(ARGV[i])
  local reset = tonumber(ARGV[6 + i])
  if ratio > selected_ratio or (ratio == selected_ratio and reset < tonumber(ARGV[6 + selected])) then
    selected = i
    selected_ratio = ratio
  end
end
return {1, selected - 1, counts[selected], ARGV[selected], 0, ARGV[6 + selected]}
`;

export const STORAGE_RESERVATION_MAX_DELTA_BYTES = 1024 ** 4;

export interface StorageQuotaReservationInput {
  orgId: string;
  delta: number;
  observedUsed: number;
}

export interface StorageQuotaReservationResult {
  allowed: boolean;
  unlimited: boolean;
  usedBytes: number;
  quotaBytes: number;
}

export function storageQuotaKey(orgId: string): string {
  return `quota:v1:ocs:${orgId}:storageBytes`;
}

export const STORAGE_LOCK_DEFAULT_TTL_SECONDS = 60;
export const STORAGE_LOCK_MIN_TTL_SECONDS = 5;
export const STORAGE_LOCK_MAX_TTL_SECONDS = 120;

export interface StorageLockInput {
  orgId: string;
  keyHash: string;
  token: string;
}

export interface StorageLockAcquireInput extends StorageLockInput {
  ttlSeconds: number;
}

export type StorageLockAcquireResult =
  | { acquired: true; token: string; expiresAt: string }
  | { acquired: false; retryAfterSeconds: number };

export function storageLockKey(orgId: string, keyHash: string): string {
  return `quota:v1:ocs:${orgId}:mutex:${keyHash}`;
}

/**
 * Acquire and expiry/retry metadata are one atomic Valkey operation. SET NX PX
 * ensures only one caller owns the key; TIME + PTTL derive the expiry from the
 * store clock rather than the caller's potentially skewed wall clock.
 *
 * ARGV: owner token, TTL in milliseconds.
 */
export const STORAGE_LOCK_ACQUIRE_LUA = `
local acquired = redis.call('SET', KEYS[1], ARGV[1], 'NX', 'PX', ARGV[2])
if not acquired then
  local pttl = redis.call('PTTL', KEYS[1])
  local retry = 1
  if pttl > 0 then
    retry = math.ceil(pttl / 1000)
  elseif pttl == -1 then
    retry = math.ceil(tonumber(ARGV[2]) / 1000)
  end
  return {0, tostring(retry)}
end
local now = redis.call('TIME')
local nowMs = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  return redis.error_reply('quota_store_invalid_response')
end
return {1, ARGV[1], string.format('%.0f', nowMs + pttl)}
`;

/** Compare-and-delete: a stale or wrong owner can never release the lock. */
export const STORAGE_LOCK_RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * One persistent counter covers the organization namespace and every account
 * namespace. The first writer seeds it from OCS's aggregate observed usage;
 * later writers ignore observedUsed so concurrent reservations cannot reset
 * accounting. All arithmetic and the limit check happen inside Valkey.
 *
 * ARGV: observedUsed, delta, effective quota. Byte values are returned as
 * decimal strings because Lua's default number formatting can lose precision
 * near Number.MAX_SAFE_INTEGER.
 */
export const STORAGE_RESERVE_LUA = `
local stored = redis.call('GET', KEYS[1])
local used
if stored then
  used = tonumber(stored)
  if not used or used < 0 or used > 9007199254740991 or used ~= math.floor(used) then
    return redis.error_reply('quota_store_invalid_response')
  end
else
  used = tonumber(ARGV[1])
  if not used or used < 0 or used > 9007199254740991 or used ~= math.floor(used) then
    return redis.error_reply('quota_store_invalid_response')
  end
  redis.call('SET', KEYS[1], string.format('%.0f', used))
end
local delta = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local nextUsed = used + delta
if nextUsed < 0 then
  nextUsed = 0
end
-- Storage accounting is durable and must never inherit a short request TTL.
redis.call('PERSIST', KEYS[1])
if delta > 0 and nextUsed > limit then
  return {0, string.format('%.0f', used), ARGV[3]}
end
redis.call('SET', KEYS[1], string.format('%.0f', nextUsed))
return {1, string.format('%.0f', nextUsed), ARGV[3]}
`;

export interface ExecutionLimits {
  hour: number;
  concurrent: number;
}

export interface ExecutionAdmissionInput {
  subject: string;
  limits: ExecutionLimits;
}

export interface ExecutionAdmissionResult {
  allowed: boolean;
  window: 'hour' | 'concurrent';
  count: number;
  limit: number;
  retryAfterSeconds: number;
  resetAt: string | null;
  token: string | null;
}

export function executionKeys(subject: string, nowSeconds: number): [string, string] {
  const hour = Math.floor(nowSeconds / 3600) * 3600;
  return [
    `quota:v1:workflow:${subject}:executionHour:${hour}`,
    `quota:v1:workflow:${subject}:concurrent`,
  ];
}

/** Atomic hourly + in-flight execution admission. The concurrent key is a sorted
 *  set of opaque lease tokens; stale leases expire after five minutes so a lost
 *  release cannot permanently consume capacity. */
export const EXECUTION_ADMIT_LUA = `
local hourCount = tonumber(redis.call('GET', KEYS[1]) or '0')
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[5])
local concurrentCount = redis.call('ZCARD', KEYS[2])
local hourLimit = tonumber(ARGV[1])
local concurrentLimit = tonumber(ARGV[2])
if hourCount >= hourLimit then
  local retry = math.max(1, tonumber(ARGV[4]) - tonumber(ARGV[5]))
  return {0, 0, hourCount, ARGV[1], retry, ARGV[4], ''}
end
if concurrentCount >= concurrentLimit then
  return {0, 1, concurrentCount, ARGV[2], 60, 0, ''}
end
hourCount = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('ZADD', KEYS[2], tonumber(ARGV[5]) + tonumber(ARGV[7]), ARGV[6])
return {1, 0, hourCount, ARGV[1], 0, ARGV[4], ARGV[6]}
`;

export const EXECUTION_RELEASE_LUA = `return redis.call('ZREM', KEYS[1], ARGV[1])`;

export interface QuotaUsageInput {
  orgId: string;
  service: QuotaService;
}

export function emptyQuotaUsage(): QuotaUsage {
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

/**
 * Read the same fixed-window keys as admission without changing them. The
 * concurrent sorted set is counted without pruning: admission removes leases
 * whose score is <= now, so only scores above now are still in flight.
 *
 * ARGV: concurrent key index (0 when absent), nullable key index (0 when
 * absent), current epoch seconds. Request counters default to zero, while a
 * missing OCS storageBytes key remains unknown instead of claiming zero usage.
 */
export const QUOTA_USAGE_READ_LUA = `
local concurrentIndex = tonumber(ARGV[1])
local nullableIndex = tonumber(ARGV[2])
local values = {}
for i = 1, #KEYS do
  if i == concurrentIndex then
    values[i] = redis.call('ZCOUNT', KEYS[i], '(' .. ARGV[3], '+inf')
  else
    local value = redis.call('GET', KEYS[i])
    if value then
      values[i] = value
    elseif i == nullableIndex then
      values[i] = ''
    else
      values[i] = '0'
    end
  end
end
return values
`;

function quotaUsageCount(value: unknown): number {
  const count = typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : value;
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
    throw new Error('quota_store_invalid_response');
  }
  return count;
}

export interface QuotaRedis {
  eval(script: string, keyCount: number, ...args: Array<string | number>): Promise<unknown>;
  readonly status: string;
}

export interface QuotaMeterHealth {
  configured: boolean;
  status: string;
  checks: number;
  allowed: number;
  denied: number;
  unavailable: number;
  lastErrorAt: string | null;
}

export class QuotaMeter {
  private readonly counters = {
    checks: 0, allowed: 0, denied: 0, unavailable: 0, lastErrorAt: null as string | null,
  };
  constructor(private readonly redis: QuotaRedis | null) {}

  health(): QuotaMeterHealth {
    return {
      configured: !!this.redis,
      status: this.redis?.status || 'disabled',
      checks: this.counters.checks,
      allowed: this.counters.allowed,
      denied: this.counters.denied,
      unavailable: this.counters.unavailable,
      lastErrorAt: this.counters.lastErrorAt,
    };
  }

  async check(input: QuotaCheckInput, nowMs?: number): Promise<QuotaCheckResult> {
    this.counters.checks++;
    try {
      if (!this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
      // Capture once: bucket keys, TTLs, reset metadata and Lua ARGV must all
      // describe the same instant, including at minute/5h/UTC-day boundaries.
      const nowSeconds = Math.floor((nowMs ?? Date.now()) / 1000);
      const windows = quotaWindows(nowSeconds * 1000);
      const keys = quotaKeys(input, nowSeconds * 1000);
      const limits = [input.limits.minute, input.limits.fiveHour, input.limits.day];
      const args = [
        ...limits,
        ...windows.map((window) => window.ttlSeconds),
        ...windows.map((window) => window.resetAtSeconds),
        nowSeconds,
      ];
      const raw = await this.redis.eval(QUOTA_CHECK_LUA, keys.length, ...keys, ...args.map(String));
      if (!Array.isArray(raw) || raw.length !== 6) throw new Error('quota_store_invalid_response');
      const allowed = Number(raw[0]) === 1;
      const index = Number(raw[1]);
      const window = QUOTA_WINDOWS[index];
      if (!window) throw new Error('quota_store_invalid_response');
      if (allowed) this.counters.allowed++;
      else this.counters.denied++;
      return {
        allowed,
        window,
        count: Number(raw[2]),
        limit: Number(raw[3]),
        retryAfterSeconds: Number(raw[4]),
        resetAt: new Date(Number(raw[5]) * 1000).toISOString(),
      };
    } catch (error) {
      this.counters.unavailable++;
      this.counters.lastErrorAt = new Date().toISOString();
      throw error;
    }
  }

  /** Read-only usage lookup. Missing counters are zero; an unavailable or
   * malformed store returns null so quota read APIs can degrade gracefully. */
  async readUsage(input: QuotaUsageInput, nowMs?: number): Promise<QuotaUsage | null> {
    if (typeof input.orgId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.orgId)
      || typeof input.service !== 'string' || !isQuotaService(input.service)) return null;
    try {
      if (!this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
      // Capture once so every service/window describes the same instant even
      // when a read straddles a minute, five-hour or UTC-day boundary.
      const nowSeconds = Math.floor((nowMs ?? Date.now()) / 1000);
      const subject = `org:${input.orgId}`;
      const keys = quotaKeys({ subject, service: input.service }, nowSeconds * 1000);
      let concurrentIndex = 0;
      if (input.service === 'workflow') {
        keys.push(...executionKeys(subject, nowSeconds));
        concurrentIndex = keys.length;
      }
      const storageIndex = input.service === 'ocs' ? keys.length + 1 : 0;
      if (storageIndex) keys.push(storageQuotaKey(input.orgId));
      const raw = await this.redis.eval(
        QUOTA_USAGE_READ_LUA,
        keys.length,
        ...keys,
        String(concurrentIndex),
        String(storageIndex),
        String(nowSeconds),
      );
      if (!Array.isArray(raw) || raw.length !== keys.length) throw new Error('quota_store_invalid_response');
      const usage = emptyQuotaUsage();
      usage.requestsPerMin = quotaUsageCount(raw[0]);
      usage.requestsPer5h = quotaUsageCount(raw[1]);
      usage.requestsPerDay = quotaUsageCount(raw[2]);
      if (input.service === 'workflow') {
        usage.executionsPerHour = quotaUsageCount(raw[3]);
        usage.concurrentExecutions = quotaUsageCount(raw[4]);
      }
      if (input.service === 'ocs' && raw[3] !== '') usage.storageQuotaBytes = quotaUsageCount(raw[3]);
      return usage;
    } catch {
      return null;
    }
  }

  async acquireStorageLock(input: StorageLockAcquireInput): Promise<StorageLockAcquireResult> {
    if (!validateStorageLockAcquire(input)
      || !this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
    const raw = await this.redis.eval(
      STORAGE_LOCK_ACQUIRE_LUA,
      1,
      storageLockKey(input.orgId, input.keyHash),
      input.token,
      String(input.ttlSeconds * 1000),
    );
    if (!Array.isArray(raw)) throw new Error('quota_store_invalid_response');
    const acquired = Number(raw[0]);
    if (acquired === 0 && raw.length === 2) {
      const retryAfterSeconds = Number(raw[1]);
      if (!Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds < 1) {
        throw new Error('quota_store_invalid_response');
      }
      return { acquired: false, retryAfterSeconds };
    }
    const expiresAtMs = Number(raw[2]);
    if (acquired !== 1 || raw.length !== 3 || raw[1] !== input.token
      || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0
      || !Number.isFinite(new Date(expiresAtMs).getTime())) {
      throw new Error('quota_store_invalid_response');
    }
    return { acquired: true, token: input.token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  async releaseStorageLock(input: StorageLockInput): Promise<boolean> {
    if (!validateStorageLockRelease(input)
      || !this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
    const raw = await this.redis.eval(
      STORAGE_LOCK_RELEASE_LUA,
      1,
      storageLockKey(input.orgId, input.keyHash),
      input.token,
    );
    const released = Number(raw);
    if (released !== 0 && released !== 1) throw new Error('quota_store_invalid_response');
    return released === 1;
  }

  async reserveStorage(input: StorageQuotaReservationInput, quotaBytes: number): Promise<StorageQuotaReservationResult> {
    this.counters.checks++;
    try {
      if (!validateStorageQuotaReservation(input) || !Number.isSafeInteger(quotaBytes) || quotaBytes < 1) {
        throw new Error('invalid_storage_quota_reservation');
      }
      if (!this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
      const raw = await this.redis.eval(
        STORAGE_RESERVE_LUA,
        1,
        storageQuotaKey(input.orgId),
        String(input.observedUsed),
        String(input.delta),
        String(quotaBytes),
      );
      if (!Array.isArray(raw) || raw.length !== 3) throw new Error('quota_store_invalid_response');
      const flag = Number(raw[0]);
      const usedBytes = Number(raw[1]);
      const returnedQuota = Number(raw[2]);
      if ((flag !== 0 && flag !== 1)
        || !Number.isSafeInteger(usedBytes) || usedBytes < 0
        || !Number.isSafeInteger(returnedQuota) || returnedQuota !== quotaBytes
        || (flag === 1 && input.delta > 0 && usedBytes > quotaBytes)) {
        throw new Error('quota_store_invalid_response');
      }
      const allowed = flag === 1;
      if (allowed) this.counters.allowed++;
      else this.counters.denied++;
      return { allowed, unlimited: false, usedBytes, quotaBytes };
    } catch (error) {
      this.counters.unavailable++;
      this.counters.lastErrorAt = new Date().toISOString();
      throw error;
    }
  }

  async admitExecution(input: ExecutionAdmissionInput, nowMs?: number): Promise<ExecutionAdmissionResult> {
    if (!this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
    const nowSeconds = Math.floor((nowMs ?? Date.now()) / 1000);
    const hourStart = Math.floor(nowSeconds / 3600) * 3600;
    const resetAtSeconds = hourStart + 3600;
    const keys = executionKeys(input.subject, nowSeconds);
    const token = randomUUID();
    const raw = await this.redis.eval(
      EXECUTION_ADMIT_LUA,
      keys.length,
      ...keys,
      String(input.limits.hour),
      String(input.limits.concurrent),
      String(resetAtSeconds + 1 - nowSeconds),
      String(resetAtSeconds),
      String(nowSeconds),
      token,
      '300',
    );
    if (!Array.isArray(raw) || raw.length !== 7) throw new Error('quota_store_invalid_response');
    const allowed = Number(raw[0]) === 1;
    const window = Number(raw[1]) === 1 ? 'concurrent' : 'hour';
    const reset = Number(raw[5]);
    return {
      allowed,
      window,
      count: Number(raw[2]),
      limit: Number(raw[3]),
      retryAfterSeconds: Number(raw[4]),
      resetAt: reset > 0 ? new Date(reset * 1000).toISOString() : null,
      token: allowed ? String(raw[6]) : null,
    };
  }

  async releaseExecution(subject: string, token: string): Promise<boolean> {
    if (!this.redis || this.redis.status !== 'ready') throw new Error('quota_store_unavailable');
    const [, concurrentKey] = executionKeys(subject, Math.floor(Date.now() / 1000));
    const removed = await this.redis.eval(EXECUTION_RELEASE_LUA, 1, concurrentKey, token);
    return Number(removed) > 0;
  }
}

let shared: QuotaMeter | null = null;

export function createQuotaRedis(url: string): Redis {
  const options: RedisOptions = {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 1_000,
    commandTimeout: 1_500,
    // Reconnect forever with a capped backoff. A transient outage must not
    // permanently leave the process on local-minute fallback.
    retryStrategy: (times) => Math.min(100 * 2 ** Math.min(times, 5), 2_000),
  };
  return new Redis(url, options);
}

/** Lazy so tests/dev can import IAM without opening a Valkey connection. */
export function getQuotaMeter(): QuotaMeter {
  if (shared) return shared;
  const url = (process.env.IAM_QUOTA_VALKEY_URL || process.env.VALKEY_URL || process.env.REDIS_URL || '').trim();
  if (!url) {
    shared = new QuotaMeter(null);
    return shared;
  }
  const redis = createQuotaRedis(url);
  redis.on('error', () => console.warn(JSON.stringify({ event: 'iam_quota_valkey_error', status: redis.status })));
  redis.on('ready', () => console.info(JSON.stringify({ event: 'iam_quota_valkey_ready' })));
  void redis.connect().catch(() => undefined);
  shared = new QuotaMeter(redis);
  return shared;
}

export function getQuotaMeterHealth(): QuotaMeterHealth {
  return getQuotaMeter().health();
}

export function validateExecutionAdmission(body: unknown): ExecutionAdmissionInput | null {
  if (!body || typeof body !== 'object') return null;
  const value = body as Record<string, unknown>;
  if (typeof value.subject !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value.subject)) return null;
  if (!value.limits || typeof value.limits !== 'object') return null;
  const limits = value.limits as Record<string, unknown>;
  const positive = (input: unknown, max: number): input is number =>
    typeof input === 'number' && Number.isInteger(input) && input >= 1 && input <= max;
  if (!positive(limits.hour, 1_000_000) || !positive(limits.concurrent, 1_000)) return null;
  return { subject: value.subject, limits: { hour: limits.hour, concurrent: limits.concurrent } };
}

export function validateQuotaCheck(body: unknown): QuotaCheckInput | null {
  if (!body || typeof body !== 'object') return null;
  const value = body as Record<string, unknown>;
  if (typeof value.subject !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(value.subject)) return null;
  if (typeof value.service !== 'string' || !isQuotaService(value.service)) return null;
  if (!value.limits || typeof value.limits !== 'object') return null;
  const limits = value.limits as Record<string, unknown>;
  const positive = (input: unknown, max: number): input is number =>
    typeof input === 'number' && Number.isInteger(input) && input >= 1 && input <= max;
  if (!positive(limits.minute, 100_000) || !positive(limits.fiveHour, 1_000_000_000) || !positive(limits.day, 1_000_000_000)) return null;
  return { subject: value.subject, service: value.service, limits: { minute: limits.minute, fiveHour: limits.fiveHour, day: limits.day } };
}

export function validateStorageQuotaReservation(body: unknown): StorageQuotaReservationInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  if (typeof value.orgId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.orgId)) return null;
  if (typeof value.delta !== 'number' || !Number.isSafeInteger(value.delta)
    || Math.abs(value.delta) > STORAGE_RESERVATION_MAX_DELTA_BYTES) return null;
  if (typeof value.observedUsed !== 'number' || !Number.isSafeInteger(value.observedUsed) || value.observedUsed < 0) return null;
  return { orgId: value.orgId, delta: value.delta, observedUsed: value.observedUsed };
}

function validateStorageLock(body: unknown): StorageLockInput | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const value = body as Record<string, unknown>;
  if (typeof value.orgId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.orgId)
    || typeof value.keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(value.keyHash)
    || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(value.token)) return null;
  return { orgId: value.orgId, keyHash: value.keyHash, token: value.token };
}

export function validateStorageLockAcquire(body: unknown): StorageLockAcquireInput | null {
  const input = validateStorageLock(body);
  if (!input) return null;
  const value = body as Record<string, unknown>;
  const ttlSeconds = value.ttlSeconds === undefined ? STORAGE_LOCK_DEFAULT_TTL_SECONDS : value.ttlSeconds;
  if (typeof ttlSeconds !== 'number' || !Number.isInteger(ttlSeconds)
    || ttlSeconds < STORAGE_LOCK_MIN_TTL_SECONDS || ttlSeconds > STORAGE_LOCK_MAX_TTL_SECONDS) return null;
  return { ...input, ttlSeconds };
}

export function validateStorageLockRelease(body: unknown): StorageLockInput | null {
  return validateStorageLock(body);
}
