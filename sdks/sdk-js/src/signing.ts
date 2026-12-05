// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 * Tier-1 detached signatures: key lifecycle, sign and verify.
 */
import { HttpClient } from './_http';

export type SigningAlgorithm = 'ed25519' | 'rsa-pss-sha256' | 'ecdsa-p256-sha256';
export type SigningKeyStatus = 'active' | 'retired' | 'revoked';

export interface SigningKey {
  id: string;
  name: string;
  version: number;
  algorithm: SigningAlgorithm;
  status: SigningKeyStatus;
  publicKeyPem: string;
  fingerprint: string;
  metadata?: Record<string, unknown>;
  createdBy?: string;
  createdAt: string;
  rotatedAt?: string;
  revokedAt?: string;
  revokedBy?: string;
  revokeReason?: string;
}

export interface SignatureEnvelope {
  version: 1;
  id: string;
  keyId: string;
  keyName: string;
  keyVersion: number;
  algorithm: SigningAlgorithm;
  canonicalization: 'JCS';
  payloadType: 'json' | 'text' | 'base64' | 'hash';
  payloadHash: string;
  purpose?: string;
  signedAt: string;
  signer: { kind: 'user' | 'service'; orgId: string; userId?: string; accountId?: string };
  keyFingerprint: string;
  signature: string;
  timestamp?: {
    type: 'RFC3161';
    status: 'none' | 'valid' | 'invalid' | 'failed';
    token?: string;
    genTime?: string;
    tsa?: string;
    hashAlgorithm?: string;
    messageImprint?: string;
    verifiedAt?: string;
    error?: string;
    certChainPem?: string;
  };
}

export interface SignInput {
  keyId?: string;
  keyName?: string;
  payload?: unknown;
  payloadText?: string;
  payloadBase64?: string;
  payloadHash?: string;
  payloadType?: 'hash';
  purpose?: string;
}

export interface VerifyInput {
  envelope: SignatureEnvelope;
  payload?: unknown;
  payloadText?: string;
  payloadBase64?: string;
  payloadHash?: string;
}

export interface SignatureVerification {
  valid: boolean;
  trusted: boolean;
  reason?: string;
  keyId: string;
  keyStatus: SigningKeyStatus;
  keyFingerprint?: string;
  payloadHash: string;
  signedAt: string;
  signer: SignatureEnvelope['signer'];
  timestampStatus?: 'none' | 'valid' | 'invalid' | 'failed';
  timestampValid?: boolean;
  timestampGenTime?: string;
  timestampTsa?: string;
  timestampMessageImprint?: string;
  timestampError?: string;
}

export class SigningService {
  constructor(private readonly http: HttpClient) {}

  createKey(input: { name: string; algorithm?: SigningAlgorithm; metadata?: Record<string, unknown> }) {
    return this.http.req<SigningKey>('/v1/signing/keys', {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  listKeys(query: { name?: string; status?: SigningKeyStatus; limit?: number; offset?: number } = {}) {
    const search = new URLSearchParams();
    if (query.name) search.set('name', query.name);
    if (query.status) search.set('status', query.status);
    if (query.limit !== undefined) search.set('limit', String(query.limit));
    if (query.offset !== undefined) search.set('offset', String(query.offset));
    const suffix = search.toString() ? `?${search.toString()}` : '';
    return this.http.req<{ items: SigningKey[]; total: number; limit: number; offset: number }>(
      `/v1/signing/keys${suffix}`,
    );
  }

  getKey(id: string) {
    return this.http.req<SigningKey>(`/v1/signing/keys/${encodeURIComponent(id)}`);
  }

  rotateKey(id: string, input: { algorithm?: SigningAlgorithm } = {}) {
    return this.http.req<SigningKey>(`/v1/signing/keys/${encodeURIComponent(id)}/rotate`, {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  revokeKey(id: string, reason: string) {
    return this.http.req<SigningKey>(`/v1/signing/keys/${encodeURIComponent(id)}/revoke`, {
      method: 'POST', body: JSON.stringify({ reason }),
    });
  }

  sign(input: SignInput) {
    return this.http.req<SignatureEnvelope>('/v1/signing/sign', {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  verify(input: VerifyInput) {
    return this.http.req<SignatureVerification>('/v1/signing/verify', {
      method: 'POST', body: JSON.stringify(input),
    });
  }

  listSignatures(query: { keyId?: string; payloadHash?: string; timestampStatus?: string; limit?: number; offset?: number } = {}) {
    const search = new URLSearchParams();
    if (query.keyId) search.set('keyId', query.keyId);
    if (query.payloadHash) search.set('payloadHash', query.payloadHash);
    if (query.timestampStatus) search.set('timestampStatus', query.timestampStatus);
    if (query.limit !== undefined) search.set('limit', String(query.limit));
    if (query.offset !== undefined) search.set('offset', String(query.offset));
    const suffix = search.toString() ? `?${search.toString()}` : '';
    return this.http.req<{ items: Array<SignatureEnvelope & { createdAt: string }>; total: number }>(
      `/v1/signing/signatures${suffix}`,
    );
  }

  getSignature(id: string) {
    return this.http.req<SignatureEnvelope & { createdAt: string }>(
      `/v1/signing/signatures/${encodeURIComponent(id)}`,
    );
  }
}
