# Production checklist (Tier-1 PaaS)

Use when taking SynapseOne off your laptop. Every item already has a mechanism — just switch it on.

## 1. Secrets & auth

- [ ] Replace **every** `*_change_me_*` in `.env` (`IAM_JWT_SECRET` ≥ 32 random chars,
      identical on gateway + IAM; production boot fails on defaults).
- [ ] Same `SYNAPSEONE_INTERNAL_SECRET` on gateway + iam + workflow, then remove the
      `ports:` of IAM/workflow from host/internet (gateway only is public).
- [ ] Workflow execution is queue-backed: keep `QUEUE_SERVICE_URL` reachable,
      `WORKFLOW_EXECUTION_MODE=queue` (or `auto`) and at least one worker
      (`WORKFLOW_WORKER_ENABLED=true` or a self-hosted runner). See
      [workflow-runners.md](workflow-runners.md). A queue-down deployment fails
      closed instead of silently running inline.
- [ ] `IAM_ALLOW_DEV_LOGIN=false` (password login, SSO and API keys only — passwordless dev login is off).
- [ ] `IAM_ALLOW_OIDC_DEMO_CALLBACK=false` (the demo callback accepts any caller-supplied email).
- [ ] Random `IAM_API_KEY_PEPPER` (HMAC for at-rest key hashes).
- [ ] `GATEWAY_VERIFY_APIKEY=true` when clients use API keys (centralized verification, fail-closed).
- [ ] Production defaults to `AUTHZ_MODE=enforce`; keep `AUTHZ_MODE_REQUIRED=true`.
      A temporary `audit` rollout is allowed only with an explicit owner/expiry:
      `AUTHZ_AUDIT_ACK="owner=security;expires=2026-12-01;reason=policy-backfill"`.
      Inspect `GET /v1/audit?allowed=false` before removing the acknowledgement.
- [ ] Set `IAM_SENSITIVE_MUTATION_MODE=enforce` (after an `audit` observation
      window) so privileged IAM mutations require an organization administrator.
- [ ] Set `IAM_ALLOW_DIRECT_ORG_CREATE=false`; create tenants through the
      Platform Super Admin API or self-service registration.
- [ ] Provision `PLATFORM_BOOTSTRAP_SECRET` (32+ random chars), run the one-time
      bootstrap from `docs/platform-superadmin.md`, then remove/rotate the secret.
      Keep `PLATFORM_RECOVERY_SECRET` in a break-glass store.
- [ ] Authentik/Keycloak behind **public TLS**: `OIDC_ISSUER` must be a public
      HTTPS URL a browser can reach (e.g. `https://auth.example.com/application/o/synapseone/`).
      The old internal `http://authentik-server:9000` value is rejected at boot in
      production, and discovery endpoints must be HTTPS on the issuer origin.
- [ ] `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` set to the real IdP client
      credentials (empty/`change_me` values abort boot).
- [ ] If you prefer OIDC-only, disable `IAM_REGISTRATION_ENABLED`; otherwise password
      lifecycle endpoints are available (`/v1/auth/register|login|password/*|email/verify`).
- [ ] Point `OIDC_REDIRECT_URI` at the public Console `/oidc/callback` page
      (public HTTPS host, not localhost/internal) so the real Authorization Code
      flow completes in the browser.
- [ ] Optional: pin federation with `OIDC_ALLOWED_ORGS` (comma-separated slugs).
      Without it a new slug is self-service; joining an **existing** org always
      requires a membership (invited via `POST /v1/orgs/:orgId/users`).
- [ ] K8s secrets via SealedSecrets/External Secrets — **never** commit filled-in files
      (see `infra/k8s/base/secrets.example.yaml`).

## 2. Network & TLS

- [ ] Gateway is the single entry point (Ingress + TLS); IAM/workflow/AI/LDS/base/
      faststore/queue/stream/warehouse/lakehouse/inference/storage/notifications/postgres/valkey are not
      internet-exposed (ClusterIP / internal compose network).
