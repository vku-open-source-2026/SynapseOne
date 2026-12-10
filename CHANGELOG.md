# Changelog

[Tiếng Việt](docs/vi/CHANGELOG.md) · English

All notable changes to this project will be documented in this file.
Format based on Keep a Changelog; versioning follows SemVer.

## [Unreleased]

### Added
- **Platform as Code and CLI 0.14.0.** Export versioned Base collection, Queue,
  and Stream topic configuration as JSON. Validate, preview, and apply the
  manifest from the Console or with `synapseone pac` (`iac` alias).
- **RFC 3161 trusted timestamps for signatures.** IAM can request and verify an
  RFC 3161 token over each detached signature, store it in the envelope and
  expose `timestampStatus`. Revoked keys now keep historical trust only when a
  valid token predates `revokedAt`; without one the conservative
  `trusted:false` behavior remains. Local OpenSSL TSA tests cover request,
  verification, tampering and revocation cutoffs; see
  `docs/signing-tsa-phase2.md` for the licensed TSA/HSM/LTV rollout.
- **Tier-1 detached digital signatures.** IAM now owns signing-key lifecycle and
  detached Ed25519/RSA-PSS/ECDSA envelopes over RFC 8785 canonical JSON or a
  SHA-256 file digest. Private keys are AES-256-GCM sealed before persistence;
  rotation preserves historical verification, revocation makes envelopes
  untrusted, and every signature is tenant-scoped and audited. Gateway routes
  `/v1/signing/*`, JS SDK exposes `client.signing`, and the compose E2E suite
  covers sign/verify/tamper/revoke.
- **Authentik sign-in and registration:** Console labels the configured OIDC
  provider (Authentik or Keycloak) on both login and registration, and `/register`
  can start an OIDC sign-up for a new organization. The first OIDC identity that
  creates an organization is now its organization administrator; joining an
  existing organization requires an invitation from an administrator.
- **Data-service organization quotas:** SynapseBase, SynapseOCS/storage and
  SynapseFaststore now use the central minute/5-hour/day request quota control
  plane. OCS enforces IAM/Valkey-backed per-org `storageQuotaBytes` and
  `unlimited` overrides with atomic byte reservations across org/account
  namespaces. Console quota pages show current usage and percentage progress.
- **Mandatory first-login password rotation:** invited and SCIM-provisioned users
  receive a restricted session until they replace the initial password. IAM and the
  gateway enforce `403 password_change_required`; Console redirects to a dedicated
  change-password page. OIDC and machine credentials remain exempt.
- **Console theme synchronization:** light mode is now the default. Theme choice is
  persisted in localStorage and bridged across same-origin tabs and the
  `synapseone.space` / `cloud.synapseone.space` production origins.
- **Inference quota controls:** global inference defaults are now 10 requests/minute,
  100 requests/5 hours and 200 requests/day. Platform admins can explicitly mark an
  organization/service override as unlimited; the gateway and workflow MCP bypass request, token and
  execution quotas for that service while other organizations keep the defaults. The
  seeded `acme` organization starts with unlimited inference.
- **CLI 0.12.0 release channel:** `cli-v<version>` tags test and publish the
  single-install CLI independently of the full platform image release. Added
  ngrok-style `synapseone tunnel http <port|url> [--subdomain S] [-d]`,
  background daemon management (`start`, `stop`, `restart`, `status`, `logs`),
  `quota`, `list`, `create`, `delete`, and `rotate-token`.
- **CLI 0.13.0 full-service coverage:** added first-class
  `synapseone dns zones|records ...` for SynapseDNS and
  `synapseone signing keys|sign|verify|signatures ...` for SynapseTSA. Extended
  `synapseone base` with collection update/stats, document update/replace,
  atomic increment, batch writes, the change feed, property graph and
  GeoJSON/PostGIS commands. Added organization quotas, account
  retire/reactivate and user-role lookups. `docs/cli.md` and the package README
  now map every deployed service to its CLI command group. Published as
  `cli-v0.13.0`.
- **Synapse Tunnel managed subdomains & org quotas:** `POST /v1/quick`,
  `GET /v1/quota`, and `POST /v1/connectors/:id/rotate-token` support
  `*.synapsetunnel.site` subdomain provisioning with Cloudflare HTTPS/WSS
  termination, a 5-domain limit per standard organization, and unlimited domains
  for Tier 2/3 and platform organizations.
- **SynapseDNS and Synapse Tunnel:** standalone Tier-1 edge services with
  authoritative UDP/TCP DNS, zone/record management, an outbound-only HTTP
  tunnel connector, host/path ingress routing, atomic JSON persistence,
  Docker/Compose deployment, bilingual operations docs and four-language service
  guides. Management is now available through Platform Admin Console pages and
  narrow gateway proxy routes; MFA is optional and disabled in the current
  deployment. Tier-2/3 integration remains intentionally pending.
- **Console service naming:** Gateway & Ops is hidden from the service tray but
  remains in Docs, and the tenant search service is branded **SynapseSearch**.
- **Organization-owned edge management:** SynapseDNS zones and Synapse Tunnel
  connectors now carry organization ownership. Tenant Console routes `/dns` and
  `/tunnel` use scoped gateway APIs, cross-org access returns 404, and version-1
  records migrate as platform-owned. Platform Admin keeps separate global
  operator routes rather than owning every organization's tunnels.
- **Cloudflare-style Tunnel workflow:** Console creates a connector, hostname
  route and optional SynapseDNS record in one guided flow, shows the connector
  token once and renders a secure `synapseone tunnel run` command. The CLI runs
  the outbound-only HTTP/SSE connector locally with reconnect and streaming
  support; live connector status refreshes in Console.
- **VIC Hackathon #1:** public Vietnamese `/hackathon` page with animation,
  countdown, timeline, rules, prizes, jury and anonymous solo/individual or
  2–3 member team registration with per-member year and advanced skills; superadmin
  review dashboard with team-matching suggestions, step-up/audit and manual API-key
  delivery tracking. Operators/owners can now correct registration type, team,
  captain contact, member/year/skill and product-idea details through an audited
  editor with `hackathon:update` step-up; review and delivery state is preserved.
  Includes bilingual operator documentation.
- **Organization quotas and API-key control plane.** Platform admins can inspect
  tenant API-key metadata, create/rotate keys with one-time secrets, and manage
  nullable per-org `ai`/`inference`/`workflow` overrides. Tenants can read their
  own organization and effective quotas. Request admission now uses atomic IAM
  Valkey checks across fixed epoch-minute, epoch-five-hour and UTC-day windows;
  429s identify the binding window and `Retry-After`. Central authorization runs
  before shared quota, and normal workflow routes plus MCP tool calls share one
  atomic IAM execution-hour/concurrency budget, including JSON-RPC batches.
  IAM/Valkey request-admission outages fall back to the gateway's local minute
  limiter; execution-admission outages fail closed. Includes migrations
  0018/0019/0020, Console `/admin/quotas`, organization API Keys/Quotas tabs and
  tenant `/quotas`. API-key rotation is atomic, caps old-key grace at the
  original expiry and preserves that expiry on the successor. Existing
  token-usage propagation remains best-effort.
- **IAM audit read replica:** optional `DATABASE_READ_URL` routes only
  tenant/platform audit list and count SELECTs to a read-only PostgreSQL hot
  standby after primary-side authorization. Reads use short timeouts and
  automatically fall back to primary; auth, quotas, writes, exports and
  mutations remain primary-only.
- **SDK 0.10.2 release channel:** all four SDKs share one version gate; the Go
  SDK publishes through the real public monorepo module path and a
  `sdks/sdk-go/v*` proxy/release workflow. Service documentation now includes
  separate JavaScript/TypeScript, Python, Go and Rust examples.
- **SDK 0.10.1 release channel:** `sdk-v*` tags publish the JavaScript and Python
  SDK release assets/packages without building platform container images;
  `sdk-rust-v*` continues to publish the Rust crate.

### Security
- **Password/SSO-only mode:** `SYNAPSEONE_MFA_ENABLED=false` is now the
  Compose/K8s default. It skips TOTP login challenges, platform MFA exchange and
  step-up proofs while retaining password lockout, session revocation and audit.
  Set it to `true` to restore MFA without code changes.
- **Workflow approval checkpoints:** a paused execution now stores the exact
  engine-created `pause_task_id`/`pause_node`; API-created or legacy tasks can no
  longer resume it (`not_pause_checkpoint`). Inline webhook/cron/test runs now
  create the same durable task as queue runs.
- **Runner audience:** tenant runners default to `account`; organization-wide
  runners require an explicit admin grant. Claims and inference jobs are checked
  against the execution/job account or org.
- **Warehouse SQL sandbox:** tenant DuckDB connections disable external file
  access and lock configuration; quoted path replacement scans and
  `main._*`/schema-qualified internal tables are rejected.
- **IAM policy conditions** fail closed and are validated at write time; a
  consumed refresh token replayed after rotation revokes the whole token family,
  while a token revoked by logout or an admin session revoke returns `401`
  without killing the user's other sessions; break-glass `reset-mfa` also
  revokes sessions.
- **Platform last-owner guard:** grant/demotion/revocation now run the owner
  count and mutation under one advisory lock (or memory mutex), so concurrent
  requests cannot remove every active platform owner. Nested transactions join
  the ambient transaction so the change and its audit row stay atomic.
- **MFA key migration:** enabling `IAM_MFA_ENCRYPTION_KEY` remains compatible
  with secrets sealed under the legacy JWT-derived key.

### Fixed

- **Tenant edge Console flow:** preserve the service `/v1` prefix in DNS/Tunnel
  gateway paths, ignore stale zone deep links outside the current org, and add a
  guided 60-second connector test with live success/timeout/error feedback.
- **SDK 0.10.2 release defects:** restored the missing JavaScript
  `ocs/search/warehouse/lakehouse` package exports, aligned legacy flat types
  with runtime wrappers, made Python Search callable, documented workflow
  credentials as non-expiring instead of forwarding an unsupported expiry,
  added the complete Go Lakehouse lifecycle wrappers and corrected Rust MFA
  recovery-code requests.
- **SynapseCity client identity at the shared edge.** SynapseCity proxy locations
  now overwrite `X-Forwarded-For` with `$remote_addr` instead of appending the
  nginx peer, preserving independent per-client rate-limit buckets.
- **Quota re-review blockers:** normal workflow execution and MCP calls now share
  IAM's atomic hourly counter and concurrency leases; PostgreSQL grace rotation
  preserves the successor's original expiry; quota snapshots rebase onto the
  merged hackathon 0017 snapshot and retain `hackathon_registrations` through 0020.
