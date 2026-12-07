// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, LockKeyhole } from 'lucide-react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import BrandSymbol from '../components/BrandSymbol.jsx';
import SiteToggles from '../components/SiteToggles.jsx';
import { coreNavItems } from '../components/Sidebar.jsx';
import { Badge, Card, PageTitle, Table } from '../components/ui.jsx';
import { SERVICE_CATALOG } from '../lib/service-catalog.js';
import { SERVICE_ICONS } from '../lib/service-icons.js';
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

const guestPath = (id) => id === 'dashboard' ? '/guest' : `/guest/${id}`;

export default function GuestConsole() {
  const { m } = useI18n();
  const navigate = useNavigate();
  const { feature } = useParams();
  const consoleCopy = m.console;
  const core = coreNavItems()
    .filter(({ to }) => to !== '/signing')
    .map(({ to, key, icon }) => ({ id: to.slice(1), label: consoleCopy.nav[key], icon }));
  const services = SERVICE_CATALOG
    .filter(({ id }) => id !== 'gateway' && id !== 'iam')
    .map((service) => {
      const localized = m.services[service.id] || service;
      return { id: service.id, label: localized.label, description: localized.desc, icon: SERVICE_ICONS[service.id] };
    });
  const groups = [[consoleCopy.core, core], [consoleCopy.servicesSection, services]];
  const items = [...core, ...services];
  const current = items.find(({ id }) => id === feature) || core[0];
  const [example, status] = EXAMPLES[current.id] || EXAMPLES.dashboard;

  return (
    <div className="min-h-screen bg-background text-main-text">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <Link to="/guest" className="inline-flex items-center gap-2 font-semibold">
            <BrandSymbol className="h-8 w-8" />
            {consoleCopy.title}
          </Link>
          <div className="flex items-center gap-3">
            <SiteToggles />
            <Link className="rounded-xl bg-main-blue px-4 py-2 text-sm font-medium text-white" to="/login">{m.nav.signIn}</Link>
          </div>
        </div>
      </header>
      <div className="mx-auto grid max-w-7xl gap-5 px-4 py-5 sm:px-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
        <label className="rounded-2xl bg-white p-3 text-sm font-medium lg:hidden">
          {consoleCopy.servicesSection}
          <select className="mt-1 block w-full rounded-lg border border-slate-200 p-2" value={current.id}
            onChange={(event) => navigate(guestPath(event.target.value))}>
            {groups.map(([group, entries]) => (
              <optgroup key={group} label={group}>
                {entries.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </optgroup>
            ))}
          </select>
        </label>
        <nav className="hidden max-h-[calc(100vh-7rem)] overflow-auto rounded-2xl bg-white p-3 lg:block" aria-label={consoleCopy.servicesSection}>
          {groups.map(([group, entries]) => (
            <div key={group} className="mb-3 last:mb-0">
              <p className="px-2 pb-1 text-xs font-semibold text-normal-text">{group}</p>
              {entries.map(({ id, icon, label }) => (
                <Link key={id} to={guestPath(id)} aria-current={id === current.id ? 'page' : undefined}
                  className={`flex items-center gap-2 rounded-xl px-2 py-2 text-sm ${id === current.id ? 'bg-main-blue/10 font-semibold text-main-blue' : 'hover:bg-background'}`}>
                  <FontAwesomeIcon icon={icon} className="w-4 shrink-0" aria-hidden="true" />{label}
                </Link>
              ))}
            </div>
          ))}
        </nav>
        <main className="min-w-0 space-y-5">
          <div className="rounded-2xl border border-main-blue/20 bg-main-blue/5 px-4 py-3 text-sm">
            <strong>{consoleCopy.guestMode}</strong>
            <p className="mt-1 text-normal-text">{consoleCopy.guestDescription}</p>
          </div>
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
              {services.filter(({ id }) => ['base', 'workflow', 'ocs'].includes(id)).map(({ id, label }) => (
                <Link key={id} to={guestPath(id)} className="flex items-center justify-between gap-2 rounded-2xl bg-white p-4 text-sm font-semibold hover:text-main-blue">
                  {label}<ArrowRight size={16} aria-hidden="true" />
                </Link>
              ))}
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
