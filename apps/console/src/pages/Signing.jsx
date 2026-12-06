// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 */
// Digital signatures: organization signing-key lifecycle and the immutable
// signature log exposed by IAM at /v1/signing. Private keys never leave IAM.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { Badge, Btn, Card, Empty, Err, Field, Input, Modal, PageTitle, Pager, Table, TableSkeleton } from '../components/ui.jsx';

const ALGORITHMS = [
  { id: 'ed25519', label: 'Ed25519 (khuyến nghị)' },
  { id: 'ecdsa-p256-sha256', label: 'ECDSA P-256 / SHA-256' },
  { id: 'rsa-pss-sha256', label: 'RSA-PSS 3072 / SHA-256' },
];

const KEY_TONES = { active: 'green', retired: 'amber', revoked: 'red' };
const KEY_LABELS = { active: 'đang hoạt động', retired: 'đã nghỉ', revoked: 'đã thu hồi' };
const TIMESTAMP_TONES = { valid: 'green', invalid: 'red', failed: 'amber', none: 'gray' };
const TIMESTAMP_LABELS = { valid: 'TSA hợp lệ', invalid: 'TSA không hợp lệ', failed: 'TSA lỗi', none: 'không có TSA' };
const REASON_LABELS = {
  key_revoked_without_valid_timestamp: 'Khóa đã thu hồi và không có timestamp hợp lệ',
  key_revoked_without_revocation_time: 'Khóa đã thu hồi nhưng thiếu thời điểm thu hồi',
  timestamp_after_revocation: 'Timestamp nằm sau thời điểm thu hồi khóa',
  timestamp_invalid: 'Token timestamp không hợp lệ',
  timestamp_required: 'Bản triển khai yêu cầu timestamp hợp lệ',
  algorithm_mismatch: 'Thuật toán không khớp với khóa',
  payload_mismatch: 'Nội dung không khớp với chữ ký',
  signature_invalid: 'Chữ ký không hợp lệ',
};

const when = (value) => (value ? new Date(value).toLocaleString('vi-VN') : '–');
const short = (value, size = 14) => {
  const text = String(value || '');
  return text.length > size ? `${text.slice(0, size)}…` : text || '–';
};

function statusBadge(kind, value) {
  if (kind === 'key') return <Badge tone={KEY_TONES[value] || 'gray'}>{KEY_LABELS[value] || value}</Badge>;
  return <Badge tone={TIMESTAMP_TONES[value] || 'gray'}>{TIMESTAMP_LABELS[value] || value}</Badge>;
}

