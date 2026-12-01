// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
import React from 'react';

// Key chong loop reload: main.jsx xoa key nay moi khi app boot thanh cong.
// Neu chunk load fail lan dau -> set key + reload de lay index.html moi.
// Sau reload ma van fail (offline / server loi that) -> hien loi, khong reload nua.
const RELOAD_KEY = 's1-chunk-reloaded';

/** Nhan dien loi chunk cu sau moi deploy (hash asset da doi). */
export function isChunkLoadError(err) {
  const msg = String(err?.message || err || '');
  return (
    msg.includes('Failed to fetch dynamically imported module') ||
    msg.includes('Importing a module script failed') ||
    msg.includes('Loading chunk') ||
    msg.includes('Loading CSS chunk') ||
    msg.includes('ChunkLoadError') ||
    msg.includes('Failed to fetch')
  );
}

function markReloadAndRefresh() {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      window.location.reload();
      return true;
    }
    if (window.sessionStorage.getItem(RELOAD_KEY)) return false;
    window.sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
    window.location.reload();
    return true;
  } catch {
    try {
      window.location.reload();
    } catch {
      /* ignore */
    }
    return true;
  }
  return false;
}

/**
 * React.lazy co chong chiu voi deploy moi:
 * - retry 1 lan (mang chap chon / edgetb chua warm),
 * - neu van la loi chunk -> reload 1 lan de lay index.html + hash moi,
 * - neu da reload roi ma van loi -> throw de ErrorBoundary hien nut Reload thu cong.
 */
export function lazyWithRetry(factory, { retryDelayMs = 600 } = {}) {
  return React.lazy(async () => {
    try {
      return await factory();
    } catch (firstErr) {
      if (!isChunkLoadError(firstErr)) throw firstErr;
      await new Promise((r) => setTimeout(r, retryDelayMs));
      try {
        return await factory();
      } catch (secondErr) {
        if (isChunkLoadError(secondErr)) markReloadAndRefresh();
        throw secondErr;
      }
    }
  });
}

/** Goi o main.jsx sau khi mount: boot thanh cong thi cho phep auto-reload o deploy sau. */
export function clearChunkReloadFlag() {
  try {
    window.sessionStorage?.removeItem(RELOAD_KEY);
  } catch {
    /* ignore */
  }
}
