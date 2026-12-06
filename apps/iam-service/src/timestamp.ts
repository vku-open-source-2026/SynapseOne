// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 *
 * RFC 3161 trusted timestamps for detached signatures.
 *
 * The TSA is deliberately an external dependency: a timestamp proves that a
 * signature existed at a wall-clock time even if this server, its database or
 * its operators are later compromised. We shell out to the `openssl ts`
 * implementation because it ships an audited ASN.1/CMS parser and verifier;
 * the IAM image installs the openssl CLI explicitly.
 *
 * The timestamp is computed over the raw signature bytes. It is attached to
 * the envelope outside the signed header, so old envelopes and independent
 * verifiers remain compatible.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type TimestampStatus = 'none' | 'valid' | 'invalid' | 'failed';

export interface TimestampInfo {
  type: 'RFC3161';
  status: TimestampStatus;
  /** Base64 DER TimeStampResp, including the TSA certificate when supplied. */
  token?: string;
  genTime?: string;
  tsa?: string;
  hashAlgorithm?: string;
  messageImprint?: string;
  verifiedAt?: string;
  /** Sanitised machine code, never an upstream URL or filesystem path. */
  error?: string;
  /** PEM chain extracted from the token, for offline/LTV verification. */
  certChainPem?: string;
}

export class TimestampError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}

interface TsaCa {
  caPem: string;
  caFile?: string;
}

interface TsaConfig extends TsaCa {
  url: string;
  timeoutMs: number;
  required: boolean;
  username?: string;
  password?: string;
}

const MAX_TOKEN_BYTES = 512 * 1024;
const MAX_CHAIN_BYTES = 256 * 1024;

function envValue(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value : undefined;
}

function intValue(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.floor(parsed), min), max);
}

function normalizePem(raw: string): string {
  return raw.includes('\\n') ? raw.replace(/\\n/g, '\n') : raw;
}

function tsaCa(): TsaCa {
  const caPem = envValue('SIGNING_TSA_CA_PEM');
  const caFile = envValue('SIGNING_TSA_CA_FILE');
  if (!caPem && !caFile) {
    throw new TimestampError('tsa_ca_missing', 'SIGNING_TSA_CA_PEM or SIGNING_TSA_CA_FILE is required');
  }
  return {
    caPem: caPem ? normalizePem(caPem) : '',
    ...(caFile ? { caFile } : {}),
  };
}

function tsaConfig(): TsaConfig | null {
  const url = envValue('SIGNING_TSA_URL');
  if (!url) return null;
  const allowHttp = /^(1|true|yes|on)$/i.test(envValue('SIGNING_TSA_ALLOW_HTTP') || '');
  const localHttp = allowHttp && /^http:\/\/(?:127\.0\.0\.1|localhost)(?::|\/)/i.test(url);
  if (!/^https:\/\//i.test(url) && !localHttp) {
    throw new TimestampError('tsa_insecure_url', 'SIGNING_TSA_URL must use HTTPS');
  }
  return {
    url,
    ...tsaCa(),
    timeoutMs: intValue(envValue('SIGNING_TSA_TIMEOUT_MS'), 10_000, 1_000, 60_000),
    required: /^(1|true|yes|on)$/i.test(envValue('SIGNING_TSA_REQUIRED') || ''),
    username: envValue('SIGNING_TSA_USERNAME'),
    password: envValue('SIGNING_TSA_PASSWORD'),
  };
}

export function tsaConfigured(): boolean {
  return Boolean(envValue('SIGNING_TSA_URL'));
}

export function tsaRequired(): boolean {
  return /^(1|true|yes|on)$/i.test(envValue('SIGNING_TSA_REQUIRED') || '');
}

function authHeader(config: TsaConfig): Record<string, string> {
  if (!config.username) return {};
  const value = Buffer.from(`${config.username}:${config.password || ''}`, 'utf8').toString('base64');
  return { authorization: `Basic ${value}` };
}

function parseReplyText(text: string): { genTime?: string; tsa?: string } {
  const timestamp = text.match(/^\s*Time stamp:\s*(.+)$/im)?.[1]?.trim();
  const tsa = text.match(/^\s*TSA:\s*(.+)$/im)?.[1]?.trim();
  return {
    ...(timestamp ? { genTime: new Date(timestamp).toISOString() } : {}),
    ...(tsa && tsa.toLowerCase() !== 'unspecified' ? { tsa } : {}),
  };
}

async function caFileFor(ca: TsaCa, dir: string): Promise<string> {
  if (ca.caPem) {
    const path = join(dir, 'tsa-ca.pem');
    await writeFile(path, ca.caPem, { mode: 0o600 });
    return path;
  }
  return String(ca.caFile || process.env.SIGNING_TSA_CA_FILE);
}

async function queryFor(signatureBase64Url: string, dir: string): Promise<{ queryPath: string; digest: string }> {
  const signature = Buffer.from(String(signatureBase64Url || ''), 'base64url');
  if (!signature.length) throw new TimestampError('tsa_empty_signature');
  const digest = createHash('sha256').update(signature).digest('hex');
  const queryPath = join(dir, 'query.tsq');
  await execFileAsync('openssl', [
    'ts', '-query', '-digest', digest, '-sha256', '-cert', '-no_nonce', '-out', queryPath,
  ], { timeout: 10_000 });
  return { queryPath, digest };
}

