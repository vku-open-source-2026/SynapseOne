// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React, { createContext, useContext, useEffect, useId, useState } from 'react';
import { LockKeyhole } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { ConsoleNavLink } from './ConsoleNavigation.jsx';
import { api } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import { useI18n } from '../lib/i18n-context.js';
import { useScope } from './Scope.jsx';
import { Card, PageSkeleton, PageTitle } from './ui.jsx';

const AccessContext = createContext({ access: null, loading: false });

export function ConsoleAccessProvider({ children }) {
  const { headers } = useAuth();
  const { accountId } = useScope();
  const [result, setResult] = useState(null);

  useEffect(() => {
    let active = true;
    api.consoleAccess(accountId, headers).then(
      ({ access }) => { if (active) setResult({ headers, accountId, access }); },
      () => { if (active) setResult({ headers, accountId, access: null }); },
    );
    return () => { active = false; };
  }, [headers, accountId]);

  const ready = result?.headers === headers && result.accountId === accountId;
  return (
    <AccessContext.Provider value={{ access: ready ? result.access : null, loading: !ready }}>
      {children}
    </AccessContext.Provider>
  );
}

function entryPath(to) {
  const path = to.split(/[?#]/, 1)[0].replace(/\/+$/, '').toLowerCase();
  return path === '/workflow-runners' ? '/runner-engine' : path;
}

export function useConsoleAccess(to) {
  const { access } = useContext(AccessContext);
  return access?.[entryPath(to)] !== false;
}

export function ConsoleLink({ to, className = '', lockedClassName = '', children, ...props }) {
  const enabled = useConsoleAccess(to);
  const { m } = useI18n();
  const hint = useId();

  if (enabled) return <ConsoleNavLink to={to} className={className} {...props}>{children}</ConsoleNavLink>;

  return (
    <span
      role="link"
      aria-disabled="true"
      aria-describedby={hint}
      tabIndex={0}
      className={`group/locked block max-w-full cursor-default rounded-xl text-normal-text focus-visible:outline focus-visible:outline-2 focus-visible:outline-main-blue ${lockedClassName}`}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        {children}
        <LockKeyhole size={14} className="ml-auto shrink-0" aria-hidden="true" />
      </span>
      <span id={hint} className="sr-only group-hover/locked:not-sr-only group-focus/locked:not-sr-only [@media(hover:none)]:not-sr-only text-xs leading-5">
        {m.console.accessDenied}
      </span>
    </span>
  );
}

export function ConsoleRouteAccess({ children }) {
  const { pathname } = useLocation();
  const { loading } = useContext(AccessContext);
  const { m } = useI18n();
  const enabled = useConsoleAccess(pathname);
  if (loading && !['/dashboard', '/docs', '/api-docs', '/security'].includes(entryPath(pathname))) {
    return <PageSkeleton />;
  }
  if (enabled) return children;
  return (
    <>
      <PageTitle title={m.console.serviceLocked} />
      <Card>
        <p className="flex items-center gap-2 text-sm text-normal-text">
          <LockKeyhole size={16} aria-hidden="true" />
          {m.console.accessDenied}
        </p>
      </Card>
    </>
  );
}
