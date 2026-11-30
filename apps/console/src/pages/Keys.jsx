// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React, { useEffect, useRef, useState } from 'react';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { Badge, Btn, Card, Code, Empty, Err, Field, Input, Modal, PageTitle, Pager, SearchBox, Table, TableSkeleton } from '../components/ui.jsx';
import { ScopeBar, useScope } from '../components/Scope.jsx';
import TenantKeyScopePicker, { TenantKeyScopeBadges } from '../components/TenantKeyScopePicker.jsx';
import { TENANT_KEY_SCOPE_OPTIONS } from '../lib/api-key-scopes.js';

const when = (v) => (v ? new Date(v).toLocaleString() : '–');

function keyStatus(k) {
  if (k.revoked_at) return { tone: 'gray', label: 'revoked' };
  if (k.expires_at && new Date(k.expires_at).getTime() < Date.now()) return { tone: 'gray', label: 'expired' };
  if (k.expires_at) return { tone: 'amber', label: 'expiring' };
  return { tone: 'green', label: 'live' };
}

export default function Keys() {
  const { headers, auth } = useAuth();
  const me = auth?.user?.id || null;
  const scope = useScope();
  const [rows, setRows] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState(null);
  const [name, setName] = useState('console');
  const [scopes, setScopes] = useState(['*:read']);
  const [bindToMe, setBindToMe] = useState(true);
  const [created, setCreated] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const [rotating, setRotating] = useState(null);
  const [rotateTarget, setRotateTarget] = useState(null);
  const [grace, setGrace] = useState('300');
  const [rotateErr, setRotateErr] = useState(null);
  const [sessions, setSessions] = useState(null);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const limit = 20;
  const loadSeq = useRef(0);

  const load = async () => {
    if (!scope.accountId) {
      setRows([]);
      setLoaded(true);
      return;
    }
    const my = ++loadSeq.current;
    setErr(null);
    try {
      const v = await api.keysPaged(scope.accountId, { limit, offset, q, status }, headers);
      if (loadSeq.current === my) { setRows(Array.isArray(v?.items) ? v.items : []); setTotal(Number(v?.total) || 0); }
    } catch (e) {
      if (loadSeq.current === my) setErr(e);
    } finally {
      if (loadSeq.current === my) setLoaded(true);
    }
  };

  const loadSessions = async () => {
    if (!headers.token) return setSessions([]);
    try {
      const v = await api.sessions(headers);
      setSessions(Array.isArray(v) ? v : []);
    } catch {
      setSessions([]);
    }
  };

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [scope.accountId, headers, offset, q, status]);
  useEffect(() => { setOffset(0); }, [q, status]);

  useEffect(() => {
    loadSessions();
  }, [headers]);

  const create = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!scope.accountId) {
      setErr(new Error('Pick an account before creating a key'));
      return;
    }
    if (!name.trim()) {
      setFormErr(new Error('Enter a name for the key'));
      return;
    }
    if (!scopes.length) {
      setFormErr(new Error('Select at least one permission for the key'));
      return;
    }
    setBusy(true);
    setErr(null);
    setFormErr(null);
    try {
      const k = await api.createKey(scope.accountId, name.trim(), headers, { scopes, userId: bindToMe ? me : null });
      setCreated({ ...k, title: 'New API key (save it now!)' });
      setOpen(false);
      setName('console');
      setScopes(['*:read']);
      load();
    } catch (ex) {
      setFormErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (id) => {
    if (revoking) return;
    if (!window.confirm('Revoke this key? Calls using it will start failing.')) return;
    setRevoking(id);
    try {
      await api.revokeKey(id, headers);
      setCreated(null);
      load();
    } catch (e) {
      setErr(e);
    } finally {
      setRevoking(null);
    }
  };

  const openRotate = (id) => {
    if (rotating) return;
    setRotateTarget(id);
    setGrace('300');
    setRotateErr(null);
  };

  const rotate = async (e) => {
    e.preventDefault();
    if (rotating || !rotateTarget) return;
    const raw = grace.trim();
    const seconds = Number(raw);
    if (!raw || !Number.isInteger(seconds) || seconds < 0 || seconds > 604800) {
      setRotateErr(new Error('Choose a valid grace period'));
      return;
    }
    setRotating(rotateTarget);
    setRotateErr(null);
    try {
      const k = await api.rotateKey(rotateTarget, seconds, headers);
      setCreated({ ...k, title: 'Rotated API key (save the new secret now!)' });
      setRotateTarget(null);
      load();
    } catch (ex) {
      setRotateErr(ex);
    } finally {
      setRotating(null);
    }
  };

  const revokeSession = async (id) => {
    if (!window.confirm('Sign this session out? Its refresh token stops working.')) return;
    try {
      await api.revokeSession(id, headers);
      loadSessions();
    } catch (e) {
      setErr(e);
    }
  };

  useEffect(() => {
    setErr(null);
  }, [scope.accountId]);

  return (
    <>
      <PageTitle title="API Keys & Sessions" sub="Scoped, owner-bound, rotatable credentials, secrets are shown only once" right={<Btn onClick={() => { setFormErr(null); setOpen(true); }}>+ New key</Btn>} />
      <Err e={err} />
      <ScopeBar scope={scope} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex-1 min-w-[240px]"><SearchBox value={q} onChange={setQ} placeholder="Search API keys…" /></div>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="mb-3 px-3 py-2 rounded-2xl border border-slate-200 text-sm bg-white">
          <option value="">All statuses</option>
          <option value="active">Active</option>
          <option value="revoked">Revoked</option>
          <option value="expired">Expired</option>
        </select>
      </div>
      <Card>
        <p className="text-sm text-normal-text mb-3">
          Keys belong to account <b className="text-main-text">{scope.accounts.find((a) => a.id === scope.accountId)?.slug || '–'}</b>.
          A key's <b className="text-main-text">permissions</b> cap what it may do (e.g. <code>storage:*</code>); a key bound to a user also
          inherits, and can never exceed, that user's policies.
        </p>
        {!loaded ? (
          <TableSkeleton rows={4} cols={8} />
        ) : !scope.accountId ? (
          <Empty text="Pick an account first" />
        ) : rows.length ? (
          <Table head={['Name', 'Prefix', 'Permissions', 'Owner', 'Last used', 'Expires', 'Status', '']}>
            {rows.map((k) => {
              const st = keyStatus(k);
              const live = st.label === 'live' || st.label === 'expiring';
              return (
                <tr key={k.id} className="border-t border-slate-100">
                  <td className="py-2 pr-4 font-medium text-main-text">{k.name}</td>
                  <td className="py-2 pr-4 text-xs text-normal-text font-mono">{k.prefix}…</td>
                  <td className="py-2 pr-4 text-xs text-normal-text"><TenantKeyScopeBadges scopes={k.scopes} /></td>
                  <td className="py-2 pr-4 text-xs text-normal-text">
                    {k.user_id ? (k.user_id === me ? 'you' : <span className="font-mono">{k.user_id.slice(0, 8)}…</span>) : 'account'}
                  </td>
                  <td className="py-2 pr-4 text-xs text-normal-text">{when(k.last_used_at)}</td>
                  <td className="py-2 pr-4 text-xs text-normal-text">
                    {k.expires_at ? new Date(k.expires_at).toLocaleString() : 'never'}
                  </td>
                  <td className="py-2 pr-4">
                    <Badge tone={st.tone}>{st.label}</Badge>
                  </td>
                  <td className="py-2 text-right whitespace-nowrap">
                    {live && (
                      <>
                        <button onClick={() => openRotate(k.id)} disabled={rotating === k.id} className="text-xs text-blue-600 disabled:opacity-50 mr-3">
                          {rotating === k.id ? 'Rotating…' : 'Rotate'}
                        </button>
                        <button onClick={() => revoke(k.id)} disabled={revoking === k.id} className="text-xs text-red-500 disabled:opacity-50 inline-flex items-center gap-1.5">
                          {revoking === k.id && <span className="sdx-spinner h-3.5 w-3.5 border-2" />}
                          {revoking === k.id ? 'Revoking…' : 'Revoke'}
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </Table>
        ) : (
          <Empty text="No keys yet" />
        )}
        {loaded && scope.accountId && (rows.length > 0 || offset > 0) && (
          <Pager total={total} limit={limit} offset={offset} onChange={setOffset} />
        )}
      </Card>

      <div className="mt-4">
        <Card>
          <h3 className="font-semibold text-main-text mb-1">Your sessions</h3>
          <p className="text-sm text-normal-text mb-3">Each sign-in holds a rotating refresh token. Sign out a lost device without touching the others.</p>
          {sessions === null ? (
            <TableSkeleton rows={2} cols={3} />
          ) : sessions.length ? (
            <Table head={['Session', 'Signed in', 'Expires', '']}>
              {sessions.map((s, i) => (
                <tr key={s.id} className="border-t border-slate-100">
                  <td className="py-2 pr-4 text-xs font-mono text-normal-text">{s.id.slice(0, 8)}… {i === 0 && <Badge tone="blue">newest</Badge>}</td>
                  <td className="py-2 pr-4 text-xs text-normal-text">{when(s.created_at)}</td>
                  <td className="py-2 pr-4 text-xs text-normal-text">{when(s.expires_at)}</td>
                  <td className="py-2 text-right">
                    <button onClick={() => revokeSession(s.id)} className="text-xs text-red-500">Sign out</button>
                  </td>
                </tr>
              ))}
            </Table>
          ) : (
            <Empty text={headers.token ? 'No active sessions' : 'Signed in with an API key, no sessions'} />
          )}
        </Card>
      </div>

      {rotateTarget && (
        <Modal title="Rotate API key" onClose={() => { if (!rotating) setRotateTarget(null); }}>
          <form onSubmit={rotate}>
            <Err e={rotateErr} />
            <p className="text-sm text-normal-text mb-3">
              Issue a replacement secret. The old key stays valid during the grace period, then stops working.
            </p>
            <Field label="Keep the old key working for" desc="The old key stops working when this period ends.">
              <select
                value={grace}
                onChange={(e) => setGrace(e.target.value)}
                autoFocus
                className="w-full px-3 py-2 rounded-2xl border border-slate-200 text-sm bg-white outline-none focus:border-main-blue"
              >
                <option value="0">Immediately</option>
                <option value="300">5 minutes</option>
                <option value="3600">1 hour</option>
                <option value="86400">1 day</option>
                <option value="604800">7 days</option>
              </select>
            </Field>
            <div className="flex justify-end gap-2">
              <Btn kind="secondary" onClick={() => setRotateTarget(null)} disabled={!!rotating}>Cancel</Btn>
              <Btn type="submit" loading={!!rotating}>Rotate key</Btn>
            </div>
          </form>
        </Modal>
      )}
      {created && (
        <Modal title={created.title} onClose={() => setCreated(null)}>
          <p className="text-xs text-normal-text mb-2">API key</p>
          <Code data={created.apiKey} wrap />
          <details className="mt-3">
            <summary className="cursor-pointer text-xs text-main-blue">Key details</summary>
            <div className="mt-2">
              <Code data={{ id: created.id, prefix: created.prefix, ...(created.rotatedFrom ? { rotatedFrom: created.rotatedFrom, oldKeyExpiresAt: created.oldKeyExpiresAt } : {}) }} />
            </div>
          </details>
        </Modal>
      )}
      {open && (
        <Modal title="New API key" onClose={() => { setOpen(false); setFormErr(null); }}>
          <form onSubmit={create}><Err e={formErr} />
            <Field label="Key name">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="console" required maxLength={100} />
            </Field>
            <TenantKeyScopePicker
              options={TENANT_KEY_SCOPE_OPTIONS}
              selected={scopes}
              onChange={setScopes}
              disabled={busy}
            />
            {me && (
              <label className="flex items-center gap-2 text-sm text-normal-text mb-4">
                <input type="checkbox" checked={bindToMe} onChange={(e) => setBindToMe(e.target.checked)} />
                Bind to me, the key inherits my permissions (recommended)
              </label>
            )}
            <Btn type="submit" loading={busy} disabled={!scope.accountId || !name.trim() || !scopes.length}>Create key</Btn>
          </form>
        </Modal>
      )}
      <p className="mt-3 text-xs text-normal-text">
        <Badge>Tip</Badge> Set <code>AUTHZ_MODE=enforce</code> on the gateway to block requests that scopes or policies do not allow
        (<code>audit</code> only logs them).
      </p>
    </>
  );
}
