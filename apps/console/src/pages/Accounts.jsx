// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React, { useEffect, useState } from 'react';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { Badge, Btn, Card, Empty, Err, Field, Input, Modal, PageTitle, Pager, SearchBox, Table, TableSkeleton } from '../components/ui.jsx';
import { ScopeBar, useScope } from '../components/Scope.jsx';

export default function Accounts() {
  const { headers, auth } = useAuth();
  const canAdmin = !!auth?.user?.is_org_admin;
  const scope = useScope();
  const [rows, setRows] = useState([]);
  const [err, setErr] = useState(null);
  const [loaded, setLoaded] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState(null);
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [renameAccount, setRenameAccount] = useState(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameFormErr, setRenameFormErr] = useState(null);
  const [renameValidation, setRenameValidation] = useState('');
  const [retireAccount, setRetireAccount] = useState(null);
  const [retireReason, setRetireReason] = useState('');
  const [retireFormErr, setRetireFormErr] = useState(null);
  const [retireValidation, setRetireValidation] = useState('');
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const limit = 20;

  const load = async () => {
    if (!scope.orgId) {
      setRows([]);
      setLoaded(true);
      return;
    }
    setErr(null);
    try {
      const v = await api.accountsPaged(scope.orgId, { limit, offset, q, status }, headers);
      setRows(Array.isArray(v?.items) ? v.items : []);
      setTotal(Number(v?.total) || 0);
    } catch (e) {
      setErr(e);
    } finally {
      setLoaded(true);
    }
  };

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [scope.orgId, headers, offset, q, status]);
  useEffect(() => { setOffset(0); }, [q, status]);

  const create = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setFormErr(null);
    setErr(null);
    try {
      await api.createAccount(scope.orgId, slug, name, headers);
      setOpen(false);
      setSlug('');
      setName('');
      load();
    } catch (ex) {
      setFormErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const openRename = (account) => {
    setRenameAccount(account);
    setRenameValue(account.display_name || account.slug || '');
    setRenameFormErr(null);
    setRenameValidation('');
  };

  const closeRename = () => {
    if (busy) return;
    setRenameAccount(null);
    setRenameFormErr(null);
    setRenameValidation('');
  };

  const saveRename = async (e) => {
    e.preventDefault();
    if (busy) return;
    const value = renameValue.trim();
    if (!value) {
      setRenameValidation('Account display name is required.');
      return;
    }
    if (value.length < 2) {
      setRenameValidation('Account display name must be at least 2 characters.');
      return;
    }
    setBusy(true);
    setRenameFormErr(null);
    setRenameValidation('');
    setErr(null);
    try {
      await api.updateAccount(renameAccount.id, value, headers);
      setRenameAccount(null);
      await load();
    } catch (ex) {
      setRenameFormErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const openRetire = (account) => {
    setRetireAccount(account);
    setRetireReason('');
    setRetireFormErr(null);
    setRetireValidation('');
  };

  const closeRetire = () => {
    if (busy) return;
    setRetireAccount(null);
    setRetireFormErr(null);
    setRetireValidation('');
  };

  const submitRetire = async (e) => {
    e.preventDefault();
    if (busy || !retireAccount) return;
    const reason = retireReason.trim();
    if (!reason) {
      setRetireValidation('An audit reason is required.');
      return;
    }
    if (reason.length < 3) {
      setRetireValidation('Audit reason must be at least 3 characters.');
      return;
    }
    setBusy(true);
    setRetireFormErr(null);
    setRetireValidation('');
    setErr(null);
    try {
      await api.retireAccount(retireAccount.id, reason, headers);
      setRetireAccount(null);
      await load();
    } catch (ex) {
      setRetireFormErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const reactivate = async (account) => {
    if (!window.confirm(`Reactivate account "${account.slug}"? Revoked credentials stay revoked.`)) return;
    setErr(null);
    try {
      await api.reactivateAccount(account.id, headers);
      await load();
    } catch (ex) {
      setErr(ex);
    }
  };

  return (
    <>
      <PageTitle title="Accounts" sub="Isolated environments such as prod or staging" right={canAdmin && scope.orgId ? <Btn onClick={() => { setFormErr(null); setOpen(true); }}>+ New</Btn> : undefined} />
      <Err e={err} />
      <ScopeBar scope={scope} showAccount={false} />
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex-1 min-w-[240px]"><SearchBox value={q} onChange={setQ} placeholder="Search accounts…" /></div>
        <select value={status} onChange={(e) => setStatus(e.target.value)} className="mb-3 px-3 py-2 rounded-2xl border border-slate-200 text-sm bg-white">
          <option value="">All statuses</option>
          <option value="active">active</option>
          <option value="retired">retired</option>
        </select>
      </div>
      <Card>
        {!loaded ? (
          <TableSkeleton rows={4} cols={3} />
        ) : rows.length ? (
          <Table head={['Slug', 'Display name', 'Status', 'ID', 'Actions']}>
            {rows.map((a) => (
              <tr key={a.id} className="border-t border-slate-100">
                <td className="py-2 pr-4 font-medium text-main-text">{a.slug}</td>
                <td className="py-2 pr-4">{a.display_name}</td>
                <td className="py-2 pr-4"><Badge tone={(a.status || 'active') === 'active' ? 'green' : 'red'}>{a.status || 'active'}</Badge></td>
                <td className="py-2 pr-4 text-xs text-normal-text font-mono">{a.id?.slice(0, 8)}…</td>
                <td className="py-2 pr-4">
                  {canAdmin && (
                    <>
                      <button type="button" className="text-xs text-main-blue hover:underline mr-3" onClick={() => openRename(a)}>Rename</button>
                      {(a.status || 'active') === 'active' ? (
                        <button type="button" className="text-xs text-red-500 hover:underline" onClick={() => openRetire(a)}>Retire</button>
                      ) : (
                        <button className="text-xs text-main-blue hover:underline" onClick={() => reactivate(a)}>Reactivate</button>
                      )}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty text={scope.orgId ? 'No accounts yet' : 'Pick an organization to see its accounts'} />
        )}
      </Card>
      <Pager total={total} limit={limit} offset={offset} onChange={setOffset} loading={!loaded} />
      {renameAccount && (
        <Modal title="Rename account" onClose={closeRename}>
          <form onSubmit={saveRename} noValidate>
            {(renameValidation || renameFormErr) && (
              <div id={`account-rename-${renameAccount.id}-error`} className="mb-3">
                {renameValidation ? (
                  <p role="alert" className="rounded-2xl bg-red-500/10 px-4 py-3 text-sm text-red-700">{renameValidation}</p>
                ) : <Err e={renameFormErr} />}
              </div>
            )}
            <Field label="Display name" desc={`Account slug: ${renameAccount.slug}`}>
              <Input
                value={renameValue}
                onChange={(e) => { setRenameValue(e.target.value); setRenameValidation(''); setRenameFormErr(null); }}
                required
                minLength={2}
                maxLength={200}
                autoFocus
                disabled={busy}
                aria-invalid={renameValidation || renameFormErr ? true : undefined}
                aria-describedby={renameValidation || renameFormErr ? `account-rename-${renameAccount.id}-error` : undefined}
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Btn kind="secondary" onClick={closeRename} disabled={busy}>Cancel</Btn>
              <Btn type="submit" loading={busy}>Save name</Btn>
            </div>
          </form>
        </Modal>
      )}
      {retireAccount && (
        <Modal title="Retire account" onClose={closeRetire}>
          <form onSubmit={submitRetire} noValidate>
            {(retireValidation || retireFormErr) && (
              <div id={`account-retire-${retireAccount.id}-error`} className="mb-3">
                {retireValidation ? (
                  <p role="alert" className="rounded-2xl bg-red-500/10 px-4 py-3 text-sm text-red-700">{retireValidation}</p>
                ) : <Err e={retireFormErr} />}
              </div>
            )}
            <div className="mb-4 rounded-2xl bg-amber-50 p-3 text-sm text-main-text">
              <p className="font-medium">What happens when you retire this account?</p>
              <ul className="mt-1 list-disc pl-5 text-normal-text">
                <li>Access to the account is blocked.</li>
                <li>Existing data is retained.</li>
                <li>All API keys and service accounts are revoked.</li>
                <li>Reactivating the account does not restore revoked credentials.</li>
              </ul>
            </div>
            <Field label="Audit reason (required)" desc="Recorded in the audit log. Enter at least 3 characters.">
              <textarea
                value={retireReason}
                onChange={(e) => { setRetireReason(e.target.value); setRetireValidation(''); setRetireFormErr(null); }}
                rows={3}
                required
                minLength={3}
                maxLength={500}
                autoFocus
                disabled={busy}
                aria-invalid={retireValidation || retireFormErr ? true : undefined}
                aria-describedby={retireValidation || retireFormErr ? `account-retire-${retireAccount.id}-error` : undefined}
                className="w-full px-3 py-2 rounded-2xl border border-slate-200 text-sm text-main-text outline-none focus:border-main-blue"
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Btn kind="secondary" onClick={closeRetire} disabled={busy}>Cancel</Btn>
              <Btn type="submit" kind="danger" loading={busy}>Retire account</Btn>
            </div>
          </form>
        </Modal>
      )}
      {open && (
        <Modal title="New account" onClose={() => { setOpen(false); setFormErr(null); }}>
          <form onSubmit={create}><Err e={formErr} />
            <Field label="Slug (unique in the org)">
              <Input value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="prod" />
            </Field>
            <Field label="Display name">
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Production" />
            </Field>
            <Btn type="submit" loading={busy}>Create</Btn>
          </form>
        </Modal>
      )}
    </>
  );
}
