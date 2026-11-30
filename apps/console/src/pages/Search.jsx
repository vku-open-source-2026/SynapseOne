// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License").
 * Tenant-scoped search over the SynapseBase index: full-text, semantic,
 * hybrid, filters, facets, cursor pagination, per-index rebuild and status.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faDatabase,
  faLayerGroup,
  faMagnifyingGlass,
  faPlus,
  faRotateRight,
} from '@fortawesome/free-solid-svg-icons';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import {
  buildSearchRequest,
  mergeSearchResults,
  SEARCH_LIMITS,
  SEARCH_MODES,
  searchModeHint,
  validateIndexName,
} from '../lib/search-console.js';
import { Badge, Btn, Card, Code, Empty, Err, Field, Input, Modal, PageTitle } from '../components/ui.jsx';

const fmtNumber = new Intl.NumberFormat().format;
const fmtWhen = (value) => (value ? new Date(value).toLocaleString() : '—');
const score = (value) => Number(value || 0).toFixed(3);

function FacetList({ facets, onSelect }) {
  const entries = Object.entries(facets || {}).filter(([, values]) => Array.isArray(values) && values.length);
  if (!entries.length) return null;
  return (
    <Card>
      <h2 className="font-semibold text-sm mb-3 flex items-center gap-2">
        <FontAwesomeIcon icon={faLayerGroup} className="text-main-blue" /> Facets
      </h2>
      <div className="space-y-4">
        {entries.map(([name, values]) => (
          <div key={name}>
            <div className="text-[11px] font-medium uppercase tracking-wide text-normal-text mb-2">{name}</div>
            <div className="flex flex-wrap gap-2">
              {values.slice(0, 12).map((item) => (
                <button
                  key={`${name}:${item.value}`}
                  type="button"
                  onClick={() => onSelect(name, item.value)}
                  className="inline-flex items-center gap-2 rounded-xl bg-slate-100 px-2.5 py-1 text-xs text-main-text hover:bg-main-blue/10 hover:text-main-blue"
                >
                  <span className="truncate max-w-[12rem]">{item.value}</span>
                  <span className="text-normal-text">{item.count}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}

export default function Search() {
  const { headers } = useAuth();
  const queryInput = useRef(null);

  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('hybrid');
  const [collection, setCollection] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [limit, setLimit] = useState(20);

  const [result, setResult] = useState(null);
  const [searched, setSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [err, setErr] = useState(null);
  const [notice, setNotice] = useState('');

  const [indices, setIndices] = useState([]);
  const [indexTotal, setIndexTotal] = useState(0);
  const [indexLoading, setIndexLoading] = useState(true);
  const [status, setStatus] = useState(null);

  const [newOpen, setNewOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [createErr, setCreateErr] = useState(null);
  const [creating, setCreating] = useState(false);

  const [reindexTarget, setReindexTarget] = useState(null);
  const [reindexErr, setReindexErr] = useState(null);
  const [reindexing, setReindexing] = useState(false);

  const [docTarget, setDocTarget] = useState(null);
  const [docId, setDocId] = useState('');
  const [docBody, setDocBody] = useState('{\n  "title": "Example document",\n  "status": "active"\n}');
  const [docErr, setDocErr] = useState(null);
  const [addingDoc, setAddingDoc] = useState(false);

  const loadIndexes = useCallback(async () => {
    setIndexLoading(true);
    setErr(null);
    const [collectionsResult, statusResult] = await Promise.allSettled([
      api.baseCollections(headers),
      api.searchStatus(headers),
    ]);
    try {
      if (collectionsResult.status === 'fulfilled') {
        const all = Array.isArray(collectionsResult.value) ? collectionsResult.value : [];
        setIndexTotal(all.length);
        const visible = all.slice(0, 50);
        const detailed = await Promise.all(visible.map(async (index) => {
          try {
            const stats = await api.baseCollectionStats(index.name, headers, index.database || undefined);
            return {
              ...index,
              documents: Number(stats?.documents) || 0,
              lastUpdatedAt: stats?.lastUpdatedAt || index.updatedAt,
            };
          } catch {
            return { ...index, documents: null, lastUpdatedAt: index.updatedAt };
          }
        }));
        setIndices(detailed);
      } else {
        setIndices([]);
        setIndexTotal(0);
      }
      if (statusResult.status === 'fulfilled') setStatus(statusResult.value);
      if (collectionsResult.status === 'rejected') {
        setErr(collectionsResult.reason || statusResult.reason);
      }
    } finally {
      setIndexLoading(false);
    }
  }, [headers]);

  useEffect(() => { loadIndexes(); }, [loadIndexes]);

  const selectedIndex = indices.find((index) => index.id === collection);

  const runSearch = async ({ cursor = '', append = false, values = {} } = {}) => {
    const body = buildSearchRequest({
      query,
      mode,
      collection,
      status: statusFilter,
      type: typeFilter,
      limit,
      ...values,
      cursor,
    });
    if (!body.query) return;
    if (append) setLoadingMore(true);
    else setSearching(true);
    setErr(null);
    try {
      const page = await api.search(body, headers);
      setResult((previous) => (append ? mergeSearchResults(previous, page) : page));
      setSearched(true);
    } catch (error) {
      setErr(error);
    } finally {
      setLoadingMore(false);
      setSearching(false);
    }
  };

  const submit = (event) => {
    event.preventDefault();
    runSearch();
  };

  const resetFilters = () => {
    setStatusFilter('');
    setTypeFilter('');
    setCollection('');
    setResult(null);
    setSearched(false);
    queryInput.current?.focus();
  };

  const applyFacet = (name, value) => {
    const values = {};
    if (name === 'collection') {
      const index = indices.find((item) => item.name === value || item.id === value);
      const next = index?.id || value;
      setCollection(next);
      values.collection = next;
    } else if (name === 'status') {
      const next = statusFilter === value ? '' : value;
      setStatusFilter(next);
      values.status = next;
    } else if (name === 'type') {
      const next = typeFilter === value ? '' : value;
      setTypeFilter(next);
      values.type = next;
    }
    runSearch({ values });
  };

  const focusIndex = (index) => {
    setCollection(index.id);
    queryInput.current?.focus();
  };

  const openCreate = () => {
    setNewName('');
    setNewDescription('');
    setCreateErr(null);
    setNewOpen(true);
  };

  const createIndex = async (event) => {
    event.preventDefault();
    if (creating) return;
    const name = newName.trim();
    const validation = validateIndexName(name);
    if (validation) {
      setCreateErr(new Error(validation));
      return;
    }
    setCreating(true);
    setCreateErr(null);
    setNotice('');
    try {
      const created = await api.baseCreateCollection({
        name,
        ...(newDescription.trim() ? { description: newDescription.trim() } : {}),
      }, headers);
      await api.searchReindex({ collections: [created?.id || name] }, headers).catch(() => undefined);
      setNewOpen(false);
      setCollection(created?.id || name);
      setNotice(`Index “${name}” created. New documents are indexed automatically.`);
      await loadIndexes();
    } catch (error) {
      setCreateErr(error);
    } finally {
      setCreating(false);
    }
  };

  const openAddDocument = (index) => {
    setDocTarget(index);
    setDocId('');
    setDocBody('{\n  "title": "Example document",\n  "status": "active"\n}');
    setDocErr(null);
  };

  const addDocument = async (event) => {
    event.preventDefault();
    if (!docTarget || addingDoc) return;
    let parsed;
    try {
      parsed = JSON.parse(docBody);
    } catch {
      setDocErr(new Error('Document body is not valid JSON'));
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setDocErr(new Error('Document body must be a JSON object'));
      return;
    }
    setAddingDoc(true);
    setDocErr(null);
    setNotice('');
    try {
      const id = docId.trim();
      await api.baseCreateDocument(docTarget.name, {
        ...(id ? { id } : {}),
        object: parsed,
      }, headers, docTarget.database || undefined);
      setDocTarget(null);
      setNotice(`Document added to “${docTarget.name}” and indexed.`);
      await loadIndexes();
    } catch (error) {
      setDocErr(error);
    } finally {
      setAddingDoc(false);
    }
  };

  const confirmReindex = async () => {
    if (!reindexTarget || reindexing) return;
    setReindexing(true);
    setReindexErr(null);
    setNotice('');
    try {
      await api.searchReindex(
        reindexTarget.all ? {} : { collections: [reindexTarget.id] },
        headers,
      );
      setNotice(reindexTarget.all ? 'All search indices rebuilt.' : `Index “${reindexTarget.name}” rebuilt.`);
      setReindexTarget(null);
      await loadIndexes();
    } catch (error) {
      setReindexErr(error);
    } finally {
      setReindexing(false);
    }
  };

  const totalDocuments = indexTotal === indices.length && indices.every((index) => Number.isFinite(index.documents))
    ? indices.reduce((sum, index) => sum + index.documents, 0)
    : null;
  const hasFilters = !!(collection || statusFilter || typeFilter);

  return (
    <div>
      <PageTitle
        title="SynapseSearch"
        sub="Search content and manage tenant indices."
        right={(
          <>
            <Btn
              kind="secondary"
              onClick={() => { setReindexErr(null); setReindexTarget({ all: true }); }}
              disabled={!indices.length}
              loading={reindexing && reindexTarget?.all}
            >
              <FontAwesomeIcon icon={faRotateRight} /> Rebuild all
            </Btn>
            <Btn onClick={openCreate}>
              <FontAwesomeIcon icon={faPlus} /> New index
            </Btn>
          </>
        )}
      />
      <Err e={err} />
      {notice && <div className="mb-4 rounded-2xl bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-700">{notice}</div>}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-4">
          <Card>
            <form onSubmit={submit}>
              <div className="relative">
                <FontAwesomeIcon
                  icon={faMagnifyingGlass}
                  className="absolute left-4 top-1/2 -translate-y-1/2 text-normal-text"
                />
                <input
                  ref={queryInput}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search documents…"
                  aria-label="Search documents"
                  autoFocus
                  className="w-full rounded-2xl border border-slate-200 py-3 pl-11 pr-4 text-base text-main-text outline-none focus:border-main-blue"
                />
              </div>

              <div className="mt-3 flex flex-wrap gap-2">
                {SEARCH_MODES.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    aria-pressed={mode === item.value}
                    onClick={() => setMode(item.value)}
                    className={`rounded-xl px-3 py-1.5 text-xs font-medium ${
                      mode === item.value
                        ? 'bg-main-blue text-white'
                        : 'bg-background text-normal-text hover:text-main-text'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
                <span className="self-center text-[11px] text-normal-text">{searchModeHint(mode)}</span>
              </div>

              <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Index">
                  <select
                    value={collection}
                    onChange={(event) => setCollection(event.target.value)}
                    className="w-full rounded-2xl border border-slate-200 bg-white px-3 py-2 text-sm text-main-text outline-none focus:border-main-blue"
                  >
                    <option value="">All indices</option>
                    {indices.map((index) => (
                      <option key={index.id} value={index.id}>
                        {index.name}{index.database ? ` · ${index.database}` : ''}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Status">
                  <Input value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} placeholder="active" />
                </Field>
                <Field label="Type">
                  <Input value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)} placeholder="document" />
                </Field>
                <Field label="Results">
                  <select
                    value={limit}
                    onChange={(event) => setLimit(Number(event.target.value))}
                    className="w-full rounded-2xl border border-slate-200 bg-white px-3 py-2 text-sm text-main-text outline-none focus:border-main-blue"
                  >
                    {SEARCH_LIMITS.map((value) => <option key={value} value={value}>{value}</option>)}
                  </select>
                </Field>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-normal-text">
                  {hasFilters ? 'Filters are applied to this search.' : `Searching ${indexTotal} tenant ${indexTotal === 1 ? 'index' : 'indices'}.`}
                </p>
                <div className="flex gap-2">
                  {hasFilters && <Btn kind="secondary" onClick={resetFilters}>Clear filters</Btn>}
                  <Btn type="submit" loading={searching} disabled={!query.trim()}>
                    <FontAwesomeIcon icon={faMagnifyingGlass} /> Search
                  </Btn>
                </div>
              </div>
            </form>
          </Card>

          {result ? (
            <Card>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-semibold text-sm text-main-text">Results</h2>
                  <p className="text-xs text-normal-text">
                    {fmtNumber(result.total || 0)} {result.total === 1 ? 'match' : 'matches'} · {result.mode}
                    {selectedIndex ? ` · ${selectedIndex.name}` : ''}
                  </p>
                </div>
                <Badge tone="blue">{result.items?.length || 0} shown</Badge>
              </div>

              {result.items?.length ? (
                <div className="divide-y divide-slate-100">
                  {result.items.map((hit) => (
                    <article key={hit.id} className="py-4 first:pt-0">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <h3 className="truncate text-sm font-medium text-main-text">{hit.title || hit.documentId}</h3>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-normal-text">
                            <Badge tone="gray">{hit.metadata?.collection || hit.collectionId || 'index'}</Badge>
                            {hit.metadata?.type && <Badge tone="blue">{hit.metadata.type}</Badge>}
                            {hit.metadata?.status && <Badge tone="green">{hit.metadata.status}</Badge>}
                            <span className="font-mono">{hit.documentId}</span>
                          </div>
                          <p className="mt-2 text-sm text-normal-text">{hit.snippet}</p>
                        </div>
                        <Badge tone="blue" title="Relevance score">{score(hit.score)}</Badge>
                      </div>
                      <details className="mt-2 text-xs text-normal-text">
                        <summary className="cursor-pointer text-main-blue">Document details</summary>
                        <div className="mt-2">
                          <Code data={{
                            documentId: hit.documentId,
                            collectionId: hit.collectionId,
                            metadata: hit.metadata,
                            highlights: hit.highlights,
                            acl: hit.acl,
                            updatedAt: hit.updatedAt,
                          }} />
                        </div>
                      </details>
                    </article>
                  ))}
                </div>
              ) : (
                <Empty
                  title="No matches"
                  text="Try another mode, remove filters, or rebuild the index if documents were imported recently."
                />
              )}

              {result.nextCursor && (
                <div className="mt-4 flex justify-center">
                  <Btn kind="secondary" onClick={() => runSearch({ cursor: result.nextCursor, append: true })} loading={loadingMore}>
                    Load more
                  </Btn>
                </div>
              )}
              {searched && <span className="sr-only" aria-live="polite">{result.total} results</span>}
            </Card>
          ) : (
            <Card className="py-10 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-main-blue/10 text-main-blue">
                <FontAwesomeIcon icon={faMagnifyingGlass} />
              </div>
              <h2 className="text-lg font-semibold text-main-text">Search across your content</h2>
              <p className="mx-auto mt-1 max-w-md text-sm text-normal-text">
                Choose an index or search all tenant documents. Keyword, semantic and hybrid modes are available.
              </p>
              {indices.length > 0 && (
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {indices.slice(0, 6).map((index) => (
                    <button
                      key={index.id}
                      type="button"
                      onClick={() => focusIndex(index)}
                      className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-medium text-main-text hover:bg-main-blue/10 hover:text-main-blue"
                    >
                      {index.name}
                    </button>
                  ))}
                </div>
              )}
            </Card>
          )}
        </div>

        <aside className="space-y-4">
          <Card>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="font-semibold text-sm text-main-text">Index status</h2>
              <Badge tone={status ? 'green' : 'gray'}>{status ? 'ready' : 'loading'}</Badge>
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-xl bg-background p-2">
                <p className="text-[10px] uppercase tracking-wide text-normal-text">Indexed</p>
                <p className="mt-1 text-lg font-semibold text-main-text">{status ? fmtNumber(status.indexed || 0) : '—'}</p>
              </div>
              <div className="rounded-xl bg-background p-2">
                <p className="text-[10px] uppercase tracking-wide text-normal-text">Indices</p>
                <p className="mt-1 text-lg font-semibold text-main-text">{fmtNumber(indexTotal)}</p>
              </div>
              <div className="rounded-xl bg-background p-2">
                <p className="text-[10px] uppercase tracking-wide text-normal-text">Base docs</p>
                <p className="mt-1 text-lg font-semibold text-main-text">{totalDocuments == null ? '—' : fmtNumber(totalDocuments)}</p>
              </div>
            </div>
            <p className="mt-3 text-[11px] text-normal-text">Updated {fmtWhen(status?.updatedAt)}</p>
            <p className="mt-1 text-[11px] text-normal-text">New writes are indexed automatically. Rebuild after bulk imports or index incidents.</p>
          </Card>

          <Card>
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="font-semibold text-sm text-main-text">Indices</h2>
              <button
                type="button"
                onClick={loadIndexes}
                disabled={indexLoading}
                className="text-xs text-main-blue disabled:opacity-50"
              >
                Refresh
              </button>
            </div>
            {indexLoading ? (
              <p className="py-6 text-center text-xs text-normal-text">Loading indices…</p>
            ) : indices.length ? (
              <div className="max-h-[32rem] space-y-2 overflow-y-auto pr-1">
                {indices.map((index) => (
                  <div key={index.id} className={`rounded-2xl border p-3 ${collection === index.id ? 'border-main-blue bg-main-blue/5' : 'border-slate-200'}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <button
                          type="button"
                          onClick={() => focusIndex(index)}
                          className="truncate text-left text-sm font-medium text-main-text hover:text-main-blue"
                        >
                          {index.name}
                        </button>
                        <p className="mt-0.5 truncate text-[11px] text-normal-text">
                          {index.database ? `${index.database} · ` : ''}
                          {index.documents == null ? 'docs unavailable' : `${fmtNumber(index.documents)} docs`}
                        </p>
                      </div>
                      <FontAwesomeIcon icon={faDatabase} className="mt-1 text-xs text-normal-text" />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
                      <button type="button" onClick={() => focusIndex(index)} className="text-main-blue hover:underline">Search</button>
                      <button type="button" onClick={() => openAddDocument(index)} className="text-main-blue hover:underline">Add document</button>
                      <button
                        type="button"
                        onClick={() => { setReindexErr(null); setReindexTarget(index); }}
                        className="text-main-blue hover:underline"
                      >
                        Rebuild
                      </button>
                      <Link to="/base" className="ml-auto text-normal-text hover:text-main-blue">Open Base</Link>
                    </div>
                  </div>
                ))}
                {indexTotal > indices.length && (
                  <p className="px-1 pt-1 text-[11px] text-normal-text">Showing {indices.length} of {indexTotal} indices.</p>
                )}
              </div>
            ) : (
              <Empty
                title="No indices yet"
                text="Create an index to start searching documents."
                action={<Btn onClick={openCreate}>New index</Btn>}
              />
            )}
          </Card>

          <FacetList facets={result?.facets} onSelect={applyFacet} />
        </aside>
      </div>

      {newOpen && (
        <Modal title="New search index" onClose={() => { if (!creating) setNewOpen(false); }}>
          <form onSubmit={createIndex} noValidate>
            <Err e={createErr} />
            <p className="mb-3 text-xs text-normal-text">Creates a Base collection. New documents are indexed automatically.</p>
            <Field label="Index name">
              <Input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="catalog" autoFocus required maxLength={64} />
            </Field>
            <Field label="Description (optional)">
              <Input value={newDescription} onChange={(event) => setNewDescription(event.target.value)} placeholder="Products and categories" maxLength={200} />
            </Field>
            <div className="flex justify-end gap-2">
              <Btn kind="secondary" onClick={() => setNewOpen(false)} disabled={creating}>Cancel</Btn>
              <Btn type="submit" loading={creating} disabled={!newName.trim()}>Create index</Btn>
            </div>
          </form>
        </Modal>
      )}

      {docTarget && (
        <Modal title={`Add document · ${docTarget.name}`} onClose={() => { if (!addingDoc) setDocTarget(null); }}>
          <form onSubmit={addDocument} noValidate>
            <Err e={docErr} />
            <p className="mb-3 text-xs text-normal-text">The document is written to Base and indexed immediately.</p>
            <Field label="Document ID (optional)">
              <Input value={docId} onChange={(event) => setDocId(event.target.value)} placeholder="generated automatically" maxLength={256} />
            </Field>
            <Field label="Document JSON">
              <textarea
                value={docBody}
                onChange={(event) => setDocBody(event.target.value)}
                rows={9}
                spellCheck={false}
                className="w-full rounded-2xl border border-slate-200 px-3 py-2 font-mono text-xs text-main-text outline-none focus:border-main-blue"
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Btn kind="secondary" onClick={() => setDocTarget(null)} disabled={addingDoc}>Cancel</Btn>
              <Btn type="submit" loading={addingDoc} disabled={!docBody.trim()}>Add document</Btn>
            </div>
          </form>
        </Modal>
      )}

      {reindexTarget && (
        <Modal title="Rebuild search index" onClose={() => { if (!reindexing) setReindexTarget(null); }}>
          <Err e={reindexErr} />
          <p className="text-sm text-main-text">
            {reindexTarget.all ? 'Rebuild every tenant index?' : `Rebuild “${reindexTarget.name}”?`}
          </p>
          <p className="mt-1 text-xs text-normal-text">Reindex reads Base documents and replaces the search projection. This is safe to run again.</p>
          <div className="mt-4 flex justify-end gap-2">
            <Btn kind="secondary" onClick={() => setReindexTarget(null)} disabled={reindexing}>Cancel</Btn>
            <Btn onClick={confirmReindex} loading={reindexing} disabled={reindexing}>Rebuild</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}
