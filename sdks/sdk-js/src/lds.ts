// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * LDS (linked-data service) client: datasources, attributes, records,
 * NGSI-LD entities, stats and licenses.
 */

import { HttpClient } from './_http';

/** LDS attribute/datasource visibility (`internal` is settable but not listable via `?visibility`). */
export type LdsVisibility = 'public' | 'restricted' | 'internal';

/** NGSI-LD attribute types accepted by PUT /v1/lds/datasources/:id/attributes. */
export type LdsAttributeType = 'Property' | 'Relationship' | 'GeoProperty';

/** Body of POST /v1/lds/datasources; PATCH accepts a partial of this. */
export interface LdsDatasourceInput {
  name: string;
  slug?: string;
  entityType: string;
  license: string;
  licenseUrl?: string;
  contexts?: string[];
  defaultVisibility?: LdsVisibility;
  description?: string;
  orgId?: string;
  accountId?: string;
}

/** One attribute row for PUT /v1/lds/datasources/:id/attributes. */
export interface LdsAttributeInput {
  name: string;
  ngsiLdType?: LdsAttributeType;
  visibility?: LdsVisibility;
  description?: string;
  sourceField?: string;
}

/** Query for GET /v1/lds/datasources/:id/entities (limit 1..500, default 100). */
export interface LdsEntitiesQuery {
  limit?: number;
  offset?: number;
  visibility?: 'public' | 'restricted';
}

/** Result of POST /v1/lds/datasources/:id/records (quarantine reasons are per field). */
export interface LdsIngestResult {
  ingested: number;
  created: number;
  updated: number;
  quarantined: { field: string; reason: string }[];
  entities: { id: string; entityId: string; sourceRecordId?: string }[];
}

/** Options for standard ETSI NGSI-LD v1 calls (`/ngsi-ld/v1/*`). */
export interface NgsiLdRequestOptions {
  /** Datasource id or slug sent in `NGSILD-Tenant`. */
  tenant?: string;
  /** Projection visibility (`public` | `restricted`). */
  visibility?: 'public' | 'restricted';
  /** Requested response media type (`application/ld+json` by default). */
  accept?: string;
  /** Comma-separated attribute names or array of attribute names. */
  attrs?: string | string[];
  /** Representation options (`keyValues`, `sysAttrs`, etc.). */
  options?: string | string[];
  /** Representation format (`normalized` | `keyValues` | `simplified`). */
  format?: 'normalized' | 'keyValues' | 'simplified';
}

export interface NgsiLdQueryOptions extends NgsiLdRequestOptions {
  type?: string | string[];
  id?: string | string[];
  idPattern?: string;
  q?: string;
  georel?: string;
  geometry?: string;
  coordinates?: string;
  geoproperty?: string;
  count?: boolean;
  limit?: number;
  offset?: number;
}

export class LdsService {
  constructor(private readonly http: HttpClient) {}

