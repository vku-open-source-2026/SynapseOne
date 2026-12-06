// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * Real OIDC Authorization Code flow tests — stub IdP with genuine RSA-signed
 * ID tokens (node:http, ephemeral ports). No external network.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import http from 'node:http';
import { generateKeyPairSync, createPublicKey, createHmac, createHash, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { createApp } from './index';
import { __clearOidcCache, assertOidcConfig, isPublicHttpsUrl } from './oidc';
import { getJwtSecret, verifyAccess } from './tokens';
import { createOrganization, upsertUser, ensureTables, getUserById, setUserPassword } from './db';
import { hashPassword } from './passwords';
import { beginTotpEnrolment, enableTotp } from './mfa';

let base = '';
let server: Server | null = null;

const savedEnv: Record<string, string | undefined> = {};
for (const k of ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_REDIRECT_URI', 'OIDC_SYNAPSEDX_REDIRECT_URI', 'OIDC_PROVIDER', 'SYNAPSEONE_MFA_ENABLED']) {
  savedEnv[k] = process.env[k];
}
function setIdp(baseUrl: string) {
  process.env.OIDC_ISSUER = `${baseUrl}/`;
  process.env.OIDC_CLIENT_ID = 'test-client';
  process.env.OIDC_CLIENT_SECRET = 'test-secret';
  process.env.OIDC_REDIRECT_URI = 'http://127.0.0.1/cb';
  process.env.OIDC_PROVIDER = 'stub';
  __clearOidcCache();
}
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  __clearOidcCache();
});

before(
  () =>
    new Promise<void>((resolve) => {
      process.env.SYNAPSEONE_MFA_ENABLED = 'true';
      const app = createApp();
      server = app.listen(0, '127.0.0.1', () => {
        const a = server!.address();
        base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
        resolve();
      });
    }),
);

