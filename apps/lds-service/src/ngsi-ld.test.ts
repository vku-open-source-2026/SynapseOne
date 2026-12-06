// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * ETSI NGSI-LD v1 protocol compatibility tests: content negotiation, valid
 * JSON-LD @context, NGSILD-Tenant scoping, query/geo filtering, CRUD, batch
 * entityOperations, types/attributes discovery and RFC 7807 errors.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import { createApp } from './index';
import { __clearLdsMem } from './store';

let server: Server;
let base = '';

function headers(org = 'tenant-danang', sub = 'user-1', extra: Record<string, string> = {}): Record<string, string> {
  return {
    'content-type': 'application/ld+json',
    'x-synapseone-user': sub,
    'x-synapseone-org': org,
    'x-synapseone-kind': 'user',
    ...extra,
  };
}

async function call(method: string, path: string, body?: any, h: Record<string, string> = headers()): Promise<{ status: number; json: any; text: string; res: Response }> {
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${base}${path}`, { method, headers: h, body: payload });
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, text, res };
}

before(async () => {
  const app = createApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => __clearLdsMem());

async function seedDatasource(org = 'tenant-danang', slug = 'air-quality', entityType = 'AirQualityObserved') {
  const dsRes = await call('POST', '/v1/lds/datasources', {
    name: `DS ${slug}`,
    slug,
    entityType,
    license: 'CC-BY-4.0',
    contexts: ['https://smartdatamodels.org/context.jsonld'],
  }, headers(org, 'user-1', { 'content-type': 'application/json' }));
  assert.equal(dsRes.status, 201, JSON.stringify(dsRes.json));
  const ds = dsRes.json;
  const attrRes = await call('PUT', `/v1/lds/datasources/${ds.id}/attributes`, {
    attributes: [
      { name: 'stationName', ngsiLdType: 'Property', visibility: 'public' },
      { name: 'pm25', ngsiLdType: 'Property', visibility: 'public' },
      { name: 'location', ngsiLdType: 'GeoProperty', visibility: 'public' },
      { name: 'locatedIn', ngsiLdType: 'Relationship', visibility: 'public' },
      { name: 'operatorPhone', ngsiLdType: 'Property', visibility: 'restricted' },
      { name: 'internalToken', ngsiLdType: 'Property', visibility: 'internal' },
    ],
  }, headers(org, 'user-1', { 'content-type': 'application/json' }));
  assert.equal(attrRes.status, 200);
  return ds;
}

test('ETSI NGSI-LD v1 CRUD, content negotiation, and valid JSON-LD @context', async () => {
  const ds = await seedDatasource();

  // Create entity via POST /ngsi-ld/v1/entities with NGSILD-Tenant by slug
  const create = await call('POST', '/ngsi-ld/v1/entities', {
    id: 'urn:ngsi-ld:AirQualityObserved:station-01',
    type: 'AirQualityObserved',
    stationName: { type: 'Property', value: 'Hai Chau' },
    pm25: { type: 'Property', value: 18.5 },
    location: { type: 'GeoProperty', value: { type: 'Point', coordinates: [108.22, 16.07] } },
    locatedIn: { type: 'Relationship', object: 'urn:ngsi-ld:Area:danang' },
    operatorPhone: { type: 'Property', value: '0905000111' },
    internalToken: { type: 'Property', value: 'secret-tok' },
  }, headers('tenant-danang', 'user-1', { 'ngsild-tenant': ds.slug }));
  assert.equal(create.status, 201, create.text);
  assert.equal(create.res.headers.get('location'), '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01');

  // Duplicate create returns 409 AlreadyExists RFC 7807
  const dup = await call('POST', '/ngsi-ld/v1/entities', {
    id: 'urn:ngsi-ld:AirQualityObserved:station-01',
    type: 'AirQualityObserved',
    stationName: { type: 'Property', value: 'Hai Chau' },
  }, headers('tenant-danang', 'user-1', { 'ngsild-tenant': ds.slug }));
  assert.equal(dup.status, 409);
  assert.ok((dup.res.headers.get('content-type') || '').includes('application/problem+json'));
  assert.equal(dup.json.type, 'https://uri.etsi.org/ngsi-ld/errors/AlreadyExists');

  // Default Accept (*/*) -> application/ld+json with valid @context (no HTML license URL!)
  const gotLd = await call('GET', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01', undefined, {
    'x-synapseone-anon': '1',
  });
  assert.equal(gotLd.status, 200, gotLd.text);
  assert.ok((gotLd.res.headers.get('content-type') || '').startsWith('application/ld+json'));
  assert.equal(gotLd.json.id, 'urn:ngsi-ld:AirQualityObserved:station-01');
  assert.deepEqual(gotLd.json['@context'], [
    'https://uri.etsi.org/ngsi-ld/v1/ngsi-ld-core-context-v1.9.jsonld',
    'https://smartdatamodels.org/context.jsonld',
  ]);
  assert.equal(gotLd.json.operatorPhone, undefined);
  assert.equal(gotLd.json.internalToken, undefined);

  // Accept: application/json -> omits inline @context and supplies it via Link header
  const gotJson = await call('GET', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01', undefined, {
    accept: 'application/json',
    'x-synapseone-anon': '1',
  });
  assert.equal(gotJson.status, 200);
  assert.ok((gotJson.res.headers.get('content-type') || '').startsWith('application/json'));
  assert.equal('@context' in gotJson.json, false);
  const link = gotJson.res.headers.get('link') || '';
  assert.ok(link.includes('rel="http://www.w3.org/ns/json-ld#context"'), link);
  assert.ok(link.includes('rel="license"'), link);

  // PATCH attrs with application/merge-patch+json (and null deletes attribute)
  const patch = await call('PATCH', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01/attrs', {
    pm25: { type: 'Property', value: 24.0 },
    locatedIn: null,
  }, headers('tenant-danang', 'user-1', { 'content-type': 'application/merge-patch+json' }));
  assert.equal(patch.status, 204, patch.text);

  // POST attrs?options=noOverwrite does not overwrite existing pm25
  const append = await call('POST', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01/attrs?options=noOverwrite', {
    pm25: { type: 'Property', value: 999 },
    locatedIn: { type: 'Relationship', object: 'urn:ngsi-ld:Area:son-tra' },
  });
  assert.equal(append.status, 204);

  const afterPatch = await call('GET', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01?options=keyValues,sysAttrs');
  assert.equal(afterPatch.status, 200);
  assert.equal(afterPatch.json.pm25, 24);
  assert.equal(afterPatch.json.locatedIn, 'urn:ngsi-ld:Area:son-tra');
  assert.ok(afterPatch.json.createdAt);
  assert.ok(afterPatch.json.modifiedAt);
  assert.equal(afterPatch.json.internalId, undefined);

  // DELETE one attribute
  const delAttr = await call('DELETE', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01/attrs/locatedIn');
  assert.equal(delAttr.status, 204);

  // DELETE entity
  const delEnt = await call('DELETE', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01');
  assert.equal(delEnt.status, 204);
  const afterDel = await call('GET', '/ngsi-ld/v1/entities/urn%3Angsi-ld%3AAirQualityObserved%3Astation-01');
  assert.equal(afterDel.status, 404);
});

test('NGSI-LD query filters (q, georel, type, attrs, POST query) never leak restricted/internal fields', async () => {
  const ds = await seedDatasource();
  const upsert = await call('POST', '/ngsi-ld/v1/entityOperations/upsert', [
    {
      id: 'urn:ngsi-ld:AirQualityObserved:s1',
      type: 'AirQualityObserved',
      stationName: { type: 'Property', value: 'Center' },
      pm25: { type: 'Property', value: 12 },
      location: { type: 'GeoProperty', value: { type: 'Point', coordinates: [108.22, 16.07] } },
      operatorPhone: { type: 'Property', value: '0905111222' },
    },
    {
      id: 'urn:ngsi-ld:AirQualityObserved:s2',
      type: 'AirQualityObserved',
      stationName: { type: 'Property', value: 'North' },
      pm25: { type: 'Property', value: 48 },
      location: { type: 'GeoProperty', value: { type: 'Point', coordinates: [108.15, 16.12] } },
      operatorPhone: { type: 'Property', value: '0905333444' },
    },
  ], headers('tenant-danang', 'user-1', { 'ngsild-tenant': ds.id }));
  assert.equal(upsert.status, 201, upsert.text);
  assert.equal(upsert.json.length, 2);

  // Anonymous caller cannot probe restricted fields via q=
  const probe = await call('GET', '/ngsi-ld/v1/entities?type=AirQualityObserved&q=operatorPhone=="0905111222"', undefined, {
    'x-synapseone-anon': '1',
  });
  assert.equal(probe.status, 200);
  assert.equal(probe.json.length, 0);

  // Anonymous caller cannot request ?visibility=restricted
  const anonRes = await call('GET', '/ngsi-ld/v1/entities?visibility=restricted', undefined, {
    'x-synapseone-anon': '1',
  });
  assert.equal(anonRes.status, 401);

  // Geo + q + attrs + count
  const query = await call('GET', '/ngsi-ld/v1/entities?type=AirQualityObserved&q=pm25>=40&georel=near;maxDistance==2000&geometry=Point&coordinates=[108.15,16.12]&attrs=stationName&options=keyValues');
  assert.equal(query.status, 200, query.text);
  assert.equal(query.res.headers.get('ngsild-results-count'), '1');
  assert.equal(query.json.length, 1);
  assert.equal(query.json[0].id, 'urn:ngsi-ld:AirQualityObserved:s2');
  assert.equal(query.json[0].stationName, 'North');
  assert.equal(query.json[0].pm25, undefined);

  // POST /ngsi-ld/v1/entityOperations/query
  const postQ = await call('POST', '/ngsi-ld/v1/entityOperations/query', {
    entities: [{ type: 'AirQualityObserved' }],
    q: 'pm25<20',
    attrs: ['stationName', 'pm25'],
  });
  assert.equal(postQ.status, 200);
  assert.equal(postQ.json.length, 1);
  assert.equal(postQ.json[0].id, 'urn:ngsi-ld:AirQualityObserved:s1');

  // Batch update & delete
  const upd = await call('POST', '/ngsi-ld/v1/entityOperations/update', [
    { id: 'urn:ngsi-ld:AirQualityObserved:s1', pm25: { type: 'Property', value: 15 } },
  ]);
  assert.equal(upd.status, 204);
  const del = await call('POST', '/ngsi-ld/v1/entityOperations/delete', [
    'urn:ngsi-ld:AirQualityObserved:s1',
    'urn:ngsi-ld:AirQualityObserved:s2',
  ]);
  assert.equal(del.status, 204);
});

test('NGSI-LD types & attributes discovery respects tenant isolation and visibility', async () => {
  const ds = await seedDatasource('tenant-danang', 'ds-types', 'AirQualityObserved');
  await call('POST', '/ngsi-ld/v1/entities', {
    id: 'urn:ngsi-ld:AirQualityObserved:t1',
    type: 'AirQualityObserved',
    stationName: { type: 'Property', value: 'S1' },
    operatorPhone: { type: 'Property', value: '0905' },
  }, headers('tenant-danang', 'user-1', { 'ngsild-tenant': ds.id }));

  const types = await call('GET', '/ngsi-ld/v1/types');
  assert.equal(types.status, 200);
  assert.equal(types.json.type, 'EntityTypeList');
  assert.deepEqual(types.json.typeList, ['AirQualityObserved']);

  const typeInfo = await call('GET', '/ngsi-ld/v1/types/AirQualityObserved');
  assert.equal(typeInfo.status, 200);
  assert.equal(typeInfo.json.entityCount, 1);
  const names = typeInfo.json.attributeDetails.map((a: any) => a.attributeName);
  assert.ok(names.includes('stationName'));
  assert.equal(names.includes('operatorPhone'), false);
  assert.equal(names.includes('internalToken'), false);

  const attrs = await call('GET', '/ngsi-ld/v1/attributes?details=true');
  assert.equal(attrs.status, 200);
  assert.ok(attrs.json.some((a: any) => a.attributeName === 'stationName'));
  assert.equal(attrs.json.some((a: any) => a.attributeName === 'operatorPhone'), false);

  // Foreign tenant cannot see tenant-danang's datasource
  const foreign = await call('GET', `/ngsi-ld/v1/types`, undefined, headers('tenant-other', 'user-2'));
  assert.equal(foreign.status, 200);
  assert.deepEqual(foreign.json.typeList, []);

  // Anonymous write is blocked with 401
  const anonCreate = await call('POST', '/ngsi-ld/v1/entities', {
    id: 'urn:ngsi-ld:AirQualityObserved:evil',
    type: 'AirQualityObserved',
  }, { 'content-type': 'application/ld+json', 'x-synapseone-anon': '1' });
  assert.equal(anonCreate.status, 401);
});
