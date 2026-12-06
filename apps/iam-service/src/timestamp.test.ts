// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License").
 * RFC 3161 timestamp adapter and revocation policy.
 *
 * A local OpenSSL-backed TSA keeps the test hermetic: no public timestamp
 * service is contacted, but the full CMS/ASN.1 request, signature and chain
 * verification path is the production one.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './index';
import { requestTimestamp, verifyTimestamp } from './timestamp';
import { __mem } from './db';

const saved: Record<string, string | undefined> = {};
let fixtureDir = '';
let tsa: Server;
let app: Server;
let base = '';
let tsaUrl = '';
let pauseTimestamp: (() => Promise<void>) | undefined;

before(async () => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SIGNING_TSA_') || key === 'DATABASE_URL' || key === 'DATABASE_DIRECT_URL' || key === 'DATABASE_READ_URL') {
      saved[key] = process.env[key];
      if (key.startsWith('SIGNING_TSA_') || key === 'DATABASE_URL' || key === 'DATABASE_DIRECT_URL' || key === 'DATABASE_READ_URL') delete process.env[key];
    }
  }
  fixtureDir = mkdtempSync(join(tmpdir(), 'synapseone-tsa-fixture-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', join(fixtureDir, 'ca.key'),
    '-out', join(fixtureDir, 'ca.crt'), '-days', '2', '-nodes', '-subj', '/CN=Test TSA CA'], { cwd: fixtureDir, stdio: 'ignore' });
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-keyout', join(fixtureDir, 'tsa.key'),
    '-out', join(fixtureDir, 'tsa.csr'), '-nodes', '-subj', '/CN=Test TSA'], { cwd: fixtureDir, stdio: 'ignore' });
  writeFileSync(join(fixtureDir, 'tsa.ext'), [
    'basicConstraints=CA:FALSE',
    'keyUsage=digitalSignature',
    'extendedKeyUsage=critical,timeStamping',
    '',
  ].join('\n'));
  execFileSync('openssl', ['x509', '-req', '-in', join(fixtureDir, 'tsa.csr'),
    '-CA', join(fixtureDir, 'ca.crt'), '-CAkey', join(fixtureDir, 'ca.key'), '-CAcreateserial',
    '-out', join(fixtureDir, 'tsa.crt'), '-days', '2', '-extfile', join(fixtureDir, 'tsa.ext')],
  { cwd: fixtureDir, stdio: 'ignore' });
  writeFileSync(join(fixtureDir, 'serial'), '01\n');
  const dir = fixtureDir;
  writeFileSync(join(fixtureDir, 'tsa.cnf'), [
    '[ tsa ]',
    'default_tsa = tsa_config1',
    '[ tsa_config1 ]',
    `dir = ${dir}`,
    'serial = $dir/serial',
    'crypto_device = builtin',
    'signer_cert = $dir/tsa.crt',
    'certs = $dir/ca.crt',
    'signer_key = $dir/tsa.key',
    'signer_digest = sha256',
    'default_policy = 1.2.3.4.1',
    'digests = sha256, sha384, sha512',
    'accuracy = secs:1',
    'clock_precision_digits = 0',
    'ordering = yes',
    'tsa_name = no',
    'ess_cert_id_chain = yes',
    'ess_cert_id_alg = sha256',
    '',
  ].join('\n'));

  let seq = 0;
  tsa = http.createServer((req, res) => {
    if (req.url === '/unavailable') {
      res.writeHead(503).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', async () => {
      try {
        if (pauseTimestamp) await pauseTimestamp();
        seq += 1;
        const query = join(fixtureDir, `query-${seq}.tsq`);
        const reply = join(fixtureDir, `reply-${seq}.tsr`);
        writeFileSync(query, Buffer.concat(chunks));
        execFileSync('openssl', ['ts', '-reply', '-queryfile', query, '-config', join(fixtureDir, 'tsa.cnf'), '-out', reply],
          { cwd: fixtureDir, stdio: 'ignore' });
        res.writeHead(200, { 'content-type': 'application/timestamp-reply' });
        res.end(readFileSync(reply));
      } catch {
        res.writeHead(500);
        res.end('tsa failure');
      }
    });
  });
  await new Promise<void>((resolve) => tsa.listen(0, '127.0.0.1', () => resolve()));
  const tsaAddress = tsa.address();
  tsaUrl = `http://127.0.0.1:${typeof tsaAddress === 'object' && tsaAddress ? tsaAddress.port : 0}`;
  process.env.SIGNING_TSA_URL = tsaUrl;
  process.env.SIGNING_TSA_ALLOW_HTTP = 'true';
  process.env.SIGNING_TSA_CA_FILE = join(fixtureDir, 'ca.crt');
  process.env.SIGNING_TSA_REQUIRED = 'true';
  process.env.SIGNING_TSA_TIMEOUT_MS = '10000';

  const expressApp = createApp();
  await new Promise<void>((resolve) => { app = expressApp.listen(0, '127.0.0.1', () => resolve()); });
  const address = app.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