async function verifyReply(replyPath: string, queryPath: string, caPath: string): Promise<void> {
  try {
    await execFileAsync('openssl', [
      'ts', '-verify', '-in', replyPath, '-queryfile', queryPath, '-CAfile', caPath,
    ], { timeout: 10_000 });
  } catch {
    throw new TimestampError('tsa_invalid_token');
  }
}

async function extractChain(tokenPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('openssl', [
      'pkcs7', '-inform', 'DER', '-in', tokenPath, '-print_certs',
    ], { timeout: 10_000, maxBuffer: MAX_CHAIN_BYTES });
    const pem = String(stdout || '').trim();
    return pem && pem.includes('BEGIN CERTIFICATE') ? `${pem}\n` : undefined;
  } catch {
    return undefined;
  }
}

async function inspectReply(replyPath: string, digest: string, dir: string): Promise<Omit<TimestampInfo, 'status' | 'token'>> {
  const { stdout } = await execFileAsync('openssl', [
    'ts', '-reply', '-in', replyPath, '-text',
  ], { timeout: 10_000, maxBuffer: 128 * 1024 });
  const parsed = parseReplyText(String(stdout || ''));
  if (!parsed.genTime || !Number.isFinite(Date.parse(parsed.genTime))) {
    throw new TimestampError('tsa_invalid_time');
  }
  const tokenPath = join(dir, 'token.der');
  await execFileAsync('openssl', [
    'ts', '-reply', '-in', replyPath, '-token_out', '-out', tokenPath,
  ], { timeout: 10_000 });
  const certChainPem = await extractChain(tokenPath);
  return {
    type: 'RFC3161',
    genTime: parsed.genTime,
    ...(parsed.tsa ? { tsa: parsed.tsa } : {}),
    hashAlgorithm: 'sha256',
    messageImprint: `sha256:${digest}`,
    verifiedAt: new Date().toISOString(),
    ...(certChainPem ? { certChainPem } : {}),
  };
}

/** Request and verify a timestamp for a detached signature value. */
export async function requestTimestamp(signatureBase64Url: string): Promise<TimestampInfo> {
  const config = tsaConfig();
  if (!config) return { type: 'RFC3161', status: 'none' };
  const dir = await mkdtemp(join(tmpdir(), 'synapseone-tsa-'));
  try {
    const { queryPath, digest } = await queryFor(signatureBase64Url, dir);
    const query = await readFile(queryPath);
    let response: Response;
    try {
      response = await fetch(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/timestamp-query',
          accept: 'application/timestamp-reply',
          ...authHeader(config),
        },
        body: query,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch {
      throw new TimestampError('tsa_unavailable');
    }
    if (!response.ok) throw new TimestampError('tsa_rejected');
    const replyBytes = Buffer.from(await response.arrayBuffer());
    if (!replyBytes.length || replyBytes.length > MAX_TOKEN_BYTES) {
      throw new TimestampError('tsa_invalid_token');
    }
    const replyPath = join(dir, 'reply.tsr');
    await writeFile(replyPath, replyBytes, { mode: 0o600 });
    const caPath = await caFileFor(config, dir);
    await verifyReply(replyPath, queryPath, caPath);
    const info = await inspectReply(replyPath, digest, dir);
    return { ...info, status: 'valid', token: replyBytes.toString('base64') };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Re-verify a stored timestamp token against the current signature value. */
export async function verifyTimestamp(
  signatureBase64Url: string, info?: TimestampInfo, recorded?: TimestampInfo,
): Promise<TimestampInfo> {
  if (!info?.token) {
    if (recorded?.token || recorded?.status === 'valid' || (info && ['valid', 'invalid'].includes(info.status))) {
      return { type: 'RFC3161', status: 'invalid', error: 'missing_token' };
    }
    if (recorded?.status === 'failed') {
      return { type: 'RFC3161', status: 'failed', error: recorded.error };
    }
    return { type: 'RFC3161', status: 'none' };
  }
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), 'synapseone-tsa-'));
    // Verification is offline: only the CA chain is needed. The TSA URL can
    // be removed after issuance without invalidating archived tokens.
    const ca = tsaCa();
    const { queryPath, digest } = await queryFor(signatureBase64Url, dir);
    const replyPath = join(dir, 'reply.tsr');
    await writeFile(replyPath, Buffer.from(info.token, 'base64'), { mode: 0o600 });
    const caPath = await caFileFor(ca, dir);
    await verifyReply(replyPath, queryPath, caPath);
    const inspected = await inspectReply(replyPath, digest, dir);
    return { ...inspected, status: 'valid', token: info.token };
  } catch (error) {
    const code = error instanceof TimestampError ? error.code : 'tsa_invalid_token';
    return { type: 'RFC3161', status: 'invalid', error: code };
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
