// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Self-hosted runner: public-API mapping tests.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRemoteCredentialResolver, createRemoteSynapseOneCall, createRunnerApi, RunnerNetworkError } from './remote-call';

function fakeApi(handler?: (method: string, path: string, body?: any, headers?: any) => any) {
  const calls: Array<{ method: string; path: string; body?: any; headers?: any }> = [];
  return {
    calls,
    api: {
      base: 'https://api.example.test',
      request: async (method: string, path: string, body?: any, headers?: any) => {
        calls.push({ method, path, body, headers });
        return handler ? handler(method, path, body, headers) : { ok: true };
      },
    } as any,
  };
}

describe('self-hosted runner public API mapping', () => {
  it('maps documents, queue and inference calls onto /v1 routes', async () => {
    const { api, calls } = fakeApi(() => ({ ok: true }));
    const call = createRemoteSynapseOneCall(api);
    await call('base', 'query-documents', { collection: 'incidents', where: { status: 'open' }, limit: 5 });
    await call('base', 'create-document', { collection: 'incidents', data: { id: 'i1' } });
    await call('queue', 'publish', { queue: 'jobs', payload: { n: 1 } });
    await call('inference', 'embeddings', { input: 'hello', model: 'm' });
    await call('lds', 'publish-record', { datasourceId: 'ds', record: { id: 'e1' } });
    await call('lds', 'query-entities', { datasourceId: 'ds', type: 'Building', q: 'name==HQ', keyValues: true });
    await call('lds', 'upsert-entities', { datasourceId: 'ds', entities: [{ id: 'urn:ngsi-ld:Building:1', type: 'Building' }] });
    assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), [
      'POST /v1/base/collections/incidents/query',
      'POST /v1/base/collections/incidents/documents',
      'POST /v1/queue/queues/jobs/messages',
      'POST /v1/inference/embeddings',
      'POST /v1/lds/datasources/ds/records',
      'GET /ngsi-ld/v1/entities?type=Building&q=name%3D%3DHQ&options=keyValues',
      'POST /ngsi-ld/v1/entityOperations/upsert',
    ]);
    assert.deepEqual(calls[0].body, { where: { status: 'open' }, limit: 5, offset: undefined });
    assert.deepEqual(calls[5].headers, { Accept: 'application/ld+json', 'NGSILD-Tenant': 'ds' });
    assert.equal(calls[6].headers?.['NGSILD-Tenant'], 'ds');
  });

  it('runs nested workflows inline with a depth header and normalizes the result', async () => {
    const { api, calls } = fakeApi((_m, _p, _b, headers) => {
      assert.equal(headers['X-Workflow-Depth'], '2');
      return { status: 'success', executionId: 'exec-2', output: { doubled: 8 } };
    });
    const call = createRemoteSynapseOneCall(api, 1);
    const res: any = await call('workflows', 'execute', { id: 'child-1', input: { value: 4 } });
    assert.equal(calls[0].path, '/v1/workflows/child-1/execute?wait=1&inline=1&timeoutMs=60000');
    assert.deepEqual(calls[0].body, { value: 4 });
    assert.deepEqual(res, { ok: true, executionId: 'exec-2', workflow: undefined, output: { doubled: 8 } });
  });

  it('rejects nesting beyond the limit without calling the API', async () => {
    const { api, calls } = fakeApi();
    const call = createRemoteSynapseOneCall(api, 3);
    await assert.rejects(() => call('workflows', 'execute', { id: 'w' }), /nesting limit/);
    assert.equal(calls.length, 0);
  });

  it('resolves a credential only through the claimed job endpoint', async () => {
    const { api, calls } = fakeApi(() => ({ credentialId: 'cred-1', kind: 'bearer', secret: 'shhh' }));
    const resolver = createRemoteCredentialResolver(api, 'exec-1', 'runner-1');
    assert.deepEqual(await resolver('cred-1'), { kind: 'bearer', secret: 'shhh' });
    assert.equal(calls[0].path, '/v1/runner/jobs/exec-1/credentials');
    assert.deepEqual(calls[0].body, { runnerId: 'runner-1', credentialId: 'cred-1' });
  });

  it('retries transient gateway failures and preserves the API key header', async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      assert.equal(req.headers['x-api-key'], 'sk-test');
      if (hits < 3) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, hits }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    const oldRetries = process.env.SYNAPSEONE_HTTP_RETRIES;
    const oldBase = process.env.SYNAPSEONE_HTTP_RETRY_BASE_MS;
    process.env.SYNAPSEONE_HTTP_RETRIES = '3';
    process.env.SYNAPSEONE_HTTP_RETRY_BASE_MS = '20';
    try {
      const api = createRunnerApi({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'sk-test', runnerId: 'r1', timeoutMs: 2000 });
      const res: any = await api.request('GET', '/v1/anything');
      assert.equal(res.ok, true);
      assert.equal(hits, 3);
    } finally {
      if (oldRetries === undefined) delete process.env.SYNAPSEONE_HTTP_RETRIES; else process.env.SYNAPSEONE_HTTP_RETRIES = oldRetries;
      if (oldBase === undefined) delete process.env.SYNAPSEONE_HTTP_RETRY_BASE_MS; else process.env.SYNAPSEONE_HTTP_RETRY_BASE_MS = oldBase;
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('reports HTML responses as a URL/proxy problem', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html>login</html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port;
    try {
      const api = createRunnerApi({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'sk-test', runnerId: 'r1', timeoutMs: 2000 });
      await assert.rejects(
        () => api.request('GET', '/v1/anything'),
        (e: any) => e instanceof RunnerNetworkError && e.code === 'HTML_RESPONSE' && /gateway root/.test(e.message),
      );
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