- **Login after revocation.** `upsertUser` now projects `auth_version`, so
  dev/OIDC/register sessions mint tokens with the current version. Previously a
  `logout-all`, refresh-token reuse revoke or admin session revoke left every
  subsequent login immediately rejected as `token_revoked`.
- **Lakehouse writer lease.** The advisory-lock session now runs in autocommit,
  disables Postgres idle timeouts for itself, and a heartbeat re-acquires the
  lease after a database restart. Production Postgres' `idle_session_timeout`
  previously killed the idle lock connection and left `/ready` degraded until a
  manual restart. The Iceberg catalog engine also enables `pool_pre_ping`, so a
  pooled catalog connection killed by the same timeout is replaced instead of
  returning a transient 503.
- Stream consumer groups now reclaim unacknowledged entries after
  `claimIdleMs` (default 30s) before delivering new entries, so a crash between
  read and ack is re-delivered instead of silently losing the batch.
- IAM machine credentials (API keys/service-account tokens) no longer inherit
  the human same-org fallback for account-scoped reads. An account key can read
  its own account, but a sibling account's keys/roles/policies now return `403`;
  org administrators can still inspect a retired account's detail before
  reactivation.
- Stream reads now fail with `410 retention_gap` when a pending entry was
  trimmed by `maxLen`/`minId`/`retention` instead of silently skipping it; the
  error lists the missing ids so operators can rebuild/reset the group. The
  Redis path checks `XAUTOCLAIM` deleted ids and walks its cursor instead of
  rescanning from `0-0`; the in-memory engine drops the unrecoverable ids after
  reporting them once so the group can continue.
- Warehouse snapshot ETL stages the source before replacing a dataset, so a
  failed Base/Lakehouse read preserves the previous rows instead of leaving an
  empty or half-written dataset.
- Warehouse current-state ETL keeps a per-dataset document high-water mark:
  older updates cannot overwrite newer rows, and a delayed create cannot
  resurrect a deleted document. Re-created documents are distinguished by
  collection id + creation timestamp.
- Base→Lakehouse backfill pages through every cursor (`hasMore`/`nextAfter`)
  instead of silently stopping at 1000 documents; the change-log key includes
  the collection id and document creation timestamp.
- Deleting a Base collection now emits a delete tombstone for every document
  before removing data/search entries.
- Workflow inline resume records and enforces the executable graph revision;
  a late approval expires the paused execution; deleting a workflow with
  queued/running/paused executions is refused; webhook idempotency receipts are
  released when dispatch fails; suspended organizations cannot start new
  webhook/cron/queued work.
- IAM production boot requires `IAM_SENSITIVE_MUTATION_MODE=enforce`; refresh
  rotation validates active user/org before persisting a replacement; a wrong
  password no longer reveals organization suspension; platform sessions check
  `auth_version`; authorized admin routes return one-time activation codes so
  onboarding works without a mailer.
- Console adds cancel for queued/paused executions, pending human-task
  approve/reject, org-admin grant/revoke, MFA-reset confirmation, safe
  Faststore TTL/lock handling, and stale-response guards for Base/Lakehouse.
- Compose now actually passes documented IAM MFA/lockout/retention/registration
  controls, gateway inference quota, workflow runner/queue controls, and
  notification retry settings; production overlay pins warehouse to
  gateway-only and requires CORS/internal secret.
- `pg-backup` and `s3-backup` retry failed runs with bounded backoff instead of
  waiting a full day; both write `.last-status.json` for monitoring.
- LDS applies the Drizzle migration through the shared journal and its image now
  ships the migration SQL; OCS multipart completion validates the initiation key
  and the Docker build contexts exclude Rust `target/`.
- SDK packages include `LICENSE`/`NOTICE`; inference reports the platform
  version instead of the stale `0.7.0`.
- Gateway credential-scope matching is case-insensitive, so legacy
  `base:Read`-style scopes authorize reads while still refusing writes.

### Changed

- **Rust Warehouse SDK cleanup:** removed speculative
  `reports`/`dashboards`/`use_cases`/`workflow_templates` methods and the
  nonexistent `/v1/warehouse/status` call. The client now matches the shipped
  service (pipeline status, dataset/job CRUD, Path A/B/C ETL) and a wiremock
  contract test pins every Warehouse path.
- Notifications documentation now states the real rendering contract (inline
  `{{var}}` variables; no stored template resource) and removes the stale
  “templates” claim.
- Regenerated the Rust AI-service `catalog.json` from the TypeScript catalog
  source: it was missing 50 endpoints (account lifecycle, ETL/OCS, Lakehouse,
  search, notifications, metadata updates), so the guidance assistant saw a
  smaller API surface than the Console try-it catalog.

### Added

- **Account retirement.** Organization admins can retire one account with
  `POST /v1/accounts/:accountId/retire` without affecting sibling accounts.
  Retirement revokes account API keys and service accounts, blocks account-bound
  credentials/contexts, preserves resources and audits the action; reactivation
  never restores revoked credentials.
- **Structured OCS ingestion.** Warehouse can preview and import CSV, JSONL and
  Parquet objects through the authorized OCS API into a tenant dataset
  (`POST /v1/warehouse/etl/ocs/preview`, `POST /v1/warehouse/etl/ocs`). Replace
  is transactional; append is at-least-once; file size, row count and schema are
  bounded.
- **Resume reconciliation.** The workflow reclaimer resolves decisions stuck in
  `resuming` after a crash: paused runs get the task back, accepted/terminal
  runs complete it. Runner deletion is refused while targeted/queued work would
  be stranded.
- **Mutable display metadata.** `PATCH /v1/orgs/:orgId`, `/v1/accounts/:accountId`
  and `/v1/users/:userId` update display names only (self or org admin), with
  audit rows; identity, slug and lifecycle fields stay immutable. Roles and
  policies gained audited description/document updates. `GET /v1/keys/:id` and
  `GET /v1/service-accounts/:id` return metadata without secrets.
- **Notification retry.** `POST /v1/notifications/:id/retry` re-queues a
  `failed`/`dead` notification with a fresh attempt budget and clears the
  publish marker; the Console exposes Retry and recipient preferences.
- **Warehouse dataset/job management.** `PATCH /v1/warehouse/datasets/:id`
  updates name/description and `PATCH /v1/warehouse/jobs/:id` renames a
  non-stream job or a paused stream job (`409 job_running` while a stream worker
  is active). Dataset and job lists accept
  bounded `limit`/`offset` plus name/mode/status/target filters; the Console,
  SDKs and CLI expose both operations and the new Path A/Path C ETL modes.
- **Console Notifications and account lifecycle controls.** Tenant admins can
  retire/reactivate accounts and operators can queue, inspect and cancel
  notifications; the Warehouse ETL dialog supports OCS preview/import.
- **Base outbox reliability.** Failed change events now retry with exponential
  backoff and deterministic jitter, permanent payload errors are quarantined,
  attempts are capped, and quarantined events are visible at
  `GET /v1/base/outbox` / `GET /internal/base/outbox` and can be replayed
  without changing their event id. Metrics and alerts cover pending age and
  dead letters.
- **Synapse Lakehouse (Apache Iceberg).** A tenant-scoped Iceberg v2 catalog
  backed by Postgres metadata and real Parquet data files in the shared
  S3-compatible store, implemented with PyIceberg. Namespaces, snapshots and
  time travel, additive schema evolution, idempotent appends, bounded scans,
  namespace/table/row quotas, and safe catalog drops that retain data files.
  Warehouse materializes authorized tables through a trusted internal connector
  (`POST /v1/warehouse/etl/lakehouse`); tenant SQL never receives filesystem
  access. Console/SDK/CLI surfaces were added. Tenant byte quotas are enforced
  from the current snapshot plus a conservative incoming-payload estimate, a
  PostgreSQL advisory lock enforces one active writer, and the maintenance
  endpoint reports lifecycle candidates without deleting data.
- **Base → Lakehouse change log (Path B).**
  `POST /v1/warehouse/etl/base-lakehouse` backfills a Base collection and then
  streams outbox changes into an append-only Iceberg table
  (`event_id, collection, document_id, operation, version, occurred_at, data,
  deleted`). The Warehouse worker appends idempotently
  (`base:<collection_id>:<document_id>:<created_at>:<version>:<upsert|delete>`) and only ACKs
  the Stream message after the Lakehouse commit, so restart/replay is safe.
  Console, JS/Python/Go/Rust SDKs and the CLI expose the job.
- **Base snapshot ETL and current-state stream materialization.**
  `POST /v1/warehouse/etl/base` copies a Base collection into a DuckDB dataset
  (replace/append); Base document-change events now replace or delete the
  current Warehouse row instead of appending duplicates, with `_ingest_events`
  idempotency.
- **Execution cancellation:** `POST /v1/executions/:id/cancel` cancels a
  `queued` or human-`paused` execution, closes its checkpoint task, and refuses
  to steal a running runner's lease. The JS, Python and Go SDKs expose
  `cancelExecution` / `cancel_execution` / `CancelExecution`.
- **Console Search:** tenant-scoped full-text, semantic and hybrid search over
  SynapseBase documents, with collection/limit filters, facets, index status and
  reindex.
- **Owner-scoped platform runners.** Platform owners can manage shared system
  compute connectors from `/admin/runners` (`/v1/platform/runners`). Platform
  runners authenticate with a dedicated IAM `platform_runner_keys` credential
  (no user/account binding, `scope=platform`, `mode=system`) instead of a user
  token, consume the shared `synapseone-wf-system` queue, and claim workflows
  that opt into `settings.execution.mode: "system"` across every tenant. Each
  claimed execution receives a short-lived delegated token for the original
  user/tenant (`act=platform-runner:<id>`), so data-plane nodes stay
  tenant-correct and auditable. The gateway refuses system keys on tenant APIs;
  deleting a runner or rotating its key revokes the old credential.
- SynapseBase now has a tenant → database → collection → document namespace.
  Existing collections migrate to a per-scope `default` database, legacy flat
  routes keep working, and databases support CRUD, stats and cascade delete.
  The console adds database selection plus create/rename/delete actions.

### Fixed
- Warehouse dataset deletion now stops every associated stream worker before
  dropping the dataset table, ingest markers and jobs.

### Changed
- Faststore, Queue, OCS, Warehouse, Base and the Tier-1 gateway now ship as
  Rust/Axum services. They keep the existing HTTP contracts, tenant/auth/audit
  semantics, Redis key namespaces and Lua scripts, Drizzle-compatible schema
  bootstrap and use `--healthcheck` instead of Node.js.

