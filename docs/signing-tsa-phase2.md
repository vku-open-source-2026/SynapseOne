# Digital signatures — Phase 2 production guide (TSA, HSM/KMS, LTV)

<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 VKU.VIC -->

Phase 1 ships the RFC 3161 client, timestamp-aware trust policy and a local
OpenSSL mock TSA for tests. Phase 2 turns that into a production evidence
chain: a licensed timestamp authority, non-exportable keys and long-term
validation. This guide is operational, not legal advice; confirm the final
profile with the TSA provider and legal counsel.

## What Phase 1 already provides

- `POST /v1/signing/sign` optionally requests an RFC 3161 token over the raw
  signature value.
- The token is stored in `envelope.timestamp` and mirrored in
  `signing_signatures.timestamp_status`, `timestamp_gen_time` and
  `timestamp_tsa`.
- Operators can run the whole flow from the CLI: `synapseone signing keys ...`,
  `synapseone signing sign ...`, `synapseone signing verify ...` and
  `synapseone signing signatures ...` (see the [CLI reference](cli.md#synapsetsa--digital-signatures)).
- Verify re-checks the token and applies this policy:
  - active key, no TSA configured → `trusted:true`;
  - active key, valid timestamp → `trusted:true`;
  - active key, token invalid → `trusted:false`;
  - active key, optional TSA outage → signature remains usable but has no
    trusted time (`timestamp.status=failed`);
  - revoked key, valid timestamp before `revoked_at` (5-minute default skew) →
    `trusted:true`;
  - revoked key, timestamp after revocation or no valid token →
    `trusted:false`.
- `SIGNING_TSA_REQUIRED=true` makes a missing/invalid token fail the signing
  request instead of returning an untimestamped envelope.

## Phase 2 architecture

```text
Tier 3/2 artifact
      │
      ▼
Tier-1 IAM signing (JCS + private key in HSM/KMS)
      │  signature
      ▼
RFC 3161 TSA (qualified/provider-controlled clock)
      │  TimeStampToken
      ▼
Envelope + TSA cert chain + revocation evidence
      │
      ▼
WORM / immutable archive (CSV, PDF, JSON evidence)
```

The TSA must be independent of the SynapseOne host. A local clock or the
server's `signedAt` is not a trusted timestamp.

## 1. Choose and contract the TSA

Use a provider authorized for the jurisdiction and document type. In Vietnam,
confirm the provider's qualified e-signature/TSA status and whether the service
is accepted for the intended filings. Providers commonly used for Vietnamese
digital signature services include Viettel, VNPT, MISA and FPT; confirm the
exact RFC 3161 endpoint and certificate chain with the provider.

Ask the provider for:

- RFC 3161 endpoint over HTTPS (not a proprietary JSON timestamp API);
- HTTP method and content types (`application/timestamp-query` /
  `application/timestamp-reply`);
- authentication method (Basic, mTLS, API key header, IP allowlist);
- TSA CA certificate and intermediate chain (PEM);
- whether responses include the TSA signer certificate (`certReq`);
- signature algorithms and policy OIDs;
- timestamp accuracy and clock source;
- SLA, rate limits and retention obligations;
- OCSP/CRL endpoints for the TSA certificate;
- whether a qualified/legally recognized timestamp is issued for the target
  document class.

Do not enable `SIGNING_TSA_REQUIRED=true` until the CA chain and a production
smoke test pass.

## 2. Configure the TSA in SynapseOne

Set these on the IAM service (Compose, Kubernetes secret or systemd env):

```dotenv
SIGNING_TSA_URL=https://tsa.example.vn/tsr
# Prefer a mounted file in production; PEM can also be supplied inline.
SIGNING_TSA_CA_FILE=/run/secrets/tsa-ca.pem
# SIGNING_TSA_CA_PEM=-----BEGIN CERTIFICATE-----...
SIGNING_TSA_USERNAME=
SIGNING_TSA_PASSWORD=
SIGNING_TSA_REQUIRED=false
SIGNING_TSA_TIMEOUT_MS=10000
```

`SIGNING_TSA_ALLOW_HTTP` exists only for local OpenSSL tests and must remain
`false` in production. The IAM image installs the `openssl` CLI used for RFC
3161 parsing and chain verification.

Kubernetes: put the CA PEM in `synapseone-secrets` under
`signing-tsa-ca-pem`, set `SIGNING_TSA_URL` in the IAM deployment, then restart
the pod.

### Smoke test before enabling

Create a disposable key and sign a payload:

```bash
BASE=https://api.synapseone.space
KEY_ID=$(curl -sS -XPOST "$BASE/v1/signing/keys" \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H 'content-type: application/json' \
  -d '{"name":"tsa-smoke","algorithm":"ed25519"}' | jq -r .id)

ENVELOPE=$(curl -sS -XPOST "$BASE/v1/signing/sign" \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H 'content-type: application/json' \
  -d "{\"keyId\":\"$KEY_ID\",\"payload\":{\"smoke\":true},\"purpose\":\"tsa-smoke\"}")

echo "$ENVELOPE" | jq '.timestamp | {status, genTime, tsa, messageImprint, error}'
```

Required result: `status == "valid"`, a sane `genTime`, and no `error`.

Verify it:

```bash
curl -sS -XPOST "$BASE/v1/signing/verify" \
  -H "Authorization: Bearer $ADMIN_JWT" \
  -H 'content-type: application/json' \
  -d "{\"envelope\":$ENVELOPE}" | jq '{valid,trusted,timestampStatus,timestampGenTime,reason}'
```

Then test revocation semantics:

1. Sign envelope E and record `timestamp.genTime`.
2. Revoke the key.
3. Verify E → `trusted:true` (timestamp before revocation).
4. Create a second key, sign, then simulate/record a revocation before its
   `genTime`; verify → `trusted:false`, reason `timestamp_after_revocation`.

Only after both paths pass, set `SIGNING_TSA_REQUIRED=true` and restart IAM.

### Failover behavior

- `REQUIRED=false`: TSA outage leaves an envelope with
  `timestamp.status=failed`; active-key signatures remain usable, revoked-key
  historical trust is not granted. Monitor `timestampStatus=failed`.
- `REQUIRED=true`: signing fails with `503 timestamp_required`. This is the
  correct setting for evidence that must always carry trusted time; pair it
  with a TSA SLA and alerting.
- If the TSA is unreachable during verification, `timestampStatus` becomes
  `invalid`/`failed`; retain the token and retry verification rather than
  deleting evidence.

## 3. Move private keys to HSM/KMS

The local provider seals keys with AES-256-GCM, which protects backups but
leaves decrypted key material in IAM memory during signing. For production
legal signatures, use a non-exportable key:

1. Provision an HSM/KMS key per environment/tenant (or a remote signing
   service from the CA).
2. Add a `SIGNING_PROVIDER=kms` adapter implementing:
   - `generateKey` / `importPublicKey`;
   - `sign(algorithm, keyId, bytes)` returning a signature only;
   - `getPublicKey(keyId)`;
   - key rotation/disable and audit lookup.
3. Keep `publicKeyPem`, `fingerprint`, `keyId` and lifecycle metadata in IAM;
   never store private bytes.
4. Set `SIGNING_KEY_ENCRYPTION_KEY` only for the local/fallback provider; HSM
   deployments do not need it for key material.
5. Record HSM key id and provider in `metadata` so evidence can be traced.
6. Test rotation: old key stays `retired` for verification; new signatures use
   the HSM successor.

Remote signing services (CA-hosted keys) may also provide the timestamp in the
same response; in that case keep the same envelope contract and store the
returned token/cert chain.

## 4. Long-term validation (LTV)

A timestamp token is not enough for a 10–20 year archive. Add:

- **TSA certificate chain** in `timestamp.certChainPem` (already stored when the
  token includes it).
- **OCSP/CRL evidence** for the TSA certificate at `genTime`; store the
  response and validate it before archiving.
- **Re-timestamping** before the TSA certificate or token policy expires
  (archive timestamp), using the same RFC 3161 client.
- **WORM storage** for the envelope, artifact, token, cert chain and
  revocation evidence. SynapseDX already seals DSS CSV/PDF artifacts and keeps
  a hash chain; keep the envelope in the same immutable record.
- **Profile** for PDF/CSV evidence: PAdES/CAdES-style detached signature plus
  document timestamp, or a documented internal profile approved by counsel.
- **Verification recipe** that checks, in order: payload hash, signature,
  timestamp message imprint, TSA signature/chain/EKU, TSA revocation at
  `genTime`, then the key revocation policy.

Recommended archive record:

```json
{
  "artifactId": "...",
  "payloadHash": "sha256:...",
  "envelope": { "...": "..." },
  "timestamp": { "token": "...", "certChainPem": "...", "genTime": "..." },
  "tsaRevocation": { "type": "OCSP", "response": "...", "checkedAt": "..." },
  "archive": { "worm": true, "retainedUntil": "..." }
}
```

## 5. Revocation and incident policy

Define policy before enabling strict mode:

| Event | Key state | Evidence behavior |
| --- | --- | --- |
| Normal rotation | old key `retired` | old envelopes verify; new envelopes use successor |
| Key lost | `revoked`, reason `key_lost` | timestamp before revocation remains trusted; no timestamp → untrusted |
| Key compromised | `revoked`, reason `key_compromise` | consider invalidating all envelopes after the suspected compromise time, not only `revoked_at` |
| TSA compromise | TSA chain untrusted | all timestamps from that TSA untrusted; re-timestamp with a new TSA if policy allows |
| TSA outage | `failed` | active-key signatures usable in optional mode; strict mode fails closed |

Add a `revocationReason` field to `signing_keys` (recommended) and expose it in
the verify response so the UI can explain why a historical signature is
untrusted. Current Phase 1 stores `revoke_reason` but the trust policy uses
only `revoked_at`; extend it for compromise-specific cutoffs.

## 6. Production rollout checklist

- [ ] TSA contract and qualified status confirmed for the document class.
- [ ] TSA endpoint HTTPS, CA chain and auth stored as secrets.
- [ ] Smoke sign/verify returns `timestamp.status=valid`.
- [ ] Revoked-key + valid timestamp → `trusted:true`.
- [ ] Revoked-key + late/missing timestamp → `trusted:false`.
- [ ] `SIGNING_TSA_REQUIRED=true` only after smoke and monitoring.
- [ ] HSM/KMS adapter deployed and key metadata recorded.
- [ ] OCSP/CRL and archive re-timestamp job scheduled.
- [ ] WORM retention and restore test completed.
- [ ] Incident runbook covers TSA outage, key compromise and TSA compromise.
- [ ] Evidence verification script stored with the archive.

## 7. Rollback

- Set `SIGNING_TSA_REQUIRED=false` to stop blocking sign requests during a TSA
  incident.
- Remove `SIGNING_TSA_URL` only if you intentionally accept untimestamped
  envelopes; existing envelopes keep their stored tokens and still verify.
- Do not delete or rewrite envelopes. Revocation and timestamps are evidence;
  append a new record instead.
- Keep the previous IAM image and `SIGNING_KEY_ENCRYPTION_KEY` available until
  all queued evidence is verified.

## 8. Acceptance evidence

Keep these artifacts for audit:

1. TSA contract/qualified-status letter.
2. CA chain fingerprint and TSA certificate subject.
3. One valid envelope with `timestamp.status=valid`.
4. Revocation-before/after test results.
5. OCSP/CRL response and archive retention record.
6. CI run and production smoke logs (no secrets).
