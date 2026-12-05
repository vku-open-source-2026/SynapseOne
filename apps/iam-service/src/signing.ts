// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 VKU.VIC
/*
 * Copyright 2026 SynapseOne Contributors
 * Licensed under the Apache License, Version 2.0 (the "License");
 *
 * Tier-1 detached digital signatures.
 *
 * The signing service is a platform primitive: private key material never
 * leaves this module, callers submit a payload (or a SHA-256 digest for large
 * objects such as files) and receive a deterministic JSON envelope. Envelopes
 * are canonicalised with RFC 8785 (JCS) so an independent verifier can rebuild
 * the exact signed bytes. Verification resolves the stored public key by
 * key id; the envelope itself carries no private material.
 *
 * Production deployments should back the local key provider with a KMS/HSM.
 * The encryption-at-rest envelope below protects database backups and ensures a
 * stolen database row alone cannot sign. `SIGNING_PROVIDER=kms` is reserved for
 * that adapter; the current provider is an auditable local implementation.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';

export const SIGNING_ALGORITHMS = ['ed25519', 'rsa-pss-sha256', 'ecdsa-p256-sha256'] as const;
export type SigningAlgorithm = (typeof SIGNING_ALGORITHMS)[number];

export const SIGNING_KEY_STATUSES = ['active', 'retired', 'revoked'] as const;
export type SigningKeyStatus = (typeof SIGNING_KEY_STATUSES)[number];

export type SignaturePayloadType = 'json' | 'text' | 'base64' | 'hash';

export interface SigningSigner {
  kind: 'user' | 'service';
  orgId: string;
  userId?: string;
  accountId?: string;
}

export interface SignatureEnvelope {
  version: 1;
  id: string;
  keyId: string;
  keyName: string;
  keyVersion: number;
  algorithm: SigningAlgorithm;
  canonicalization: 'JCS';
  payloadType: SignaturePayloadType;
  payloadHash: string;
  purpose?: string;
  signedAt: string;
  signer: SigningSigner;
  keyFingerprint: string;
  signature: string;
  /**
   * RFC 3161 token over the raw signature bytes. It is deliberately outside
   * the signed header so envelopes without a timestamp (and independent
   * verifiers) remain compatible.
   */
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

export type SignatureEnvelopeHeader = Omit<SignatureEnvelope, 'signature' | 'timestamp'>;

export interface GeneratedKeyMaterial {
  algorithm: SigningAlgorithm;
  publicKeyPem: string;
  privateKeyPem: string;
  fingerprint: string;
}

const MAX_CANONICAL_DEPTH = 100;
const KEY_SEAL_VERSION = 'v1';
let warnedAboutFallbackSecret = false;

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) throw new Error('JCS does not allow NaN or Infinity');
  // ECMAScript JSON.stringify is the number serialisation RFC 8785 requires.
  return JSON.stringify(value);
}