after(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function call(method: string, path: string, body?: any, cookie?: string) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: `synapseone_oidc=${cookie}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
}

function browserCookie(setCookie: string | null): string {
  const match = /^synapseone_oidc=([^;]+)/.exec(setCookie || '');
  assert.ok(match, `expected OIDC browser cookie, got ${setCookie}`);
  return match[1];
}

interface Stub {
  url: string;
  close: () => Promise<void>;
  stats: { tokenRequests: number; pkceFailures: number };
}

/** Minimal OIDC provider: discovery + JWKS + token endpoint signing `alg`. */
async function startStubIdp(
  alg: 'RS256' | 'HS256',
  opts: { noEmail?: boolean; wrongIssuer?: boolean; unknownKid?: boolean; wrongNonce?: boolean; email?: string; sub?: string; organization?: string } = {},
): Promise<Stub> {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const pubJwk: any = createPublicKey(privPem).export({ format: 'jwk' });
  pubJwk.kid = 'stub-k1';
  pubJwk.alg = 'RS256';
  pubJwk.use = 'sig';
  const authorizationByChallenge = new Map<string, { nonce: string; redirectUri: string | null }>();
  const stats = { tokenRequests: 0, pkceFailures: 0 };
  const srv = http.createServer((req, res) => {
    const send = (code: number, obj: any) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (String(req.url || '').startsWith('/authorize')) {
      const u = new URL(String(req.url), 'http://stub.local');
      const lastNonce = u.searchParams.get('nonce') || '';
      const challenge = u.searchParams.get('code_challenge') || '';
      if (challenge) authorizationByChallenge.set(challenge, { nonce: lastNonce, redirectUri: u.searchParams.get('redirect_uri') });
      return send(200, { ok: true });
    }
    if (req.url === '/.well-known/openid-configuration') {
      const iss = `http://127.0.0.1:${(srv.address() as any).port}/`;
      return send(200, {
        issuer: opts.wrongIssuer ? 'http://rogue.example/' : iss,
        authorization_endpoint: `${iss}authorize`,
        token_endpoint: `${iss}token`,
        jwks_uri: `${iss}jwks`,
      });
    }
    if (req.url === '/jwks') {
      if (opts.unknownKid) return send(200, { keys: [] });
      return send(200, { keys: [pubJwk] });
    }
    if (req.url === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const iss = `http://127.0.0.1:${(srv.address() as any).port}/`;
        const params = new URLSearchParams(body);
        const verifier = params.get('code_verifier') || '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        const authorization = authorizationByChallenge.get(challenge);
        stats.tokenRequests++;
        if (!authorization) {
          stats.pkceFailures++;
          return send(400, { error: 'invalid_grant' });
        }
        if (authorization.redirectUri !== params.get('redirect_uri')) return send(400, { error: 'invalid_grant' });
        authorizationByChallenge.delete(challenge);
        const signOpts: any =
          alg === 'RS256'
            ? { algorithm: 'RS256', keyid: 'stub-k1', expiresIn: 300 }
            : { algorithm: 'HS256', expiresIn: 300 };
        // jsonwebtoken v9: sign(payload, secretOrPrivateKey, options)
        const key = alg === 'RS256' ? privPem : 'weak-shared-secret';
        const claims: any = { iss, aud: 'test-client', sub: opts.sub || `stub-${randomBytes(8).toString('hex')}`, name: 'Stub User', nonce: opts.wrongNonce ? 'wrong-nonce' : authorization.nonce };
        if (!opts.noEmail) claims.email = opts.email || 'SSO@Example.COM';
        if (opts.organization) claims.synapse_org = opts.organization;
        const idToken = (jwt as any).sign(claims, key, signOpts);
        send(200, { id_token: idToken, token_type: 'Bearer', expires_in: 300 });
      });
      return;
    }
    send(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(srv.address() as any).port}`;
  return { url, close: () => new Promise<void>((resolve) => srv.close(() => resolve())), stats };
}

async function begin(stub: Stub, org: string) {
  const start = await call('GET', `/v1/auth/oidc/start?org=${encodeURIComponent(org)}`);
  assert.equal(start.status, 200, JSON.stringify(start.data));
  // Simulate the browser hitting the IdP authorize endpoint so the stub can
  // carry the nonce into the ID token (real IdPs echo it from the request).
  await fetch(String(start.data.authorizeUrl));
  return { ...start, cookie: browserCookie(start.setCookie) };
}

describe('oidc authorization code flow (stub IdP)', () => {
  it('/start returns a signed state bound to the org', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const r = await call('GET', '/v1/auth/oidc/start?org=ssoorg');
      assert.equal(r.status, 200);
      assert.ok(r.data.authorizeUrl.includes('/authorize'));
      assert.ok(r.data.authorizeUrl.includes(encodeURIComponent('test-client')));
      const u = new URL(r.data.authorizeUrl);
      assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(u.searchParams.get('code_challenge'));
      assert.ok(u.searchParams.get('nonce'));
      const parts = String(r.data.state).split('.');
      assert.equal(parts.length, 2); // payload.hmac (unsigned legacy states are rejected)
      assert.match(String(r.setCookie), /HttpOnly/i);
      assert.match(String(r.setCookie), /Secure/i);
      assert.match(String(r.setCookie), /SameSite=Lax/i);
      assert.match(String(r.setCookie), /Path=\/v1\/auth\/oidc/i);
      const statePayload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
      assert.equal(statePayload.nonce, undefined);
      assert.equal(statePayload.v, undefined);
      assert.match(statePayload.sid, /^[0-9a-f-]{36}$/i);
    } finally {
      await stub.close();
    }
  });

  it('code + state exchange mints platform tokens for the IdP identity', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'ssoorg');
      const cb = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie);
      assert.equal(cb.status, 200);
      assert.ok(cb.data.accessToken);
      assert.ok(cb.data.refreshToken);
      assert.equal(cb.data.user.email, 'sso@example.com'); // normalized from IdP claim
      assert.equal(stub.stats.tokenRequests, 1);
      assert.equal(stub.stats.pkceFailures, 0, 'server-side PKCE verifier must match the authorize challenge');
      // The minted token actually authenticates.
      const me = await fetch(`${base}/v1/auth/me`, {
        headers: { Authorization: `Bearer ${cb.data.accessToken}` },
      });
      assert.equal(me.status, 200);
    } finally {
      await stub.close();
    }
  });

  it('returns SynapseDX sign-in to its configured callback and exchanges with that same URI', async () => {
    const stub = await startStubIdp('RS256', { email: 'dx-oidc@example.com', organization: 'sso-dx-test' });
    const prior = process.env.OIDC_SYNAPSEDX_REDIRECT_URI;
    try {
      setIdp(stub.url);
      const callback = 'https://dx.example.com/oidc/callback';
      process.env.OIDC_SYNAPSEDX_REDIRECT_URI = callback;
      const start = await call('GET', '/v1/auth/oidc/start?org=sso-dx-test&client=synapsedx');
      assert.equal(start.status, 200, JSON.stringify(start.data));
      assert.equal(new URL(start.data.authorizeUrl).searchParams.get('redirect_uri'), callback);
      await fetch(start.data.authorizeUrl);
      const session = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, browserCookie(start.setCookie));
      assert.equal(session.status, 200, JSON.stringify(session.data));
      assert.equal(session.data.user.email, 'dx-oidc@example.com');

      const other = await begin(stub, 'sso-dx-other');
      const denied = await call('POST', '/v1/auth/oidc/callback', { code: 'other-code', state: other.data.state }, other.cookie);
      assert.equal(denied.status, 403, JSON.stringify(denied.data));
      assert.equal(denied.data.error, 'org_not_allowed');
    } finally {
      if (prior === undefined) delete process.env.OIDC_SYNAPSEDX_REDIRECT_URI;
      else process.env.OIDC_SYNAPSEDX_REDIRECT_URI = prior;
      await stub.close();
    }
  });

  it('makes the first OIDC identity of a new organization its administrator', async () => {
    const slug = `sso-admin-${Date.now()}`;
    const email = `sso-admin-${Date.now()}@example.com`;
    const sub = `sso-admin-sub-${Date.now()}`;
    const stub = await startStubIdp('RS256', { email, sub });
    try {
      setIdp(stub.url);
      const start = await begin(stub, slug);
      const cb = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie);
      assert.equal(cb.status, 200, JSON.stringify(cb.data));
      assert.equal(cb.data.user.email, email);
      assert.equal(cb.data.user.is_org_admin, true);
      assert.equal(cb.data.user.external_sub, sub);
    } finally {
      await stub.close();
    }
  });

  it('keeps OIDC sessions exempt for a pending local-password user', async () => {
    const slug = `sso-pending-${Date.now()}`;
    const email = `pending-${Date.now()}@example.com`;
    const org = await createOrganization(slug, 'Pending SSO User');
    const user = await upsertUser(org.id, email, 'Pending SSO User', `scim-${slug}`);
    await setUserPassword(user.id, await hashPassword('InitialPassword!2345'), { mustChangePassword: true });
    const stub = await startStubIdp('RS256', { email });
    try {
      setIdp(stub.url);
      const start = await begin(stub, slug);
      const cb = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie);
      assert.equal(cb.status, 200, JSON.stringify(cb.data));
      assert.equal(cb.data.mustChangePassword, false);
      assert.equal(verifyAccess(cb.data.accessToken).pcr, false);
      assert.equal((await getUserById(user.id))?.must_change_password, true, 'OIDC must not clear the pending local-password flag');
      assert.equal((await getUserById(user.id))?.external_sub, `scim-${slug}`);

      const me = await fetch(`${base}/v1/orgs`, {
        headers: { Authorization: `Bearer ${cb.data.accessToken}` },
      });
      assert.equal(me.status, 200);
      const refreshed = await fetch(`${base}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: cb.data.refreshToken }),
      });
      assert.equal(refreshed.status, 200);
      const refreshedBody: any = await refreshed.json();
      assert.equal(refreshedBody.mustChangePassword, false);
      assert.equal(verifyAccess(refreshedBody.accessToken).pcr, false);
    } finally {
      await stub.close();
    }
  });

  it('rejects a callback from another client with no initiating cookie', async () => {
    const stub = await startStubIdp('RS256', { email: 'attacker@example.com', sub: 'attacker-sub' });
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'csrf-no-cookie');
      const foreign = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state });
      assert.equal(foreign.status, 400);
      assert.equal(foreign.data.error, 'oidc_browser_required');
      assert.equal(foreign.data.accessToken, undefined);
      assert.equal(foreign.data.refreshToken, undefined);
      assert.equal(stub.stats.tokenRequests, 0, 'unbound callback must not reach the IdP');
      // A failed foreign attempt does not consume the initiating client's state.
      const legitimate = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie);
      assert.equal(legitimate.status, 200);
      assert.equal(legitimate.data.user.email, 'attacker@example.com');
    } finally {
      await stub.close();
    }
  });

  it('rejects another client cookie even when both clients started login', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const clientA = await begin(stub, 'csrf-two-clients');
      const clientB = await begin(stub, 'csrf-two-clients');
      assert.notEqual(clientA.cookie, clientB.cookie);
      const foreign = await call('POST', '/v1/auth/oidc/callback', {
        code: 'opaque-code', state: clientA.data.state,
      }, clientB.cookie);
      assert.equal(foreign.status, 400);
      assert.equal(foreign.data.error, 'oidc_bad_state');
      assert.equal(foreign.data.accessToken, undefined);
      assert.equal(stub.stats.tokenRequests, 0);
      const legitimate = await call('POST', '/v1/auth/oidc/callback', {
        code: 'opaque-code', state: clientA.data.state,
      }, clientA.cookie);
      assert.equal(legitimate.status, 200);
    } finally {
      await stub.close();
    }
  });

  it('atomically consumes OIDC state once under concurrent callbacks', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'csrf-one-time');
      const results = await Promise.all([
        call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie),
        call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie),
      ]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
      assert.equal(results.filter((r) => r.data.accessToken).length, 1);
      assert.equal(stub.stats.tokenRequests, 1);
      const replay = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: start.data.state }, start.cookie);
      assert.equal(replay.status, 400);
      assert.equal(replay.data.error, 'oidc_bad_state');
      assert.equal(stub.stats.tokenRequests, 1);
    } finally {
      await stub.close();
    }
  });

  it('a different IdP identity cannot join an existing org (#9)', async () => {
    const stubA = await startStubIdp('RS256');
    try {
      setIdp(stubA.url);
      const startA = await begin(stubA, 'joinsorg');
      const cbA = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: startA.data.state }, startA.cookie);
      assert.equal(cbA.status, 200); // first login founds the org
    } finally {
      await stubA.close();
    }
    const stubB = await startStubIdp('RS256', { email: 'intruder@example.com', sub: 'stub-sub-2' });
    try {
      setIdp(stubB.url);
      const startB = await begin(stubB, 'joinsorg');
      const cbB = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: startB.data.state }, startB.cookie);
      assert.equal(cbB.status, 403);
      assert.equal(cbB.data.error, 'org_membership_required');
    } finally {
      await stubB.close();
    }
  });

  it('OIDC_ALLOWED_ORGS gates which slugs can be targeted (#9)', async () => {
    process.env.OIDC_ALLOWED_ORGS = 'allowedorg';
    try {
      const stub = await startStubIdp('RS256');
      try {
        setIdp(stub.url);
        const blocked = await call('GET', '/v1/auth/oidc/start?org=otherorg');
        assert.equal(blocked.status, 403);
        assert.equal(blocked.data.error, 'org_not_allowed');
        const allowed = await begin(stub, 'allowedorg');
        const ok = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: allowed.data.state }, allowed.cookie);
        assert.equal(ok.status, 200);
      } finally {
        await stub.close();
      }
    } finally {
      delete process.env.OIDC_ALLOWED_ORGS;
    }
  });

  it('does not bypass local MFA for an OIDC user with an enrolled factor', async () => {
    const stub = await startStubIdp('RS256', { email: 'mfa-sso@example.com', sub: 'mfa-sso-sub' });
    try {
      setIdp(stub.url);
      await ensureTables();
      const org = await createOrganization(`mfaoidc${Date.now()}`, 'MFA OIDC', 'tenant');
      const user = await upsertUser(org.id, 'mfa-sso@example.com', 'MFA SSO');
      const start = await beginTotpEnrolment(user.id);
      assert.ok(start);
      const codes = await enableTotp(user.id);
      const callback = await begin(stub, org.slug);
      const cb = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: callback.data.state }, callback.cookie);
      assert.equal(cb.status, 401);
      assert.equal(cb.data.error, 'mfa_required');
      assert.ok(cb.data.mfaToken);
      assert.equal(cb.data.accessToken, undefined);
      const verify = await call('POST', '/v1/auth/mfa/verify', { mfaToken: cb.data.mfaToken, recoveryCode: codes[0] });
      assert.equal(verify.status, 200);
      assert.ok(verify.data.accessToken);
    } finally {
      await stub.close();
    }
  });

  it('lets an enrolled OIDC user sign in without a challenge when global MFA is disabled', async () => {
    const previousMfa = process.env.SYNAPSEONE_MFA_ENABLED;
    const stub = await startStubIdp('RS256', { email: 'mfa-disabled-sso@example.com', sub: 'mfa-disabled-sso-sub' });
    try {
      setIdp(stub.url);
      await ensureTables();
      const org = await createOrganization(`mfadisabledoidc${Date.now()}`, 'MFA Disabled OIDC', 'tenant');
      const user = await upsertUser(org.id, 'mfa-disabled-sso@example.com', 'MFA Disabled SSO');
      const start = await beginTotpEnrolment(user.id);
      assert.ok(start);
      await enableTotp(user.id);

      process.env.SYNAPSEONE_MFA_ENABLED = 'off';
      const callback = await begin(stub, org.slug);
      const cb = await call('POST', '/v1/auth/oidc/callback', { code: 'opaque-code', state: callback.data.state }, callback.cookie);
      assert.equal(cb.status, 200, JSON.stringify(cb.data));
      assert.ok(cb.data.accessToken);
      assert.equal(cb.data.error, undefined);
      assert.equal(cb.data.mfaToken, undefined);
      assert.equal(stub.stats.tokenRequests, 1);
      assert.equal(stub.stats.pkceFailures, 0);
    } finally {
      if (previousMfa === undefined) delete process.env.SYNAPSEONE_MFA_ENABLED;
      else process.env.SYNAPSEONE_MFA_ENABLED = previousMfa;
      await stub.close();
    }
  });

  it('requires an explicit organization at /start', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const r = await call('GET', '/v1/auth/oidc/start');
      assert.equal(r.status, 400);
      assert.equal(r.data.error, 'oidc_org_required');
    } finally {
      await stub.close();
    }
  });

  it('code without state is rejected', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const r = await call('POST', '/v1/auth/oidc/callback', { code: 'x' });
      assert.equal(r.status, 400);
      assert.equal(r.data.error, 'oidc_state_required');
    } finally {
      await stub.close();
    }
  });

  it('tampered or expired state is rejected', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const start = await call('GET', '/v1/auth/oidc/start?org=ssoorg');
      const [payload] = String(start.data.state).split('.');
      const bad = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: `${payload}.deadbeef` });
      assert.equal(bad.status, 400);
      // Expired: same payload shape, 11-minute-old timestamp, valid HMAC.
      const forged = Buffer.from(JSON.stringify({ org: 'ssoorg', t: Date.now() - 11 * 60 * 1000, n: 'x' })).toString('base64url');
      // Match stateSecret(): OIDC_STATE_SECRET (when configured) overrides the JWT key.
      const sig = createHmac('sha256', process.env.OIDC_STATE_SECRET || getJwtSecret()).update(forged).digest('hex');
      const exp = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: `${forged}.${sig}` });
      assert.equal(exp.status, 400);
      assert.equal(exp.data.error, 'oidc_state_expired');
    } finally {
      await stub.close();
    }
  });

  it('ID token nonce mismatch is rejected', async () => {
    const stub = await startStubIdp('RS256', { wrongNonce: true });
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'ssoorg');
      const r = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: start.data.state }, start.cookie);
      assert.equal(r.status, 502);
      assert.equal(r.data.error, 'oidc_bad_nonce');
    } finally {
      await stub.close();
    }
  });

  it('symmetric (HS256) IdP tokens are refused', async () => {
    const stub = await startStubIdp('HS256');
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'ssoorg');
      const r = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: start.data.state }, start.cookie);
      assert.equal(r.status, 502);
      assert.equal(r.data.error, 'oidc_bad_id_token');
    } finally {
      await stub.close();
    }
  });

  it('legacy unsigned states are rejected', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const legacy = Buffer.from(JSON.stringify({ org: 'ssoorg', t: Date.now() })).toString('base64url');
      const r = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: legacy });
      assert.equal(r.status, 400);
      assert.equal(r.data.error, 'oidc_bad_state');
    } finally {
      await stub.close();
    }
  });

  it('rogue discovery issuer is rejected', async () => {
    const stub = await startStubIdp('RS256', { wrongIssuer: true });
    try {
      setIdp(stub.url);
      // /start now resolves the authorize endpoint from discovery, so the
      // mismatch is caught before the browser is redirected.
      const start = await call('GET', '/v1/auth/oidc/start?org=ssoorg');
      assert.equal(start.status, 502);
      assert.equal(start.data.error, 'oidc_issuer_mismatch');
    } finally {
      await stub.close();
    }
  });

  it('unknown JWKS kid is rejected', async () => {
    const stub = await startStubIdp('RS256', { unknownKid: true });
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'ssoorg');
      const r = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: start.data.state }, start.cookie);
      assert.equal(r.status, 502);
      assert.equal(r.data.error, 'oidc_unknown_kid');
    } finally {
      await stub.close();
    }
  });

  it('missing email claim is rejected with guidance', async () => {
    const stub = await startStubIdp('RS256', { noEmail: true });
    try {
      setIdp(stub.url);
      const start = await begin(stub, 'ssoorg');
      const r = await call('POST', '/v1/auth/oidc/callback', { code: 'x', state: start.data.state }, start.cookie);
      assert.equal(r.status, 502);
      assert.equal(r.data.error, 'oidc_no_email');
    } finally {
      await stub.close();
    }
  });
});

