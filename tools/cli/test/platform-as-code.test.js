// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const modulePromise = import('../lib/platform-as-code.mjs');
const basePath = '/v1/base/databases/default/collections';
const queuePath = '/v1/queue/queues';

test('export round-trips configuration through the same planner used to restore it', async () => {
  const { exportManifest, parseManifest, planManifest, applyManifest } = await modulePromise;
  const source = async (method, path) => {
    assert.equal(method, 'GET');
    if (path === '/v1/auth/verify') return { valid: true, type: 'apikey', org_id: 'org', account_id: 'account' };
    if (path === basePath) return [{
      id: 'database-specific-id', orgId: 'org', accountId: 'account', name: 'articles',
      mapping: { fields: { author: { path: 'author.name', type: 'string' } }, additional: false },
      stats: { documents: 320 },
    }];
    assert.equal(path, queuePath);
    return [{ name: 'tasks', maxAttempts: 8, visibilityTimeoutSeconds: 30, updatedAt: 'server timestamp' }];
  };

  const exported = await exportManifest(source, ['BaseCollection', 'Queue']);
  for (const metadata of ['database-specific-id', 'accountId', 'stats', 'updatedAt']) {
    assert.equal(exported.includes(metadata), false);
  }
  const manifest = parseManifest(exported);
  const restored = { base: [], queues: [{ name: 'tasks', maxAttempts: 5, visibilityTimeoutSeconds: 30 }] };
  const mutations = [];
  const destination = async (method, path, body) => {
    if (method === 'GET') {
      if (path === '/v1/auth/verify') return { valid: true, type: 'jwt', claims: { org: 'destination' } };
      if (path === basePath) return restored.base;
      assert.equal(path, queuePath);
      return restored.queues;
    }
    mutations.push([method, path, body]);
    if (method === 'POST') restored.base.push({ ...body, orgId: 'destination' });
    if (method === 'PUT') Object.assign(restored.queues[0], body);
  };

  const plan = await planManifest(destination, manifest);
  assert.deepEqual(plan.map(({ action }) => action), ['create', 'update']);
  assert.deepEqual(mutations, []);
  await applyManifest(destination, manifest, plan);
  assert.deepEqual(mutations, [
    ['POST', basePath, { name: 'articles', ...manifest.resources[0].spec }],
    ['PUT', queuePath + '/tasks', { maxAttempts: 8 }],
  ]);
  assert.deepEqual((await applyManifest(destination, manifest)).map(({ action }) => action), ['unchanged', 'unchanged']);
  assert.equal(mutations.length, 2);
});

test('validation rejects unknown fields and duplicates before network operations', async () => {
  const { parseManifest, API_VERSION } = await modulePromise;
  const queue = { kind: 'Queue', name: 'q', spec: { maxAttempts: 2 } };
  const manifest = (...resources) => JSON.stringify({ apiVersion: API_VERSION, resources });
  assert.throws(() => parseManifest(manifest(queue, queue)), /Duplicate resource/);
  assert.throws(() => parseManifest(manifest({ ...queue, spec: { credentials: 'value' } })), /unsupported field/);
  assert.throws(() => parseManifest(manifest({ ...queue, spec: { maxAttempts: 0 } })), /must be an integer/);
  assert.throws(() => parseManifest(manifest({ ...queue, name: '../other' })), /name must match/);
});

test('apply rejects a stale preview and a Base database resolved to another account', async () => {
  const { applyManifest, planManifest, API_VERSION } = await modulePromise;
  const queue = { apiVersion: API_VERSION, resources: [{ kind: 'Queue', name: 'tasks', spec: { maxAttempts: 8 } }] };
  let queues = [];
  const request = async (method, path) => {
    assert.equal(method, 'GET');
    if (path === '/v1/auth/verify') return { valid: true, type: 'apikey', org_id: 'org', account_id: 'account' };
    if (path === basePath) return [{ name: 'articles', orgId: 'org', accountId: 'other' }];
    assert.equal(path, queuePath);
    return queues;
  };

  const plan = await planManifest(request, queue);
  queues = [{ name: 'tasks', maxAttempts: 6 }];
  await assert.rejects(() => applyManifest(request, queue, plan), /plan changed/);
  const collection = { apiVersion: API_VERSION, resources: [{ kind: 'BaseCollection', name: 'articles', spec: {} }] };
  await assert.rejects(() => applyManifest(request, collection), /belongs to another account/);
});