export default function Signing() {
  const { auth, headers } = useAuth();
  const canManageKeys = !!auth?.user?.is_org_admin || !!auth?.apiKey;
  const [keys, setKeys] = useState([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [keysErr, setKeysErr] = useState(null);
  const [signatures, setSignatures] = useState([]);
  const [sigTotal, setSigTotal] = useState(0);
  const [sigLoading, setSigLoading] = useState(true);
  const [sigErr, setSigErr] = useState(null);
  const [sigOffset, setSigOffset] = useState(0);
  const signatureRequest = useRef(0);
  const [filterKey, setFilterKey] = useState('');
  const [filterTimestamp, setFilterTimestamp] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [modalErr, setModalErr] = useState(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newAlgorithm, setNewAlgorithm] = useState('ed25519');
  const [rotateKey, setRotateKey] = useState(null);
  const [rotateAlgorithm, setRotateAlgorithm] = useState('ed25519');
  const [revokeKey, setRevokeKey] = useState(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [detailKey, setDetailKey] = useState(null);
  const [detailSig, setDetailSig] = useState(null);
  const [verifyResult, setVerifyResult] = useState(null);

  const limit = 20;

  const loadKeys = useCallback(async () => {
    setKeysLoading(true);
    setKeysErr(null);
    try {
      const result = await api.signingKeys({ limit: 200 }, headers);
      setKeys(Array.isArray(result?.items) ? result.items : []);
    } catch (error) {
      setKeysErr(error);
    } finally {
      setKeysLoading(false);
    }
  }, [headers]);

  const loadSignatures = useCallback(async () => {
    const request = ++signatureRequest.current;
    setSigLoading(true);
    setSigErr(null);
    try {
      const result = await api.signingSignatures({
        limit,
        offset: sigOffset,
        keyId: filterKey || undefined,
        timestampStatus: filterTimestamp || undefined,
      }, headers);
      if (request !== signatureRequest.current) return;
      setSignatures(Array.isArray(result?.items) ? result.items : []);
      setSigTotal(Number(result?.total) || 0);
    } catch (error) {
      if (request === signatureRequest.current) setSigErr(error);
    } finally {
      if (request === signatureRequest.current) setSigLoading(false);
    }
  }, [headers, sigOffset, filterKey, filterTimestamp]);

  useEffect(() => { loadKeys(); }, [loadKeys]);
  useEffect(() => { loadSignatures(); }, [loadSignatures]);

  const keyName = (id) => keys.find((key) => key.id === id)?.name || short(id, 12);

  const refresh = async () => {
    setNotice('');
    await Promise.all([loadKeys(), loadSignatures()]);
  };

  const copy = async (text, message) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(message);
    } catch {
      setNotice('Trình duyệt chặn clipboard; hãy mở chi tiết để sao chép thủ công.');
    }
  };

  const openCreate = () => {
    setNewName('');
    setNewAlgorithm('ed25519');
    setModalErr(null);
    setCreateOpen(true);
  };

  const submitCreate = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy('create');
    setModalErr(null);
    try {
      const created = await api.createSigningKey({ name: newName.trim(), algorithm: newAlgorithm }, headers);
      setCreateOpen(false);
      setNotice(`Đã tạo khóa ký “${created.name}” phiên bản ${created.version}.`);
      await loadKeys();
    } catch (error) {
      setModalErr(error);
    } finally {
      setBusy('');
    }
  };

  const openRotate = (key) => {
    setRotateKey(key);
    setRotateAlgorithm(key.algorithm || 'ed25519');
    setModalErr(null);
  };

  const submitRotate = async (event) => {
    event.preventDefault();
    if (busy || !rotateKey) return;
    setBusy('rotate');
    setModalErr(null);
    try {
      const rotated = await api.rotateSigningKey(rotateKey.id, { algorithm: rotateAlgorithm }, headers);
      setRotateKey(null);
      setNotice(`Đã xoay vòng “${rotated.name}” lên phiên bản ${rotated.version}.`);
      await loadKeys();
    } catch (error) {
      setModalErr(error);
    } finally {
      setBusy('');
    }
  };

  const openRevoke = (key) => {
    setRevokeKey(key);
    setRevokeReason('');
    setModalErr(null);
  };

  const submitRevoke = async (event) => {
    event.preventDefault();
    if (busy || !revokeKey || !revokeReason.trim()) return;
    setBusy('revoke');
    setModalErr(null);
    try {
      await api.revokeSigningKey(revokeKey.id, revokeReason.trim(), headers);
      setRevokeKey(null);
      setNotice(`Đã thu hồi khóa “${revokeKey.name}” phiên bản ${revokeKey.version}.`);
      await loadKeys();
    } catch (error) {
      setModalErr(error);
    } finally {
      setBusy('');
    }
  };

  const verify = async (record) => {
    if (busy) return;
    setBusy(`verify:${record.id}`);
    setModalErr(null);
    try {
      const result = await api.verifySignature({ envelope: record.envelope, payloadHash: record.payloadHash }, headers);
      setVerifyResult({ record, result });
    } catch (error) {
      setVerifyResult({ record, error });
    } finally {
      setBusy('');
    }
  };

  const activeKeys = keys.filter((key) => key.status === 'active').length;

  return (
    <>
      <PageTitle
        title="SynapseTSA"
        sub="Khóa ký tách rời, chữ ký và dấu thời gian RFC 3161 của tổ chức"
        right={<><Btn kind="secondary" onClick={refresh} loading={keysLoading || sigLoading}>Làm mới</Btn>{canManageKeys && <Btn onClick={openCreate}>Tạo khóa ký</Btn>}</>}
      />

      {notice && <div role="status" className="mb-4 rounded-2xl bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700">{notice}</div>}

      <Card className="mb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-semibold text-main-text">Khóa ký của tổ chức</h3>
            <p className="mt-1 text-xs text-normal-text">
              Private key chỉ tồn tại trong IAM, được niêm phong AES-256-GCM. Console chỉ nhận public key,
              fingerprint và trạng thái vòng đời. Tạo/xoay vòng/thu hồi yêu cầu quyền Organization Administrator.
            </p>
          </div>
          <Badge tone={activeKeys ? 'green' : 'gray'}>{activeKeys} khóa hoạt động</Badge>
        </div>
        <Err e={keysErr} />
        <div className="mt-4">
          {keysLoading ? <TableSkeleton rows={3} cols={6} /> : keys.length ? (
            <Table head={['Tên', 'Phiên bản / thuật toán', 'Trạng thái', 'Fingerprint', 'Tạo lúc', 'Thao tác']}>
              {keys.map((key) => (
                <tr key={key.id} className="border-t border-slate-100 align-top">
                  <td className="py-3 pr-4">
                    <p className="font-medium text-main-text">{key.name}</p>
                    <p className="mt-0.5 font-mono text-[11px] text-normal-text">{short(key.id, 18)}</p>
                    {key.revokeReason && <p className="mt-0.5 text-[11px] text-red-600">Lý do: {key.revokeReason}</p>}
                  </td>
                  <td className="py-3 pr-4">
                    <p className="tabular-nums">v{key.version}</p>
                    <p className="font-mono text-[11px] text-normal-text">{key.algorithm}</p>
                  </td>
                  <td className="py-3 pr-4 whitespace-nowrap">{statusBadge('key', key.status)}</td>
                  <td className="py-3 pr-4">
                    <button type="button" title={key.fingerprint} onClick={() => copy(key.fingerprint, 'Đã sao chép fingerprint.')}
                      className="font-mono text-xs text-main-blue hover:underline">
                      {short(String(key.fingerprint || '').replace(/^sha256:/, ''), 16)}
                    </button>
                  </td>
                  <td className="py-3 pr-4 text-xs text-normal-text">{when(key.createdAt)}</td>
                  <td className="py-3 pr-4">
                    <div className="flex flex-wrap gap-1">
                      <Btn kind="secondary" className="!px-2.5 !py-1 !text-xs" onClick={() => { setDetailKey(key); setModalErr(null); }}>Chi tiết</Btn>
                      {canManageKeys && key.status === 'active' && <Btn kind="secondary" className="!px-2.5 !py-1 !text-xs" onClick={() => openRotate(key)}>Xoay vòng</Btn>}
                      {canManageKeys && key.status !== 'revoked' && <Btn kind="danger" className="!px-2.5 !py-1 !text-xs" onClick={() => openRevoke(key)}>Thu hồi</Btn>}
                    </div>
                  </td>
                </tr>
              ))}
            </Table>
          ) : !keysErr && (
            <Empty title="Chưa có khóa ký" sub="Tạo khóa đầu tiên để IAM có thể ký bằng chứng và artifact cho tổ chức."
              action={canManageKeys && <Btn onClick={openCreate}>Tạo khóa ký</Btn>} />
          )}
        </div>
      </Card>

      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-semibold text-main-text">Chữ ký đã phát hành</h3>
            <p className="mt-1 text-xs text-normal-text">
              Xác minh bản ghi bằng khóa công khai của phiên bản đã ký và kiểm tra dấu thời gian TSA.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select value={filterKey} onChange={(event) => { setFilterKey(event.target.value); setSigOffset(0); }}
              className="rounded-2xl border border-slate-200 bg-white px-3 py-2 text-xs text-main-text">
              <option value="">Tất cả khóa</option>
              {keys.map((key) => <option key={key.id} value={key.id}>{key.name} · v{key.version}</option>)}
            </select>
            <select value={filterTimestamp} onChange={(event) => { setFilterTimestamp(event.target.value); setSigOffset(0); }}
              className="rounded-2xl border border-slate-200 bg-white px-3 py-2 text-xs text-main-text">
              <option value="">Mọi trạng thái TSA</option>
              <option value="valid">TSA hợp lệ</option>
              <option value="failed">TSA lỗi</option>
              <option value="invalid">TSA không hợp lệ</option>
              <option value="none">Không có TSA</option>
            </select>
            <Badge tone="gray">{sigTotal} chữ ký</Badge>
          </div>
        </div>
        <Err e={sigErr} />
        <div className="mt-4">
          {sigLoading ? <TableSkeleton rows={4} cols={6} /> : signatures.length ? (
            <>
              <Table head={['Chữ ký', 'Khóa', 'Payload / hash', 'Ký bởi', 'TSA', 'Thao tác']}>
                {signatures.map((record) => (
                  <tr key={record.id} className="border-t border-slate-100 align-top">
                    <td className="py-3 pr-4">
                      <p className="font-mono text-[11px] text-normal-text" title={record.id}>{short(record.id, 16)}</p>
                      {record.purpose && <p className="mt-0.5 text-[11px] text-normal-text">{record.purpose}</p>}
                    </td>
                    <td className="py-3 pr-4 text-xs">{keyName(record.keyId)}</td>
                    <td className="py-3 pr-4">
                      <p className="text-xs">{record.payloadType}</p>
                      <p className="font-mono text-[11px] text-normal-text" title={record.payloadHash}>{short(record.payloadHash, 16)}</p>
                    </td>
                    <td className="py-3 pr-4">
                      <p className="text-xs text-normal-text">{when(record.signedAt)}</p>
                      <p className="text-[11px] text-normal-text">{record.signerKind}{record.signerUserId ? ` · ${short(record.signerUserId, 10)}` : ''}</p>
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap">{statusBadge('tsa', record.timestampStatus)}</td>
                    <td className="py-3 pr-4">
                      <div className="flex flex-wrap gap-1">
                        <Btn kind="secondary" className="!px-2.5 !py-1 !text-xs" loading={busy === `verify:${record.id}`} onClick={() => verify(record)}>Xác minh</Btn>
                        <Btn kind="secondary" className="!px-2.5 !py-1 !text-xs" onClick={() => { setDetailSig(record); setModalErr(null); }}>Chi tiết</Btn>
                      </div>
                    </td>
                  </tr>
                ))}
              </Table>
              <Pager total={sigTotal} limit={limit} offset={sigOffset} onChange={setSigOffset} loading={sigLoading} />
            </>
          ) : !sigErr && (
            <Empty title="Chưa có chữ ký" sub="Chữ ký do IAM, SynapseDX hoặc client có scope signing:write tạo ra sẽ xuất hiện ở đây."
              action={<Btn kind="secondary" onClick={refresh}>Làm mới</Btn>} />
          )}
        </div>
      </Card>

      <Modal title="Tạo khóa ký" open={createOpen} onClose={() => !busy && setCreateOpen(false)}>
        <Err e={modalErr} />
        <form onSubmit={submitCreate}>
          <Field label="Tên khóa" desc="Chữ, số và các ký tự . _ : - (tối đa 64 ký tự). Tên phải là duy nhất trong tổ chức.">
            <Input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="synapsedx-evidence" autoFocus required maxLength={64} pattern={'[A-Za-z0-9._:\\-]{1,64}'} />
          </Field>
          <Field label="Thuật toán">
            <select value={newAlgorithm} onChange={(event) => setNewAlgorithm(event.target.value)}
              className="w-full rounded-2xl border border-slate-200 px-3 py-2 text-sm text-main-text">
              {ALGORITHMS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </Field>
          <p className="mb-4 text-xs text-normal-text">Private key được sinh trong IAM và không bao giờ trả về trình duyệt.</p>
          <div className="flex justify-end gap-2">
            <Btn kind="secondary" onClick={() => setCreateOpen(false)} disabled={!!busy}>Hủy</Btn>
            <Btn type="submit" loading={busy === 'create'} disabled={!newName.trim()}>Tạo khóa</Btn>
          </div>
        </form>
      </Modal>

      <Modal title="Xoay vòng khóa ký" open={!!rotateKey} onClose={() => !busy && setRotateKey(null)}>
        <Err e={modalErr} />
        {rotateKey && <form onSubmit={submitRotate}>
          <p className="mb-3 text-sm text-normal-text">
            Khóa <strong>{rotateKey.name}</strong> phiên bản {rotateKey.version} sẽ chuyển sang trạng thái retired.
            Chữ ký cũ vẫn xác minh được bằng public key cũ; client nên chuyển sang phiên bản mới.
          </p>
          <Field label="Thuật toán cho khóa mới">
            <select value={rotateAlgorithm} onChange={(event) => setRotateAlgorithm(event.target.value)}
              className="w-full rounded-2xl border border-slate-200 px-3 py-2 text-sm text-main-text">
              {ALGORITHMS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </Field>
          <div className="flex justify-end gap-2">
            <Btn kind="secondary" onClick={() => setRotateKey(null)} disabled={!!busy}>Hủy</Btn>
            <Btn type="submit" loading={busy === 'rotate'}>Xoay vòng</Btn>
          </div>
        </form>}
      </Modal>

      <Modal title="Thu hồi khóa ký" open={!!revokeKey} onClose={() => !busy && setRevokeKey(null)}>
        <Err e={modalErr} />
        {revokeKey && <form onSubmit={submitRevoke}>
          <p className="mb-3 text-sm text-normal-text">
            Thu hồi <strong>{revokeKey.name}</strong> phiên bản {revokeKey.version} là không thể hoàn tác.
            Chữ ký đã tạo trước đó chỉ còn được tin cậy nếu có timestamp TSA hợp lệ trước thời điểm thu hồi.
          </p>
          <Field label="Lý do thu hồi (bắt buộc)">
            <Input value={revokeReason} onChange={(event) => setRevokeReason(event.target.value)} placeholder="Ví dụ: khóa bị lộ, hết hạn luân chuyển..." autoFocus required maxLength={500} />
          </Field>
          <div className="flex justify-end gap-2">
            <Btn kind="secondary" onClick={() => setRevokeKey(null)} disabled={!!busy}>Hủy</Btn>
            <Btn kind="danger" type="submit" loading={busy === 'revoke'} disabled={!revokeReason.trim()}>Thu hồi khóa</Btn>
          </div>
        </form>}
      </Modal>

      <Modal title="Chi tiết khóa ký" open={!!detailKey} onClose={() => setDetailKey(null)}>
        {detailKey && <div className="space-y-3 text-sm">
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div><dt className="text-xs text-normal-text">Tên</dt><dd className="font-medium">{detailKey.name}</dd></div>
            <div><dt className="text-xs text-normal-text">Phiên bản</dt><dd>v{detailKey.version}</dd></div>
            <div><dt className="text-xs text-normal-text">Thuật toán</dt><dd className="font-mono text-xs">{detailKey.algorithm}</dd></div>
            <div><dt className="text-xs text-normal-text">Trạng thái</dt><dd>{statusBadge('key', detailKey.status)}</dd></div>
            <div><dt className="text-xs text-normal-text">Tạo lúc</dt><dd>{when(detailKey.createdAt)}</dd></div>
            <div><dt className="text-xs text-normal-text">Tạo bởi</dt><dd className="font-mono text-xs">{detailKey.createdBy || '–'}</dd></div>
            {detailKey.rotatedAt && <div><dt className="text-xs text-normal-text">Xoay vòng lúc</dt><dd>{when(detailKey.rotatedAt)}</dd></div>}
            {detailKey.revokedAt && <div><dt className="text-xs text-normal-text">Thu hồi lúc</dt><dd>{when(detailKey.revokedAt)}</dd></div>}
          </dl>
          <div>
            <p className="text-xs text-normal-text">Fingerprint</p>
            <p className="break-all font-mono text-[11px]">{detailKey.fingerprint}</p>
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-normal-text">Public key (SPKI PEM)</p>
              <Btn kind="secondary" className="!px-2.5 !py-1 !text-xs" onClick={() => copy(detailKey.publicKeyPem, 'Đã sao chép public key.')}>Sao chép</Btn>
            </div>
            <pre className="mt-1 max-h-56 overflow-auto rounded-2xl bg-slate-50 p-3 font-mono text-[11px]">{detailKey.publicKeyPem}</pre>
          </div>
        </div>}
      </Modal>

      <Modal title="Chi tiết chữ ký" open={!!detailSig} onClose={() => setDetailSig(null)}>
        {detailSig && <div className="space-y-3 text-sm">
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div><dt className="text-xs text-normal-text">Mã</dt><dd className="break-all font-mono text-[11px]">{detailSig.id}</dd></div>
            <div><dt className="text-xs text-normal-text">Khóa</dt><dd>{keyName(detailSig.keyId)}</dd></div>
            <div><dt className="text-xs text-normal-text">Payload</dt><dd>{detailSig.payloadType}</dd></div>
            <div><dt className="text-xs text-normal-text">Timestamp</dt><dd>{statusBadge('tsa', detailSig.timestampStatus)}</dd></div>
            <div><dt className="text-xs text-normal-text">Ký lúc</dt><dd>{when(detailSig.signedAt)}</dd></div>
            <div><dt className="text-xs text-normal-text">Người ký</dt><dd>{detailSig.signerKind} {detailSig.signerUserId ? short(detailSig.signerUserId, 18) : ''}</dd></div>
            {detailSig.timestampGenTime && <div><dt className="text-xs text-normal-text">TSA genTime</dt><dd>{when(detailSig.timestampGenTime)}</dd></div>}
            {detailSig.timestampTsa && <div><dt className="text-xs text-normal-text">TSA</dt><dd className="break-all font-mono text-[11px]">{detailSig.timestampTsa}</dd></div>}
          </dl>
          <div>
            <p className="text-xs text-normal-text">Payload hash</p>
            <p className="break-all font-mono text-[11px]">{detailSig.payloadHash}</p>
          </div>
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-normal-text">Envelope</p>
              <Btn kind="secondary" className="!px-2.5 !py-1 !text-xs" onClick={() => copy(JSON.stringify(detailSig.envelope, null, 2), 'Đã sao chép envelope.')}>Sao chép</Btn>
            </div>
            <pre className="mt-1 max-h-64 overflow-auto rounded-2xl bg-slate-50 p-3 font-mono text-[11px]">{JSON.stringify(detailSig.envelope, null, 2)}</pre>
          </div>
        </div>}
      </Modal>

      <Modal title="Kết quả xác minh" open={!!verifyResult} onClose={() => setVerifyResult(null)}>
        {verifyResult && (verifyResult.error ? <Err e={verifyResult.error} /> : <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={verifyResult.result.valid ? 'green' : 'red'}>{verifyResult.result.valid ? 'Chữ ký hợp lệ' : 'Chữ ký không hợp lệ'}</Badge>
            <Badge tone={verifyResult.result.trusted ? 'green' : 'amber'}>{verifyResult.result.trusted ? 'Đáng tin cậy' : 'Không đáng tin cậy'}</Badge>
            <Badge tone={TIMESTAMP_TONES[verifyResult.result.timestampStatus] || 'gray'}>
              {TIMESTAMP_LABELS[verifyResult.result.timestampStatus] || verifyResult.result.timestampStatus}
            </Badge>
          </div>
          {verifyResult.result.reason && <p className="text-sm text-red-600">{REASON_LABELS[verifyResult.result.reason] || verifyResult.result.reason}</p>}
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div><dt className="text-xs text-normal-text">Mã chữ ký</dt><dd className="break-all font-mono text-[11px]">{verifyResult.record.id}</dd></div>
            <div><dt className="text-xs text-normal-text">Khóa</dt><dd>{keyName(verifyResult.result.keyId || verifyResult.record.keyId)}</dd></div>
            <div><dt className="text-xs text-normal-text">Trạng thái khóa</dt><dd>{verifyResult.result.keyStatus || '–'}</dd></div>
            <div><dt className="text-xs text-normal-text">Payload hash</dt><dd className="break-all font-mono text-[11px]">{verifyResult.result.payloadHash || verifyResult.record.payloadHash}</dd></div>
            {verifyResult.result.timestampGenTime && <div><dt className="text-xs text-normal-text">TSA genTime</dt><dd>{when(verifyResult.result.timestampGenTime)}</dd></div>}
          </dl>
          <p className="text-xs text-normal-text">Kết quả xác minh áp dụng cho envelope và mã SHA-256 đã lưu trong IAM.</p>
        </div>)}
      </Modal>
    </>
  );
}
