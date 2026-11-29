// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React from 'react';
import { formatQuotaValue, quotaFieldApplies, quotaPercent, quotaUsed } from '../lib/quotas.js';

export default function QuotaUsage({ quota, field, source = true }) {
  if (!quotaFieldApplies(quota?.service, field)) return <span className="text-normal-text">Not applicable</span>;
  const used = quotaUsed(quota, field);
  const limit = quota?.[field];
  const percent = quotaPercent(quota, field);
  const unlimited = quota?.unlimited === true || limit == null;
  const tone = percent == null ? 'bg-main-blue'
    : percent >= 100 ? 'bg-red-500'
      : percent >= 80 ? 'bg-amber-500'
        : 'bg-emerald-500';
  const overridden = quota?.overrides?.[field] === true;

  return (
    <div className="min-w-[112px]">
      <p className="tabular-nums font-medium">{unlimited ? 'Unlimited' : formatQuotaValue(limit, field)}</p>
      {used != null && (
        <>
          {!unlimited && percent != null && (
            <div
              className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-200"
              role="progressbar"
              aria-label={`${field} quota used`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.min(100, Math.round(percent))}
            >
              <div className={`h-full rounded-full ${tone}`} style={{ width: `${Math.min(100, percent)}%` }} />
            </div>
          )}
          <p className="mt-1 text-[11px] tabular-nums text-normal-text">
            Used: {formatQuotaValue(used, field)}
            {!unlimited && percent != null ? ` · ${percent.toFixed(percent >= 100 ? 0 : 1)}%` : ''}
          </p>
        </>
      )}
      {source && <p className="text-[11px] text-normal-text">{unlimited ? 'service bypass' : overridden ? 'override' : 'default'}</p>}
    </div>
  );
}
