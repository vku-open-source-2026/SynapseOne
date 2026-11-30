// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  availableTenantKeyScopes,
  groupTenantKeyScopes,
  normalizeTenantKeyScopes,
  selectAllTenantKeyScopes,
  TENANT_KEY_SCOPE_OPTIONS,
  tenantKeyScopeDescription,
  toggleTenantKeyScope,
} from './api-key-scopes.js';

test('tenant API-key permission catalog is unique and excludes platform administration', () => {
  assert.ok(TENANT_KEY_SCOPE_OPTIONS.includes('*:read'));
  assert.ok(TENANT_KEY_SCOPE_OPTIONS.includes('workflow:Execute'));
  assert.equal(new Set(TENANT_KEY_SCOPE_OPTIONS).size, TENANT_KEY_SCOPE_OPTIONS.length);
  assert.deepEqual(normalizeTenantKeyScopes(TENANT_KEY_SCOPE_OPTIONS), TENANT_KEY_SCOPE_OPTIONS);
  assert.ok(!TENANT_KEY_SCOPE_OPTIONS.some((scope) => scope.startsWith('search:') || scope.startsWith('ocs:')));
});

test('picker options hide gateway aliases that would be rejected', () => {
  assert.deepEqual(
    availableTenantKeyScopes(['base:read', 'search:read', 'search:*', 'storage:read', 'ocs:*', 'platform:Admin']),
    ['base:read', 'storage:read'],
  );
});

test('tenant key scope normalization removes platform permissions and duplicates', () => {
  assert.deepEqual(
    normalizeTenantKeyScopes(['base:read', ' platform:Admin ', 'base:read', '', 'workflow:Execute', null]),
    ['base:read', 'workflow:Execute'],
  );
});

test('tenant key scopes are grouped in catalog order with friendly labels', () => {
  const groups = groupTenantKeyScopes([
    '*', 'base:read', 'base:write', 'dns:read', 'dns:write', 'tunnel:*', 'workflow:Execute', 'platform:Admin',
  ]);
  assert.deepEqual(groups.map((group) => [group.prefix, group.label, group.scopes]), [
    ['*', 'All tenant services', ['*']],
    ['base', 'SynapseBase', ['base:read', 'base:write']],
    ['dns', 'SynapseDNS', ['dns:read', 'dns:write']],
    ['tunnel', 'Synapse Tunnel', ['tunnel:*']],
    ['workflow', 'Workflow', ['workflow:Execute']],
  ]);
});

test('scope toggles preserve server catalog order and reject unavailable options', () => {
  const options = ['base:read', 'base:write', 'workflow:Execute'];
  assert.deepEqual(toggleTenantKeyScope(['workflow:Execute'], 'base:read', options), ['base:read', 'workflow:Execute']);
  assert.deepEqual(toggleTenantKeyScope(['base:read', 'workflow:Execute'], 'base:read', options), ['workflow:Execute']);
  assert.deepEqual(toggleTenantKeyScope(['base:read'], 'platform:Admin', options), ['base:read']);
});

test('Select all returns every tenant option and never platform scope', () => {
  const options = ['*', 'base:read', 'workflow:Execute', 'platform:Admin'];
  assert.deepEqual(selectAllTenantKeyScopes(options), ['*', 'base:read', 'workflow:Execute']);
});

test('special tenant actions have distinct management copy', () => {
  assert.equal(tenantKeyScopeDescription('*'), 'Full tenant access; platform administration is excluded');
  assert.equal(tenantKeyScopeDescription('workflow:Execute'), 'Execute workflows');
  assert.equal(tenantKeyScopeDescription('base:query'), 'Query SynapseBase collections');
  assert.equal(tenantKeyScopeDescription('base:vector-search'), 'Run SynapseBase vector search');
  assert.equal(tenantKeyScopeDescription('inference:Invoke'), 'Invoke inference');
  assert.equal(tenantKeyScopeDescription('base:write'), 'Read and write access');
});
