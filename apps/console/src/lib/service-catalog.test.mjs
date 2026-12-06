// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLIENT_TABS, DOC_GROUPS, DOC_TABS, SERVICE_CATALOG, SERVICE_TRAY_CATALOG, matchesService } from './service-catalog.js';
import { en } from '../locales/en.js';
import { vi } from '../locales/vi.js';
import { SERVICE_ICONS } from './service-icons.js';

const REQUIRED_SERVICES = [
  'gateway', 'dns', 'tunnel', 'iam', 'signing', 'workflow', 'runner', 'inference', 'lds', 'base', 'search',
  'faststore', 'queue', 'stream', 'ocs', 'notifications', 'warehouse', 'lakehouse',
];
const DOC_SERVICES = REQUIRED_SERVICES.filter(
  (id) => SERVICE_CATALOG.find((service) => service.id === id)?.showInDocs !== false,
);

function shape(value) {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape(value[key])]));
  }
  return typeof value;
}

test('service catalog covers every platform service and client guide', () => {
  assert.deepEqual(SERVICE_CATALOG.map((service) => service.id), REQUIRED_SERVICES);
  assert.deepEqual(CLIENT_TABS.map((tab) => tab.id), ['javascript', 'python', 'go', 'rust', 'cli']);
  assert.deepEqual(DOC_TABS.map((tab) => tab.id), ['overview', ...DOC_SERVICES, 'javascript', 'python', 'go', 'rust', 'cli']);
  assert.equal(new Set(DOC_TABS.map((tab) => tab.id)).size, DOC_TABS.length);
  assert.ok(DOC_TABS.every((tab) => DOC_GROUPS.includes(tab.group)));
});

test('every service has a valid Console route, Docs target and active route matcher', () => {
  for (const service of SERVICE_CATALOG) {
    assert.ok(service.consoleRoute.startsWith('/'), `${service.id} Console route`);
    assert.ok(DOC_TABS.some((tab) => tab.id === service.docsTab), `${service.id} Docs target`);
    assert.ok(service.activePaths.length > 0, `${service.id} active paths`);
    assert.equal(matchesService(service, service.consoleRoute), true, `${service.id} active route`);
    assert.equal(matchesService(service, '/not-a-service-route'), false, `${service.id} inactive route`);
  }
});

test('service tray hides Gateway & Ops and SynapseDNS while Docs keeps their guides', () => {
  assert.equal(SERVICE_TRAY_CATALOG.some((service) => service.id === 'gateway'), false);
  assert.equal(SERVICE_TRAY_CATALOG.some((service) => service.id === 'dns'), false);
  assert.equal(SERVICE_TRAY_CATALOG.length, SERVICE_CATALOG.length - 2);
  assert.equal(SERVICE_CATALOG.some((service) => service.id === 'gateway'), true);
  assert.equal(SERVICE_CATALOG.some((service) => service.id === 'dns'), true);
  assert.equal(DOC_TABS.some((tab) => tab.id === 'gateway'), true);
  assert.equal(DOC_TABS.some((tab) => tab.id === 'dns'), true);
});

test('AI Assistant is not exposed as a Console service', () => {
  assert.equal(SERVICE_CATALOG.some((service) => service.id === 'ai'), false);
  assert.equal(SERVICE_TRAY_CATALOG.some((service) => service.id === 'ai'), false);
  assert.equal(DOC_TABS.some((tab) => tab.id === 'ai'), false);
});

test('DNS and Tunnel sidebar links open tenant management pages, not API Docs', () => {
  const dns = SERVICE_CATALOG.find((service) => service.id === 'dns');
  const tunnel = SERVICE_CATALOG.find((service) => service.id === 'tunnel');
  assert.equal(dns.consoleRoute, '/dns');
  assert.deepEqual(dns.activePaths, ['/dns']);
  assert.equal(tunnel.consoleRoute, '/tunnel');
  assert.deepEqual(tunnel.activePaths, ['/tunnel']);
  assert.equal(matchesService(dns, '/dns/zones/example.com'), true);
  assert.equal(matchesService(tunnel, '/tunnel'), true);
  assert.equal(matchesService(dns, '/admin/dns'), false);
  assert.equal(matchesService(tunnel, '/admin/tunnel'), false);
});

test('IAM service and Docs copy describes MFA as optional', () => {
  const iam = SERVICE_CATALOG.find((service) => service.id === 'iam');
  assert.match(iam.desc, /optional MFA/);
  assert.match(en.docsPage.serviceDocs.iam.lead, /optional MFA/);
  assert.match(en.docsPage.serviceDocs.iam.purposes.login, /optional MFA/);
  assert.match(en.services.iam.desc, /optional MFA/);
  assert.match(vi.docsPage.serviceDocs.iam.lead, /MFA tùy chọn/);
  assert.match(vi.docsPage.serviceDocs.iam.purposes.login, /MFA tùy chọn/);
  assert.match(vi.services.iam.desc, /MFA tùy chọn/);
});

test('English and Vietnamese Docs/service locale shapes stay in parity', () => {
  assert.deepEqual(shape(en.docsPage), shape(vi.docsPage));
  assert.deepEqual(shape(en.services), shape(vi.services));
  for (const service of SERVICE_CATALOG) {
    assert.ok(SERVICE_ICONS[service.id], `${service.id} shared icon`);
    assert.ok(en.services[service.id]?.label, `${service.id} English sidebar label`);
    assert.ok(vi.services[service.id]?.label, `${service.id} Vietnamese sidebar label`);
    if (service.showInDocs === false) continue;
    assert.ok(en.docsPage.tabs[service.id], `${service.id} English tab`);
    assert.ok(vi.docsPage.tabs[service.id], `${service.id} Vietnamese tab`);
    assert.ok(en.docsPage.guides[service.id], `${service.id} English guide`);
    assert.ok(vi.docsPage.guides[service.id], `${service.id} Vietnamese guide`);
    assert.ok(en.docsPage.serviceDocs[service.id], `${service.id} English service doc`);
    assert.ok(vi.docsPage.serviceDocs[service.id], `${service.id} Vietnamese service doc`);
  }
});
