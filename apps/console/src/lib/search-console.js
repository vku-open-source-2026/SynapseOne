// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC

export const SEARCH_MODES = [
  { value: 'hybrid', label: 'Hybrid', hint: 'Keyword relevance plus semantic similarity.' },
  { value: 'fulltext', label: 'Keyword', hint: 'Exact words and phrases.' },
  { value: 'semantic', label: 'Semantic', hint: 'Meaning-based similarity, even with different wording.' },
];

export const SEARCH_LIMITS = [10, 20, 50, 100];

export function validateIndexName(name) {
  const value = String(name || '').trim();
  if (!value) return 'Index name is required.';
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) {
    return 'Use 1–64 letters, numbers, _ or -; start with a letter.';
  }
  return '';
}

export function buildSearchRequest({
  query,
  mode = 'hybrid',
  collection = '',
  status = '',
  type = '',
  limit = 20,
  cursor = '',
} = {}) {
  const filters = {};
  const cleanStatus = String(status || '').trim();
  const cleanType = String(type || '').trim();
  if (cleanStatus) filters.status = cleanStatus;
  if (cleanType) filters.type = cleanType;
  const size = Number(limit);
  return {
    query: String(query || '').trim(),
    mode: SEARCH_MODES.some((item) => item.value === mode) ? mode : 'hybrid',
    limit: Number.isFinite(size) ? Math.min(100, Math.max(1, Math.trunc(size))) : 20,
    ...(String(collection || '').trim() ? { collection: String(collection).trim() } : {}),
    ...(Object.keys(filters).length ? { filters } : {}),
    ...(String(cursor || '').trim() ? { cursor: String(cursor).trim() } : {}),
  };
}

export function mergeSearchResults(previous, page) {
  if (!previous) return page;
  return {
    ...page,
    items: [...(previous.items || []), ...(page?.items || [])],
    total: Number(page?.total) || 0,
  };
}

export function searchModeHint(mode) {
  return SEARCH_MODES.find((item) => item.value === mode)?.hint || SEARCH_MODES[0].hint;
}