### Added
- **SynapseBase database namespaces**: `synapseone_base_databases` adds a
  tenant-scoped `database → collection → documents` hierarchy. Collection
  names are unique per database (`(database_id, name)`), so independent apps can
  reuse names such as `users` without collisions. New
  `/v1/base/databases[/:database[/collections/...]]` routes; the legacy flat
  `/v1/base/collections/...` routes keep working against a per-tenant `default`
  database (or `?database=<name>`). `DELETE` refuses non-empty databases unless
  `?cascade=true`. SDKs expose database-scoped handles (`base.database(name)`,
  `WithBaseDatabase`, `BaseService::database`). Migration
  `0008_base_databases` is replay-safe and attaches all existing collections to
  `default` without rewriting documents. See `docs/synapsebase.md`.
- **Platform Super Admin** (`/admin`, `/v1/platform/*`): dedicated cross-tenant
  control plane with Overview, Organizations, Users & Access, Service Health,
  Usage and Audit & Security. Platform administrators are stored separately from
  tenant `is_org_admin`, exchange a normal user JWT plus a fresh TOTP code for a
  short-lived `kind=platform-admin` token, and require step-up for destructive
  actions. Owner/operator/auditor roles are enforced server-side.
- IAM migration `0007_fluffy_scarecrow.sql`: `platform_admins`,
  `organizations.kind`, `audit_log.org_id` + index, and platform list indexes.
- `tools/backfill-audit-org.mjs` for the legacy audit context backfill.
- Docs: `docs/platform-superadmin.md` (bootstrap, MFA, recovery, rollback).
- Real Platform Owner account provisioned and verified on an isolated local
  stack: password login, email verification, TOTP MFA, platform session,
  cross-tenant reads, tenant isolation, step-up and audit. See
  `docs/platform-superadmin-login.md` (no secrets).
- Console login now supports first-party email + password (previously dev-only
  email login); MFA challenge and recovery-code paths are unchanged.
- Admin console: secure invite/registration flow, organization account creation,
  role-aware actions, audit pagination/resource filters, usage pagination and
  model-token table, step-up dialog fixes, mobile/dark-mode fixes and an admin
  404 route.
- IAM migration `0008_shocking_grandmaster.sql`: `platform_step_ups`.
- `@synapseone/cli` 0.10.0: first-class commands for Faststore, Queue,
  Stream, OCS, Notifications, Search, Secrets, Inference/AI, Warehouse,
  Human tasks, Usage and SCIM. `synapseone call` remains only as an escape
  hatch for endpoints without a dedicated command.

### Changed
- Database performance: transaction-mode PgBouncer for IAM, workflow and
  SynapseBase; tuned Postgres settings for the production host; and a
  fail-open SynapseBase document read cache backed by Synapse Faststore.
  See `docs/database-performance.md`.

### Fixed
- `/v1/platform/session` reaches IAM for a normal user JWT instead of being
  pre-empted by tenant policy enforcement; denied exchanges are audited as
  `platform:session:exchange` with `decision=false`.
- Platform step-up proofs are now single-use (`jti`), bound to the issuing
  platform session and one action; replay and cross-action reuse are rejected.
- The only platform owner can no longer be demoted through
  `POST /v1/platform/admins`; owner counts exclude inactive user rows.
- The reserved platform slug is protected from registration/OIDC/direct org
  creation, and bootstrap refuses a tenant organization with that slug.
- Platform administrators must belong to a `kind=platform` organization.
- Invited accounts use one-time activation codes (`/v1/auth/invite/accept`,
  Console `/register`); email+org alone can no longer claim an existing
  membership. Bootstrap/org creation/platform grants return `inviteToken` once.
- Revoking MFA/sessions/disabling an account now also revokes API keys; platform
  admin revocation clears sessions and keys.
- Step-up JWTs are rejected as tenant access tokens by the gateway.

### Security
- Gateway scope enforcement now derives the required service from the matched
  route (including action overrides), closing write bypasses on OCS,
  notifications, warehouse, search, secrets, human tasks and SCIM for narrow
  API keys.
- API keys can only be bound to their owner unless the caller is an org admin;
  ordinary members can no longer mint a key that inherits an administrator's
  policies.
- SCIM provisioning token creation/revocation follows the sensitive-mutation
  policy; `IAM_SENSITIVE_MUTATION_MODE=enforce` requires an org admin for
  privileged account/user/role/policy/key/service-account mutations.
- Organization administrator grant/revoke now writes a full audit record
  (actor, target, old/new value, reason).
- Audit reads are org-admin only. Direct `POST /v1/orgs` can be disabled with
  `IAM_ALLOW_DIRECT_ORG_CREATE=false`; the platform API creates orgs with a
  first admin transactionally.
- `AUTHZ_MODE_REQUIRED=true` makes the gateway fail boot when central
  authorization is `off`.

### Added
- **Synapse Warehouse** (`apps/warehouse-service`, `/v1/warehouse`): tenant-scoped
  DuckDB OLAP datasets, read-only SQL with file/DDL blocking, batch SQL
  transforms, SynapseStream-driven stream ETL jobs, ETL templates and a
  TypeScript SDK namespace (`client.warehouse`).
- SynapseFlow ETL templates: `etl-batch-warehouse`,
  `etl-stream-warehouse` and `etl-stream-microbatch` (consume -> ingest -> ack
  with at-least-once semantics).

### Changed
- Inference service now runs embeddings on ONNX Runtime int8 by default
  (AVX-512 VNNI / AVX2 / ARM64 graphs), with PyTorch and deterministic mock
  fallbacks. CPU PyTorch is installed by default for the 0.8B Decision-2.0
  model (`INSTALL_TORCH=0` drops it); added CPU thread pinning, model-load
  backoff, build-time graph prefetch, and a real OpenRouter fallback model.
- Enabled the real Decision-2.0 model end to end: fixed the loader (the bundled
  runtime rejects `torch_dtype`), pass `device`/`threads`, unwrap
  `system_one`'s `{"answers": ...}`, and normalise native `choice`/`noul`/`score`
  fields to the existing `best_choice`/`answer` API contract. The 0.8B model is
  FP32 on CPU (~3.6 GB RSS); use `DECISION_ENABLED=false` on small nodes.

## [0.9.0] - 2026-11-10

### Added
- Public GHCR images for every first-party service
  (`ghcr.io/vku-open-source-2026/synapseone-*`) plus a self-host guide for both
  `docker compose pull` and building from source. Release tags publish
  `vX.Y.Z`, `latest` and `sha-<commit>` image tags.
- Docs now cover every platform service (IAM, Workflow, AI/Inference, LDS,
  Base, Faststore, Queue, Stream, OCS and Notifications) with quick starts,
  endpoint tables and the complete overview service map.

### Security
- IAM no longer returns `password_hash` (or any `scrypt$…` material) on
  `/v1/auth/login`, `/v1/auth/refresh`, `/v1/auth/me`, `/v1/orgs/:id/users`
  and the OIDC callback. User rows are stripped through `publicUser()` before
  serialization, and the in-memory `listUsers` path is covered too.
- Password-reset/verification tokens are now **opt-in**
  (`IAM_EXPOSE_LIFECYCLE_TOKENS=true`); they were previously on by default in
  any non-production process. The prod compose overlay pins the flag to `false`
  and `IS_PROD` also honours `SYNAPSEONE_ENV`/`SYNAPSEDX_ENV`/`APP_ENV`/
  `ENVIRONMENT`, so a deployment that forgets `NODE_ENV=production` still fails
  closed instead of echoing reset tokens to unauthenticated callers.

### Changed: Console public pages and shell
- Vietnamese/English switch and light/dark/system theme on the public pages, sign-in
  and the console top bar. The choice is saved per browser and applied before first
  paint. Vietnamese is the default.
- Dark theme for the whole Console through shared colour tokens in `index.css`.
- Home and About use a quieter layout: left-aligned headings, terminal panels for the
  CLI and self-host commands, and a drawn tier stack instead of ASCII art. Platform
  features on Home and About share one set of numbered cards with blue icon tiles
  (lucide icons). About lists the team and partner organisations, and every public
  page has a full footer (product, project, support and licence links).
- Home explains the product in three new sections: where a request goes (client,
  gateway, services, storage), one task in five clients (JavaScript, Python, Go, CLI
  and cURL tabs) and the products running on SynapseOne as a tier stack (SynapseCity
  and SynapseCitySOS on SynapseDX), with room for more Tier-3 apps.
- About focuses on the project instead of repeating Home: why SynapseOne exists
  (problem and answer), four principles with where each shows up in the repo, a
  release timeline from this CHANGELOG with in-progress and roadmap items, larger
  team cards and the partner list. The feature grid and tier stack moved to Home.
- Accessibility: console pages have a real h1, icon-only buttons (code copy, request
  pager) have labels, and footer links have a larger tap area on phones.
- Docs and API Docs use one docs layout: section navigation on the left, an
  "On this page" list, dark code panels with a copy button, method labels and
  translated page chrome. API Docs gains a filter, highlighted path parameters and a
  cleaner try-it panel; public docs pages have the full footer.
- Dashboard request timeline: bars fit the card without a scrollbar, the time axis
  sits on its own row and the tooltip is no longer clipped.
- Console top bar is a solid band, so page content no longer shows between the
  controls while scrolling. Console pages end with a footer (licence, docs, GitHub,
  issues) that stays at the bottom of short pages.
- Console polish: stat cards keep a minimum width (no wrapped labels on wide
  screens), thin scrollbars, readable dark colours for translucent rows and grey
  text, icon spacing in buttons, aligned inline forms (Users, Roles), the sidebar
  title on one line at 1024px and no long dashes in console text.
- Font changed to Be Vietnam Pro (JetBrains Mono for code), which renders stacked
  Vietnamese diacritics correctly.
- Navigation labels keep the width of their longest translation, so switching the
  language no longer moves the header buttons.

### Added — MFA, sign-in lockout, production object storage and backups
- **TOTP multi-factor authentication** (RFC 6238, no new dependencies): enrol with
  `POST /v1/auth/mfa/totp/setup` + `/enable` (10 single-use recovery codes),
  `GET /v1/auth/mfa`, `/recovery-codes`, `/disable`. Password and dev logins of an
  enrolled user return `401 mfa_required` with a 5-minute `mfaToken` and finish at
  `POST /v1/auth/mfa/verify`. Secrets are sealed with AES-256-GCM
  (`IAM_MFA_ENCRYPTION_KEY`), each TOTP step is accepted once, and the challenge
  token can never be used as an access token. IAM migration `0006_mfa_lockout`.
