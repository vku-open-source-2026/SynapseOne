# SynapseOne Console (management UI)

An AWS-Console-style admin UI for the Tier-1 PaaS: service-based sidebar navigation,
Org/Account switcher, IAM CRUD, authorize simulator, workflows, audit log.

- Stack: React 18 + Vite + Tailwind (Poppins, `#4FACFE → #00F2FE` gradients,
  `#f6f7fb` background, white `rounded-3xl` cards).
- Auth: dev sign-in (email+org), SSO via OIDC (`/oidc/callback` round-trip), or API key;
  sessions live in localStorage. All API calls go straight to the gateway (CORS open
  by default) with Bearer / `X-API-Key`.

MFA is disabled by default in the current Compose/K8s configuration
(`SYNAPSEONE_MFA_ENABLED=false`). The Security page explains the disabled state
and no TOTP/step-up prompt is shown. Set the switch to `true` on both IAM and
Console to re-enable it.

## Theme

Light mode is the default for fresh visitors. The selected `light`, `dark`, or
`system` choice is persisted in localStorage under `synapseone.theme` and mirrored
to a same-name cookie. Console and public routes share the same provider; the
parent-domain cookie also keeps `synapseone.space` and `cloud.synapseone.space`
in sync. Same-origin tabs update through the `storage` event and re-read the
bridge when focused.

## Run

```bash
# together with the platform (console on :3000)
docker compose up -d --build postgres valkey s3 iam workflow gateway console
# open http://localhost:3000 → sign in demo@acme.local / org acme
```

Change the port/backend host:

```bash
CONSOLE_HOST_PORT=13000 SYNAPSEONE_PUBLIC_BASE_URL=http://localhost:18080 \
GATEWAY_HOST_PORT=18080 docker compose up -d --build console gateway ...
```

`SYNAPSEONE_PUBLIC_BASE_URL` **must be a browser-reachable URL** (not a docker service
name) — the container injects it into `config.js` at startup
(`apps/console/docker-entrypoint.sh`). `CONSOLE_APP_URL` is the canonical app host used
for cross-domain sign-in redirects (see multi-domain deploys in `infra/prod/`).

## SSO sign-in

`GET /v1/auth/oidc/start?org=<slug>` returns an `authorizeUrl`; after the IdP
redirects back to `/oidc/callback?code&state`, the page POSTs the single-use code to
`/v1/auth/oidc/callback`, stores the minted tokens and lands on `/dashboard`. Tokens
never appear in the URL.

For this to work, `OIDC_REDIRECT_URI` must point at the Console page, e.g.
`https://cloud.example.com/oidc/callback` (not the API endpoint).

## Frontend dev

```bash
cd apps/console
npm install
npm run dev   # :3000, /api proxies to localhost:8080 when needed
```

## Pages

Dashboard (two tabs: **Usage & Requests** — org-wide request/feature telemetry
with KPI cards, a success/error timeline, feature usage breakdown, top API
endpoints, method/status/feature/search filters, a paged request log and a
per-request detail modal (status, error, latency, request id with copy, caller,
feature, path); **System & Health** — inventory: orgs/accounts/users/workflows/
recent executions, current context + shared org/account picker, gateway +
IAM/workflow/AI health from aggregate /ready, recent activity with
skeletons/empty/error states) ·
Organizations · Accounts · Users (create, rename, retire/reactivate) · Roles ·
Policies (JSON editor + dry-run) · API Keys · Service Accounts (mint token and
role assignment) · Search (`/search`: full-text, semantic and
hybrid modes, collection/limit filters, relevance results, facets, index status and
reindex) · Synapse Warehouse (`/warehouse`: datasets, SQL runner, ETL jobs) ·
Lakehouse (`/lakehouse`: namespaces, Iceberg tables, append, snapshots/time
travel, schema evolution, quotas, namespace delete) · Notifications (queue, inspect,
cancel, retry failed/dead, recipient preferences) · SynapseBase outbox visibility and
collection stats · Workflows (built-in engine: templates + blank +
duplicate with fresh webhook path + visual drag-and-drop editor grouped by
Triggers/Actions/Logic/Utils with per-type forms (highlighted code editor,
credential picker, webhook auth/rate/idempotency, cron timezone, retry/timeout,
disable toggle), undo/redo, live cycle/self-loop/
dangling/duplicate validation blocking Save, true/false edge labels, test-run with
sample input + per-node status/input/output + history, activate/deactivate/execute +
webhook URL + next-run display + executions with status filter and per-node I/O +
cancel queued/paused runs + pending human-task approve/reject + import/export +
delete) · Warehouse ETL supports batch/stream/Base→Lakehouse and authorized
OCS CSV/JSONL/Parquet preview/import · Authorize (simulator + live authorize) · Audit Log.
**Accounts** rows show active/retired status and offer org-admin
retire/reactivate. **Security** (`/security`): turn on two-factor authentication (shows the TOTP secret
and `otpauth://` link, confirms with a code, then shows 10 recovery codes once),
replace recovery codes or turn MFA off. **Digital Signatures** (`/signing`): create,
rotate and revoke organization signing keys (private keys stay inside IAM), review the
immutable signature log with payload hashes and RFC 3161 timestamp status, and re-verify
envelopes against the stored payload hash. Key lifecycle needs Organization Administrator.
**Users** rows also offer *Reset MFA* and
*Unlock sign-in*, make/remove org administrator and password-safe activation codes
for org administrators. When an account has MFA, the Login page asks
for the authenticator code (or a recovery code) after the email step.
Public pages: Landing (`/`, install instructions), API Docs (try-it explorer +
auth-gated AI chatbot bubble), Docs (SDK/CLI snippets), Login, OIDC callback.
Signed-in users get the sidebar layout on API Docs/Docs too.

The header carries a Google-Cloud-style organization/account picker backed by a
shared `ScopeProvider` — changing it re-filters every page instantly. Usage
analytics are the exception: the Dashboard keeps them org-wide because login
JWTs only carry an `org` claim, so per-account filtering would hide every
user-session request. A route-level
`ErrorBoundary` turns render failures into a recovery card (reload/dashboard)
instead of a white screen.

## Platform Super Admin (`/admin`)

A separate, cross-tenant control plane reuses the same React/Tailwind design
system but has its own `AdminLayout`, `AdminSidebar`, `AdminTopbar` and
`PlatformGuard`. It is not linked from the tenant console and requires a user
JWT to obtain a short-lived platform token (`kind=platform-admin`); a fresh TOTP
code is added only when `SYNAPSEONE_MFA_ENABLED=true`. The six modules are
Overview, Organizations, Users & Access, Service Health, Usage, and Audit &
Security, plus owner-only Platform Admins. Organization creation, account
creation, user actions and admin grants require a fresh single-use step-up proof
only when MFA is enabled. Platform tokens are rejected on tenant APIs; API keys
cannot open this console. Invited users activate from `/register`.
See [`platform-superadmin.md`](platform-superadmin.md).
