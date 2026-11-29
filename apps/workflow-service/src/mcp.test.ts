// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * MCP trigger: active workflows exposed as MCP tools over JSON-RPC.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import { buildTemplate, createApp, findMcpTrigger, validateDefinition } from './index';
import { __clearMem } from './store';

const INTERNAL = 'mcp-test-secret';
const H = {
  'Content-Type': 'application/json',
  'x-synapseone-internal': INTERNAL,
  'x-synapseone-user': 'mcp@example.com',
  'x-synapseone-org': 'org-mcp',
  'x-synapseone-quota-org': 'org-mcp',
  'x-synapseone-account': 'acc-mcp',
  'x-synapseone-kind': 'user',
};

async function rpc(base: string, method: string, params: any = {}, headers: Record<string, string> = H) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe('MCP trigger', () => {
  let server: Server;
  let iamServer: Server;
  let iamBase = '';
  let base = '';
  let toolName = '';
  let toolWorkflowId = '';
  let quotaChecks = 0;
  let quotaReleases = 0;
  let denyNextCheck = false;
  let quotaUnavailable = false;
  let quotaUnlimited = false;

  const saved: Record<string, string | undefined> = {};
  before(async () => {
    for (const k of ['SYNAPSEONE_INTERNAL_SECRET', 'MCP_ALLOW_ANONYMOUS', 'IAM_SERVICE_URL', 'WORKFLOW_MCP_QUOTA_ENFORCEMENT']) saved[k] = process.env[k];
    process.env.SYNAPSEONE_INTERNAL_SECRET = INTERNAL;
    process.env.MCP_ALLOW_ANONYMOUS = 'true';
    process.env.WORKFLOW_MCP_QUOTA_ENFORCEMENT = 'true';
    iamServer = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        assert.equal(req.headers['x-synapseone-internal'], INTERNAL);
        const send = (status: number, body: any) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url?.startsWith('/internal/quotas?')) return send(200, { executionsPerHour: 1000, concurrentExecutions: 2, unlimited: quotaUnlimited });
        if (req.url === '/internal/workflow/execution/check') {
          quotaChecks++;
          const body = JSON.parse(raw || '{}');
          assert.equal(body.subject, 'org:org-mcp');
          if (quotaUnavailable) return send(503, { error: 'quota_unavailable' });
          if (denyNextCheck) {
            denyNextCheck = false;
            return send(200, { allowed: false, window: 'hour', count: 1000, limit: 1000, retryAfterSeconds: 60, resetAt: new Date().toISOString() });
          }
          return send(200, { allowed: true, window: 'hour', count: quotaChecks, limit: 1000, retryAfterSeconds: 0, resetAt: new Date().toISOString(), token: `lease-${quotaChecks}` });
        }
        if (req.url === '/internal/workflow/execution/release') {
          quotaReleases++;
          return send(200, { released: true });
        }
        send(404, {});
      });
    });
    await new Promise<void>((resolve) => iamServer.listen(0, '127.0.0.1', resolve));
    const iamAddress = iamServer.address();
    iamBase = `http://127.0.0.1:${typeof iamAddress === 'object' && iamAddress ? iamAddress.port : 0}`;
    process.env.IAM_SERVICE_URL = iamBase;
    __clearMem();
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const a = server.address();
        base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
        resolve();
      });
    });
  });

  after(() => new Promise<void>((resolve) => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    server.close(() => iamServer.close(() => resolve()));
  }));

  it('ships a valid mcp-docs-reader template and matching git JSON', () => {
    const tpl = buildTemplate('mcp-docs-reader');
    assert.ok(tpl);
    assert.equal(validateDefinition(tpl), null);
    const trig = findMcpTrigger(tpl);
    assert.ok(trig);
    assert.equal(trig.toolName, 'read_synapseone_docs');
    assert.equal(trig.public, true);
    assert.equal(trig.readOnly, true);
    const file = path.join(__dirname, '..', '..', '..', 'workflows', 'mcp-docs-reader.json');
    assert.ok(fs.existsSync(file), `missing ${file}`);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const strip = (nodes: any[]) => nodes.map(({ id, ...rest }: any) => rest);
    assert.deepEqual(strip(tpl.nodes), strip(doc.nodes));
    assert.deepEqual(tpl.connections, doc.connections);
    assert.deepEqual(tpl.settings, doc.settings);
  });

  it('initialize, tools/list and tools/call work over JSON-RPC', async () => {
    toolName = `echo_${Date.now().toString(36)}`;
    const created = await fetch(`${base}/v1/workflows`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        name: 'mcp-echo',
        definition: {
          nodes: [
            {
              name: 'MCP Trigger', type: 'mcpTrigger',
              parameters: {
                toolName,
                public: true,
                readOnly: true,
                description: 'Echo the input path',
                inputSchema: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false },
              },
            },
            { name: 'Answer', type: 'code', parameters: { code: "return { content: 'read:' + String($input.path || '') };" } },
          ],
          connections: { 'MCP Trigger': { main: [[{ node: 'Answer' }]] } },
        },
      }),
    });
    assert.equal(created.status, 201);
    const wf: any = await created.json();
    const act = await fetch(`${base}/v1/workflows/${wf.id}/activate`, { method: 'POST', headers: H, body: '{}' });
    assert.equal(act.status, 200);

    const init = await rpc(base, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.body.result.serverInfo.name, 'synapseone-synapseflow');
    assert.ok(init.body.result.capabilities.tools);

    const listed = await rpc(base, 'tools/list');
    assert.ok(Array.isArray(listed.body.result.tools));
    const tool = listed.body.result.tools.find((t: any) => t.name === toolName);
    assert.ok(tool, JSON.stringify(listed.body));
    assert.equal(tool.description, 'Echo the input path');
    assert.equal(tool.inputSchema.properties.path.type, 'string');

    const checksBefore = quotaChecks;
    const releasesBefore = quotaReleases;
    const called = await rpc(base, 'tools/call', { name: toolName, arguments: { path: 'docs/api.md' } });
    assert.equal(called.body.result.isError, undefined);
    assert.equal(called.body.result.content[0].text, 'read:docs/api.md');
    assert.equal(quotaChecks, checksBefore + 1);
    assert.equal(quotaReleases, releasesBefore + 1);

    const exec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(wf.id)}&triggeredBy=mcp`, { headers: H });
    const execBody: any = await exec.json();
    assert.equal(execBody.data.length, 1);
    assert.equal(execBody.data[0].status, 'success');
    toolWorkflowId = execBody.data[0].workflowId;
  });

  it('admits and releases every actual tools/call in a JSON-RPC batch', async () => {
    const beforeChecks = quotaChecks;
    const beforeReleases = quotaReleases;
    const beforeExec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(toolWorkflowId)}&triggeredBy=mcp`, { headers: H }).then((r) => r.json());
    const messages = Array.from({ length: 3 }, (_, index) => ({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name: toolName, arguments: { path: `batch-${index}` } } }));
    const response = await fetch(`${base}/mcp`, { method: 'POST', headers: H, body: JSON.stringify(messages) });
    const body: any = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.length, 3);
    assert.ok(body.every((item: any) => item.result && !item.result.isError));
    assert.equal(quotaChecks, beforeChecks + 3);
    assert.equal(quotaReleases, beforeReleases + 3);
    const afterExec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(toolWorkflowId)}&triggeredBy=mcp`, { headers: H }).then((r) => r.json());
    assert.equal(afterExec.data.length, beforeExec.data.length + 3);
  });

  it('uses quota attribution for service-account MCP calls without granting org authorization', async () => {
    const serviceAccountHeaders = {
      'Content-Type': 'application/json',
      'x-synapseone-internal': INTERNAL,
      'x-synapseone-user': 'sa-mcp',
      'x-synapseone-account': 'acc-mcp',
      'x-synapseone-kind': 'service-account',
      'x-synapseone-quota-org': 'org-mcp',
    };
    const beforeChecks = quotaChecks;
    const called = await rpc(base, 'tools/call', { name: toolName, arguments: { path: 'service-account' } }, serviceAccountHeaders);
    assert.equal(called.body.result?.isError, undefined, JSON.stringify(called.body));
    assert.equal(quotaChecks, beforeChecks + 1);
  });

  it('bypasses MCP execution admission for an unlimited workflow override', async () => {
    quotaUnlimited = true;
    const beforeChecks = quotaChecks;
    const beforeReleases = quotaReleases;
    try {
      const called = await rpc(base, 'tools/call', { name: toolName, arguments: { path: 'unlimited' } });
      assert.equal(called.body.result?.isError, undefined, JSON.stringify(called.body));
      assert.equal(called.body.result.content[0].text, 'read:unlimited');
      assert.equal(quotaChecks, beforeChecks, 'unlimited MCP calls must not consume execution admission');
      assert.equal(quotaReleases, beforeReleases, 'unlimited MCP calls must not acquire a lease');
    } finally {
      quotaUnlimited = false;
    }
  });

  it('denies only the actual over-budget tools/call in a JSON-RPC batch', async () => {
    denyNextCheck = true;
    const beforeExec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(toolWorkflowId)}&triggeredBy=mcp`, { headers: H }).then((r) => r.json());
    const messages = Array.from({ length: 3 }, (_, index) => ({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: { name: toolName, arguments: { path: `denied-${index}` } } }));
    const response = await fetch(`${base}/mcp`, { method: 'POST', headers: H, body: JSON.stringify(messages) });
    const body: any = await response.json();
    assert.equal(body[0].error.code, -32004);
    assert.match(body[0].error.message, /quota exceeded/);
    assert.equal(body[1].result?.isError, undefined, 'later independent batch calls are still admitted');
    assert.equal(body[2].result?.isError, undefined);
    const afterExec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(toolWorkflowId)}&triggeredBy=mcp`, { headers: H }).then((r) => r.json());
    assert.equal(afterExec.data.length, beforeExec.data.length + 2);
  });

  it('fails MCP execution closed when the trusted quota store is unavailable', async () => {
    quotaUnavailable = true;
    const beforeExec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(toolWorkflowId)}&triggeredBy=mcp`, { headers: H }).then((r) => r.json());
    try {
      const called = await rpc(base, 'tools/call', { name: toolName, arguments: { path: 'unavailable' } });
      assert.equal(called.body.error.code, -32004);
      const afterExec = await fetch(`${base}/v1/executions?workflowId=${encodeURIComponent(toolWorkflowId)}&triggeredBy=mcp`, { headers: H }).then((r) => r.json());
      assert.equal(afterExec.data.length, beforeExec.data.length);
    } finally {
      quotaUnavailable = false;
    }
  });

  it('allows anonymous MCP calls for public read-only tools only', async () => {
    const anonHeaders = { 'Content-Type': 'application/json', 'x-synapseone-internal': INTERNAL };
    const listed = await rpc(base, 'tools/list', {}, anonHeaders);
    assert.equal(listed.status, 200);
    assert.ok(listed.body.result.tools.some((t: any) => t.name === toolName));
    const called = await rpc(base, 'tools/call', { name: toolName, arguments: { path: 'public.md' } }, anonHeaders);
    assert.equal(called.body.result.content[0].text, 'read:public.md');

    const privateName = `edit_${Date.now().toString(36)}`;
    const created = await fetch(`${base}/v1/workflows`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        name: 'mcp-private-write',
        definition: {
          nodes: [
            { name: 'MCP Trigger', type: 'mcpTrigger', parameters: { toolName: privateName, public: false, readOnly: false, description: 'edit' } },
            { name: 'Done', type: 'noOp', parameters: {} },
          ],
          connections: { 'MCP Trigger': { main: [[{ node: 'Done' }]] } },
        },
      }),
    });
    assert.equal(created.status, 201);
    const wf: any = await created.json();
    await fetch(`${base}/v1/workflows/${wf.id}/activate`, { method: 'POST', headers: H, body: '{}' });
    const anonList = await rpc(base, 'tools/list', {}, anonHeaders);
    assert.equal(anonList.body.result.tools.some((t: any) => t.name === privateName), false);
    const authList = await rpc(base, 'tools/list');
    assert.equal(authList.body.result.tools.some((t: any) => t.name === privateName), true);
    const anonCall = await rpc(base, 'tools/call', { name: privateName, arguments: {} }, anonHeaders);
    assert.ok(anonCall.body.error);
  });

  it('requires auth unless anonymous public tools are explicitly enabled', async () => {
    const anonHeaders = { 'Content-Type': 'application/json', 'x-synapseone-internal': INTERNAL };
    process.env.MCP_ALLOW_ANONYMOUS = 'false';
    try {
      const listed = await rpc(base, 'tools/list', {}, anonHeaders);
      assert.equal(listed.body.result.tools.some((t: any) => t.name === toolName), false);
      const called = await rpc(base, 'tools/call', { name: toolName, arguments: { path: 'x' } }, anonHeaders);
      assert.ok(called.body.error, JSON.stringify(called.body));
    } finally {
      process.env.MCP_ALLOW_ANONYMOUS = 'true';
    }
  });

  it('rejects a public tool whose graph is not structurally read-only', async () => {
    for (const [label, extra] of [
      ['base write', { name: 'Write doc', type: 'synapseone.base', parameters: { operation: 'create-document', input: { collection: 'c', data: {} } } }],
      ['http post', { name: 'Post hook', type: 'httpRequest', parameters: { url: 'https://example.com/hook', method: 'POST' } }],
      ['inference', { name: 'LLM', type: 'synapseone.inference', parameters: { operation: 'chat', input: { messages: [{ role: 'user', content: 'hi' }] } } }],
    ] as const) {
      const created = await fetch(`${base}/v1/workflows`, {
        method: 'POST', headers: H,
        body: JSON.stringify({
          name: `mcp-public-${label.replace(/\s+/g, '-')}`,
          definition: {
            nodes: [
              { name: 'MCP Trigger', type: 'mcpTrigger', parameters: { toolName: `unsafe_${label.replace(/\W+/g, '_')}_${Date.now().toString(36)}`, public: true, readOnly: true } },
              extra,
            ],
            connections: { 'MCP Trigger': { main: [[{ node: (extra as any).name }]] } },
          },
        }),
      });
      const createdText = await created.text();
      assert.equal(created.status, 400, `${label}: ${createdText}`);
      const body: any = JSON.parse(createdText);
      assert.match(body.message, /structurally read-only/);
    }
  });

  it('rate-limits anonymous MCP traffic per source IP', async () => {
    const prev = process.env.MCP_ANONYMOUS_RATE_LIMIT_PER_MIN;
    process.env.MCP_ANONYMOUS_RATE_LIMIT_PER_MIN = '2';
    try {
      const headers = { 'Content-Type': 'application/json', 'x-synapseone-internal': INTERNAL, 'x-forwarded-for': '198.51.100.77' };
      assert.equal((await rpc(base, 'tools/list', {}, headers)).status, 200);
      assert.equal((await rpc(base, 'tools/list', {}, headers)).status, 200);
      const limited = await rpc(base, 'tools/list', {}, headers);
      assert.equal(limited.status, 429);
    } finally {
      if (prev === undefined) delete process.env.MCP_ANONYMOUS_RATE_LIMIT_PER_MIN;
      else process.env.MCP_ANONYMOUS_RATE_LIMIT_PER_MIN = prev;
    }
  });

  it('blocks a duplicate active MCP tool name', async () => {
    const created = await fetch(`${base}/v1/workflows`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        name: 'mcp-duplicate',
        definition: {
          nodes: [
            { name: 'MCP Trigger', type: 'mcpTrigger', parameters: { toolName, description: 'dup' } },
            { name: 'Done', type: 'noOp', parameters: {} },
          ],
          connections: { 'MCP Trigger': { main: [[{ node: 'Done' }]] } },
        },
      }),
    });
    assert.equal(created.status, 201);
    const wf: any = await created.json();
    const act = await fetch(`${base}/v1/workflows/${wf.id}/activate`, { method: 'POST', headers: H, body: '{}' });
    assert.equal(act.status, 409);
    assert.equal((await act.json()).error, 'mcp_tool_conflict');
  });
});