- [ ] Lock down the gateway CORS to the real frontend origins (MVP default is wide open).
- [ ] Rate limiting at the outer layer (Ingress NGINX `limit_req`, Cloudflare/AWS WAF):
      the gateway also has a bounded in-memory edge limiter, but outer rate limiting is
      mandatory, especially `/v1/auth/*` (brute-force login/refresh). Never expose IAM/workflow directly.
- [ ] `PROXY_TIMEOUT_MS` per upstream SLA (default 30s).
- [ ] `TRUST_PROXY=1` (one nginx/Ingress hop) or a CIDR list, so per-client
      rate limits use `X-Forwarded-For` rather than the edge container IP.
      `TRUST_PROXY=true` is rejected (spoofable). The edge must strip inbound XFF.
- [ ] `INFERENCE_QUOTA_REQUESTS_PER_MIN`, `INFERENCE_QUOTA_REQUESTS_PER_5H`, and `INFERENCE_QUOTA_REQUESTS_PER_DAY` set the per-tenant inference request defaults (10/min, 100/5h, 200/day; legacy `INFERENCE_RATE_LIMIT_PER_MIN` remains a fallback). Exceeding a window returns `429` + `Retry-After`; an organization/service override can explicitly set `unlimited: true` to bypass all quota windows and token limits.
- [ ] `BASE_QUOTA_*`, `OCS_QUOTA_*` and `FASTSTORE_QUOTA_*` default to 120 requests/minute, 36,000/5h and 172,800/day. IAM and gateway receive the same `STORAGE_TENANT_QUOTA_BYTES` fallback as OCS; OCS uses `IAM_SERVICE_URL` plus `OCS_QUOTA_CACHE_MS` to enforce per-org `storageQuotaBytes` and `unlimited`.
- [ ] For the unlimited/sparse quota API rollout, apply the IAM migration and deploy
      the new IAM first; drain old IAM replicas before deploying the new Console.
      Older IAM treats omitted numeric fields as `null` and does not accept an
      unlimited-only toggle.
- [ ] `HSTS_ENABLED=true` once TLS exists; `CORS_ORIGIN` set to the real frontend origins.

## 3. Data

- [ ] Backups run from `docker-compose.yml`, so every deploy path starts them:
      `pg-backup` (pg_dump custom format of `synapseone` and `authentik`, daily, each
      dump with a `.sha256`, volume `pgbackups`) and `s3-backup` (incremental object
      snapshots, volume `s3backups`, `docs/object-storage.md`). The S3 snapshot must
      include the **Lakehouse prefix** because Parquet/metadata are analytical data.
      Both keep
      `BACKUP_RETENTION_DAYS`=7 and retry a failed run
      (`BACKUP_RETRY_SECONDS`/`BACKUP_MAX_RETRY_SECONDS`) instead of sleeping a
      full day; `$BACKUP_DIR/.last-status.json` is the monitoring signal. Run them now with
      `docker compose -f docker-compose.yml run --rm --no-deps pg-backup --once` and
      `... run --rm --no-deps s3-backup once`, and rehearse `tools/backup/pg-restore.sh <file.dump>`
      and `s3-backup restore latest --dry-run` (`pg-restore.sh` asks you to type the database
      name, verifies the `.sha256` and restores in one transaction; stop the services
      using that database first). Both volumes live on the same host:
      copying them elsewhere is the operator's choice.
- [ ] Warehouse/DuckDB: `WAREHOUSE_DATA_DIR` holds one `<tenant-hash>.duckdb` per
      tenant (datasets, rows, ETL job/checkpoint metadata). No automated backup job
      exists yet. Safe operator backup: stop `warehouse`, run
      `CHECKPOINT` on each file (or let the clean shutdown flush the WAL), copy the
      volume while the service is stopped, then restart. Restore is the reverse:
      stop the service, replace the files, start, and verify
      `GET /v1/warehouse/pipeline/status`. Do not copy a live writable DuckDB file.
- [ ] Object storage: set `STORAGE_BACKEND=s3` plus `STORAGE_S3_*` credentials (they are
      also the SeaweedFS identity, `docs/object-storage.md`).
- [ ] Lakehouse: set `LAKEHOUSE_CATALOG_URI` (Postgres with the BSD `pg8000`
      driver), `LAKEHOUSE_WAREHOUSE=s3://<bucket>/lakehouse`, and
      `LAKEHOUSE_S3_*` service credentials. Keep the same bucket in
      `s3-backup`; enforce object-store quota/alerts and schedule snapshot/orphan
      cleanup. Do not point it at a tenant prefix.