function canonicalValue(value: unknown, depth: number, seen: Set<object>): string {
  if (depth > MAX_CANONICAL_DEPTH) throw new Error('JSON value is too deeply nested');
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'number') return canonicalNumber(value as number);
  if (type === 'string') return JSON.stringify(value);
  if (type === 'undefined' || type === 'function' || type === 'symbol' || type === 'bigint') {
    throw new Error(`JCS does not allow ${type} values`);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new Error('JCS does not allow cyclic values');
    seen.add(value);
    const out = `[${value.map((entry) => canonicalValue(entry, depth + 1, seen)).join(',')}]`;
    seen.delete(value);
    return out;
  }
  if (type === 'object') {
    const object = value as Record<string, unknown>;
    if (seen.has(object)) throw new Error('JCS does not allow cyclic values');
    seen.add(object);
    // RFC 8785 sorts property names by their UTF-16 code units. JavaScript's
    // default Array#sort does exactly that for strings.
    const keys = Object.keys(object).sort();
    const out = `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalValue(object[key], depth + 1, seen)}`).join(',')}}`;
    seen.delete(object);
    return out;
  }
  throw new Error(`JCS does not allow ${type} values`);
}

/** RFC 8785 JSON Canonicalization Scheme. */
export function canonicalJson(value: unknown): string {
  return canonicalValue(value, 0, new Set());
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function normalizePayloadHash(raw: unknown): string {
  const value = String(raw ?? '').trim().toLowerCase();
  const hex = value.startsWith('sha256:') ? value.slice(7) : value;
  if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('payloadHash must be a SHA-256 digest (64 hex characters)');
  return `sha256:${hex}`;
}

export function signingInput(header: SignatureEnvelopeHeader): Buffer {
  return Buffer.from(canonicalJson(header), 'utf8');
}

export function fingerprintPublicKey(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return `sha256:${sha256Hex(der)}`;
}

function assertAlgorithm(value: unknown): SigningAlgorithm {
  const algorithm = String(value || 'ed25519').trim().toLowerCase() as SigningAlgorithm;
  if (!SIGNING_ALGORITHMS.includes(algorithm)) {
    throw new Error(`algorithm must be one of ${SIGNING_ALGORITHMS.join(', ')}`);
  }
  return algorithm;
}

export function generateKeyMaterial(rawAlgorithm: unknown = 'ed25519'): GeneratedKeyMaterial {
  const algorithm = assertAlgorithm(rawAlgorithm);
  let publicKey: KeyObject;
  let privateKey: KeyObject;
  if (algorithm === 'ed25519') {
    ({ publicKey, privateKey } = generateKeyPairSync('ed25519'));
  } else if (algorithm === 'rsa-pss-sha256') {
    ({ publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 }));
  } else {
    ({ publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
  }
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  return { algorithm, publicKeyPem, privateKeyPem, fingerprint: fingerprintPublicKey(publicKeyPem) };
}

function signingSecret(): Buffer {
  const configured = process.env.SIGNING_KEY_ENCRYPTION_KEY
    || process.env.IAM_MFA_ENCRYPTION_KEY
    || process.env.IAM_JWT_SECRET;
  if (!configured) {
    if (!warnedAboutFallbackSecret) {
      warnedAboutFallbackSecret = true;
      console.warn('[iam][signing] SIGNING_KEY_ENCRYPTION_KEY is not set; using a development-only key-encryption secret. Set it in production.');
    }
    return createHash('sha256').update('synapseone-development-signing-key').digest();
  }
  return createHash('sha256').update(configured).digest();
}

/** AES-256-GCM envelope: v1.<iv>.<tag>.<ciphertext> (base64url parts). */
export function sealPrivateKey(privateKeyPem: string, keyId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', signingSecret(), iv);
  cipher.setAAD(Buffer.from(`synapseone-signing-key:${keyId}`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(privateKeyPem, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    KEY_SEAL_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

export function openPrivateKey(sealed: string, keyId: string): string {
  const parts = String(sealed || '').split('.');
  if (parts.length !== 4 || parts[0] !== KEY_SEAL_VERSION) throw new Error('unsupported sealed key format');
  const [, ivRaw, tagRaw, ciphertextRaw] = parts;
  const decipher = createDecipheriv('aes-256-gcm', signingSecret(), Buffer.from(ivRaw, 'base64url'));
  decipher.setAAD(Buffer.from(`synapseone-signing-key:${keyId}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagRaw, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextRaw, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}

export function signDigest(
  algorithm: SigningAlgorithm,
  privateKeyPem: string,
  input: Uint8Array,
): string {
  const key = createPrivateKey(privateKeyPem);
  if (algorithm === 'ed25519') return cryptoSign(null, input, key).toString('base64url');
  if (algorithm === 'rsa-pss-sha256') {
    return cryptoSign('sha256', input, {
      key,
      padding: 6, // RSA_PKCS1_PSS_PADDING; kept numeric to avoid a runtime import cycle.
      saltLength: 32, // RSA_PSS_SALTLEN_DIGEST for SHA-256.
    }).toString('base64url');
  }
  return cryptoSign('sha256', input, { key, dsaEncoding: 'der' }).toString('base64url');
}

export function verifyDigest(
  algorithm: SigningAlgorithm,
  publicKeyPem: string,
  input: Uint8Array,
  signatureBase64Url: string,
): boolean {
  try {
    const key = createPublicKey(publicKeyPem);
    const signature = Buffer.from(String(signatureBase64Url || ''), 'base64url');
    if (!signature.length) return false;
    if (algorithm === 'ed25519') return cryptoVerify(null, input, key, signature);
    if (algorithm === 'rsa-pss-sha256') {
      return cryptoVerify('sha256', input, {
        key,
        padding: 6,
        saltLength: 32,
      }, signature);
    }
    return cryptoVerify('sha256', input, { key, dsaEncoding: 'der' }, signature);
  } catch {
    return false;
  }
}

export interface PayloadDescriptor {
  payloadType: SignaturePayloadType;
  payloadHash: string;
}

/** Resolve exactly one payload form into a detached SHA-256 descriptor. */
export function describePayload(body: Record<string, unknown>): PayloadDescriptor {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;
  const forms = ['payload', 'payloadText', 'payloadBase64', 'payloadHash'].filter(has);
  if (forms.length !== 1) {
    throw new Error('provide exactly one of payload, payloadText, payloadBase64 or payloadHash');
  }
  if (has('payload')) {
    return { payloadType: 'json', payloadHash: `sha256:${sha256Hex(canonicalJson(body.payload))}` };
  }
  if (has('payloadText')) {
    if (typeof body.payloadText !== 'string') throw new Error('payloadText must be a string');
    return { payloadType: 'text', payloadHash: `sha256:${sha256Hex(Buffer.from(body.payloadText, 'utf8'))}` };
  }
  if (has('payloadBase64')) {
    if (typeof body.payloadBase64 !== 'string') throw new Error('payloadBase64 must be a string');
    const bytes = Buffer.from(body.payloadBase64, 'base64');
    if (bytes.toString('base64') !== body.payloadBase64.replace(/\s+/g, '')) {
      throw new Error('payloadBase64 is not valid base64');
    }
    return { payloadType: 'base64', payloadHash: `sha256:${sha256Hex(bytes)}` };
  }
  const requestedType = body.payloadType === undefined ? 'hash' : String(body.payloadType);
  if (requestedType !== 'hash') throw new Error('payloadType must be "hash" when payloadHash is supplied');
  return { payloadType: 'hash', payloadHash: normalizePayloadHash(body.payloadHash) };
}