describe('oidc config', () => {
  it('exposes issuer + client + codeExchange capability', async () => {
    const stub = await startStubIdp('RS256');
    try {
      setIdp(stub.url);
      const r = await call('GET', '/v1/auth/oidc/config');
      assert.equal(r.status, 200);
      assert.ok(r.data.issuer);
      assert.equal(r.data.clientId, 'test-client');
      assert.equal(r.data.codeExchange, true);
      // A loopback stub is intentionally not browser-public.
      assert.equal(r.data.issuerPublic, false);
      assert.equal(typeof r.data.demoCallback, 'boolean');
    } finally {
      await stub.close();
    }
  });

  it('reports a public HTTPS issuer as browser-reachable (no discovery needed)', async () => {
    const saved = process.env.OIDC_ISSUER;
    try {
      process.env.OIDC_ISSUER = 'https://auth.example.com/application/o/synapseone/';
      const r = await call('GET', '/v1/auth/oidc/config');
      assert.equal(r.status, 200);
      assert.equal(r.data.issuer, 'https://auth.example.com/application/o/synapseone/');
      assert.equal(r.data.issuerPublic, true);
      assert.ok(!/authentik-server|localhost|127\.0\.0\.1/.test(String(r.data.issuer)));
    } finally {
      if (saved === undefined) delete process.env.OIDC_ISSUER;
      else process.env.OIDC_ISSUER = saved;
    }
  });

  it('keeps the SSO entry point usable for a local http issuer in dev only', async () => {
    const savedIssuer = process.env.OIDC_ISSUER;
    const savedNodeEnv = process.env.NODE_ENV;
    try {
      process.env.OIDC_ISSUER = 'http://127.0.0.1:9000/application/o/synapseone/';
      process.env.NODE_ENV = 'development';
      const dev = await call('GET', '/v1/auth/oidc/config');
      assert.equal(dev.status, 200);
      assert.equal(dev.data.issuerPublic, false);
      assert.equal(dev.data.ssoAvailable, true);
      process.env.NODE_ENV = 'production';
      const prod = await call('GET', '/v1/auth/oidc/config');
      assert.equal(prod.status, 200);
      assert.equal(prod.data.ssoAvailable, false);
    } finally {
      if (savedIssuer === undefined) delete process.env.OIDC_ISSUER;
      else process.env.OIDC_ISSUER = savedIssuer;
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
    }
  });
});


