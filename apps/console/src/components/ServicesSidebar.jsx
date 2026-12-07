// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React, { useState } from 'react';
import { ConsoleNavLink, useConsolePathname, useGuestNavigation } from './ConsoleNavigation.jsx';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faCode,
  faMagnifyingGlass,
  faXmark,
} from '@fortawesome/free-solid-svg-icons';
import { useI18n } from '../lib/i18n-context.js';
import { SERVICE_TRAY_CATALOG, matchesService } from '../lib/service-catalog.js';
import { SERVICE_ICONS } from '../lib/service-icons.js';
import { ConsoleLink, useConsoleAccess } from './ConsoleAccess.jsx';

// Kept as a named export for Topbar and existing imports.
export const PLATFORM_SERVICES = SERVICE_TRAY_CATALOG;

export default function ServicesSidebar({ open = true, onToggle }) {
  const pathname = useConsolePathname();
  const guest = useGuestNavigation();
  const [query, setQuery] = useState('');
  const { m } = useI18n();
  const copy = (svc) => m.services[svc.id] || svc;

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const filtered = SERVICE_TRAY_CATALOG.filter((svc) => {
    if (!q) return true;
    const localized = copy(svc);
    return [svc.label, localized.label, svc.category, localized.category, svc.desc, localized.desc, ...svc.keywords]
      .filter(Boolean)
      .some((value) => value.toLowerCase().includes(q));
  });

  return (
    <aside
      aria-label={m.console.servicesSection}
      className="fixed right-3 xl:right-5 top-0 h-screen w-64 xl:w-72 hidden lg:flex flex-col z-30 pt-4 pb-6"
    >
      <div className="w-full bg-white rounded-3xl p-4 shadow-md max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
          <div className="flex items-center gap-2">
            <span aria-hidden="true" className={`h-2 w-2 rounded-full ${guest ? 'bg-slate-400' : 'animate-pulse bg-emerald-500'}`} />
            <h2 className="font-semibold text-sm text-main-text">{m.console.servicesSection}</h2>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="text-[11px] font-medium text-main-blue bg-main-blue/10 px-2 py-0.5 rounded-full">
              {filtered.length}
            </span>
            {onToggle && (
              <button
                type="button"
                onClick={onToggle}
                title={m.console.collapseServices}
                className="text-normal-text hover:text-main-text p-1 text-xs"
              >
                <FontAwesomeIcon icon={faXmark} />
              </button>
            )}
          </div>
        </div>

        <div className="relative mt-3 mb-3">
          <FontAwesomeIcon
            icon={faMagnifyingGlass}
            className="absolute left-3 top-2.5 text-xs text-normal-text"
          />
          <input
            type="text"
            placeholder={m.console.searchServices}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full pl-8 pr-7 py-1.5 rounded-2xl border border-slate-200 text-xs text-main-text outline-none focus:border-main-blue transition-colors bg-background/50 focus:bg-white"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="absolute right-2.5 top-2 text-xs text-normal-text hover:text-main-text"
            >
              <FontAwesomeIcon icon={faXmark} />
            </button>
          )}
        </div>

        <nav className="flex-1 overflow-y-auto space-y-2 pr-1 s1-thin-scroll">
          {filtered.length === 0 ? (
            <div className="py-8 text-center text-xs text-normal-text">
              <p>{m.console.noServices} &ldquo;{query}&rdquo;</p>
              <button
                type="button"
                onClick={() => setQuery('')}
                className="mt-2 text-main-blue underline hover:text-main-end"
              >
                {m.console.clearSearch}
              </button>
            </div>
          ) : (
            filtered.map((svc) => (
              <ServiceCard key={svc.id} service={svc} localized={copy(svc)} pathname={pathname} docsLabel={m.nav.docs} />
            ))
          )}
        </nav>

        <div className="mt-3 pt-3 border-t border-slate-100 text-[11px] text-normal-text flex items-center justify-between">
          <span>{m.console.servicesFooter}</span>
          <ConsoleNavLink to="/api-docs" className="text-main-blue hover:underline flex items-center gap-1">
            <FontAwesomeIcon icon={faCode} className="text-[10px]" /> API
          </ConsoleNavLink>
        </div>
      </div>
    </aside>
  );
}

function ServiceCard({ service, localized, pathname, docsLabel }) {
  const enabled = useConsoleAccess(service.consoleRoute);
  const active = enabled && matchesService(service, pathname);
  const label = localized.label || service.label;
  const icon = (
    <span
      style={{ background: service.bgGradient, boxShadow: `0 3px 8px ${service.shadowColor}` }}
      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-white"
    >
      <FontAwesomeIcon icon={SERVICE_ICONS[service.id]} className="h-3.5 w-3.5" />
    </span>
  );
  if (!enabled) {
    return (
      <ConsoleLink to={service.consoleRoute} lockedClassName="border border-slate-100 p-2.5">
        {icon}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-semibold">{label}</span>
          <span className="block truncate text-[10px]">{localized.category}</span>
        </span>
      </ConsoleLink>
    );
  }

  return (
    <div className={`group rounded-2xl border p-2.5 transition-all ${active
      ? 'border-main-blue bg-main-blue/10 shadow-sm'
      : 'border-slate-100 hover:border-slate-200 hover:bg-slate-50'}`}>
      <div className="flex items-center gap-3">
        {icon}
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <ConsoleNavLink to={service.consoleRoute} aria-current={active ? 'page' : undefined} className={`truncate text-xs font-semibold ${active
              ? 'text-main-blue' : 'text-main-text group-hover:text-main-blue'}`}>
              {label}
            </ConsoleNavLink>
            {active && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-main-blue" />}
          </div>
          <div className="flex items-center justify-between gap-2">
            <p className="truncate text-[10px] text-normal-text">{localized.category}</p>
            <ConsoleNavLink
              to={`/docs?tab=${service.docsTab}`}
              className="shrink-0 text-[10px] font-medium text-main-blue hover:underline"
              title={`${docsLabel}: ${label}`}
            >
              {docsLabel}
            </ConsoleNavLink>
          </div>
        </div>
      </div>
    </div>
  );
}
