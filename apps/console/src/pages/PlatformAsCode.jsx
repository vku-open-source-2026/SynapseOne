// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
import React, { useState } from 'react';
import { Download } from 'lucide-react';
import { RESOURCE_KINDS, MAX_MANIFEST_BYTES, exportManifest, parseManifest, planManifest, applyManifest } from '../../../../tools/cli/lib/platform-as-code.mjs';
import { Btn, Card, PageTitle } from '../components/ui.jsx';
import { api, authStore } from '../lib/api.js';
import { useAuth } from '../lib/auth.jsx';
import { useI18n } from '../lib/i18n-context.js';

export default function PlatformAsCode() {
  const { headers } = useAuth();
  return <ManifestPanel key={headers.token || headers.apiKey} credentials={headers} />;
}

function ManifestPanel({ credentials }) {
  const { lang } = useI18n();
  const t = (vi, en) => lang === 'vi' ? vi : en;
  const [kinds, setKinds] = useState(RESOURCE_KINDS);
  const [file, setFile] = useState(null);
  const [review, setReview] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  const actions = {
    create: t('Tạo', 'Create'),
    update: t('Cập nhật', 'Update'),
    unchanged: t('Giữ nguyên', 'Unchanged'),
  };
  const changes = review?.plan.filter(({ action }) => action !== 'unchanged').length ?? 0;

  const request = (method, path, body) => {
    const session = authStore.get();
    if (session?.token !== credentials.token || (!credentials.token && session?.apiKey !== credentials.apiKey)) {
      throw new Error(t('Phiên đăng nhập đã thay đổi. Hãy xem trước lại.', 'Your session changed. Preview the manifest again.'));
    }
    return api.call(method, path, body, { ...credentials, retryAuth: false });
  };

  async function run(action, operation) {
    setError('');
    setStatus('');
    setBusy(action);
    try {
      await operation();
    } catch (failure) {
      if (action !== 'export') setReview(null);
      setError(failure.message || String(failure));
    } finally {
      setBusy('');
    }
  }

  function download() {
    return run('export', async () => {
      const text = await exportManifest(request, kinds);
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'synapseone-platform.json';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setStatus(t('Đã xuất manifest.', 'Manifest exported.'));
    });
  }

  function preview(event) {
    event.preventDefault();
    return run('plan', async () => {
      if (file.size > MAX_MANIFEST_BYTES) throw new Error(t('Manifest vượt quá 2 MiB.', 'Manifest exceeds 2 MiB.'));
      const manifest = parseManifest(await file.text());
      const plan = await planManifest(request, manifest);
      setReview({ manifest, plan });
      setStatus(t('Đã lập kế hoạch thay đổi.', 'Change plan ready.'));
    });
  }

  function apply() {
    return run('apply', async () => {
      await applyManifest(request, review.manifest, review.plan);
      setReview(null);
      setStatus(t(`Đã áp dụng ${changes} thay đổi.`, `Applied ${changes} changes.`));
    });
  }

  return (
    <>
      <PageTitle title="Platform as Code" sub={t(
        'Xuất và nạp lại cấu hình tài nguyên của phiên hiện tại.',
        'Export and restore resource configuration for the current session.',
      )} />
      <div className="space-y-5">
        <Card>
          <h2 className="font-semibold text-main-text">{t('Xuất cấu hình', 'Export configuration')}</h2>
          <fieldset className="my-3 flex flex-wrap gap-x-5" disabled={Boolean(busy)}>
            <legend className="text-sm text-normal-text">{t('Loại tài nguyên', 'Resource kinds')}</legend>
            {RESOURCE_KINDS.map((kind) => (
              <label key={kind} className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium">
                <input type="checkbox" checked={kinds.includes(kind)} className="accent-main-blue"
                  onChange={(event) => setKinds(event.target.checked ? [...kinds, kind] : kinds.filter((value) => value !== kind))} />
                {kind}
              </label>
            ))}
          </fieldset>
          <Btn kind="secondary" className="min-h-11" disabled={!kinds.length || Boolean(busy)} loading={busy === 'export'} onClick={download}>
            <Download size={16} aria-hidden="true" /> {t('Tải manifest JSON', 'Download JSON manifest')}
          </Btn>
        </Card>
        <Card>
          <h2 className="font-semibold text-main-text">{t('Nạp cấu hình', 'Restore configuration')}</h2>
          <form onSubmit={preview} className="mt-3 space-y-3">
            <label htmlFor="platform-manifest" className="block text-sm font-medium">{t('Tệp manifest JSON', 'JSON manifest file')}</label>
            <input id="platform-manifest" type="file" accept=".json,application/json" disabled={Boolean(busy)}
              aria-describedby="platform-file-hint"
              className="block min-h-11 w-full rounded-xl border border-slate-300 p-2 text-sm file:mr-3 file:cursor-pointer file:rounded-lg file:border-0 file:px-3 file:py-1.5"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
                setReview(null);
                setError('');
                setStatus('');
              }} />
            <p id="platform-file-hint" className="text-sm text-normal-text">{t('Tối đa 2 MiB. Chỉ tạo và cập nhật tài nguyên.', 'Up to 2 MiB. Creates and updates resources.')}</p>
            <Btn className="min-h-11" type="submit" disabled={!file || Boolean(busy)} loading={busy === 'plan'}>
              {t('Xem trước thay đổi', 'Preview changes')}
            </Btn>
          </form>
          {review && (
            <div className="mt-5 space-y-3 border-t border-slate-200 pt-4">
              <h3 className="font-semibold">{t('Kế hoạch', 'Plan')} · {changes}/{review.plan.length} {t('thay đổi', 'changes')}</h3>
              <ul className="max-h-80 space-y-1 overflow-y-auto">
                {review.plan.map(({ kind, name, action, before, after }) => (
                  <li key={`${kind}/${name}`} className="rounded-xl bg-background px-3 py-2 text-sm">
                    {action === 'unchanged' ? (
                      <span className="break-all">{actions[action]} · {kind}/{name}</span>
                    ) : (
                      <details>
                        <summary className="cursor-pointer break-all">{actions[action]} · {kind}/{name}</summary>
                        <pre className="mt-2 whitespace-pre-wrap break-all text-xs">{JSON.stringify(before ? { before, after } : after, null, 2)}</pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
              <Btn className="min-h-11" disabled={changes === 0 || Boolean(busy)} loading={busy === 'apply'} onClick={apply}>
                {t('Áp dụng manifest', 'Apply manifest')}
              </Btn>
            </div>
          )}
        </Card>
        {error && <p role="alert" className="break-words rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        {status && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{status}</p>}
      </div>
    </>
  );
}