after(async () => {
  await new Promise<void>((resolve) => app.close(() => resolve()));
  await new Promise<void>((resolve) => tsa.close(() => resolve()));
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(fixtureDir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, token?: string) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}

describe('RFC 3161 adapter', () => {
  it('requests, verifies and rejects a tampered timestamp token', async () => {
    const signature = Buffer.from('detached signature bytes').toString('base64url');
    const digest = createHash('sha256').update(Buffer.from(signature, 'base64url')).digest('hex');
    const info = await requestTimestamp(signature);
    assert.equal(info.status, 'valid');
    assert.equal(info.type, 'RFC3161');
    assert.ok(info.token);
    assert.equal(info.messageImprint, `sha256:${digest}`);
    assert.ok(info.genTime);
    assert.ok(Number.isFinite(Date.parse(info.genTime!)));

    const verified = await verifyTimestamp(signature, info);
    assert.equal(verified.status, 'valid');
    assert.equal(verified.messageImprint, `sha256:${digest}`);

    const tampered = await verifyTimestamp(Buffer.from('different bytes').toString('base64url'), info);
    assert.equal(tampered.status, 'invalid');
  });
});

describe('timestamp-aware signing API', () => {
  it('keeps a timestamped signature trusted after key revocation', async () => {
    const register = await call('POST', '/v1/auth/register', {
      email: 'tsa-admin@example.com', password: 'correct horse battery staple', orgSlug: 'tsa-test',
    });
    assert.equal(register.status, 201, JSON.stringify(register.data));
    const token = register.data.accessToken as string;
    const key = await call('POST', '/v1/signing/keys', { name: 'tsa-evidence' }, token);
    assert.equal(key.status, 201, JSON.stringify(key.data));
    const signed = await call('POST', '/v1/signing/sign', {
      keyId: key.data.id, payload: { period: '2026-12', rows: 1 }, purpose: 'tsa-e2e',
    }, token);
    assert.equal(signed.status, 201, JSON.stringify(signed.data));
    assert.equal(signed.data.timestamp?.status, 'valid');
    assert.ok(signed.data.timestamp?.genTime);

    const before = await call('POST', '/v1/signing/verify', {
      envelope: signed.data, payload: { rows: 1, period: '2026-12' },
    }, token);
    assert.equal(before.status, 200, JSON.stringify(before.data));
    assert.equal(before.data.valid, true);
    assert.equal(before.data.trusted, true);
    assert.equal(before.data.timestampStatus, 'valid');

    const { timestamp, ...envelopeWithoutToken } = signed.data;
    const stripped = await call('POST', '/v1/signing/verify', { envelope: envelopeWithoutToken }, token);
    assert.equal(stripped.data.valid, true);
    assert.equal(stripped.data.trusted, false);
    assert.equal(stripped.data.timestampStatus, 'invalid');
    assert.equal(stripped.data.timestampGenTime, undefined);

    const revoked = await call('POST', `/v1/signing/keys/${key.data.id}/revoke`, { reason: 'lost key' }, token);
    assert.equal(revoked.status, 200);
    const after = await call('POST', '/v1/signing/verify', { envelope: signed.data }, token);
    assert.equal(after.status, 200, JSON.stringify(after.data));
    assert.equal(after.data.valid, true);
    assert.equal(after.data.trusted, true, 'timestamp predates revocation');
    assert.equal(after.data.keyStatus, 'revoked');
  });

  it('rejects a timestamp that was issued after the revocation time', async () => {
    const register = await call('POST', '/v1/auth/register', {
      email: 'tsa-late@example.com', password: 'correct horse battery staple', orgSlug: 'tsa-late',
    });
    assert.equal(register.status, 201, JSON.stringify(register.data));
    const token = register.data.accessToken as string;
    const key = await call('POST', '/v1/signing/keys', { name: 'tsa-late' }, token);
    const signed = await call('POST', '/v1/signing/sign', {
      keyId: key.data.id, payload: { late: true }, purpose: 'tsa-late',
    }, token);
    assert.equal(signed.status, 201, JSON.stringify(signed.data));
    const generated = Date.parse(signed.data.timestamp.genTime);
    assert.ok(Number.isFinite(generated));

    // Simulate a key that was already revoked one second before the token was
    // issued. The envelope math is valid but the timestamp is too late to
    // establish historical trust.
    const record = __mem.signingKeys.get(key.data.id);
    record.status = 'revoked';
    record.revoked_at = new Date(generated - 1000).toISOString();
    const verified = await call('POST', '/v1/signing/verify', { envelope: signed.data }, token);
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.equal(verified.data.valid, true);
    assert.equal(verified.data.trusted, false);
    assert.equal(verified.data.reason, 'timestamp_after_revocation');
  });

  it('keeps an optional TSA outage distinct from a bad token', async () => {
    process.env.SIGNING_TSA_URL = `${tsaUrl}/unavailable`;
    process.env.SIGNING_TSA_REQUIRED = 'false';
    try {
      const register = await call('POST', '/v1/auth/register', {
        email: 'tsa-outage@example.com', password: 'correct horse battery staple', orgSlug: 'tsa-outage',
      });
      assert.equal(register.status, 201);
      const token = register.data.accessToken as string;
      const key = await call('POST', '/v1/signing/keys', { name: 'tsa-outage' }, token);
      assert.equal(key.status, 201);
      const signed = await call('POST', '/v1/signing/sign', { keyId: key.data.id, payloadText: 'outage' }, token);
      assert.equal(signed.status, 201, JSON.stringify(signed.data));
      assert.equal(signed.data.timestamp.status, 'failed');
      const verified = await call('POST', '/v1/signing/verify', signed.data, token);
      assert.equal(verified.status, 200, JSON.stringify(verified.data));
      assert.equal(verified.data.timestampStatus, 'failed');
      assert.equal(verified.data.trusted, true);
    } finally {
      process.env.SIGNING_TSA_REQUIRED = 'true';
      process.env.SIGNING_TSA_URL = tsaUrl;
    }
  });

  it('does not issue a signature if the key was revoked while waiting for the TSA', async () => {
    const register = await call('POST', '/v1/auth/register', {
      email: 'tsa-race@example.com', password: 'correct horse battery staple', orgSlug: 'tsa-race',
    });
    assert.equal(register.status, 201);
    const token = register.data.accessToken as string;
    const key = await call('POST', '/v1/signing/keys', { name: 'tsa-race' }, token);
    assert.equal(key.status, 201);
    let releaseTimestamp = () => {};
    const requested = new Promise<void>((resolve) => {
      pauseTimestamp = () => new Promise<void>((release) => {
        releaseTimestamp = release;
        resolve();
      });
    });
    const signing = call('POST', '/v1/signing/sign', { keyId: key.data.id, payloadText: 'in flight' }, token);
    try {
      await Promise.race([requested, signing.then(() => assert.fail('signing finished before requesting a timestamp'))]);
      const revoked = await call('POST', `/v1/signing/keys/${key.data.id}/revoke`, { reason: 'revoked while signing' }, token);
      assert.equal(revoked.status, 200);
    } finally {
      pauseTimestamp = undefined;
      releaseTimestamp();
    }
    const result = await signing;
    assert.equal(result.status, 409, JSON.stringify(result.data));
    assert.equal(result.data.error, 'key_revoked');
    const listed = await call('GET', `/v1/signing/signatures?keyId=${key.data.id}`, undefined, token);
    assert.equal(listed.data.total, 0);
  });
});
