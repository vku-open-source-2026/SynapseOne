// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ThemeContext } from './theme-context.js';

export const THEME_KEY = 'synapseone.theme';
const ORDER = ['light', 'dark', 'system'];
const VALID = new Set(ORDER);

function validChoice(value) {
  return VALID.has(value);
}

function readCookie() {
  if (typeof document === 'undefined') return null;
  const parts = document.cookie ? document.cookie.split(';') : [];
  for (const part of parts) {
    const pair = part.trim();
    if (!pair.startsWith(`${THEME_KEY}=`)) continue;
    try { return decodeURIComponent(pair.slice(THEME_KEY.length + 1)); } catch { return null; }
  }
  return null;
}

function persistChoice(choice) {
  try { localStorage.setItem(THEME_KEY, choice); } catch { /* storage blocked */ }
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const host = window.location.hostname || '';
  const domain = host === 'synapseone.space' || host.endsWith('.synapseone.space')
    ? '; Domain=.synapseone.space'
    : '';
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${THEME_KEY}=${encodeURIComponent(choice)}; Path=/; Max-Age=31536000; SameSite=Lax${domain}${secure}`;
}

function readChoice() {
  let bridged = null;
  let saved = null;
  try { bridged = readCookie(); } catch { /* cookies blocked */ }
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* storage blocked */ }
  // The parent-domain cookie wins when present so apex/cloud stay in sync.
  if (validChoice(bridged)) return bridged;
  if (validChoice(saved)) return saved;
  return 'light';
}

function systemPrefersDark() {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}

/** Mirrors public/theme-init.js so the first paint already has the right theme. */
function apply(choice) {
  const dark = choice === 'dark' || (choice === 'system' && systemPrefersDark());
  const root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b1220' : '#f6f7fb');
}

export function ThemeProvider({ children }) {
  const [choice, setChoiceState] = useState(readChoice);

  useEffect(() => {
    apply(choice);
    const sync = (next) => {
      if (!validChoice(next)) return;
      setChoiceState(next);
      apply(next);
      persistChoice(next);
    };
    const onStorage = (event) => {
      if (event.key === THEME_KEY) sync(event.newValue);
    };
    const onFocus = () => sync(readChoice());
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onFocus);
    };
  }, [choice]);

  useEffect(() => {
    if (choice !== 'system' || !window.matchMedia) return undefined;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => apply('system');
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [choice]);

  const setChoice = useCallback((next) => {
    if (!validChoice(next)) return;
    setChoiceState(next);
    apply(next);
    persistChoice(next);
  }, []);

  const cycle = useCallback(() => {
    setChoice(ORDER[(ORDER.indexOf(choice) + 1) % ORDER.length]);
  }, [choice, setChoice]);

  const value = useMemo(() => ({ choice, setChoice, cycle }), [choice, setChoice, cycle]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
