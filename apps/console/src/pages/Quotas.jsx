// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React, { useEffect, useState } from 'react';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { Badge, Btn, Card, Empty, Err, PageTitle, Table, TableSkeleton } from '../components/ui.jsx';
import { QUOTA_FIELDS as FIELDS, QUOTA_SERVICES as SERVICES } from '../lib/quotas.js';
import QuotaUsage from '../components/QuotaUsage.jsx';

export default function Quotas() {
  const { headers, auth } = useAuth();
  const [organization, setOrganization] = useState(null);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState(null);

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      let orgId = auth?.currentContext?.orgId || null;
      let org = null;
      if (orgId) org = await api.org(orgId, headers);
      else {
        const orgs = await api.orgs(headers);
        const list = Array.isArray(orgs) ? orgs : orgs?.items || [];
        org = list[0] || null;
        orgId = org?.id || null;
      }
      if (!orgId || !org) {
        setOrganization(null);
        setData(null);
        return;
      }
      const quotaData = await api.orgQuotas(orgId, headers);
      setOrganization(org);
      setData(quotaData);
    } catch (e) {
      setErr(e);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [headers, auth?.currentContext?.orgId]);

  return (
    <>
      <PageTitle
        title="Organization Quotas"
        sub={organization ? `${organization.display_name || organization.slug} — effective service limits` : 'Effective service limits for your organization'}
        right={<Btn kind="secondary" onClick={load} loading={loading}>Refresh</Btn>}
      />
      <Err e={err} />
      <Card>
        {loading ? <TableSkeleton rows={6} cols={9} /> : data?.quotas ? (
          <>
            <Table head={['Service', ...FIELDS.map(([, , label]) => label), 'Source']}>
              {SERVICES.map((service) => {
                const quota = data.quotas[service];
                if (!quota) return null;
                return (
                  <tr key={service} className="border-t border-slate-100">
                    <td className="py-3 pr-4 font-mono">{service}</td>
                    {FIELDS.map(([field]) => <td key={field} className="py-3 pr-4"><QuotaUsage quota={quota} field={field} /></td>)}
                    <td className="py-3 pr-4">{quota.overridden ? <Badge tone="blue">override</Badge> : <Badge tone="green">default</Badge>}</td>
                  </tr>
                );
              })}
            </Table>
            <p className="mt-3 text-xs text-normal-text">
              <b>Default</b> uses the platform limit; <b>override</b> applies only to this organization.
            </p>
            <details className="mt-1 text-xs text-normal-text">
              <summary className="cursor-pointer text-main-blue">How quotas are measured</summary>
              <p className="mt-1">Fixed minute, 5-hour and UTC day windows. Viewing usage does not consume quota. Storage bytes apply only to OCS.</p>
            </details>
          </>
        ) : <Empty text="No organization quota data is available for this session." />}
      </Card>
    </>
  );
}