export function buildEnvelope(input: {
  id: string;
  key: {
    id: string;
    name: string;
    version: number;
    algorithm: string;
    public_key_pem: string;
    fingerprint: string;
    encrypted_private_key: string;
  };
  signer: SigningSigner;
  payload: PayloadDescriptor;
  purpose?: string;
  signedAt?: string;
}): SignatureEnvelope {
  const algorithm = String(input.key.algorithm || '') as SigningAlgorithm;
  if (!SIGNING_ALGORITHMS.includes(algorithm)) throw new Error('stored signing key has an unsupported algorithm');
  const header: SignatureEnvelopeHeader = {
    version: 1,
    id: input.id,
    keyId: input.key.id,
    keyName: input.key.name,
    keyVersion: Number(input.key.version) || 1,
    algorithm,
    canonicalization: 'JCS',
    payloadType: input.payload.payloadType,
    payloadHash: input.payload.payloadHash,
    ...(input.purpose ? { purpose: input.purpose } : {}),
    signedAt: input.signedAt || new Date().toISOString(),
    signer: input.signer,
    keyFingerprint: input.key.fingerprint || fingerprintPublicKey(input.key.public_key_pem),
  };
  const privateKeyPem = openPrivateKey(input.key.encrypted_private_key, input.key.id);
  const signature = signDigest(header.algorithm, privateKeyPem, signingInput(header));
  return { ...header, signature };
}

export interface EnvelopeValidation {
  valid: boolean;
  reason?: string;
}

/** Validate envelope shape before touching key material. */
export function validateEnvelope(raw: unknown): { envelope: SignatureEnvelope } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'envelope must be an object' };
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return { error: 'unsupported envelope version' };
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(value.id)) return { error: 'invalid envelope id' };
  if (typeof value.keyId !== 'string' || !value.keyId) return { error: 'invalid keyId' };
  if (typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value.signature)) return { error: 'invalid signature' };
  if (value.canonicalization !== 'JCS') return { error: 'unsupported canonicalization' };
  if (!SIGNING_ALGORITHMS.includes(value.algorithm as SigningAlgorithm)) return { error: 'unsupported algorithm' };
  if (!['json', 'text', 'base64', 'hash'].includes(String(value.payloadType))) return { error: 'invalid payloadType' };
  try { normalizePayloadHash(value.payloadHash); } catch { return { error: 'invalid payloadHash' }; }
  if (typeof value.signedAt !== 'string' || !Number.isFinite(Date.parse(value.signedAt))) return { error: 'invalid signedAt' };
  if (!value.signer || typeof value.signer !== 'object') return { error: 'invalid signer' };
  if (value.timestamp !== undefined) {
    const timestamp = value.timestamp;
    if (!timestamp || typeof timestamp !== 'object' || Array.isArray(timestamp)) return { error: 'invalid timestamp' };
    const ts = timestamp as Record<string, unknown>;
    if (ts.type !== 'RFC3161') return { error: 'unsupported timestamp type' };
    if (!['none', 'valid', 'invalid', 'failed'].includes(String(ts.status))) return { error: 'invalid timestamp status' };
    if (ts.token !== undefined && typeof ts.token !== 'string') return { error: 'invalid timestamp token' };
    if (ts.genTime !== undefined && (typeof ts.genTime !== 'string' || !Number.isFinite(Date.parse(ts.genTime)))) {
      return { error: 'invalid timestamp genTime' };
    }
  }
  return { envelope: value as unknown as SignatureEnvelope };
}

export function verifyEnvelope(
  envelope: SignatureEnvelope,
  publicKeyPem: string,
  options: { payloadHash?: string } = {},
): EnvelopeValidation {
  if (options.payloadHash) {
    let expected: string;
    try { expected = normalizePayloadHash(options.payloadHash); } catch { return { valid: false, reason: 'invalid_payload_hash' }; }
    if (expected !== envelope.payloadHash) return { valid: false, reason: 'payload_mismatch' };
  }
  const { signature, timestamp: _timestamp, ...header } = envelope;
  const ok = verifyDigest(header.algorithm, publicKeyPem, signingInput(header as SignatureEnvelopeHeader), signature);
  return ok ? { valid: true } : { valid: false, reason: 'signature_invalid' };
}

export function newSignatureId(): string {
  return `sig_${randomUUID()}`;
}
