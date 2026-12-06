// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Tier-1 detached signatures: JCS, key custody and HTTP lifecycle.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { createApp } from './index';
import {
  canonicalJson, generateKeyMaterial, openPrivateKey, sealPrivateKey,
  signDigest, verifyDigest, normalizePayloadHash,
} from './signing';

let base = '';
let server: Server;
const saved: Record<string, string | undefined> = {};

before(async () => {
  for (const key of ['DATABASE_URL', 'DATABASE_DIRECT_URL', 'DATABASE_READ_URL']) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  const app = createApp();
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

after(() => new Promise<void>((resolve) => server.close(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resolve();
})));

async function call(method: string, path: string, body?: unknown, token?: string, apiKey?: string) {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data };
}

const PASSWORD = 'correct horse battery staple';

async function register(orgSlug: string, email: string): Promise<string> {
  const result = await call('POST', '/v1/auth/register', { email, password: PASSWORD, orgSlug });
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.ok(result.data.accessToken);
  return result.data.accessToken as string;
}

describe('JCS canonicalization', () => {
  it('sorts object keys by UTF-16 code units and preserves array order', () => {
    assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
    assert.equal(canonicalJson({ '\u20ac': 1, '\n': 2, A: 3 }), '{"\\n":2,"A":3,"\u20ac":1}');
    assert.equal(canonicalJson([3, 1, 2]), '[3,1,2]');
  });

  it('uses ECMAScript number and string serialization', () => {
    assert.equal(canonicalJson({ n: -0 }), '{"n":0}');
    assert.equal(canonicalJson({ n: 1e21 }), '{"n":1e+21}');
    assert.equal(canonicalJson('a\n"b"'), '"a\\n\\"b\\""');
  });

  it('rejects values JSON cannot represent and cyclic objects', () => {
    assert.throws(() => canonicalJson({ n: Number.NaN }));
    assert.throws(() => canonicalJson({ n: undefined }));
    assert.throws(() => canonicalJson({ f: () => 1 }));
    const cyclic: any = {};
    cyclic.self = cyclic;
    assert.throws(() => canonicalJson(cyclic));
  });
});

describe('key custody', () => {
  it('round-trips an AES-GCM sealed private key and detects tampering', () => {
    const material = generateKeyMaterial('ed25519');
    const sealed = sealPrivateKey(material.privateKeyPem, 'key-a');
    assert.equal(openPrivateKey(sealed, 'key-a'), material.privateKeyPem);
    assert.throws(() => openPrivateKey(sealed, 'key-b'));
    const parts = sealed.split('.');
    parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
    assert.throws(() => openPrivateKey(parts.join('.'), 'key-a'));
  });

  it('signs and verifies Ed25519, RSA-PSS and ECDSA digests', () => {
    for (const algorithm of ['ed25519', 'rsa-pss-sha256', 'ecdsa-p256-sha256'] as const) {
      const material = generateKeyMaterial(algorithm);
      const input = Buffer.from('payload');
      const signature = signDigest(algorithm, material.privateKeyPem, input);
      assert.equal(verifyDigest(algorithm, material.publicKeyPem, input, signature), true, algorithm);
      assert.equal(verifyDigest(algorithm, material.publicKeyPem, Buffer.from('tampered'), signature), false, algorithm);
    }
  });

  it('normalizes digest input and rejects malformed hashes', () => {
    assert.equal(normalizePayloadHash('A'.repeat(64)), `sha256:${'a'.repeat(64)}`);
    assert.equal(normalizePayloadHash(`sha256:${'b'.repeat(64)}`), `sha256:${'b'.repeat(64)}`);
    assert.throws(() => normalizePayloadHash('not-a-hash'));
  });
});