describe('OIDC production configuration (#21)', () => {
  it('accepts only public HTTPS issuers', () => {
    assert.equal(isPublicHttpsUrl('https://auth.example.com/application/o/synapseone/'), true);
    assert.equal(isPublicHttpsUrl('http://auth.example.com/'), false);
    assert.equal(isPublicHttpsUrl('https://authentik-server:9000/application/o/synapseone/'), false);
    assert.equal(isPublicHttpsUrl('https://authentik-server/application/o/synapseone/'), false);
    assert.equal(isPublicHttpsUrl('https://127.0.0.1/'), false);
    assert.equal(isPublicHttpsUrl('https://10.0.0.5/'), false);
    assert.equal(isPublicHttpsUrl('https://192.168.1.10/'), false);
    assert.equal(isPublicHttpsUrl('https://172.20.0.4/'), false);
    assert.equal(isPublicHttpsUrl('https://idp.svc/'), false);
    assert.equal(isPublicHttpsUrl('https://localhost/'), false);
  });

  it('fails boot in production with an internal issuer, weak secret or non-public redirect', () => {
    const base = {
      NODE_ENV: 'production',
      OIDC_ISSUER: 'https://auth.example.com/application/o/synapseone/',
      OIDC_CLIENT_ID: 'synapseone-platform',
      OIDC_CLIENT_SECRET: 's3cret',
      OIDC_REDIRECT_URI: 'https://cloud.example.com/oidc/callback',
    } as NodeJS.ProcessEnv;
    assert.doesNotThrow(() => assertOidcConfig(base));
    assert.throws(
      () => assertOidcConfig({ ...base, OIDC_ISSUER: 'http://authentik-server:9000/application/o/synapseone/' }),
      /public HTTPS/,
    );
    // Explicit operator escape hatch for a private IdP that is not publicly
    // exposed yet; boot is allowed but the issuer remains internal.
    assert.doesNotThrow(() => assertOidcConfig({
      ...base,
      OIDC_ISSUER: 'http://authentik-server:9000/application/o/synapseone/',
      IAM_ALLOW_INTERNAL_OIDC_ISSUER: 'true',
    }));
    assert.throws(() => assertOidcConfig({ ...base, OIDC_ISSUER: '' }), /public HTTPS/);
    assert.throws(() => assertOidcConfig({ ...base, OIDC_CLIENT_ID: '' }), /OIDC_CLIENT_ID/);
    assert.throws(() => assertOidcConfig({ ...base, OIDC_CLIENT_SECRET: 'change_me_oidc_secret' }), /OIDC_CLIENT_SECRET/);
    assert.throws(() => assertOidcConfig({ ...base, OIDC_REDIRECT_URI: 'http://localhost:3000/oidc/callback' }), /OIDC_REDIRECT_URI/);
    assert.throws(() => assertOidcConfig({ ...base, OIDC_REDIRECT_URI: 'https://iam.internal/oidc/callback' }), /OIDC_REDIRECT_URI/);
    assert.doesNotThrow(() => assertOidcConfig({ ...base, NODE_ENV: 'development' }));
  });
});