  private ngsiHeaders(opts: NgsiLdRequestOptions = {}, withBody = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: opts.accept || 'application/ld+json',
    };
    if (withBody) headers['Content-Type'] = 'application/ld+json';
    if (opts.tenant) headers['NGSILD-Tenant'] = opts.tenant;
    return headers;
  }

  private ngsiParams(opts: NgsiLdQueryOptions = {}): string {
    const params = new URLSearchParams();
    const joinCsv = (v?: string | string[]) => (Array.isArray(v) ? v.join(',') : v);
    const simple: Array<[string, string | number | boolean | undefined]> = [
      ['type', joinCsv(opts.type)],
      ['id', joinCsv(opts.id)],
      ['idPattern', opts.idPattern],
      ['attrs', joinCsv(opts.attrs)],
      ['q', opts.q],
      ['georel', opts.georel],
      ['geometry', opts.geometry],
      ['coordinates', opts.coordinates],
      ['geoproperty', opts.geoproperty],
      ['options', joinCsv(opts.options)],
      ['format', opts.format],
      ['count', opts.count === undefined ? undefined : String(opts.count)],
      ['limit', opts.limit],
      ['offset', opts.offset],
      ['visibility', opts.visibility],
    ];
    for (const [k, v] of simple) {
      if (v !== undefined && v !== null && String(v) !== '') params.set(k, String(v));
    }
    const s = params.toString();
    return s ? `?${s}` : '';
  }

  licenses(): Promise<any[]> { return this.http.req('/v1/lds/licenses'); }

  datasources(query: { orgId?: string; accountId?: string } = {}): Promise<any[]> {
    const params = new URLSearchParams();
    if (query.orgId) params.set('orgId', query.orgId);
    if (query.accountId) params.set('accountId', query.accountId);
    const s = params.toString();
    return this.http.req(`/v1/lds/datasources${s ? `?${s}` : ''}`);
  }

  createDatasource(input: LdsDatasourceInput) {
    return this.http.req('/v1/lds/datasources', { method: 'POST', body: JSON.stringify(input) });
  }
  datasource(id: string) { return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}`); }
  updateDatasource(id: string, patch: Partial<LdsDatasourceInput>) {
    return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  }
  deleteDatasource(id: string) {
    return this.http.req<{ ok: boolean }>(`/v1/lds/datasources/${encodeURIComponent(id)}`, { method: 'DELETE' });
  }
  attributes(id: string): Promise<any[]> {
    return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}/attributes`);
  }
  setAttributes(id: string, attributes: LdsAttributeInput[]): Promise<any[]> {
    return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}/attributes`, {
      method: 'PUT', body: JSON.stringify({ attributes }),
    });
  }
  /**
   * Ingest into a datasource. `records` accepts a single record object, an
   * array (wrapped as `{records}`), or a pre-wrapped `{records}`/`{record}`
   * body — all three shapes the endpoint accepts.
   */
  ingest(id: string, records: Record<string, unknown> | Record<string, unknown>[]): Promise<LdsIngestResult> {
    const body = Array.isArray(records)
      ? { records }
      : records && typeof records === 'object' && ('records' in records || 'record' in records)
        ? records
        : { record: records };
    return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}/records`, {
      method: 'POST', body: JSON.stringify(body),
    });
  }
  /** List NGSI-LD entities; limit 1..500 (default 100), visibility public|restricted only. */
  entities(id: string, query: LdsEntitiesQuery = {}): Promise<any[]> {
    const allowed = ['limit', 'offset', 'visibility'] as const;
    const params = new URLSearchParams();
    for (const k of allowed) {
      const v = query[k];
      if (v !== undefined && v !== null && String(v) !== '') params.set(k, String(v));
    }
    const s = params.toString();
    return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}/entities${s ? `?${s}` : ''}`);
  }
  entity(id: string, entityId: string) {
    return this.http.req(`/v1/lds/datasources/${encodeURIComponent(id)}/entities/${encodeURIComponent(entityId)}`);
  }
  stats(id: string) {
    return this.http.req<{ records: number; attributes: { public: number; restricted: number; internal: number }; lastIngestAt: string | null }>(
      `/v1/lds/datasources/${encodeURIComponent(id)}/stats`,
    );
  }

  // ---- Standard ETSI NGSI-LD v1 API (/ngsi-ld/v1/*) ----

  ngsiEntities(query: NgsiLdQueryOptions = {}): Promise<any[]> {
    return this.http.req(`/ngsi-ld/v1/entities${this.ngsiParams(query)}`, {
      headers: this.ngsiHeaders(query),
    });
  }

  ngsiEntity(entityId: string, opts: NgsiLdRequestOptions = {}): Promise<any> {
    return this.http.req(`/ngsi-ld/v1/entities/${encodeURIComponent(entityId)}${this.ngsiParams(opts)}`, {
      headers: this.ngsiHeaders(opts),
    });
  }

  ngsiCreateEntity(entity: Record<string, unknown>, opts: NgsiLdRequestOptions = {}): Promise<any> {
    return this.http.req('/ngsi-ld/v1/entities', {
      method: 'POST',
      headers: this.ngsiHeaders(opts, true),
      body: JSON.stringify(entity),
    });
  }

  ngsiUpdateEntityAttrs(entityId: string, attrs: Record<string, unknown>, opts: NgsiLdRequestOptions = {}): Promise<any> {
    return this.http.req(`/ngsi-ld/v1/entities/${encodeURIComponent(entityId)}/attrs`, {
      method: 'PATCH',
      headers: { ...this.ngsiHeaders(opts, true), 'Content-Type': 'application/merge-patch+json' },
      body: JSON.stringify(attrs),
    });
  }

  ngsiAppendEntityAttrs(
    entityId: string,
    attrs: Record<string, unknown>,
    opts: NgsiLdRequestOptions & { noOverwrite?: boolean } = {},
  ): Promise<any> {
    const qs = opts.noOverwrite ? '?options=noOverwrite' : '';
    return this.http.req(`/ngsi-ld/v1/entities/${encodeURIComponent(entityId)}/attrs${qs}`, {
      method: 'POST',
      headers: this.ngsiHeaders(opts, true),
      body: JSON.stringify(attrs),
    });
  }

  ngsiDeleteEntity(entityId: string, opts: NgsiLdRequestOptions = {}): Promise<any> {
    return this.http.req(`/ngsi-ld/v1/entities/${encodeURIComponent(entityId)}`, {
      method: 'DELETE',
      headers: this.ngsiHeaders(opts),
    });
  }

  ngsiDeleteEntityAttr(entityId: string, attrName: string, opts: NgsiLdRequestOptions = {}): Promise<any> {
    return this.http.req(`/ngsi-ld/v1/entities/${encodeURIComponent(entityId)}/attrs/${encodeURIComponent(attrName)}`, {
      method: 'DELETE',
      headers: this.ngsiHeaders(opts),
    });
  }

  ngsiUpsertEntities(
    entities: Record<string, unknown>[],
    opts: NgsiLdRequestOptions & { replace?: boolean } = {},
  ): Promise<any> {
    const qs = opts.replace ? '?options=replace' : '';
    return this.http.req(`/ngsi-ld/v1/entityOperations/upsert${qs}`, {
      method: 'POST',
      headers: this.ngsiHeaders(opts, true),
      body: JSON.stringify(entities),
    });
  }

  ngsiQueryEntities(queryBody: Record<string, unknown>, opts: NgsiLdQueryOptions = {}): Promise<any[]> {
    return this.http.req(`/ngsi-ld/v1/entityOperations/query${this.ngsiParams(opts)}`, {
      method: 'POST',
      headers: this.ngsiHeaders(opts, true),
      body: JSON.stringify(queryBody),
    });
  }

  ngsiTypes(opts: NgsiLdRequestOptions & { details?: boolean } = {}): Promise<any> {
    const params = new URLSearchParams();
    if (opts.details) params.set('details', 'true');
    if (opts.visibility) params.set('visibility', opts.visibility);
    const s = params.toString();
    return this.http.req(`/ngsi-ld/v1/types${s ? `?${s}` : ''}`, {
      headers: this.ngsiHeaders(opts),
    });
  }

  ngsiType(typeName: string, opts: NgsiLdRequestOptions = {}): Promise<any> {
    const qs = opts.visibility ? `?visibility=${encodeURIComponent(opts.visibility)}` : '';
    return this.http.req(`/ngsi-ld/v1/types/${encodeURIComponent(typeName)}${qs}`, {
      headers: this.ngsiHeaders(opts),
    });
  }

  ngsiAttributes(opts: NgsiLdRequestOptions & { details?: boolean } = {}): Promise<any> {
    const params = new URLSearchParams();
    if (opts.details) params.set('details', 'true');
    if (opts.visibility) params.set('visibility', opts.visibility);
    const s = params.toString();
    return this.http.req(`/ngsi-ld/v1/attributes${s ? `?${s}` : ''}`, {
      headers: this.ngsiHeaders(opts),
    });
  }

  ngsiAttribute(attrName: string, opts: NgsiLdRequestOptions = {}): Promise<any> {
    const qs = opts.visibility ? `?visibility=${encodeURIComponent(opts.visibility)}` : '';
    return this.http.req(`/ngsi-ld/v1/attributes/${encodeURIComponent(attrName)}${qs}`, {
      headers: this.ngsiHeaders(opts),
    });
  }
}
