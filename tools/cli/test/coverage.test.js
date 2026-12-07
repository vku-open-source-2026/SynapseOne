// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Coverage tests for SynapseDNS, SynapseTSA (signing) and extended SynapseBase.
 */
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BIN = path.join(__dirname, '..', 'bin', 'synapseone.js');

function run(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [BIN, ...args], { timeout: 15000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code || 1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function tmpFile(name, value) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-coverage-')), name);
  fs.writeFileSync(f, value);
  return f;
}

let last = {};
let stubBase = '';
let stub;
before(
  () =>
    new Promise((resolve) => {
      stub = http
        .createServer((req, res) => {
          const chunks = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const raw = Buffer.concat(chunks);
            last = {
              method: req.method,
              path: req.url,
              body: raw.length ? (() => { try { return JSON.parse(raw.toString('utf8')); } catch { return raw.toString('utf8'); } })() : null,
            };
            res.setHeader('Content-Type', 'application/json');
            const p = String(req.url).split('?')[0];
            if (p === '/v1/dns/zones' && req.method === 'GET') {
              return res.end(JSON.stringify({ zones: [{ id: 'z1', name: 'example.test.', recordCount: 2 }] }));
            }
            if (p === '/v1/dns/zones' && req.method === 'POST') {
              res.statusCode = 201;
              return res.end(JSON.stringify({ id: 'z1', name: 'example.test.', records: [] }));
            }
            if (p === '/v1/dns/zones/example.test/records' && req.method === 'GET') {
              return res.end(JSON.stringify({ records: [
                { id: 'r1', name: 'www.example.test.', type: 'A', ttl: 300, address: '192.0.2.10' },
                { id: 'r2', name: 'example.test.', type: 'MX', ttl: 300, priority: 10, target: 'mail.example.test.' },
              ] }));
            }
            if (p === '/v1/dns/zones/example.test/records' && req.method === 'POST') {
              res.statusCode = 201;
              return res.end(JSON.stringify({ id: 'r3', ...last.body }));
            }
            if (p === '/v1/dns/zones/example.test/records/r1' && req.method === 'PATCH') {
              return res.end(JSON.stringify({ id: 'r1', ...last.body }));
            }
            if (p === '/v1/signing/keys' && req.method === 'POST') {
              res.statusCode = 201;
              return res.end(JSON.stringify({ id: 'k1', name: last.body.name, algorithm: last.body.algorithm || 'ed25519', publicKeyPem: '-----BEGIN PUBLIC KEY-----\nx\n-----END PUBLIC KEY-----' }));
            }
            if (p === '/v1/signing/keys' && req.method === 'GET') {
              return res.end(JSON.stringify({ items: [{ id: 'k1', name: 'evidence', version: 1, algorithm: 'ed25519', status: 'active', fingerprint: 'sha256:abc' }], total: 1 }));
            }
            if (p === '/v1/signing/sign') {
              res.statusCode = 201;
              return res.end(JSON.stringify({ version: 1, id: 'sig_1', keyId: 'k1', keyName: 'evidence', payloadType: 'text', payloadHash: 'sha256:abc', signedAt: '2026-12-07T00:00:00Z', signature: 'c2ln' }));
            }
            if (p === '/v1/signing/verify') {
              return res.end(JSON.stringify({ valid: true, trusted: true, keyStatus: 'active', timestampStatus: 'none' }));
            }
            if (p === '/v1/signing/signatures' && req.method === 'GET') {
              return res.end(JSON.stringify({ items: [{ id: 'sig_1', keyId: 'k1', payloadHash: 'sha256:abc', signedAt: '2026-12-07T00:00:00Z', timestampStatus: 'none' }], total: 1 }));
            }
            if (p === '/v1/signing/signatures/sig_1') {
              return res.end(JSON.stringify({ id: 'sig_1', envelope: { version: 1, id: 'sig_1', signature: 'c2ln' } }));
            }
            if (p.startsWith('/v1/base/collections/kb/graph')) {
              return res.end(JSON.stringify({ nodes: [], edges: [], ok: true }));
            }
            if (p.startsWith('/v1/base/collections/kb/geo')) {
              return res.end(JSON.stringify({ type: 'FeatureCollection', features: [] }));
            }
            if (p === '/v1/base/collections/kb/documents:batch') {
              return res.end(JSON.stringify({ ok: true, results: [] }));
            }
            if (p === '/v1/base/collections/kb/changes') {
              return res.end(JSON.stringify({ changes: [{ id: 'doc1', version: 2, operation: 'update', eventId: 'e1' }], nextSince: '2026-12-07T00:00:01Z' }));
            }
            return res.end(JSON.stringify({ ok: true }));
          });
        })
        .listen(0, '127.0.0.1', () => {
          stubBase = `http://127.0.0.1:${stub.address().port}`;
          resolve();
        });
    }),
);
after(() => new Promise((resolve) => stub.close(() => resolve())));

