// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC

/** Human label for the configured OIDC provider. */
export function providerLabel(provider) {
  const raw = String(provider || '').trim();
  if (!raw) return 'SSO';
  if (/^authentik$/i.test(raw)) return 'Authentik';
  if (/^keycloak$/i.test(raw)) return 'Keycloak';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** Button label for the OIDC entry point, with a graceful SSO fallback. */
export function ssoButtonLabel(t, provider) {
  const template = t && typeof t.ssoWithProvider === 'string' ? t.ssoWithProvider : 'Continue with {provider}';
  return template.replace('{provider}', providerLabel(provider));
}