- **Sign-in lockout**: `IAM_LOGIN_MAX_FAILURES` (5) wrong passwords or MFA codes lock
  the user for `IAM_LOGIN_LOCKOUT_SECONDS` (900) → `429 account_locked` + `Retry-After`.
  Org admins: `DELETE /v1/users/:id/mfa` (lost device) and `POST /v1/users/:id/unlock`.
- Clients: JS/Python/Go SDK MFA methods, CLI `login --password/--code/--recovery-code`
  and `mfa …`, Console *Security* page, MFA step on sign-in and admin actions on *Users*.
- **Object storage**: Compose runs SeaweedFS 4.48 (Apache-2.0) instead of S3Mock on
  the same `s3:9090` endpoint, in dev and production (S3Mock deleted its files on
  every container stop). Data lives in the `seaweeddata` volume.
- **Backups** (docker-compose.yml): `pg-backup` (daily pg_dump of the platform and
  Authentik databases, checksums, retention, `tools/backup/pg-restore.sh`) and
  `s3-backup` (daily incremental object-store snapshots deduplicated by SHA-256, with
  Content-Type, retention and `restore`).

### Fixed
- OCS S3 client decodes XML character references in listed keys, ETags,
  continuation tokens and multipart upload IDs. On SeaweedFS, keys containing `&`
  were listed as `&amp;` and ETags as `&#34;…&#34;`.

### Added
- **SynapseBase Graph**: tenant-scoped property graph
  (`synapseone_base_graph_nodes`/`_edges`) with node/edge upsert, bounded
  recursive-CTE traversal (depth <= 5) and graph stats.
- **SynapseBase GIS**: PostGIS `geometry(Geometry,4326)` features with a GiST
  index plus bbox, radius-metres, polygon and extent queries.
- **Real vector search**: the search index stores 384-d inference embeddings in
  `embedding_vec vector(384)` with an HNSW cosine index; hashed 64-d vectors
  remain the offline fallback.
- JS and Python SDK graph/GIS methods, released as `@synapseone/sdk@0.9.0`,
  `@synapseone/cli@0.9.0` and `synapseone-sdk==0.9.0` on npm/PyPI.

### Changed
- The platform Postgres image is now
  `synapseone/postgres:16-pgvector-postgis` (pgvector + PostGIS 3) and the
  initialisation SQL enables both extensions.
- TLS edge now serves `contribution.synapsecity.sbs` (OpenInfra GISTool data
  contribution portal): HTTPS server block, `/api/` proxy to the backend,
  ACME/HTTP redirect, and the host added to the Let's Encrypt certificate.

### Changed
- The bundled object store is now **SeaweedFS** (real S3 semantics, persistent
  `seaweeddata` volume, loopback-only host port) instead of the `adobe/s3mock`
  test double. SynapseOCS, the backup sidecar and the `s3-init` bucket probe
  keep the same `http://s3:9090` endpoint and `STORAGE_S3_*` credentials, so an
  external MinIO/AWS S3/R2 backend remains a pure env swap.

### Security
- Tenant webhooks are SSRF-guarded: notification `webhook` deliveries resolve
  DNS, reject private/loopback/link-local/CGNAT/metadata targets and refuse
  redirects, so a tenant cannot make Tier-1 call internal services
  (`notifications-service/src/ssrf.ts`).
- Internal-only ingest endpoints (`/v1/audit/ingest`, `/v1/usage/ingest`) and
  `/v1/keys/verify` are no longer reachable through the public gateway; IAM
  additionally rejects them when an end-user credential or principal header is
  present, closing audit/usage forgery and key-probing with a tenant token.
- Dependency security updates: body-parser 1.20.9, follow-redirects 1.16.2,
  qs 6.16.2, zod 4.6.7 (with the Zod v4 `z.record` migration) and
  react-router-dom 7.18.5. Production `npm audit` is clean.
- Notification queue consumer fix: SynapseQueue returns message fields at the
  top level, so the previous `item.message.payload` read silently acked and
  dropped every queued notification. Delivery now accepts both shapes.


### Security
- SynapseOCS fails closed when `STORAGE_S3_ENDPOINT` is unset and logs a loud
  production warning when the configured endpoint is a private/`http://` test
  mock (`adobe/s3mock`). Production must point at a real S3-compatible backend
  (MinIO/AWS S3/Cloudflare R2); the bundled mock is documented as dev-only.
- Compose no longer hardcodes the mock URL as the OCS storage default: the
  service inherits `S3_ENDPOINT`/`STORAGE_S3_ENDPOINT` and runs with
  `NODE_ENV=production`, so the boot guard is effective.

### Added
- Durable human tasks / wait-for-signal (`/v1/human-tasks`, `humanTask` node)
  with claim, complete/reject/expire, SLA deadlines and exactly-once resume.
- Tenant-scoped full-text, semantic and hybrid search over Base documents
  (`/v1/search`) with ACL filtering, highlights, facets, cursor pagination and
  idempotent reindex.
- Tenant secret vault (`/v1/secrets`) with AES-256-GCM encryption, versioned
  rotation with grace, revocation, rotation webhook and metadata-only lists.
- SCIM 2.0 Users/Groups provisioning (`/scim/v2`) with scoped SCIM tokens,
  filters, deprovisioning (session/API-key revocation) and audited group-role
  mapping.
- JS/Python/Go SDK helpers for human tasks, search, secrets and SCIM tokens.

### Added
- SynapseDX management console is served at the public root `https://synapsedx.sbs/`
  while `/v1/*` and `/health` stay on the Tier-2 gateway; the legacy
  `cloud.synapsedx.sbs` host redirects to the root.
