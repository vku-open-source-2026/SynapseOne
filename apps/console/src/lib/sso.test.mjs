// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import test from 'node:test';
import assert from 'node:assert/strict';
import { providerLabel, ssoButtonLabel } from './sso.js';

test('providerLabel names known OIDC providers', () => {
  assert.equal(providerLabel('authentik'), 'Authentik');
  assert.equal(providerLabel('KeyCloak'), 'Keycloak');
  assert.equal(providerLabel(''), 'SSO');
  assert.equal(providerLabel('custom-idp'), 'Custom-idp');
});

test('ssoButtonLabel falls back to the SSO template', () => {
  assert.equal(
    ssoButtonLabel({ ssoWithProvider: 'Continue with {provider}' }, 'authentik'),
    'Continue with Authentik',
  );
  assert.equal(ssoButtonLabel({}, 'authentik'), 'Continue with Authentik');
});
