// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { useI18n } from '../lib/i18n-context.js';
import { Btn, Card, Err, Field, Input } from '../components/ui.jsx';
import SiteToggles from '../components/SiteToggles.jsx';

export default function ChangePassword() {
  const { auth, headers, logout } = useAuth();
  const { m } = useI18n();
  const t = m.passwordChange;
  const nav = useNavigate();
  const [form, setForm] = useState({ current: '', next: '', confirm: '' });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    if (!auth?.token) {
      setErr(new Error('Sign in with a user account to change a password.'));
      return;
    }
    if (form.next !== form.confirm) {
      setErr(new Error(t.mismatch));
      return;
    }
    if (form.next.length < 12) {
      setErr(new Error(t.requirement));
      return;
    }
    if (form.next === form.current) {
      setErr(new Error(t.same));
      return;
    }
    setBusy(true);
    try {
      await api.changePassword(form.current, form.next, headers);
      logout();
      nav('/login', { replace: true, state: { notice: t.success } });
    } catch (ex) {
      setErr(ex);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <SiteToggles className="fixed top-3 right-3 sm:top-4 sm:right-4" />
      <Card className="w-full max-w-md">
        <h1 className="text-2xl font-semibold text-main-text">{t.title}</h1>
        <p className="text-sm text-normal-text mt-2 mb-5">
          {auth?.mustChangePassword ? t.requiredSub : t.optionalSub}
        </p>
        {auth?.email && <p className="text-xs text-normal-text mb-4 break-all">{auth.email}</p>}
        <Err e={err} />
        <form onSubmit={submit}>
          <Field label={t.current}>
            <Input
              type="password"
              value={form.current}
              onChange={(e) => setForm({ ...form, current: e.target.value })}
              autoComplete="current-password"
              required
              autoFocus
            />
          </Field>
          <Field label={t.next} desc={t.requirement}>
            <Input
              type="password"
              value={form.next}
              onChange={(e) => setForm({ ...form, next: e.target.value })}
              autoComplete="new-password"
              minLength={12}
              required
            />
          </Field>
          <Field label={t.confirm}>
            <Input
              type="password"
              value={form.confirm}
              onChange={(e) => setForm({ ...form, confirm: e.target.value })}
              autoComplete="new-password"
              minLength={12}
              required
            />
          </Field>
          <Btn type="submit" loading={busy} disabled={busy || !form.current || !form.next || !form.confirm} className="w-full">
            {t.submit}
          </Btn>
        </form>
      </Card>
    </div>
  );
}