- Release images now use Buildx provenance/SBOM attestations and keyless
  cosign signing (#49).
- Security/quality workflows with CodeQL (TypeScript + Python), dependency
  review, actionlint, Dependabot and PR template.
- Tier-1 roadmap issues for durable human tasks, SCIM, search, secrets, audit
  export and release signing (#44–#49).

### Added — AWS-style token management & central authorization
- **Central policy enforcement at the gateway** (`AUTHZ_MODE=off|audit|enforce`,
  `AUTHZ_CACHE_TTL_MS`): every authenticated request on a route with a `service:` in
  `routes.yaml` is mapped to `<service>:<Verb>` (GET/HEAD=Read, DELETE=Delete, else
  Write; RPC overrides such as `POST …/query` → `base:Read`) on
  `arn:synapseone:<org>:<account>:<service>:<path>` and decided by IAM
  (`POST /internal/authorize`, gateway-only). `enforce` → `403 access_denied`
  (fail-closed `503` when IAM is down); `audit` → `x-synapseone-authz: would-deny`
  header. Denials are audited. Default is `off`.
- **IAM**: organization administrators (first user of an org; migration `0005`
  backfills existing users), `PUT /v1/users/:id/org-admin`; AWS-style managed policies
  (`GET /v1/managed-policies`, `POST …/policies {managed}`); service-account roles
  (`GET/POST/DELETE /v1/service-accounts/:id/roles`); API keys: scopes enforced,
  owner-bound keys inherit their user's policies, `last_used_at`, rotation with grace
  period (`POST /v1/keys/:id/rotate`).
- **Clients**: token-management methods in the JS/Python/Go SDKs (`RotateAPIKey`, …);
  CLI `org-admin`, `managed-policies`, `keys rotate`, `sa grant`; Console key
  rotation/scopes/owner/last-used on *API Keys*, managed-policy picker on *Policies*.
- **Tests**: IAM principal authorization suite and gateway authz suite.
- Gateway routes for human tasks, search, secrets, SCIM tokens and the legacy
  storage API declare their authorization service (`workflow`, `base`, `secrets`,
  `iam`, `storage`); `POST /v1/search` and `POST /v1/secrets/*/read` map to `Read`.

## [0.7.1] - 2026-11-04

### Fixed
- CI ruff gate: sorted imports, removed unused variables and applied
  `ruff format` across `sdks/sdk-python` and `apps/inference-service`.
- Public gateway network alias is kept on the edge network so TLS upstreams
  keep resolving after Compose re-creation.
- Tier-1 audit gaps: password lifecycle, delegated token exchange, scope
  enforcement, OIDC guards, object storage and notification delivery services,
  inference streaming/metering, stream hardening, typed health/readiness,
  indexed Base query pushdown, data-plane audit and safe queue receipts.
- Python SDK transport/export coverage and documentation corrections.
- Edge routing: SynapseCity console is served at the domain root and the
  SynapseCitySOS domain plus SSE routing are published.

### Added
- Apache-2.0 SPDX enforcement, license-check tooling and CI quality gates.
- `SynapseOneClient` defaults to `https://synapseone.space`; quickstarts
  cleaned up for the public endpoint.
- VKU.VIC project identity and licensing documentation.

## [0.7.0] - 2026-10-31

### Changed - SynapseDX renamed to SynapseOne
- Renamed the product, packages and runtime identifiers to SynapseOne:
  `synapseone`, `SYNAPSEONE_*`, `x-synapseone-*`, `synapseone.*` workflow nodes.
- npm packages are now `@synapseone/sdk` and `@synapseone/cli`; the Python
  distribution is `synapseone-sdk` with the `synapseone_sdk` module.
- JWT issuer is now `synapseone-iam`; the gateway and IAM still verify tokens
  issued by `synapsedx-iam` during the rebrand window.
- Compose project/network/images, Kubernetes manifests, Prometheus rules and
  example domains now use the SynapseOne naming (`synapseone.space`).
- Base and Workflow tables were renamed from `synapsedx_*` to `synapseone_*`
  with conditional in-place migrations; Redis namespaces moved to
  `synapseone:queue|faststore|stream:v1:`.
- Console session storage key moved to `synapseone.console.auth` and migrates
  the old `synapsedx.console.auth` value on first load.

### Added - Backward compatibility
- `SynapseDXClient`, `SynapseDXError` and `SynapseDXClientOptions` aliases in
  the JS SDK; `SynapseDXClient`/`SynapseDXError` aliases plus a `synapsedx_sdk`
  shim package in Python.
- CLI reads `~/.synapsedx/config.json` and `SYNAPSEDX_*` env vars when the new
  names are not configured.
- Services mirror `SYNAPSEDX_*` env vars to `SYNAPSEONE_*` at boot; Compose also
  falls back to the legacy internal secret/API key/public URL variables.
- Gateway strips both header prefixes, normalizes the legacy tenant header and
  mirrors stamped canonical headers for rolling deployments.
- Workflow engine and Console accept legacy `synapsedx.*` node types.
- `docs/migration-synapseone.md` covers volumes, environment, DB, Redis, OIDC,
  TLS/DNS and SDK upgrades.

### Fixed
- Legacy env fallback now loads `.env` before mirroring, so local development
  keeps working with old `SYNAPSEDX_*` keys.

## [0.6.2] - 2026-10-27

### Added — SynapseStream & Full Multi-SDK Coverage
- **SynapseStream Service (`apps/stream-service`)**:
  - Distributed event streaming log microservice on port 4009.
  - Pluggable Engine Driver architecture (`StreamEngine` contract) supporting `MemoryStreamEngine` for dev/unit tests and `RedisStreamsEngine` (using Redis 7 native `XADD`, `XREAD`, `XRANGE`, `XREADGROUP`, `XACK`, `XTRIM`) for production.
  - Pluggable Driver Registry (`registerStreamEngine`) ready for external Kafka/Redpanda integrations.
  - Full tenant isolation (`synapseone:stream:v1:<tenant>:...`) and `SYNAPSEONE_INTERNAL_SECRET` validation.
- **Gateway & Console Integration**:
  - Mounted `/v1/stream` in API Gateway (`apps/gateway/routes.yaml`) with readiness probe in `/ready`.
  - Added dedicated **SynapseStream** dashboard (`/stream`) in React Console with 4 operational tabs: Live Stream Tail, Publish Event, Consumer Groups, and Time-Range Replay.
  - Added SynapseStream entry in `PLATFORM_SERVICES` (`ServicesSidebar.jsx`).
- **Complete SDK Support for Streaming (JS, Python, Go)**:
  - **JavaScript / TypeScript SDK** (`@synapseone/sdk`): Exposed under `client.stream.*` (`listTopics`, `createTopic`, `getTopic`, `deleteTopic`, `topicStats`, `publish`, `publishBatch`, `read`, `range`, `createGroup`, `destroyGroup`, `readGroup`, `ack`).
  - **Python SDK** (`synapseone-sdk`): Exposed under `client.stream.*` (`list_topics`, `create_topic`, `get_topic`, `delete_topic`, `topic_stats`, `publish`, `publish_batch`, `read`, `range`, `create_group`, `destroy_group`, `read_group`, `ack`).
  - **Go SDK** (`synapseone-sdk-go`): Added typed client methods on `*Client` (`ListStreamTopics`, `CreateStreamTopic`, `GetStreamTopic`, `DeleteStreamTopic`, `StreamTopicStats`, `PublishStreamEvent`, `PublishStreamBatch`, `ReadStreamEvents`, `QueryStreamRange`, `CreateStreamGroup`, `DestroyStreamGroup`, `ReadStreamGroup`, `AckStreamEvents`).
- **Comprehensive Test Coverage**:
  - Unit tests across all 3 SDKs for SynapseStream methods.
  - CI catalog drift check maintained at 163/163 synchronized endpoints.


## [0.6.1] - 2026-10-27

### Added — Full SDK API Coverage & Workflow Credentials
- **Complete Multi-SDK Coverage for All Services**:
  - **AI Assistant Client (`c.ai`)**: Added `agent()` query method for the natural language API guidance assistant (`POST /v1/ai/agent`) across JavaScript (`client.ai.agent()`), Python (`client.ai.agent()`), and Go (`client.AIAgent()`).
  - **Workflow Credentials API (`c.workflow`)**: Full support for encrypted credentials (`createCredential`, `listCredentials`, `getCredential`, `rotateCredential`, `deleteCredential`) in JavaScript, Python, and Go SDKs.
  - **Gateway Webhooks Convenience**: Added `triggerWebhook` / `trigger_webhook` helpers to dispatch public inbound webhooks through the gateway.
- **Engine & Gateway Credential Route Aliases**:
  - Added wildcard route `- path: /v1/accounts/*/credentials` in Gateway `routes.yaml`.
  - Workflow service mounts `/v1/accounts/:accountId/credentials` as an alias alongside `/v1/credentials` with automatic parameter resolution (`name, kind/type, secret`).
  - Added `rotateCredentialRec`, `GET /v1/credentials/:id`, and `POST /v1/credentials/:id/rotate` in Workflow Service.
- **SynapseFlow AI Agent & Vector Search Integration**:
  - Support for SynapseFlow Decision Engine multi-branching and canvas socket tools.
  - SynapseBase vector store integration with natural-language auto-embedding.

## [0.6.0] - 2026-10-21

### Added — Synapse Inference Engine & Multi-SDK Ecosystem
- **Synapse Inference Engine (`apps/inference-service`)**: New dedicated multi-model
  inference microservice running FastAPI:
  - **LLM Proxy**: OpenRouter completions client (`/v1/inference/chat/completions`)
    with resilient exponential backoff, SSE streaming and model fallback.
  - **Self-Hosted Lightweight Embeddings**: `sentence-transformers/all-MiniLM-L6-v2`
    (384 dimensions) with deterministic L2 normalized fallback for constrained dev environments.
  - **Self-Hosted Decision-2.0-Eos-0.8B SLM**: Structured question evaluation (`system_one`)
    and semantic intent classification/routing (`/v1/inference/decision/route`).
  - **Security & Headers**: Standardized `x-request-id`, internal secret gating (`x-synapseone-internal`),
    HSTS headers, and non-root Docker container.
- **Console Web UI Integration**:
  - Added dedicated **SynapseInference** playground (`/inference`) with interactive tabs for
    Decision & Semantic Routing (with confidence score visualizer), Text Embeddings
    (with vector preview & stats), and LLM Chat Playground.
  - Integrated into the Services sidebar drawer under "AI & Inference" (`faBrain`).
  - Added dedicated service dashboards for SynapseBase, Synapse Faststore, and SynapseQueue.
- **SDK Ecosystem (JS/TS, Python, Go)**:
  - **JavaScript / TypeScript SDK** (`@synapseone/sdk`): Exposed under `client.inference.*`
    (`health`, `chat`, `embeddings`, `decision`, `route`).
  - **Python SDK** (`synapseone_sdk`): Exposed under `client.inference.*`
    (`health`, `chat`, `embeddings`, `decision`, `route`).
  - **Go SDK** (`github.com/synapseone/synapseone-sdk-go`): Added `c.InferenceHealth()`,
    `c.InferenceChat()`, `c.InferenceEmbeddings()`, `c.InferenceDecision()`, and `c.InferenceRoute()`.
- **E2E & Unit Test Coverage**:
  - `npm run test:e2e:inference`: 8/8 comprehensive E2E tests through Gateway.
  - `npm run test:e2e:go`: 10/10 comprehensive E2E tests for Go SDK through live microservice stack.
  - Unit test coverage updated for all SDKs and services.

## [0.5.2] - 2026-10-21

### Fixed
- IAM `GET /v1/usage/summary` on real PostgreSQL: the timeline series query
  grouped by a duplicated parameterized bucket expression whose Drizzle
  placeholders were numbered differently in `SELECT` (`$1/$2`) and `GROUP BY`
  (`$6/$7`), so Postgres rejected it with `column "usage_events.created_at"
  must appear in the GROUP BY clause` and the endpoint returned 500 (the
  in-memory unit tests could not catch this). The query now groups/orders by
  the output column position (`GROUP BY 1 / ORDER BY 1`).
- E2E regression guard: `tests/e2e/api-check.sh` now exercises
  `/v1/usage/summary` (totals, features, series), `/v1/usage/events` (+ total)
  and org-wide attribution (`authKind=user` events carry an org, no account) on
  the real Postgres stack in CI/CD.

## [0.5.1] - 2026-10-21

### Added — usage analytics & request telemetry
- **Gateway telemetry**: every matched route records a usage event at response
  `finish` (request id, feature, route, method, path, status, duration, auth
  kind, org/account/user, error). Events are buffered per instance and flushed
  to IAM `POST /v1/usage/ingest` with the shared internal secret; the gateway
  never blocks traffic on telemetry. Disable with `USAGE_TELEMETRY=false`.
- **IAM usage store**: `usage_events` lives in Postgres (Drizzle migration
  `0001_true_zodiak`) with an in-memory fallback for dev/tests. Tenants only
  ever see their own org slice. `GET /v1/usage/summary` returns totals (success
  /4xx/5xx, error rate, avg/p95 latency, unique users/accounts, last request),
  per-feature statistics, a bucketed timeline and top routes;
  `GET /v1/usage/events` returns the raw request log (newest first, filters +
  offset paging) used for drill-down. Retention is swept hourly
  (`USAGE_RETENTION_DAYS`, default 30 — `0` keeps events forever).
- **Console Dashboard — "Usage & Requests" tab**: KPI cards, stacked
  success/error timeline, feature usage breakdown with traffic share/latency,
  top API endpoints, method/status/feature/search filters, paging and a
  per-request detail modal (status, error, latency, request id with copy,
  caller, feature, path). "System & Health" keeps the cluster inventory view.
  Telemetry is aggregated org-wide: login JWTs only carry an `org` claim, so
  the account picker deliberately does not filter usage (it would hide every
  user-session request).
- **SDK (JS/TS)**: `usageSummary(params?)` and `usageEvents(params?)` on the
  IAM client, exported from the root and `@synapseone/sdk/iam` subpath.
- **API catalog / docs**: `/v1/usage/*` added to the in-console API explorer,
  `docs/api.md`, `docs/monitoring.md` and `docs/console.md`.

### Changed — PostgreSQL schema management
- IAM, Workflow, LDS and Base now use Drizzle ORM for all PostgreSQL
  persistence. `apps/*/src/schema.ts` is the schema source of truth and each
  service ships versioned migrations in `apps/*/drizzle/`.
- Services apply migrations on startup under per-service advisory locks and
  journals (`drizzle.__drizzle_migrations_{iam,workflow,lds,base}`), so they can
  share one database safely. `infra/postgres/init.sql` is now bootstrap-only
  (extensions + the migration-journal schema); table/index DDL and the IAM demo
  seed live in migrations.
- Memory fallbacks, tenant scoping, JSONB handling and transaction/concurrency
  semantics are unchanged.

### Fixed
- Dashboard usage queries now compute the `[from, to]` bounds at fetch time, so
  reloads always cover the freshest window instead of a time range frozen at
  first render.

## [0.5.0] - 2026-10-21

### Added — three self-managed data services
- **SynapseBase** (`apps/base-service`, :4005, gateway `/v1/base`, auth
  `either`): collections of JSON documents with Postgres (memory fallback),
  server-side validation and a logical **object ↔ data mapping**
  (`{fields: {logical: {path, type?, required?}}, additional?}`, plus the
  `{logical: "dot.path"}` shorthand). Writes send exactly one of `data`/`object`;
  reads use `?as=object`. Includes filters (`eq/ne/gt/gte/lt/lte/in/nin/contains/
  startsWith/endsWith/exists` + `and/or/not`), ordering, offset/cursor paging,
  projection, metadata fields (`$id/$version/$createdAt/$updatedAt`), optimistic
  concurrency (`ifVersion` / `If-Match`), atomic increments, batch writes and a
  change feed. Collections are org/account-bound and tenant-resolved.
- **Synapse Faststore** (`apps/faststore-service`, :4006, gateway
  `/v1/faststore`, auth `either`): Redis-backed cache/KV with TTL/NX/XX,
  atomic counters, hashes, lists, sets, sorted sets, key scans, batches and
  token-owned distributed locks. In-memory fallback for dev/tests. Keys are
  namespaced per tenant (`org:`/`account:`/`user:`; platform callers use
  `x-synapseone-tenant` or `?tenant=`).
- **SynapseQueue** (`apps/queue-service`, :4007, gateway `/v1/queue`, auth
  `either`): at-least-once queues with delayed publishing, dedupe keys, custom
  message ids/headers, visibility-timeout leases + receipts, ack/ack-batch,
  nack/retry/dead-letter, heartbeat, inspection, purge, stats, dead-letter
  replay/delete. Redis sorted sets + Lua in production, in-memory fallback in
  dev/tests. Delivery is at-least-once, `maxAttempts` is enforced on nack, and
  expired leases are reclaimed regardless of attempt count.
- Gateway routes for all three prefixes and `/ready` probes; tenant header
  `x-synapseone-tenant` forwarded for platform callers (other client identity
  headers remain stripped).
- Compose, production compose, `.env.example`, K8s manifests and Prometheus
  scrape/alert configs for the new services; root workspace dev scripts.

### Added — SDK 0.5.0
- **Python** (`synapseone-sdk` 0.5.0): split into per-service modules
  (`iam`, `workflow`, `lds`, `base`, `faststore`, `queue`) exposed as
  `SynapseOneClient` namespaces, plus typed `BaseCollection`, `QueryResult`,
  `UNSET` sentinel, `tenant` support and `as_view=` for Base reads. Legacy flat
  methods remain and emit `DeprecationWarning`; LDS drops the `lds_` prefix.
- **JavaScript/TypeScript** (`@synapseone/sdk` 0.5.0): per-service modules and
  subpath exports (`./iam`, `./workflow`, `./lds`, `./base`, `./faststore`,
  `./queue`), typed `BaseCollection`, `tenant`/`setTenant`, runtime-installed
  deprecated flat methods, `SynapseOneError` with `status`/`body`.
- **Go** (`synapseone-sdk-go`): `base.go`, `faststore.go`, `queue.go` with full
  endpoint coverage, generic `BaseCollection[T]`, object↔data conversion and
  `Client.Tenant` / `SetTenant`.
- New SDK tests for every service; Python 32 tests, JS 34 tests, Go suite pass.

### Added — documentation
- New guides: `docs/synapsebase.md`, `docs/faststore.md`, `docs/queue.md`
  (concepts, endpoint tables, tenancy, errors, limits, curl + Python/JS/Go).
- `docs/api.md` covers the three services and the tenant header; docs index,
  architecture, configuration, quickstart, SDK guides and root README updated.

## [0.4.0] - 2026-10-20
### Added — SynapseLDS (linked data service)
- New `apps/lds-service` (:4004, gateway `/v1/lds`, auth `either`): licensed
  NGSI-LD datasources with an attribute schema registry
  (`Property|Relationship|GeoProperty`; visibility `public|restricted|internal`),
  record ingest with quarantine reporting, stats, and JSON-LD exports that carry
  `X-LDS-License: <SPDX>` + `Link: <licenseUrl>; rel="license"`.
- Security by construction (spec: `docs/specs/synapseone-lds.md`): records store
  `{_core, entity, attributes}`; the projector is a **structural allowlist**
  (it never reads `_core`, so future metadata cannot leak); unregistered fields
  default-deny (stored but never exported); reserved names
  (`id/type/@context/internalId/tenantId/…`) are rejected at registration and
  quarantined at ingest; restricted exports require an authenticated caller in
  the datasource org.
- Hardened after an independent QA review (all fix points covered by tests and
  live production audits): datasource listing is principal-scoped (query params
  can only narrow — no cross-tenant enumeration, incl. API-key principals);
  org-bound/account-bound rows 404 outside their tenant (only unbound dev rows
  are platform-scoped); account principals can never create into an org; the
  ingest summary no longer echoes `_core` ids; the license URL rides inside the
  export `@context` as well as the headers; escaped entity ids fetch correctly;
  `limit/offset` and malformed bodies return `400` (never silent clamps or
  500s); restricted exports are `Cache-Control: private, no-store`; registry
  entries inherit `defaultVisibility`; webhook/cron runs execute as the
  workflow's tenant principal (SynapseLDS publishes stay tenant-scoped);
  `synapseone.api` required args are validated at save time; prototype-chain
  attribute names are rejected; Postgres record versions bump atomically.
- **Anonymous public export channel** (spec "public = anyone reaching the
  API"): gateway wildcard routes `/v1/lds/licenses` and
  `/v1/lds/datasources/:id/entities[/:entityId]` are `auth: none` and stamp an
  internal `x-synapseone-anon` marker; LDS serves anonymous callers only the
  public projection (license surfacing included) and answers `401
  auth_required` for every write, the registry, stats, listing and
  `?visibility=restricted`. A verifying Bearer token is honoured as optional
  auth on public routes (same-tenant restricted queries keep working through
  the same URL). Callers from a different tenant still get `404`
  (existence stays private); the ingest/export copyable URL in the console now
  works without a session. Gateway route syntax gains one-segment `*`
  wildcards (specificity-scored; exclusive proxy matching).
- Beyond the checklist: the workflow engine rejects trigger-less definitions
  at save time (no more "active but dead" workflows; test-run sandboxes opt
  out), the console pre-validates the create wizard against the server
  contract with actionable messages, the schema "Saved" confirmation survives
  the post-save refresh, and monitoring now scrapes `lds:4004/metrics`
  (`synapseone_lds_*`) + `workflow:4002/metrics` alongside the gateway.

### Fixed
- Console overlays (New-datasource modal, workflow editor, code editor): the
  page-enter animation froze `transform: translateY(0)` on `<main>`, which made
  `<main>` the containing block for every `position: fixed` child — tall modals
  opened partly above the top edge (title and first fields unreachable, backdrop
  not covering the page) and full-screen editors stopped covering the sidebar.
  The animation no longer fill-forwards its transform and modals portal to
  `<body>`, so overlays always cover the viewport; `Input` also merges a caller
  `className` again instead of dropping it.
- Prod edge (`infra/prod/*.conf`, `infra/tls/nginx-tls.conf`): upstreams resolve
  dynamically via Docker's embedded DNS, so recreating `console`/`gateway`
  (new container IP) no longer leaves the edge serving `502`s from a stale
  upstream until the next nginx restart/reload.
- License catalog built in (CC0-1.0, PDDL-1.0, CC-BY-4.0, CC-BY-SA-4.0,
  ODbL-1.0, LicenseRef-Proprietary) — the user picks one per datasource.
- Workflow integration: `synapseone.api` resource `lds`
  (`list-datasources`, `publish-record`) + template `webhook-to-lds`.
- Console: **Linked Data** page — datasource create with license picker, schema
  editor with visibility, JSON ingest, NGSI-LD preview, copyable export URL.
- Clients at 0.4.0: JS/Python/Go SDKs and the CLI gain full LDS support;
  gateway `/ready` aggregates lds; compose ships `synapseone/lds:0.4.0`
  (all images bumped to 0.4.0); e2e `api-check.sh` covers the LDS flow incl.
  a metadata-leak assertion.
### Changed — workflow engine replaced (BREAKING from n8n)
- Removed n8n (SUL) from the default stack: `workflow-service` now runs its own
  Apache-2.0 local engine (`src/engine.ts` + `src/store.ts`, Postgres with in-memory
  fallback). Same REST contract (`/v1/workflows`, `/v1/executions`, `/v1/templates`,
  `ANY /webhook/:path`), plus `POST /v1/workflows/test-run`.
- Every node type executes: webhook/cron/manual triggers, httpRequest (SSRF-guarded),
  code (vm sandbox, 5s timeout, `$input/$json/$now`, console capture), set (incl.
  `={{ }}` templating), if (condition/value/conditions shapes, true=`main[0]`),
  noOp. Manual `execute` works for any trigger, active or not; activate gates only
  cron + public webhooks. New `code-transform` template; editor has Test-run + per-type
  examples. `tools/setup-n8n.sh` deprecated; compose no longer ships n8n.
### Added
- AI testing assistant: new `apps/ai-service` (`POST /v1/ai/agent`, gateway `auth: either`,
  never public/undocumented) — a decision model picks the endpoint from the API catalog,
  then the LLM generates path params + JSON body (OpenRouter backend, key server-side
  only, per-principal rate limit, fail-closed catalog validation, retry policy,
  different-provider fallback model, per-route 120s gateway timeout,
  multi-turn conversation history, how-to questions answered with guidance
  instead of 502, AI catalog covered by a drift gate in CI
  (`tools/catalog-check.mjs`)). Console API Docs gained a
  floating chatbot bubble (auth-gated) that explains and pre-fills try-it forms,
  plus Copy-as-cURL (secrets referenced as `$ENV`, never pasted raw).
- Workflow editor: `PUT /v1/workflows/:id {name?, definition?}` (SSRF/size-validated,
  name-only renames merged server-side since n8n requires full nodes) + "Edit definition"
  modal on the Console Workflows page; `POST /v1/workflows/:id/execute` now fires the
  workflow's real webhook trigger (declared `httpMethod` honored, 409 when inactive,
  400 when no webhook node) instead of proxying a non-existent n8n endpoint.
  `updateWorkflow` added to all three SDKs (JS/Python/Go) for parity.
- Console production hardening: shared `ScopeProvider` + Google-Cloud-style
  org/account picker in the header (mobile menu included), visual drag-and-drop
  workflow editor (pan/zoom/fit, palette, click-to-connect, inspector, undo/redo,
  JSON tab — pure `lib/workflow-graph.js`, unit-tested) over the PUT endpoint,
  blank-canvas creation, draft autosave with restore banner (session expiry
  never eats work), upgraded Dashboard
  (inventory stats, current context, service health, recent activity), `ErrorBoundary`
  around all routes (render errors show recovery UI instead of a white screen),
  array-shape guards + busy/double-submit guards + silent-refresh `api.call` on every
  page, user creation UI, "sign out all sessions", OIDC-start shape check,
  cross-tab refresh-token race handling (sibling tab's rotation is picked up instead
  of logging the user out).
- IAM tenant isolation on every write: creating/attaching/assigning/deleting roles,
  policies, keys, service accounts, accounts and users requires caller membership
  in the target tenant (role-based account binding, or same-org fallback since login
  JWTs carry org but no account; machine service-account tokens stay strictly
  account-bound) — `403 forbidden` otherwise. Gateway-stamped tenant headers are
  trusted only when `SYNAPSEONE_INTERNAL_SECRET` is set (dev direct callers can't
  spoof tenant); reads and org creation stay open by design. Key-creation `userId`
  validated; malformed UUIDs now `400 invalid_id`; auth-store outages answer
  `503 iam_unavailable`; creates under ghost parents answer `404` on both backends.
- API key inventory: `GET /v1/accounts/:accountId/keys` (id/prefix metadata only,
  `LIMIT 500`, tenant-bound `403` for foreign accounts) + key list/revoke UI on the
  Console Keys page; `listKeys` added to all three SDKs and `keys list` to the CLI.
  SA-token mint validates scopes before tenant checks and derives caller scopes from
  the verified credential when the stamped header is untrusted (dev).
- Workflow deletion: `DELETE /v1/workflows/:id` + Console Delete button (confirm) +
  `workflows delete|rm` in the CLI + `deleteWorkflow` in all three SDKs.
  Console Duplicate button (fresh webhookIds + collision-free `-copy` path, starts
  inactive), execution I/O data in run details, executions Load-more pagination
  + status filter, per-node Fill-example parameters.
- IAM management completeness: `GET /v1/roles/:roleId/policies` (attached list),
  `DELETE .../policies/:policyId` (detach), `GET /v1/users/:userId/roles`
  (assigned list), `DELETE .../roles/:roleId` (unassign) + Console attach/detach/
  assign/unassign UI (expandable rows) + SDK (JS/Python/Go) and CLI parity.
- No-orphan creates: org/account/role/policy/key/service-account creation under a
  ghost parent now answers `404 org_not_found`/`account_not_found` on both backends
  (body validation still runs first, so bad payloads stay `400`).
- Audit retention: opt-in `AUDIT_RETENTION_DAYS` (hourly batched purge of old
  `audit_log` rows, clamped 1–3650 days; default 0 = disabled).
- Audit decision filter: `GET /v1/audit?allowed=true|false` + Console dropdown.
- Oversized request bodies answer `413 payload_too_large` (was `500 internal`)
  on all JSON services.
- Fixed prod SSO redirect: `OIDC_REDIRECT_URI` was missing from the IAM compose
  env (container fell back to unreachable `localhost:4001`) and pointed at the
  API in `.env`; now wired through compose/k8s and set to the Console
  `/oidc/callback` page per `infra/authentik/README.md`. (Full browser SSO still
  needs Authentik exposed publicly with a matching issuer — infra follow-up.)
- Console SSR smoke test (`npm run test:ssr`, part of `npm test`): server-renders
  every route under both anonymous and signed-in sessions — catches module-eval
  crashes, missing providers and broken imports without a browser.
- Console UI strings unified to English (repo convention); Esc closes modals and the
  chatbot popup; Docs page snippets cover the new SDK methods.
### Changed
- Removed dead gateway route `/v1/n8n` (no service handler, zero references).
- Real OIDC Authorization Code flow in IAM (`apps/iam-service/src/oidc.ts`, zero new
  dependencies): HMAC-signed `state`, IdP discovery + JWKS caching, asymmetric-only
  ID-token verification (issuer/audience checks), shadow-user upsert from verified
  claims. `POST /v1/auth/oidc/callback {code, state}` now works in production; the
  demo-email path stays dev-only behind `IAM_ALLOW_OIDC_DEMO_CALLBACK`.
- Console SSO round-trip: `/oidc/callback` page (single-use code POST, tokens never
  touch the URL) + "Continue with SSO" on `/login`. Set `OIDC_REDIRECT_URI` to the
  Console page (e.g. `https://cloud.example.com/oidc/callback`).
- CLI one-line installer (`tools/cli/install.sh`, mirrored at `/install.sh` on the web
  frontend): `curl -fsSL https://synapseone.space/install.sh | sh`. CLI tarball slimmed
  via `files: ["bin", "README.md"]`; `npx -y @synapseone/cli@latest` verified live.
### Changed
- All user-facing documentation and Console UI strings translated to English
  (`README.md`, `docs/*.md`, Console pages, template descriptions, CLI README).
### Added (SDK/CLI full-system coverage)
- Go SDK rewritten to full API parity: auth (login/refresh/logout/logout-all/verify/me),
  orgs/accounts/users (+effective policies), roles/policies/attach/assign, authorize +
  dry-run, audit, API keys (+verify), service accounts (+token), workflows
  (list/get/create-from-template/create-raw/activate/deactivate/execute), templates
  (+single),   executions (list/get); `NewWithClient`, path-escaping, 7 offline tests.
  (Breaking, pre-1.0: `Login(email)` → `Login(email, orgSlug)`; package renamed
  `danax` → `synapseone`.)
- Python SDK: `list_accounts`, `user_policies`, `verify_api_key`, `get_template`,
  `create_workflow` (raw), `deactivate_workflow`, `execute_workflow`,
  `list/get_execution(s)`; `set_token`/`set_api_key`; URL-encoding everywhere.
- JS SDK: same new endpoints as Python; per-request timeout (default 15s, configurable),
  empty-body tolerance, path-escaping on every id.
- CLI: `refresh`, `logout-all`, `verify`, `users create`, `users policies`,
  `keys verify`, `executions`, `templates <name>`, `workflows create --file`;
  refresh token persisted; config file 0600 + secrets redacted in `config`;
  URL-encoding on all ids.
### Fixed (security hardening)
- IAM/workflow no longer trust the network: `SYNAPSEONE_INTERNAL_SECRET` (shared with
  gateway) gates all `/v1/*` (except `/v1/auth/*`); dev fallback verifies the caller's
  own Bearer/API key. Gateway strips + re-sets `x-synapseone-internal` after auth.
- OIDC demo callback (email-trusting, impersonation-capable) now kill-switchable via
  `IAM_ALLOW_OIDC_DEMO_CALLBACK=false` (production); zod-validated email/slug inputs
  on login/callback/org/account/user creation.
- `IAM_JWT_SECRET` weak/default refuses to boot under `NODE_ENV=production` (warns in dev).
- API-key/refresh hashes at rest support `IAM_API_KEY_PEPPER` (HMAC-SHA256) with legacy
  fallback so pre-pepper keys keep working; constant-time internal-secret compare.
- Gateway: dedicated brute-force quota for `/v1/auth/*` (`AUTH_RATE_LIMIT_*`, 60/min),
  health/metrics/ready excluded from quota, sanitized `x-request-id`, baseline security
  headers, CORS-open warning; workflow: executions query allowlist, same headers.
- Containers run as non-root `node` (+ dev deps pruned); console nginx ships security
  headers + CSP; CLI/README/docs updated; `THIRD-PARTY.md` added; LICENSE/NOTICE
  rebrand leftovers (`danax`) fixed.
- Images strip compiled test files (`dist/*.test.js`) + `.dockerignore` hardened
  (no `.env` baked anywhere, incl. console).
- Compose: `restart: unless-stopped` on all long-running services (one-shot
  init jobs excluded); TLS profile included.
- Policy engine: `validatePolicyDocument` enforced on create + dry-run (caps on
  statements/patterns/condition bytes — blocks stored-ReDoS and oversized docs);
  eval-time guards (overlong StringLike never matches, oversized context rejected).
- Postgres: FK-column indexes (`idx_*_org/account/user`) for list + CASCADE paths
  (hash/slug lookups already covered by UNIQUE); migration note for existing DBs
  in `docs/production.md`.
- IAM input hardening: attach/assign verify references first (404 `role/user/policy_not_found`
  instead of 500; FK race mapped 23503→404); slug regex on role/SA create; scopes/name/expiry
  validation on key create + SA token; action/resource length caps on authorize/dry-run;
  workflow create validates name/template.
- Token TTLs (`IAM_JWT_EXPIRES_IN`, `IAM_REFRESH_EXPIRES_IN`) clamped at startup
  (garbage env → safe defaults, no NaN expiries).
- JWT `issuer: synapseone-iam` pinned on every verify (gateway + IAM) — foreign
  tokens signed with a leaked/shared secret but wrong issuer no longer pass.
- Gateway: routes.yaml validated at boot (unknown auth mode / bad path → fail fast,
  not silent 401s); proxy `on.error` (HPM v3 API, not v2 `onError`) returns fast 502
  JSON instead of default 504 page on upstream death — live-verified (26ms);
  `PROXY_TIMEOUT_MS` clamped.
- Gateway rate-limiters no longer share one Redis store (was counting ALL traffic
  against the 60/min auth quota → spurious 429s, caught from a CI log): separate
  `synapseone:rl:` / `synapseone:rl:auth:` keyspaces; live-verified against real
  Redis (20 non-auth → untouched, 6th auth → 429 exactly at max=5) + unit test.
- K8s manifests: gateway now receives `IAM_JWT_SECRET` (was missing → all Bearer
  checks failed closed in-cluster); `SYNAPSEONE_INTERNAL_SECRET` + pepper wired via
  secrets; production env flips (`NODE_ENV`, dev-login/OIDC-demo off, HSTS, CORS,
  `GATEWAY_VERIFY_APIKEY`); `runAsNonRoot` securityContext; secrets example extended.
- Console `api.js`: URL-encoding on all ids (path-injection parity with SDKs/CLI).
- Console auth: silent access-token rotation (one retry on 401 via api-level
  session hook — no per-page changes; single-flight so parallel 401s share one
  rotation and can't burn each other's single-use refresh) and server-side logout
  (refresh revoked, previously local-only for up to 30 days).
- Console `src/lib/api.test.mjs` (offline, `npm test` workspace): single-flight,
  dead-refresh clear, api-key no-refresh — caught a real bug (retry guard skipped
  `/v1/auth/me`+`/verify`) before release.
- Console API catalog: added `GET /v1/templates/:name` + `GET /v1/executions/:id`
  (try-it now covers every documented route).
- Gateway `GATEWAY_VERIFY_APIKEY=true` + internal secret: upstream `/v1/keys/verify`
  call now carries `x-synapseone-internal` (was missing → fail-closed 503 always);
  `verifyApiKeyUpstream` exported + unit-tested (header forwarding, invalid-key null,
  unreachable-IAM error).
- Rate limiting REMOVED from the gateway (ops decision to keep CI green): deleted
  both limiters + `ratelimit-redis.ts` + `TRUST_PROXY` + all `RATE_LIMIT_*`/`AUTH_*`
  config/compose/docs. The shared-store 429 bug was fixed first (separate keyspaces,
  live-verified) but the feature was then removed entirely. Brute-force protection
  for `/v1/auth/*` must now come from Ingress/WAF (see SECURITY.md). Restore by
  reverting this commit.
- `TRUST_PROXY` support (rate-limit sees real client IP behind TLS terminator;
  default false against IP-spoof); TLS profile sets `TRUST_PROXY=1` + `HSTS_ENABLED=true`
  on gateway; HSTS + `ssl_prefer_server_ciphers` at the TLS edge; console entrypoint escapes sed-special chars in runtime URL.
- IAM/workflow echo `x-request-id` on direct responses too (was gateway-only).
### Verified live (2026-10-08, memory backend, internal secret + VERIFY_APIKEY on)
- Gateway→IAM proxy: login, Bearer orgs/accounts, API-key create→use (upstream
  verify with internal header)→revoke all green; anonymous via gateway 401;
  **direct `:4001/v1/orgs` without internal secret 401 (bypass closed)**.
### Verified live (compose + Postgres backend, rebuilt images)
- 33-check PowerShell e2e green: full RBAC lifecycle on pg (incl. new 404/400
  paths, pepper-less hashes, FK-safe attach), refresh rotation single-use, key
  lifecycle, SA token, templates, negative/headers suite. Caught + fixed a real
  bug: malformed JSON bodies returned 500 `internal` (now 400 `invalid_json`
  in IAM + workflow, with unit tests).
### Fixed (opensource license)
- `tools/license-check.cjs`: zero-dependency copyleft gate (fails on
  GPL/AGPL/CPAL/EUPL, flags LGPL/MPL/EPL/CDDL/OSL for review) + SBOM export; wired into CI (with SBOM
  artifact), `make license-check`, and Python `pip-licenses --fail-on`. Tree verified
  clean (290 pkgs, no copyleft); `THIRD-PARTY.md` records the scan.
### Fixed (CI)
- CI Python job now installs `sdk-python[dev]` (pytest was missing → `pytest` failed);
  added prod-dep `npm audit --audit-level=critical` gate, copyleft gate + SBOM artifact,
  `pip-licenses` fail-on GPL, and `ruff check` + `ruff format --check` (SDK cleaned).
- `tests/e2e/api-check.sh`: negative/hardening checks (401 anonymous, 400 bad
  email/slug/oversized policy, security headers, no `x-powered-by`).
- `tests/e2e/sdk-check.js`: `listExecutions` tolerates absent n8n (CI subset has no
  engine — 502 `n8n_unreachable` means the path works, not that the SDK is broken;
  verified exit 0 both ways against a stub).
- `listExecutions` tolerance extended to n8n's own 401 `{"message":"unauthorized"}`
  (engine up but API key unprovisioned): skipped as engine-side, while OUR 401s
  (always carry an `"error"` key) still fail loudly — verified both ways by stub.
- New validation rejected explicit-`null` optionals (Python `displayName=None` →
  400): optional fields now `.nullish()` (null ≡ absent) + regression tests.
- Slug pattern relaxed `{2,64}` → `{1,64}` (single-char slugs like e2e's `"r"`/`"p"`
  are legitimate; charset restrictions unchanged) + regression test.
- Root `npm audit` (dropped version-fragile `--workspaces` flag).
### Fixed (security hardening — post-0.4.0 review)
- IAM reads are tenant-scoped like their writes: `GET /v1/orgs` only returns
  the caller's org; org/account/role/user reads answer `403`/`404` outside the
  caller's tenant; `GET /v1/audit` only shows rows targeting or triggered by
  the caller's org.
- Service-account token minting no longer widens scopes: an omitted `scopes`
  list delegates the caller's own scopes (possibly `[]`), and explicit scopes
  must be a subset of the caller's scopes unless it holds `*` — otherwise
  `403 scope_escalation`. The JS/Python/Go SDKs stop defaulting to `['*']` and
  omit the field instead.
- OIDC login can no longer auto-join an existing org: a new slug remains
  self-service, but joining an existing org requires an existing membership
  (`403 org_membership_required`); optional `OIDC_ALLOWED_ORGS` gates
  federation (`403 org_not_allowed`).
- Workflow credentials, executions and workflow instances are tenant-scoped
  end to end; IAM service-key wiring keeps gateway-authenticated internal
  calls working after the hardening.
- Code nodes run in a throwaway child process (no host `process`/`require`
  escape, hard timeout) and the SSRF guard additionally blocks IPv4-mapped
  IPv6, private-address DNS rebinding and internal redirect hops.

## [0.3.1] - 2026-10-12
### Fixed
- Console multi-domain: canonical `APP_URL` redirect (@ → cloud), CSP allow
  Google Fonts, Apache-2.0 headers on all source files.
- Prod edge: nginx + Certbot (LE) overlay `docker-compose.prod.yml`, all secrets
  via `.env` (`.notes/` local admin credentials, git-ignored).
- CI/CD: `ci.yml` (non-main + PR), `cd.yml` (main → dev channel publish),
  `release.yml` attaches open-format assets (tar.gz/whl/tgz + SHA256SUMS).

## [0.3.0] - 2026-10-07
### Changed (BREAKING)
- Standard monorepo restructure: `apps/` (console, gateway, iam-service,
  workflow-service — deployables with Dockerfiles, never published) vs `sdks/`
  (sdk-js, sdk-python, sdk-go) + `tools/cli` (distributables). npm workspaces:
  `apps/*`, `tools/*`, `sdks/sdk-js`. All CI paths, compose contexts, docs,
  SDK/CLI references updated accordingly.
- Repo moved into the `SynapseOne/` folder (dropped the nested `danax/` layer).
- Project renamed danax → SynapseOne: packages `@synapseone/*`, `synapseone-sdk`
  (PyPI), `synapseone-sdk-go`, CLI `synapseone` (`~/.synapseone`), images
  `synapseone/*`, K8s namespace `synapseone`, key prefix `synapseone_*`,
  OIDC `synapseone-platform`, domain `synapseone.local`, DB `synapseone`.
### Added
- Console: public home `/` (header nav) separated from post-login console pages
  (sidebar nav); public `/api-docs`, `/docs`; Dashboard moved to `/dashboard`.

## [0.2.0] - 2026-10-06
### Added
- Console: AWS-style management UI (React 18 + Vite + Tailwind, BWD look:
  Poppins, `#4FACFE→#00F2FE` gradients, sidebar + FontAwesome) — Dashboard (ready),
  Organizations/Accounts/Users/Roles/Policies (JSON editor)/API Keys/Service
  Accounts/Workflows/Authorize simulator/Audit Log; email+org or API-key sign-in;
  runtime backend URL via `config.js` (`SYNAPSEONE_PUBLIC_BASE_URL`); compose service
  `:3000`, K8s Deployment/Service, Nginx SPA image `synapseone/console`.
- `synapseone` CLI, zero-dependency (Node 18+): login/use-key/logout, orgs/accounts/users,
  roles/policies/attach/assign, authz/sim (with `--context`), audit, keys
  create/revoke, sa create/token, workflows/templates, config; `--json` for scripts;
  `~/.synapseone/config.json`; offline unit tests (standard exit codes).
- K8s: console Deployment/Service; release workflow additionally publishes `synapseone-console`.
- Console (cont.): intro home page `/welcome`, interactive API Docs
  (try-it for every endpoint), in-app Console/SDK Docs.
### Changed (BREAKING)
- Project renamed OLP → synapseone: packages `@synapseone/*`, `synapseone-sdk` (PyPI),
  `synapseone-sdk-go`, CLI `synapseone`, images `synapseone/*`, K8s namespace `synapseone`,
  key prefix `synapseone_*`, OIDC `synapseone-platform`, domain `synapseone.local`.

## [0.1.0] - 2026-10-06
### Added
- Tier-1 PaaS MVP: gateway, IAM (AWS-style org/account/role/policy + tokens + OIDC config), core data (Postgres/Redis/S3), workflow-service over n8n (proxied control-plane + versioned templates + activate/execute, trigger→execution verified on real n8n).
- IAM extras: service accounts, API keys, refresh rotation + logout, `POST /v1/authorize` + dry-run simulator, list endpoints (users/roles/policies/SA).
- Gateway: root-mounted proxies with v3 `pathFilter` (no Express strip bugs), JWT/API-key auth, principal `x-synapseone-*` propagation, `x-request-id` tracing, rate-limit (Redis-backed w/ fail-open, memory fallback), `/ready` aggregate, longest-prefix routing + unit tests.
- SDKs: `@synapseone/sdk` (JS/TS), `synapseone-sdk` (Python), `synapseone-sdk-go` (minimal).
- Docker Compose topology (parametrized host ports, S3Mock + bucket init, Authentik on 19000/19443), service Dockerfiles + .dockerignore, K8s base manifests + secrets example, GitHub CI/release workflows.
- Docs: architecture, IAM model, API reference, quickstart (incl. scripted n8n bootstrap), object-storage, troubleshooting; OSS files: LICENSE (Apache-2.0), NOTICE, CONTRIBUTING, CODE_OF_CONDUCT, SECURITY, GOVERNANCE.
- Tests: 50 node + 3 Python + Go unit green; live-verified: gateway proxy, IAM on memory + Postgres, n8n workflow create/list, S3 bucket ops, Authentik boot, JS/Python/Go SDKs, CLI full sweep, rate-limiting.

### Notes
- Default object store is Adobe S3Mock (Docker Hub `minio/minio` repo was removed); production may use MinIO (quay.io) or AWS S3 via `S3_ENDPOINT`.
- Known transitive advisory `braces` via `micromatch` (gateway) — accepted, see SECURITY.md.
