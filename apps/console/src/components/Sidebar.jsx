// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React from 'react';
import { ConsoleNavLink, useConsolePathname, useGuestNavigation } from './ConsoleNavigation.jsx';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faHouse,
  faBuilding,
  faBoxes,
  faUsers,
  faUserShield,
  faScroll,
  faKey,
  faSignature,
  faRobot,
  faListCheck,
  faFlask,
  faBook,
  faCode,
  faFileCode,
  faLock,
  faGauge,
} from '@fortawesome/free-solid-svg-icons';
import { useI18n } from '../lib/i18n-context.js';
import { ConsoleLink } from './ConsoleAccess.jsx';
import { mfaEnabled } from '../lib/site.js';
import BrandSymbol from './BrandSymbol.jsx';

const CORE_ITEMS = [
  { to: '/dashboard', key: 'dashboard', icon: faHouse, match: (p) => p.startsWith('/dashboard') },
  { to: '/orgs', key: 'orgs', icon: faBuilding, match: (p) => p.startsWith('/orgs') },
  { to: '/accounts', key: 'accounts', icon: faBoxes, match: (p) => p.startsWith('/accounts') },
  { to: '/users', key: 'users', icon: faUsers, match: (p) => p.startsWith('/users') },
  { to: '/roles', key: 'roles', icon: faUserShield, match: (p) => p.startsWith('/roles') },
  { to: '/policies', key: 'policies', icon: faScroll, match: (p) => p.startsWith('/policies') },
  { to: '/keys', key: 'keys', icon: faKey, match: (p) => p.startsWith('/keys') },
  { to: '/signing', key: 'signing', icon: faSignature, match: (p) => p.startsWith('/signing') },
  { to: '/service-accounts', key: 'serviceAccounts', icon: faRobot, match: (p) => p.startsWith('/service-accounts') },
  { to: '/quotas', key: 'quotas', icon: faGauge, match: (p) => p.startsWith('/quotas') },
  { to: '/authorize', key: 'authorize', icon: faFlask, match: (p) => p.startsWith('/authorize') },
  { to: '/audit', key: 'audit', icon: faListCheck, match: (p) => p.startsWith('/audit') },
  { to: '/security', key: 'security', icon: faLock, match: (p) => p.startsWith('/security') },
];

const PLATFORM_AS_CODE = { to: '/platform-as-code', key: 'platformAsCode', icon: faFileCode,
  match: (p) => p.startsWith('/platform-as-code') };

const DOC_ITEMS = [
  { to: '/api-docs', key: 'apiDocs', icon: faCode, match: (p) => p.startsWith('/api-docs') },
  { to: '/docs', key: 'docs', icon: faBook, match: (p) => p.startsWith('/docs') },
];

export function coreNavItems(guest = false) {
  const items = guest ? CORE_ITEMS : [...CORE_ITEMS, PLATFORM_AS_CODE];
  return items.filter((item) => item.to !== '/security' || mfaEnabled());
}

export default function Sidebar() {
  const pathname = useConsolePathname();
  const { m } = useI18n();
  const items = coreNavItems(useGuestNavigation());
  return (
    <aside
      aria-label="Core Navigation"
      className="fixed left-3 xl:left-5 top-0 h-screen w-64 xl:w-72 hidden lg:flex flex-col items-center z-30"
    >
      <ConsoleNavLink to="/" className="my-6 mt-8 ml-2 flex items-center gap-2">
        <BrandSymbol className="h-8 w-8 shrink-0" />
        <p className="whitespace-nowrap text-xl xl:text-2xl font-semibold bg-gradient-to-b from-[#0A72C4] to-[#4FACFE] bg-clip-text text-transparent">
          {m.console.title}
        </p>
      </ConsoleNavLink>
      <nav className="w-full bg-white rounded-3xl py-4 px-3 flex flex-col text-normal-text shadow-md max-h-[82vh] overflow-y-auto s1-thin-scroll">
        <div className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {m.console.core}
        </div>
        {items.map((it) => {
          const active = it.match(pathname);
          return (
            <ConsoleLink
              key={it.to}
              to={it.to}
              aria-current={active ? 'page' : undefined}
              lockedClassName="my-0.5 px-4 py-2 text-sm"
              className={`flex items-center px-4 py-2 my-0.5 rounded-2xl text-sm transition-colors ${
                active ? 'text-main-blue bg-main-blue/10 font-medium' : 'hover:bg-background'
              }`}
            >
              <FontAwesomeIcon icon={it.icon} className="mr-3 w-4" />
              {m.console.nav[it.key]}
            </ConsoleLink>
          );
        })}

        <div className="my-2 border-t border-slate-100" />

        <div className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          {m.console.docsSection}
        </div>
        {DOC_ITEMS.map((it) => {
          const active = it.match(pathname);
          return (
            <ConsoleNavLink
              key={it.to}
              to={it.to}
              aria-current={active ? 'page' : undefined}
              className={`flex items-center px-4 py-2 my-0.5 rounded-2xl text-sm transition-colors ${
                active ? 'text-main-blue bg-main-blue/10 font-medium' : 'hover:bg-background'
              }`}
            >
              <FontAwesomeIcon icon={it.icon} className="mr-3 w-4" />
              {m.console.nav[it.key]}
            </ConsoleNavLink>
          );
        })}
      </nav>
    </aside>
  );
}
