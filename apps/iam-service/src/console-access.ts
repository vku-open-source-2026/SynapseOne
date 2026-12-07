// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import { decideFromUserPolicies, scopesAllow } from './authz';
import { policiesForUser, type User } from './db';

interface ConsoleCredential {
  user: User | null;
  orgId?: string;
  account?: string;
  selectedOrg: string;
  selectedAccount?: string;
  scopes: string[];
}

export async function consoleAccess(credential: ConsoleCredential) {
  const { user, selectedOrg, selectedAccount, scopes } = credential;
  const docs = user ? await policiesForUser(user.id) : [];
  const arnPart = (value?: string) => value && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : '-';
  const arnOrg = arnPart(credential.orgId);
  const arnAccount = arnPart(credential.account);

  // Match the action and resource assigned by the gateway to the page's
  // entry-point request. Individual operations still go through the gateway.
  function allowed(action: string, path: string) {
    if (!scopesAllow(scopes, action)) return false;
    if (!user) return true;
    const service = action.split(':')[0];
    const resourcePath = path === service ? '' : path.startsWith(`${service}/`) ? path.slice(service.length + 1) : path;
    const resource = `arn:synapseone:${arnOrg}:${arnAccount}:${service}:${resourcePath}`;
    return decideFromUserPolicies(user, docs, action, resource).allowed;
  }

  function accountPage(name: string) {
    return selectedAccount
      ? allowed('iam:Read', `accounts/${selectedAccount}/${name}`)
      : allowed('iam:Read', `orgs/${selectedOrg}/accounts`);
  }

  return {
    '/orgs': allowed('iam:Read', 'orgs'),
    '/accounts': allowed('iam:Read', `orgs/${selectedOrg}/accounts`),
    '/users': allowed('iam:Read', `orgs/${selectedOrg}/users`),
    '/roles': accountPage('roles'),
    '/policies': accountPage('policies'),
    '/keys': accountPage('keys'),
    '/service-accounts': accountPage('service-accounts'),
    '/quotas': allowed('iam:Read', `orgs/${selectedOrg}/quotas`),
    '/authorize': allowed('iam:Read', 'authorize') || allowed('iam:Read', 'authorize/dry-run'),
    '/audit': allowed('iam:Read', 'audit'),
    '/signing': allowed('signing:Read', 'signing/keys') || allowed('signing:Read', 'signing/signatures'),
    '/workflows': allowed('workflow:Read', 'workflows'),
    '/runner-engine': allowed('workflow:Read', 'workflow-runners'),
    '/base': allowed('base:Read', 'base/databases'),
    '/search': allowed('base:Read', 'search') || allowed('base:Read', 'search/status'),
    '/queue': allowed('queue:Read', 'queue/queues'),
    '/stream': allowed('stream:Read', 'stream/topics'),
    '/warehouse': allowed('warehouse:Read', 'warehouse/datasets') || allowed('warehouse:Read', 'warehouse/query'),
    '/lakehouse': allowed('lakehouse:Read', 'lakehouse/namespaces'),
    '/faststore': allowed('faststore:Read', 'faststore/keys') || allowed('faststore:Read', 'faststore/stats'),
    '/ocs': allowed('storage:Read', 'ocs/buckets'),
    '/inference': allowed('inference:Read', 'inference/health') || allowed('inference:Invoke', 'inference/chat/completions')
      || allowed('inference:Invoke', 'inference/embeddings') || allowed('inference:Invoke', 'inference/decision/route'),
    '/dns': allowed('dns:Read', 'dns/v1/zones'),
    '/tunnel': allowed('tunnel:Read', 'tunnel/v1/connectors') || allowed('tunnel:Read', 'tunnel/v1/routes'),
    '/notifications': allowed('notifications:Read', 'notifications') || allowed('notifications:Read', 'notifications/templates'),
    '/lds': allowed('lds:Read', 'lds/datasources'),
  };
}