describe('signing HTTP API', () => {
  it('creates a key, signs JSON, verifies it and detects tampering', async () => {
    const token = await register('signing-a', 'admin-a@example.com');
    const created = await call('POST', '/v1/signing/keys', { name: 'evidence', algorithm: 'ed25519' }, token);
    assert.equal(created.status, 201, JSON.stringify(created.data));
    assert.equal(created.data.name, 'evidence');
    assert.equal(created.data.status, 'active');
    assert.ok(created.data.publicKeyPem.includes('BEGIN PUBLIC KEY'));
    assert.equal(created.data.encryptedPrivateKey, undefined);

    const signed = await call('POST', '/v1/signing/sign', {
      keyName: 'evidence',
      payload: { period: '2026-12', rows: 2, note: 'chốt kỳ' },
      purpose: 'dss-period-close',
    }, token);
    assert.equal(signed.status, 201, JSON.stringify(signed.data));
    assert.equal(signed.data.algorithm, 'ed25519');
    assert.equal(signed.data.canonicalization, 'JCS');
    assert.match(signed.data.payloadHash, /^sha256:[a-f0-9]{64}$/);
    assert.ok(signed.data.signature);

    const verified = await call('POST', '/v1/signing/verify', {
      envelope: signed.data.envelope ?? signed.data,
      payload: { note: 'chốt kỳ', rows: 2, period: '2026-12' },
    }, token);
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.equal(verified.data.valid, true);
    assert.equal(verified.data.trusted, true);

    const direct = await call('POST', '/v1/signing/verify', signed.data, token);
    assert.equal(direct.status, 200, JSON.stringify(direct.data));
    assert.equal(direct.data.valid, true);
    assert.equal(direct.data.trusted, true);

    const tampered = await call('POST', '/v1/signing/verify', {
      envelope: signed.data.envelope ?? signed.data,
      payload: { period: '2026-12', rows: 3 },
    }, token);
    assert.equal(tampered.status, 200);
    assert.equal(tampered.data.valid, false);
    assert.equal(tampered.data.reason, 'payload_mismatch');
  });

  it('supports detached file digests and exposes signatures by hash', async () => {
    const token = await register('signing-b', 'admin-b@example.com');
    const key = await call('POST', '/v1/signing/keys', { name: 'files' }, token);
    assert.equal(key.status, 201);
    const hash = 'c'.repeat(64);
    const signed = await call('POST', '/v1/signing/sign', {
      keyId: key.data.id, payloadHash: hash, payloadType: 'hash', purpose: 'file-seal',
    }, token);
    assert.equal(signed.status, 201, JSON.stringify(signed.data));
    assert.equal(signed.data.payloadHash, `sha256:${hash}`);

    const verified = await call('POST', '/v1/signing/verify', {
      envelope: signed.data.envelope ?? signed.data, payloadHash: hash,
    }, token);
    assert.equal(verified.data.valid, true);
    assert.equal(verified.data.trusted, true);

    const list = await call('GET', `/v1/signing/signatures?payloadHash=${hash}`, undefined, token);
    assert.equal(list.status, 200);
    assert.equal(list.data.total, 1);
    assert.equal(list.data.items[0].keyId, key.data.id);
  });

  it('rotates keys without invalidating history and revokes future trust', async () => {
    const token = await register('signing-c', 'admin-c@example.com');
    const key = await call('POST', '/v1/signing/keys', { name: 'rotation' }, token);
    const oldSignature = await call('POST', '/v1/signing/sign', { keyId: key.data.id, payloadText: 'v1' }, token);
    assert.equal(oldSignature.status, 201);

    const rotated = await call('POST', `/v1/signing/keys/${key.data.id}/rotate`, {}, token);
    assert.equal(rotated.status, 201, JSON.stringify(rotated.data));
    assert.equal(rotated.data.version, 2);
    assert.notEqual(rotated.data.id, key.data.id);

    const oldVerified = await call('POST', '/v1/signing/verify', {
      envelope: oldSignature.data.envelope ?? oldSignature.data, payloadText: 'v1',
    }, token);
    assert.equal(oldVerified.data.valid, true);
    assert.equal(oldVerified.data.trusted, true);
    assert.equal(oldVerified.data.keyStatus, 'retired');

    const byName = await call('POST', '/v1/signing/sign', { keyName: 'rotation', payloadText: 'v2' }, token);
    assert.equal(byName.status, 201);
    assert.equal(byName.data.keyId, rotated.data.id);

    const revoked = await call('POST', `/v1/signing/keys/${rotated.data.id}/revoke`, { reason: 'test rotation' }, token);
    assert.equal(revoked.status, 200);
    const afterRevoke = await call('POST', '/v1/signing/verify', {
      envelope: byName.data.envelope ?? byName.data, payloadText: 'v2',
    }, token);
    assert.equal(afterRevoke.data.valid, true);
    assert.equal(afterRevoke.data.trusted, false);
    assert.equal(afterRevoke.data.keyStatus, 'revoked');
  });

  it('keeps keys and envelopes inside the caller organization', async () => {
    const tokenA = await register('signing-d', 'admin-d@example.com');
    const tokenB = await register('signing-e', 'admin-e@example.com');
    const key = await call('POST', '/v1/signing/keys', { name: 'private' }, tokenA);
    const signed = await call('POST', '/v1/signing/sign', { keyId: key.data.id, payloadText: 'secret' }, tokenA);

    const listB = await call('GET', '/v1/signing/keys', undefined, tokenB);
    assert.equal(listB.status, 200);
    assert.equal(listB.data.total, 0);
    const readB = await call('GET', `/v1/signing/keys/${key.data.id}`, undefined, tokenB);
    assert.equal(readB.status, 404);
    const verifyB = await call('POST', '/v1/signing/verify', { envelope: signed.data.envelope ?? signed.data }, tokenB);
    assert.equal(verifyB.status, 404);
  });

  it('requires an organization administrator for key lifecycle', async () => {
    const admin = await register('signing-f', 'admin-f@example.com');
    const orgs = await call('GET', '/v1/orgs', undefined, admin);
    assert.equal(orgs.status, 200);
    const orgId = Array.isArray(orgs.data) ? orgs.data[0]?.id : orgs.data.items?.[0]?.id;
    assert.ok(orgId);
    const accounts = await call('GET', `/v1/orgs/${orgId}/accounts`, undefined, admin);
    assert.equal(accounts.status, 200);
    let accountId = Array.isArray(accounts.data) ? accounts.data[0]?.id : accounts.data.items?.[0]?.id;
    if (!accountId) {
      const createdAccount = await call('POST', `/v1/orgs/${orgId}/accounts`, {
        slug: 'prod', displayName: 'Production',
      }, admin);
      assert.equal(createdAccount.status, 201, JSON.stringify(createdAccount.data));
      accountId = createdAccount.data.id;
    }
    assert.ok(accountId);
    const machineKey = await call('POST', `/v1/accounts/${accountId}/keys`, {
      name: 'read-only', scopes: ['read'],
    }, admin);
    assert.equal(machineKey.status, 201, JSON.stringify(machineKey.data));
    const denied = await call('POST', '/v1/signing/keys', { name: 'nope' }, undefined, machineKey.data.apiKey);
    assert.equal(denied.status, 403);
    assert.equal(denied.data.error, 'org_admin_required');
  });
});
