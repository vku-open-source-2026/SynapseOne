// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React from 'react';
import { useSearchParams } from 'react-router-dom';
import { ArrowRight, LockKeyhole } from 'lucide-react';
import { ConsoleNavLink, useConsolePathname } from '../components/ConsoleNavigation.jsx';
import { coreNavItems } from '../components/Sidebar.jsx';
import { Badge, Card, PageTitle, Table } from '../components/ui.jsx';
import { SERVICE_CATALOG } from '../lib/service-catalog.js';
import { GROUPS } from '../lib/endpoints.js';
import { useI18n } from '../lib/i18n-context.js';

const EXAMPLES = {
  dashboard: ['Sample organization', 'Development · 3 services'],
  orgs: ['Sample organization', 'sample-org'],
  accounts: ['Development', 'Sample organization'],
  users: ['Demo Member', 'member@example.test'],
  roles: ['Data reader', 'Development'],
  policies: ['ReadOnlyAccess', 'Managed policy'],
  keys: ['Development integration', 'Read only'],
  'service-accounts': ['Reporting job', 'Development'],
  quotas: ['Object storage', '2 GB / 10 GB'],
  authorize: ['storage:Read', 'Allowed'],
  audit: ['storage:Read', 'Success'],
  security: ['Multi-factor authentication', 'Enabled'],
  signing: ['Document signing', 'Ed25519 · active'],
  workflow: ['Daily report', 'Completed'],
  runner: ['Demo runner', 'Connected'],
  inference: ['Document summary', 'Chat completions'],
  lds: ['Road sensors', 'NGSI-LD'],
  base: ['customers', '12 documents'],
  search: ['Demo document', '1 result'],
  faststore: ['dashboard:summary', 'TTL 300 s'],
  queue: ['email-jobs', '3 pending'],
  stream: ['sensor-readings', '24 events'],
  ocs: ['sample-documents', '5 objects'],
  notifications: ['Welcome email', 'Delivered'],
  warehouse: ['service-metrics', '128 rows'],
  lakehouse: ['analytics.events', 'Iceberg · 2 snapshots'],
  dns: ['example.test', 'Active'],
  tunnel: ['preview.example.test', 'Connected'],
};

export default function GuestConsole() {
  const { m } = useI18n();
  const pathname = useConsolePathname();
  const [params] = useSearchParams();
  const consoleCopy = m.console;
  const core = coreNavItems(true).map(({ to, key }) => ({ id: to.slice(1), to, label: consoleCopy.nav[key] }));
  const services = SERVICE_CATALOG
    .filter(({ id }) => id !== 'gateway' && id !== 'iam')
    .map((service) => ({
      ...service,
      to: service.consoleRoute,
      label: m.services[service.id]?.label || service.label,
      description: m.services[service.id]?.desc || service.desc,
    }));
  const documentation = pathname === '/docs' || pathname === '/api-docs';
  const current = [...services, ...core].find(({ to }) => to === pathname) || core[0];
  const [example, status] = EXAMPLES[current.id] || EXAMPLES.dashboard;
  const serviceDoc = SERVICE_CATALOG.find(({ docsTab }) => docsTab === params.get('tab'));

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-main-blue/20 bg-main-blue/5 px-4 py-3 text-sm">
        <strong>{consoleCopy.guestMode}</strong>
        <p className="mt-1 text-normal-text">{consoleCopy.guestDescription}</p>
      </div>
      {documentation ? (
        <Card>
          <PageTitle title={pathname === '/docs' ? consoleCopy.nav.docs : consoleCopy.nav.apiDocs} />
          {pathname === '/api-docs' ? (
            <div className="space-y-5">
              {GROUPS.filter(({ hidden }) => !hidden).map((group) => (
                <section key={group.name}>
                  <h2 className="mb-2 font-semibold">{group.name}</h2>
                  <ul className="space-y-2 text-sm">
                    {group.endpoints.map((entry) => (
                      <li key={`${entry.method} ${entry.path}`} className="flex flex-wrap gap-2 rounded-xl bg-background px-3 py-2">
                        <Badge tone="blue">{entry.method}</Badge>
                        <code className="break-all">{entry.path}</code>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          ) : serviceDoc ? (
            <div className="space-y-2">
              <h2 className="font-semibold">{m.services[serviceDoc.id]?.label || serviceDoc.label}</h2>
              <p className="text-sm text-normal-text">{m.services[serviceDoc.id]?.desc || serviceDoc.desc}</p>
              <code className="break-all text-sm">{serviceDoc.prefix}</code>
            </div>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2">
              {services.map((service) => (
                <li key={service.id}>
                  <ConsoleNavLink to={`/docs?tab=${service.docsTab}`} className="text-sm text-main-blue hover:underline">
                    {service.label}
                  </ConsoleNavLink>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : (
        <>
          <Card>
            <PageTitle title={current.label} sub={current.description}
              right={<span className="inline-flex cursor-default items-center gap-2 rounded-xl bg-background px-3 py-2 text-sm text-normal-text" aria-disabled="true">
                <LockKeyhole size={14} aria-hidden="true" />{consoleCopy.guestSignIn}
              </span>} />
            <div className="mb-4"><Badge tone="blue">{consoleCopy.guestSample}</Badge></div>
            {current.id === 'workflow' && (
              <ol className="mb-4 flex flex-wrap items-center gap-2 text-sm" aria-label={current.label}>
                {['Schedule', 'Read data', 'Send report'].map((step, index) => (
                  <li key={step} className="flex items-center gap-2">
                    {index > 0 && <ArrowRight size={14} aria-hidden="true" />}
                    <span className="rounded-xl bg-background px-3 py-2">{step}</span>
                  </li>
                ))}
              </ol>
            )}
            {current.id === 'warehouse' && <pre className="mb-4 overflow-auto rounded-xl bg-background p-3"><code>SELECT * FROM service_metrics LIMIT 10</code></pre>}
            <Table head={[consoleCopy.guestExample, consoleCopy.guestStatus]}>
              <tr className="border-t border-slate-100">
                <td className="py-3 pr-4 font-mono">{example}</td>
                <td className="py-3 text-normal-text">{status}</td>
              </tr>
            </Table>
          </Card>
          {current.id === 'dashboard' && (
            <div className="grid gap-3 sm:grid-cols-3">
              {services.filter(({ id }) => ['base', 'workflow', 'ocs'].includes(id)).map(({ id, label, to }) => (
                <ConsoleNavLink key={id} to={to} className="flex items-center justify-between gap-2 rounded-2xl bg-white p-4 text-sm font-semibold hover:text-main-blue">
                  {label}<ArrowRight size={16} aria-hidden="true" />
                </ConsoleNavLink>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