describe('SynapseDNS command group', () => {
  it('is listed in help', async () => {
    const r = await run('help');
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes('dns'));
    assert.ok(r.stdout.includes('signing'));
  });

  it('lists zones and unwraps the zones envelope', async () => {
    const r = await run('--base', stubBase, 'dns', 'zones', 'list');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'GET');
    assert.equal(last.path, '/v1/dns/zones');
    assert.match(r.stdout, /example\.test\./);
  });

  it('creates a zone with nameservers and TTL', async () => {
    const r = await run('--base', stubBase, 'dns', 'zones', 'create', 'example.test', '--nameserver', 'ns1.example.test', '--nameserver', 'ns2.example.test', '--ttl', '3600');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'POST');
    assert.equal(last.path, '/v1/dns/zones');
    assert.deepEqual(last.body, { name: 'example.test', nameservers: ['ns1.example.test', 'ns2.example.test'], ttl: 3600 });
  });

  it('creates an A record from flags', async () => {
    const r = await run('--base', stubBase, 'dns', 'records', 'create', 'example.test', '--type', 'A', '--name', 'www', '--address', '192.0.2.10', '--ttl', '300');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'POST');
    assert.equal(last.path, '/v1/dns/zones/example.test/records');
    assert.deepEqual(last.body, { type: 'A', name: 'www', ttl: 300, address: '192.0.2.10' });
  });

  it('creates an MX record with priority', async () => {
    const r = await run('--base', stubBase, 'dns', 'records', 'create', 'example.test', '--type', 'MX', '--name', '@', '--priority', '10', '--target', 'mail.example.test');
    assert.equal(r.code, 0);
    assert.deepEqual(last.body, { type: 'MX', name: '@', priority: 10, target: 'mail.example.test' });
  });

  it('patches a record with field flags', async () => {
    const r = await run('--base', stubBase, 'dns', 'records', 'update', 'example.test', 'r1', '--ttl', '60', '--address', '192.0.2.11');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'PATCH');
    assert.equal(last.path, '/v1/dns/zones/example.test/records/r1');
    assert.deepEqual(last.body, { ttl: 60, address: '192.0.2.11' });
  });

  it('prints record values in the table view', async () => {
    const r = await run('--base', stubBase, 'dns', 'records', 'list', 'example.test');
    assert.equal(r.code, 0);
    assert.match(r.stdout, /192\.0\.2\.10/);
    assert.match(r.stdout, /10 mail\.example\.test\./);
  });
});

describe('SynapseTSA signing command group', () => {
  it('creates a signing key', async () => {
    const r = await run('--base', stubBase, 'signing', 'keys', 'create', 'evidence', '--algorithm', 'ed25519', '--metadata', '{"team":"dss"}');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'POST');
    assert.equal(last.path, '/v1/signing/keys');
    assert.deepEqual(last.body, { name: 'evidence', algorithm: 'ed25519', metadata: { team: 'dss' } });
    assert.match(r.stdout, /BEGIN PUBLIC KEY/);
  });

  it('signs JSON payloads with --payload', async () => {
    const r = await run('--base', stubBase, 'signing', 'sign', '--key-name', 'evidence', '--payload', '{"amount":10}', '--purpose', 'invoice:1');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'POST');
    assert.equal(last.path, '/v1/signing/sign');
    assert.deepEqual(last.body, { keyName: 'evidence', payload: { amount: 10 }, purpose: 'invoice:1' });
    assert.match(r.stdout, /"signature": "c2ln"/);
  });

  it('signs exact file bytes as base64', async () => {
    const file = tmpFile('artifact.bin', Buffer.from([0x00, 0xff, 0x10]));
    const r = await run('--base', stubBase, 'signing', 'sign', '--key-id', 'k1', '--payload-file', file);
    assert.equal(r.code, 0);
    assert.deepEqual(last.body, { keyId: 'k1', payloadBase64: 'AP8Q' });
  });

  it('signs a payload hash', async () => {
    const r = await run('--base', stubBase, 'signing', 'sign', '--key-name', 'evidence', '--payload-hash', `sha256:${'a'.repeat(64)}`);
    assert.equal(r.code, 0);
    assert.deepEqual(last.body, { keyName: 'evidence', payloadHash: `sha256:${'a'.repeat(64)}` });
  });

  it('verifies an envelope file', async () => {
    const file = tmpFile('envelope.json', JSON.stringify({ version: 1, id: 'sig_1', signature: 'c2ln' }));
    const r = await run('--base', stubBase, 'signing', 'verify', '--envelope-file', file);
    assert.equal(r.code, 0);
    assert.equal(last.method, 'POST');
    assert.equal(last.path, '/v1/signing/verify');
    assert.deepEqual(last.body, { envelope: { version: 1, id: 'sig_1', signature: 'c2ln' } });
    assert.match(r.stdout, /valid: true/);
  });

  it('verifies by signature id and checks the original payload', async () => {
    const r = await run('--base', stubBase, 'signing', 'verify', '--signature-id', 'sig_1', '--payload-text', 'hello');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/signing/verify');
    assert.deepEqual(last.body, { envelope: { version: 1, id: 'sig_1', signature: 'c2ln' }, payloadText: 'hello' });
  });

  it('lists signatures with filters', async () => {
    const r = await run('--base', stubBase, 'signing', 'signatures', 'list', '--key-id', 'k1', '--timestamp-status', 'valid', '--limit', '10');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'GET');
    assert.match(last.path, /^\/v1\/signing\/signatures\?/);
    assert.match(last.path, /keyId=k1/);
    assert.match(last.path, /timestampStatus=valid/);
    assert.match(last.path, /limit=10/);
  });
});

