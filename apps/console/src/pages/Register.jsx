// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React, { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { Btn, Err, Field, Input } from '../components/ui.jsx';
import SiteToggles from '../components/SiteToggles.jsx';
import { mfaEnabled } from '../lib/site.js';
import { providerLabel } from '../lib/sso.js';

export default function Register() {
  const { auth, acceptInvite } = useAuth();
  const nav = useNavigate();
  const [form, setForm] = useState({ token: '', password: '', confirm: '', displayName: '' });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const [activating, setActivating] = useState(false);
  const [sso, setSso] = useState(null);
  const [org, setOrg] = useState('');
  const [ssoErr, setSsoErr] = useState(null);
  const [ssoBusy, setSsoBusy] = useState(false);
  const [orgError, setOrgError] = useState('');

  useEffect(() => {
    let alive = true;
    api.oidcConfig()
      .then((cfg) => { if (alive) setSso(cfg); })
      .catch(() => { if (alive) setSso(null); });
    return () => { alive = false; };
  }, []);

  // Once activation succeeds, the new auth state must not race the explicit
  // redirect. Offer MFA setup only on deployments where MFA is enabled.
  if (auth && !activating) return <Navigate to={auth.mustChangePassword ? '/change-password' : '/dashboard'} replace />;

  const provider = providerLabel(sso?.provider);
  const ssoAvailable = sso ? (sso.ssoAvailable ?? sso.issuerPublic) !== false : null;

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    if (form.password !== form.confirm) {
      setErr(new Error('Passwords do not match.'));
      return;
    }
    if (form.password.length < 12) {
      setErr(new Error('Password must be at least 12 characters.'));
      return;
    }
    setBusy(true);
    setActivating(true);
    try {
      const result = await acceptInvite(form.token.trim(), form.password, form.displayName.trim() || undefined);
      nav(result?.mustChangePassword ? '/change-password' : mfaEnabled() ? '/security' : '/dashboard', { replace: true });
    } catch (ex) {
      setActivating(false);
      setErr(ex);
    } finally {
      setBusy(false);
    }
  };

  const submitSso = async () => {
    setSsoErr(null);
    const slug = org.trim().toLowerCase();
    if (!slug) {
      setOrgError(`Enter your organization slug before continuing with ${provider}.`);
      return;
    }
    if (!/^[a-z0-9-]{1,64}$/.test(slug)) {
      setOrgError('Organization slug must be 1-64 lowercase letters, numbers or hyphens.');
      return;
    }
    setOrgError('');
    setSsoBusy(true);
    try {
      const start = await api.oidcStart(slug);
      if (!start || typeof start.authorizeUrl !== 'string' || !start.authorizeUrl || !start.state) {
        throw new Error('SSO is not configured (missing authorizeUrl from server).');
      }
      // Bind the signed state to this browser tab; the callback refuses a
      // state that was not issued by this tab (login CSRF protection).
      try { sessionStorage.setItem('synapseone.oidc.state', String(start.state)); } catch { /* storage blocked */ }
      window.location.href = start.authorizeUrl;
    } catch (ex) {
      setSsoErr(ex);
      setSsoBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4">
      <SiteToggles className="fixed top-3 right-3 sm:top-4 sm:right-4" />
      <div className="bg-white rounded-3xl shadow-md p-8 w-full max-w-md">
        <h1 className="text-3xl font-semibold text-center bg-gradient-to-b from-main-start to-main-end bg-clip-text text-transparent">
          Activate account
        </h1>
        <p className="text-center text-normal-text text-sm mt-2 mb-6">
          Enter the one-time activation code from your administrator, then choose a password.
        </p>
        <Err e={err} />
        <form onSubmit={submit}>
          <Field label="Activation code">
            <Input
              value={form.token}
              onChange={(e) => setForm({ ...form, token: e.target.value })}
              autoComplete="off"
              spellCheck={false}
              placeholder="synapseone_invite_…"
              required
            />
          </Field>
          <Field label="Display name (optional)">
            <Input value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} autoComplete="name" />
          </Field>
          <Field label="Password (12+ characters)">
            <Input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" required />
          </Field>
          <Field label="Confirm password">
            <Input type="password" value={form.confirm} onChange={(e) => setForm({ ...form, confirm: e.target.value })} autoComplete="new-password" required />
          </Field>
          <Btn type="submit" loading={busy} disabled={busy || !form.token.trim() || !form.password || !form.confirm} className="w-full">
            <span className="block w-full text-center">Activate account</span>
          </Btn>
        </form>

        <div className="flex items-center gap-3 my-5">
          <div className="flex-1 h-px bg-slate-200" />
          <span className="text-xs text-normal-text">or</span>
          <div className="flex-1 h-px bg-slate-200" />
        </div>
        <p className="text-xs text-normal-text mb-3">
          Create a new organization or sign in with <span className="font-medium">{provider}</span>.
          To join an existing organization, ask an administrator for an activation code.
        </p>
        <Err e={ssoErr} />
        <Field label={`Organization slug for ${provider}`}>
          <Input
            value={org}
            onChange={(e) => {
              setOrg(e.target.value);
              if (orgError) setOrgError('');
            }}
            placeholder="your-org"
            autoComplete="organization"
            aria-invalid={orgError ? 'true' : undefined}
          />
          {orgError && <p className="text-xs text-red-600 mt-1" role="alert">{orgError}</p>}
        </Field>
        <button
          type="button"
          onClick={submitSso}
          disabled={ssoBusy || ssoAvailable === false}
          className="w-full py-2.5 rounded-2xl text-sm font-medium bg-background text-main-text disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center justify-center gap-2"
          title={ssoAvailable === false ? 'SSO is not configured with a public HTTPS identity provider yet.' : undefined}
        >
          {ssoBusy && <span className="sdx-spinner h-4 w-4 border-2" />}
          {ssoBusy ? 'Redirecting…' : ssoAvailable === false ? 'SSO unavailable' : `Continue with ${provider}`}
        </button>
        {ssoAvailable === false && (
          <p className="text-xs text-amber-600 mt-2">SSO is not configured with a public HTTPS identity provider yet. Use an activation code.</p>
        )}

        <p className="text-xs text-normal-text mt-4 text-center">
          Already activated? <Link to="/login" className="text-main-blue">Sign in</Link>
        </p>
        <p className="text-xs text-normal-text mt-2 text-center">
          Activation codes are single-use and expire after 7 days.
        </p>
      </div>
    </div>
  );
}
