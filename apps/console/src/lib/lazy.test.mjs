// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import test from 'node:test';
import assert from 'node:assert/strict';

// isChunkLoadError la pure string-match -> test truc tiep khong can React.
const src = await import('./lazy.js');

test('detects Vite stale-chunk errors', () => {
  assert.equal(src.isChunkLoadError(new Error('Failed to fetch dynamically imported module: https://cloud.synapseone.space/assets/Quotas-CJnxlbmt.js')), true);
  assert.equal(src.isChunkLoadError(new Error('Importing a module script failed.')), true);
  assert.equal(src.isChunkLoadError(new Error('Loading chunk 42 failed.')), true);
  assert.equal(src.isChunkLoadError(new Error('Loading CSS chunk foo failed')), true);
  assert.equal(src.isChunkLoadError(new Error('ChunkLoadError: Loading chunk 3 failed')), true);
});

test('ignores real render errors', () => {
  assert.equal(src.isChunkLoadError(new Error('Cannot read properties of null')), false);
  assert.equal(src.isChunkLoadError(new Error('quota is not defined')), false);
  assert.equal(src.isChunkLoadError(null), false);
});