describe('extended SynapseBase command group', () => {
  it('wraps raw documents in data on insert', async () => {
    const r = await run('--base', stubBase, 'base', 'documents', 'insert', 'kb', '--data', '{"title":"Doc 1"}');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/documents');
    assert.deepEqual(last.body, { data: { title: 'Doc 1' } });
  });

  it('updates documents with PATCH by default', async () => {
    const r = await run('--base', stubBase, 'base', 'documents', 'update', 'kb', 'doc1', '--data', '{"title":"v2"}', '--if-version', '3');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'PATCH');
    assert.equal(last.path, '/v1/base/collections/kb/documents/doc1');
    assert.deepEqual(last.body, { data: { title: 'v2' }, ifVersion: 3 });
  });

  it('supports replace, increment and batch document writes', async () => {
    let r = await run('--base', stubBase, 'base', 'documents', 'update', 'kb', 'doc1', '--data', '{"title":"v3"}', '--replace');
    assert.equal(r.code, 0);
    assert.equal(last.method, 'PUT');
    assert.deepEqual(last.body, { data: { title: 'v3' } });

    r = await run('--base', stubBase, 'base', 'documents', 'increment', 'kb', 'doc1', '--field', 'views', '--by', '2');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/documents/doc1/increment');
    assert.deepEqual(last.body, { field: 'views', by: 2 });

    r = await run('--base', stubBase, 'base', 'documents', 'batch', 'kb', '--data', '[{"op":"delete","id":"doc1"}]');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/documents:batch');
    assert.deepEqual(last.body, { operations: [{ op: 'delete', id: 'doc1' }] });
  });

  it('reads the change feed', async () => {
    const r = await run('--base', stubBase, 'base', 'changes', 'kb', '--since', '2026-12-07T00:00:00Z');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/changes?since=2026-12-07T00%3A00%3A00Z');
    assert.match(r.stdout, /doc1/);
  });

  it('upserts graph nodes and queries a subgraph', async () => {
    let r = await run('--base', stubBase, 'base', 'graph', 'nodes', 'kb', '--data', '[{"id":"a","labels":["Person"]}]');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/graph/nodes');
    assert.deepEqual(last.body, { nodes: [{ id: 'a', labels: ['Person'] }] });

    r = await run('--base', stubBase, 'base', 'graph', 'get', 'kb', 'a', '--depth', '2');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/graph/nodes/a?depth=2');
  });

  it('lists GeoJSON features and runs a near query', async () => {
    let r = await run('--base', stubBase, 'base', 'geo', 'features', 'kb', '--bbox', '1,2,3,4', '--limit', '5');
    assert.equal(r.code, 0);
    assert.match(last.path, /^\/v1\/base\/collections\/kb\/geo\/features\?/);

    r = await run('--base', stubBase, 'base', 'geo', 'near', 'kb', '--lat', '0', '--lng', '0', '--radius', '1000');
    assert.equal(r.code, 0);
    assert.equal(last.path, '/v1/base/collections/kb/geo/near');
    assert.deepEqual(last.body, { lat: 0, lng: 0, radiusMeters: 1000 });
  });
});
