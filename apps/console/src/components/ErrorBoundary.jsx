// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { Card, PageTitle } from './ui.jsx';
import { isChunkLoadError } from '../lib/lazy.js';

const RELOAD_KEY = 's1-chunk-reloaded';

// Last-resort guard: without this, a single render throw anywhere unmounts
// the whole tree (white screen) with no way back except a manual reload.
// The boundary is keyed by pathname in App.jsx so navigating resets it.
export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, reloaded: false };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error('[console] render failed:', error, info?.componentStack);
    // Chunk cu sau deploy: tu reload 1 lan de lay index.html + hash moi.
    // lazyWithRetry da thu reload; day la luoi cuoi cho truong hop loi
    // noi len thang toi boundary (vi du render dong bo sau import trace).
    if (isChunkLoadError(error)) {
      try {
        if (!window.sessionStorage?.getItem(RELOAD_KEY)) {
          window.sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
          this.setState({ reloaded: true });
          window.location.reload();
        }
      } catch {
        try {
          window.location.reload();
        } catch {
          /* ignore */
        }
      }
    }
  }

  handleReload = () => {
    try {
      // Reload thu cong: xoa flag de lan sau van duoc auto-reload.
      window.sessionStorage?.removeItem(RELOAD_KEY);
    } catch {
      /* ignore */
    }
    window.location.reload();
  };

  render() {
    const { error, reloaded } = this.state;
    if (!error) return this.props.children;
    const chunkError = isChunkLoadError(error);
    return (
      <Card className="my-8">
        <PageTitle
          title={chunkError ? 'A new version is available' : "This page couldn't load"}
          sub={
            chunkError
              ? 'The app was just updated — reloading once to load the new version'
              : 'Reload the page or return to the Dashboard.'
          }
        />
        <details className="mb-4 text-xs text-normal-text">
          <summary className="cursor-pointer text-main-blue">Technical details</summary>
          <pre className="mt-2 bg-background rounded-2xl p-3 text-xs overflow-x-auto text-main-text">
            {error.message || String(error)}
          </pre>
        </details>
        {chunkError && reloaded ? (
          <p className="text-sm text-normal-text mb-4">Reloading with the latest version…</p>
        ) : null}
        <div className="flex gap-2">
          <button
            onClick={this.handleReload}
            className="px-4 py-2 rounded-2xl text-sm font-medium text-white bg-gradient-to-b from-main-start to-main-end"
          >
            Reload
          </button>
          <Link
            to="/dashboard"
            className="px-4 py-2 rounded-2xl text-sm font-medium bg-slate-100 text-main-text"
          >
            Back to Dashboard
          </Link>
        </div>
      </Card>
    );
  }
}
