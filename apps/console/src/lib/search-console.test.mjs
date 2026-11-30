// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSearchRequest,
  mergeSearchResults,
  searchModeHint,
  validateIndexName,
} from './search-console.js';

test('index names follow the Base collection naming contract', () => {
  assert.equal(validateIndexName('catalog-v2'), '');
  assert.match(validateIndexName('2catalog'), /start with a letter/i);
  assert.match(validateIndexName('bad name'), /letters, numbers/i);
  assert.match(validateIndexName(''), /required/i);
});

test('search requests only include active collection, filters and cursor', () => {
  assert.deepEqual(buildSearchRequest({ query: '  flood hanoi  ', mode: 'hybrid' }), {
    query: 'flood hanoi',
    mode: 'hybrid',
    limit: 20,
  });
  assert.deepEqual(buildSearchRequest({
    query: 'park',
    mode: 'semantic',
    collection: ' collection-id ',
    status: ' active ',
    type: ' park ',
    limit: 500,
    cursor: ' next ',
  }), {
    query: 'park',
    mode: 'semantic',
    limit: 100,
    collection: 'collection-id',
    filters: { status: 'active', type: 'park' },
    cursor: 'next',
  });
  assert.equal(buildSearchRequest({ query: 'x', mode: 'invalid', limit: 0 }).mode, 'hybrid');
});

test('pagination appends hits and keeps the latest total/next cursor', () => {
  const merged = mergeSearchResults(
    { items: [{ id: 'a' }], total: 3, nextCursor: 'c1' },
    { items: [{ id: 'b' }], total: 3, nextCursor: null, facets: { collection: [] } },
  );
  assert.deepEqual(merged.items.map((item) => item.id), ['a', 'b']);
  assert.equal(merged.total, 3);
  assert.equal(merged.nextCursor, null);
});

test('mode hints are stable', () => {
  assert.match(searchModeHint('semantic'), /meaning/i);
  assert.match(searchModeHint('nope'), /keyword/i);
});
