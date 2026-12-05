// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * Tier-1 signing SDK tests (stub gateway).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { SynapseOneClient } from './index';

let server: http.Server;
let base = '';
let last: { method?: string; path?: string; body?: any } = {};

before(() => new Promise<void>((resolve) => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      last = { method: req.method, path: req.url, body: body ? JSON.parse(body) : null };
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v1/signing/keys') && req.method === 'GET') {
        res.end(JSON.stringify({ items: [{ id: 'key-1', name: 'evidence', version: 1 }], total: 1 }));
        return;
      }
      if (req.url === '/v1/signing/keys' && req.method === 'POST') {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 'key-1', name: last.body.name }));
        return;
      }
      if (req.url === '/v1/signing/verify') {
        res.end(JSON.stringify({ valid: true, trusted: true, keyId: 'key-1', keyStatus: 'active', payloadHash: 'sha256:' + 'a'.repeat(64), signedAt: '2026-01-01T00:00:00.000Z', signer: { kind: 'user', orgId: 'org-1' } }));
        return;
      }
      if (req.url === '/v1/signing/sign') {
        res.statusCode = 201;
        res.end(JSON.stringify({ id: 'sig_1', keyId: 'key-1', signature: 'sig' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  }).listen(0, '127.0.0.1', () => {
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    resolve();
  });
}));

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('SynapseOne signing SDK', () => {
  it('manages keys and signs detached digests', async () => {
    const client = new SynapseOneClient({ baseUrl: base });
    const created = await client.signing.createKey({ name: 'evidence' });
    assert.equal(created.id, 'key-1');
    assert.deepEqual(last.body, { name: 'evidence' });

    const list = await client.signing.listKeys({ name: 'evidence', status: 'active', limit: 5 });
    assert.equal(list.total, 1);
    assert.equal(last.path, '/v1/signing/keys?name=evidence&status=active&limit=5');

    const envelope = await client.signing.sign({
      keyId: 'key-1', payloadHash: 'a'.repeat(64), payloadType: 'hash', purpose: 'file-seal',
    });
    assert.equal(envelope.id, 'sig_1');
    assert.equal((last.body as any).payloadType, 'hash');

    const verified = await client.signing.verify({ envelope: envelope as any, payloadHash: 'a'.repeat(64) });
    assert.equal(verified.valid, true);
    assert.equal(verified.trusted, true);
    assert.equal(last.path, '/v1/signing/verify');
  });
});