- [ ] IAM: set `IAM_MFA_ENCRYPTION_KEY` (`openssl rand -hex 32`) before users enrol MFA;
      keep `IAM_LOGIN_MAX_FAILURES`/`IAM_LOGIN_LOCKOUT_SECONDS` at their defaults or stricter.
      Compose now passes this key. Existing seals made with the legacy
      JWT-derived key remain readable, so enabling it does not lock out enrolled
      users; new seals use the dedicated key.
- [ ] Notifications: set `DATABASE_URL`, `NOTIFICATIONS_QUEUE_URL`,
      `NOTIFICATIONS_EMAIL_RELAY_URL`/`_SMS_`/`_PUSH_` as needed; the service
      refuses to boot without the DB, internal secret and CORS origin
      (`docs/notifications.md`).
- [ ] Valkey AOF already on in compose; on K8s use a Valkey/Redis-protocol chart with persistence (Valkey loads Redis RDB/AOF in place).
- [ ] **Upgrading a running Redis deployment to Valkey** (in place, no data loss):
      the compose service is now `valkey` (`valkey/valkey:8-alpine`) but it keeps
      the `redisdata` volume and the `redis://` URL scheme, so Valkey loads the
      existing AOF on boot. Sequence: `docker compose stop valkey` (or `redis` on
      the old file) → `docker compose up -d valkey` → verify
      `docker compose exec valkey valkey-cli dbsize` and
      `GET /health` on queue/faststore/stream (`backend` stays `"redis"` because
      that names the wire protocol). Keep `REDIS_URL`/`*_REDIS_URL` in `.env`
      during a rolling deploy: images built before this release only read the
      legacy names, and both point at the same instance.
- [ ] Database schema is managed by Drizzle migrations in `apps/*/drizzle/`.
      Services apply their own migrations at startup under a per-service
      advisory lock and migration journal (`drizzle.__drizzle_migrations_*`).
      `infra/postgres/init.sql` is bootstrap-only (extensions + the migration
      journal schema); table/index DDL and the demo seed live in migrations.
      Back up the database before the
      first deploy of a schema-changing release, and review generated SQL.
- [ ] Migration journals are service-specific because all services share one
      database. Do not point multiple services at the same journal, and do not
      edit migrations that have already been applied.
- [ ] The service DB role can create/alter tables, indexes and the `drizzle`
      schema (startup migrations need DDL rights), or migrations are pre-applied
      once with a privileged role before the service rollout.

## 4. Operations

- [ ] Stream/warehouse/lakehouse/inference/storage/notifications are included in
      `docker-compose.prod.yml` and `infra/k8s/base/all.yaml`, and `/ready` probes
      them when their URLs are configured.
- [ ] `restart: unless-stopped` is already set for every long-lived compose service;
      K8s has liveness/readiness (see `infra/k8s/base/all.yaml`). Alert when `/ready` → 503.
- [ ] Pin image digests for releases (`synapseone/*:0.1.0` → digest), never `latest` for external engines.
- [ ] Centralized logs (default json-file driver; move to Loki/ELK when needed) + keep `x-request-id`.
- [ ] `audit_log` Postgres retention under heavy authorize traffic: set
      `AUDIT_RETENTION_DAYS` (e.g. `180`) — the IAM service purges hourly by
      itself (see `docs/configuration.md`). External cron `DELETE` only needed
      for custom windows.
- [ ] Monitoring: confirm Prometheus scrapes gateway/PG/Valkey (`/targets` all up)
      and the `GatewayDown`/`PostgresDown`/`ValkeyDown` alerts are visible
      (see `docs/monitoring.md`). The Prometheus port stays internal in prod
      (port-forward only).
- [ ] Periodic `npm audit`; track advisories recorded in `SECURITY.md`.

## 5. Upgrades

- [ ] Read `CHANGELOG.md` + `ROADMAP.md` before moving to a new tag; run
      `tests/e2e/api-check.sh` after every upgrade.
