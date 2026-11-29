// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../../public/theme-init.js', import.meta.url), 'utf8');

function runTheme({ stored, cookie = '', osDark = false, hostname = 'cloud.synapseone.space', protocol = 'https:', initialDark = false } = {}) {
  const values = new Map();
  if (stored !== undefined) values.set('synapseone.theme', stored);
  let cookieJar = cookie;
  let cookieAssignment = '';
  let dark = initialDark;
  let themeColor = '';
  const root = {
    classList: {
      toggle(name, enabled) {
        if (name === 'dark') dark = !!enabled;
      },
    },
    style: {},
  };
  const document = {
    documentElement: root,
    querySelector(selector) {
      if (selector !== 'meta[name="theme-color"]') return null;
      return { setAttribute(_name, value) { themeColor = value; } };
    },
  };
  Object.defineProperty(document, 'cookie', {
    get() { return cookieJar; },
    set(value) {
      cookieAssignment = value;
      cookieJar = value.split(';', 1)[0];
    },
  });
  const localStorage = {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
  };
  const window = {
    location: { hostname, protocol },
    matchMedia() { return { matches: osDark }; },
  };
  runInNewContext(source, { document, window, localStorage });
  return { dark, themeColor, stored: values.get('synapseone.theme'), cookieAssignment, root };
}

test('theme bootstrap defaults to light even when the OS prefers dark', () => {
  const result = runTheme({ osDark: true });
  assert.equal(result.stored, 'light');
  assert.equal(result.dark, false);
  assert.equal(result.root.style.colorScheme, 'light');
  assert.equal(result.themeColor, '#f6f7fb');
});

test('theme bootstrap rejects invalid stored values and removes a stale dark class', () => {
  const result = runTheme({ stored: 'unexpected', osDark: true, initialDark: true });
  assert.equal(result.stored, 'light');
  assert.equal(result.dark, false);
});

test('theme bootstrap preserves explicit dark and system choices', () => {
  assert.equal(runTheme({ stored: 'dark', osDark: false }).dark, true);
  assert.equal(runTheme({ stored: 'system', osDark: true }).dark, true);
  assert.equal(runTheme({ stored: 'system', osDark: false }).dark, false);
});

test('parent-domain cookie bridges apex and cloud localStorage', () => {
  const result = runTheme({ stored: 'light', cookie: 'synapseone.theme=dark', hostname: 'synapseone.space' });
  assert.equal(result.stored, 'dark');
  assert.equal(result.dark, true);
  assert.match(result.cookieAssignment, /Domain=\.synapseone\.space/);
  assert.match(result.cookieAssignment, /Secure/);
});

test('localStorage seeds the bridge cookie on a first visit', () => {
  const result = runTheme({ stored: 'dark', hostname: 'localhost', protocol: 'http:' });
  assert.equal(result.dark, true);
  assert.match(result.cookieAssignment, /^synapseone\.theme=dark/);
  assert.doesNotMatch(result.cookieAssignment, /Domain=/);
  assert.doesNotMatch(result.cookieAssignment, /Secure/);
});
