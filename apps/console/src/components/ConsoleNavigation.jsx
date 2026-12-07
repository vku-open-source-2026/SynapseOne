// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React, { createContext, useContext } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { SERVICE_CATALOG } from '../lib/service-catalog.js';

export const GuestNavigationContext = createContext(false);

export function useGuestNavigation() {
  return useContext(GuestNavigationContext);
}

export function useConsolePathname() {
  const { pathname } = useLocation();
  const guest = useGuestNavigation();
  if (!guest) return pathname;
  const feature = pathname.split('/')[2];
  if (!feature || feature === 'dashboard') return '/dashboard';
  return SERVICE_CATALOG.find(({ id }) => id === feature)?.consoleRoute ?? `/${feature}`;
}

function guestDestination(to) {
  const [path, search] = to.split('?');
  if (path === '/' || path === '/dashboard') return '/guest';
  const service = SERVICE_CATALOG.find(({ id, consoleRoute }) =>
    id !== 'gateway' && id !== 'iam' && consoleRoute === path,
  );
  const feature = service?.id ?? path.slice(1);
  return `/guest/${feature}${search ? `?${search}` : ''}`;
}

export function ConsoleNavLink({ to, ...props }) {
  const guest = useGuestNavigation();
  return <Link to={guest ? guestDestination(to) : to} {...props} />;
}
