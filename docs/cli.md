# `synapseone` CLI — one install for every SynapseOne service (Node 18+)

Apache-2.0. Part of [SynapseOne](../README.md) Tier-1 PaaS. Platform commands use
Node's built-in `fetch`; the outbound Tunnel connector bundles the pinned `ws`
runtime dependency. Install once and use the same `synapseone` binary for the
control plane, every data service, SynapseDNS, Synapse Tunnel and SynapseTSA.

## Service coverage

Every deployed product service has first-class commands. The generic `call`
escape hatch remains available for new endpoints, but it is not required for
normal operation.

| Service | Gateway namespace | CLI command group |
| --- | --- | --- |
| Gateway & Ops | `/health`, `/ready` | `health` |
| IAM / auth | `/v1/auth`, `/v1/orgs`, `/v1/accounts`, `/v1/users`, `/v1/roles`, `/v1/policies`, `/v1/keys`, `/v1/service-accounts`, `/v1/audit`, `/v1/usage`, `/v1/scim` | `login`, `mfa`, `refresh`, `logout-all`, `verify`, `use-key`, `whoami`, `orgs`, `accounts`, `users`, `roles`, `policies`, `managed-policies`, `org-admin`, `sessions`, `attach`, `detach`, `assign`, `unassign`, `authz`, `sim`, `audit`, `keys`, `sa`, `credentials`, `usage`, `scim` |
| SynapseTSA / digital signatures | `/v1/signing` | `signing` |
| Workflow | `/v1/workflows`, `/v1/executions`, `/v1/templates`, `/webhook/*` | `workflows`, `executions`, `templates`, `webhook` |
| Workflow runners | `/v1/workflow-runners` | `runners` |
| Human tasks | `/v1/human-tasks` | `human-tasks` |
| Secrets | `/v1/secrets` | `secrets` |
| SynapseBase | `/v1/base` | `base` |
| SynapseSearch | `/v1/search` | `search` |
| SynapseLDS | `/v1/lds` | `lds` |
| Synapse Faststore | `/v1/faststore` | `faststore` |
| SynapseQueue | `/v1/queue` | `queue` |
| SynapseStream | `/v1/stream` | `stream` |
| SynapseOCS | `/v1/ocs`, `/v1/storage` | `ocs` |
| SynapseNotifications | `/v1/notifications` | `notifications` |
| Synapse Inference | `/v1/inference`, `/v1/inference-jobs` | `inference` |
| Synapse AI assistant | `/v1/ai` | `ai` |
| Synapse Warehouse | `/v1/warehouse` | `warehouse` |
| Synapse Lakehouse | `/v1/lakehouse` | `lakehouse` |
| SynapseDNS | `/v1/dns` | `dns` |
| Synapse Tunnel | `/v1/tunnel` | `tunnel` |
| Any other route | — | `call` |

The Console is a browser UI and is not managed by the CLI. Platform-only
`/v1/platform/*` operator flows use a separate step-up session in the Console.

## Install

### One-line installer (recommended)

```bash
curl -fsSL https://synapseone.space/install.sh | sh
```

### From npm registry

```bash
npm install -g @synapseone/cli@latest
```

### Run without installing

```bash
npx -y @synapseone/cli@latest --help
```

### From source

```bash
# Run directly
node tools/cli/bin/synapseone.js --help

# Or link globally
npm link ./tools/cli
# then call `synapseone ...` anywhere
```

## Quick start

```bash
# Defaults to https://api.synapseone.space (or pass --base http://localhost:8080 for local dev)
synapseone login --email demo@acme.local
synapseone orgs
synapseone accounts create prod Production
synapseone authz <user-id> workflow:Execute "*" --context team=etl
synapseone workflows create --template webhook-to-log --name demo
synapseone audit --limit 20

# Data plane
synapseone faststore set cache:demo --value '{"ok":true}' --ttl 300
synapseone queue send emails --payload '{"to":"a@b.c"}'
synapseone stream publish telemetry --payload '{"value":25.4}'
synapseone ocs put city-assets map.png --file ./map.png
synapseone notifications send a@b.c --channel email --subject Hi --body Hello

# Edge
synapseone dns zones create example.com --nameserver ns1.example.com
synapseone dns records create example.com --type A --name www --address 203.0.113.10
synapseone tunnel http 3000 --subdomain myapp -d

# Trusted evidence
synapseone signing keys create evidence --algorithm ed25519
synapseone signing sign --key-name evidence --payload '{"invoice":42}' --purpose invoice:42
```

For local container development: add `--base http://localhost:8080` (or
`export SYNAPSEONE_BASE_URL=http://localhost:8080`).

MFA is disabled by default in the current deployment. If an operator sets
`SYNAPSEONE_MFA_ENABLED=true`, enrolled accounts can use
`synapseone login --email … --password … --code 123456`.
Manage it with `synapseone mfa status|setup|enable|recovery-codes|disable`
(org admins: `mfa reset|unlock <user-id>`).

## Configuration

### Base URL resolution

The CLI resolves the base URL in this order (first match wins):

1. `--base <URL>` flag
2. `$SYNAPSEONE_BASE_URL` environment variable
3. `baseUrl` in `~/.synapseone/config.json`
4. `https://api.synapseone.space` (default — the API gateway, not the console host)

### Auth resolution

The CLI resolves credentials in this order (first match wins):

1. `--token <jwt>` / `--apikey <key>` flags
2. `$SYNAPSEONE_TOKEN` / `$SYNAPSEONE_API_KEY` environment variables
3. `token` / `apiKey` in `~/.synapseone/config.json`

> **Security note:** Prefer env vars or the config file over `--token`/`--apikey`
> flags, since flags are visible via `ps` and shell history.

### Config file

`synapseone login` and `synapseone use-key` save credentials to
`~/.synapseone/config.json` (file permissions `0600`, owner-only). The refresh
token is also stored for `refresh` / `logout-all` reuse.

```bash
# Show saved config (secrets are redacted)
synapseone config
```

### Global flags

| Flag | Description |
|---|---|
| `--base <URL>` | Override base URL |
| `--token <jwt>` | Bearer token |
| `--apikey <key>` | API key |
| `--json` | Output raw JSON (script-friendly) |
| `--context k=v` | Authorization context key-value (repeatable) |
| `--file <path>` | Read a JSON body (or a binary object for `ocs put` / `ocs part`) |
| `--data <json\|path>` | Inline JSON or JSON file for bodies/payloads (alias: `--input`) |
| `--input <json\|path>` | Same as `--data` |
| `--value <json\|text>` | Value for faststore/queue/stream/secrets operations |
| `--value-file <path>` | Read a literal string value from a file (secrets, credentials) |
| `--text <string>` | Plain text value (TXT records, notification/template text) |
| `--payload <json\|text>` | Queue/stream event payload; JSON payload for `signing sign` |
| `--payload-text <text>` | Sign/verify a UTF-8 text payload |
| `--payload-base64 <base64>` | Sign/verify exact base64-decoded bytes |
| `--payload-file <path>` | Sign/verify the exact bytes in a file (sent as base64) |
| `--payload-hash sha256:<hex>` | Sign/verify a pre-computed SHA-256 digest |
| `--ttl <seconds>` | TTL for faststore keys, DNS records, locks and queue visibility |
| `--output <path>` | Write binary `ocs get` output to a file |
| `--limit <N>` / `--offset <N>` | Pagination |
| `--name <name>` | Name for create/update operations |
| `--template <name>` | Workflow template name |
| `--email <email>` | Email for login |
| `--org <slug>` | Org slug or org id, depending on the command |
| `--account <id>` | Account id, depending on the command |
| `--label <label>` | Label/name |
| `--scope <s>` | Secret scope (`tenant`\|`account`\|`workflow`) |
| `--timeout <MS>` | Request timeout (default 30000) |
| `--max-redirects <N>` | Redirect budget (default 10) |
| `--trusted-redirect-origin <URL>` | Allow a cross-origin redirect (repeatable) |

## Redirects, timeouts and response limits

- Redirects are handled manually. Same-origin redirects keep the
  `Authorization`/`X-API-Key` headers. Cross-origin redirects are refused unless
  the target origin is passed with `--trusted-redirect-origin` (or listed in
  `SYNAPSEONE_TRUSTED_REDIRECT_ORIGINS`); trusted hops are followed **without**
  credentials. Other cross-origin redirects fail before contacting the target.
- `--timeout MS` (or `SYNAPSEONE_TIMEOUT_MS`, default 30000) covers connection,
  headers and body reads, so a stalled body exits non-zero instead of hanging.
  `--max-redirects N` / `SYNAPSEONE_MAX_REDIRECTS` defaults to 10.
- JSON responses are capped at 8 MiB and binary downloads at 128 MiB. Override
  with `SYNAPSEONE_MAX_JSON_BYTES` / `SYNAPSEONE_MAX_BINARY_BYTES`; `0` disables
  a cap. Overflow is an explicit error, never a silently truncated file.
- The gateway does not redirect normal API routes; use the canonical HTTPS base
  URL instead of relying on an HTTP→HTTPS redirect (cross-origin, so it is
  unauthenticated even when trusted).

## Commands

### Gateway health

```bash
synapseone health            # GET /health
synapseone health --ready    # GET /ready: per-upstream table; exit 3 when degraded
synapseone health --ready --json
```

A 2xx HTML response (wrong `--base`, e.g. the console host) is rejected with a
clear error instead of printing the SPA.

### Auth and session

#### `login`

```bash
synapseone login --email <email> [--org <slug>] [--password <pw>] [--code <123456> | --recovery-code <code>] [--base <url>]
```

Signs in and saves the token + refresh token. Without `--password` it uses the
dev login (disabled when `IAM_ALLOW_DEV_LOGIN=false`). When MFA is enabled and
the account is enrolled, pass the authenticator code or a recovery code.

```bash
synapseone login --email demo@acme.local
synapseone login --email alice@acme.local --org acme --password '...' --code 492039
```

#### `mfa`

Available only when `SYNAPSEONE_MFA_ENABLED=true`; the current deployment
returns `403 mfa_disabled` for self-service MFA mutations.

```bash
synapseone mfa [status]                      # enabled? recovery codes left
synapseone mfa setup                         # prints the secret + otpauth:// URL
synapseone mfa enable <code>                 # turns MFA on, prints 10 recovery codes once
synapseone mfa recovery-codes <code>         # replaces the recovery codes
synapseone mfa disable --code <code>         # or --recovery-code <code>
synapseone mfa reset <user-id>               # org admins: lost device
synapseone mfa unlock <user-id>              # org admins: clear a sign-in lockout
```

One-time secrets (TOTP secret, recovery codes, new API keys) are written once to
stdout, never to a log.

#### `refresh` / `logout-all` / `logout`

```bash
synapseone refresh [refresh-token]           # rotate the access token
synapseone logout-all [refresh-token]        # revoke ALL sessions of the token owner
synapseone logout                            # clear saved credentials
```

`refresh` and `logout-all` use `$SYNAPSEONE_REFRESH_TOKEN` or the config file
when no argument is given.

#### `verify` / `use-key` / `whoami` / `config`

```bash
synapseone verify                            # check the current Bearer token or API key
synapseone use-key <api-key>                 # save an API key instead of a token
synapseone whoami                            # GET /v1/auth/me
synapseone config                            # show saved config with secrets redacted
```

#### `sessions`

```bash
synapseone sessions [list]                   # your refresh-token sessions
synapseone sessions revoke <session-id>
```

### Organizations

```bash
synapseone orgs [list]
synapseone orgs create <slug> [name]
synapseone orgs get <org-id>
synapseone orgs update <org-id> <display-name>
synapseone orgs quotas <org-id>
```

```bash
synapseone orgs create acme2 "ACME 2"
synapseone orgs quotas org_abc123
```

### Accounts

```bash
synapseone accounts [org] [list]
synapseone accounts create [org] <slug> [name]
synapseone accounts get <account-id>
synapseone accounts update <account-id> <display-name>
synapseone accounts retire <account-id>
synapseone accounts reactivate <account-id>
```

If no org is given, `accounts` uses the first available org. `retire` is
reversible with `reactivate`; revoked credentials are not restored.

```bash
synapseone accounts create prod Production
synapseone accounts create my-org prod Production
synapseone accounts retire acc_abc123
```

### Users

```bash
synapseone users [org] [list]
synapseone users create <org> <email> [name]
synapseone users update <user-id> <display-name>
synapseone users policies <user-id>          # effective policy documents
synapseone users roles <user-id>             # assigned roles
```

```bash
synapseone users create my-org alice@acme.local "Alice"
synapseone users policies usr_abc123
```

### Roles

```bash
synapseone roles <account> [list]
synapseone roles create <account> <slug>
synapseone roles update <role-id> <description>
synapseone roles delete <role-id>
```

```bash
synapseone roles create acc_abc123 etl-runner
synapseone roles update rol_abc123 "Nightly ETL only"
```

### Policies and managed policies

```bash
synapseone policies <account> [list]
synapseone policies create <account> <slug> --file <policy.json>
synapseone policies create <account> <slug> --managed ReadOnlyAccess
synapseone policies update <policy-id> [--description D] [--file policy.json]
synapseone policies delete <policy-id>
synapseone managed-policies
```

Example `policy.json`:

```json
{
  "Version": "2012-17-10",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["workflow:Execute"],
    "Resource": ["*"]
  }]
}
```

```bash
synapseone policies create acc_abc123 wf-exec --file policy.json
synapseone managed-policies
```

### Role-policy and user-role attachment

```bash
synapseone attach <role-id> <policy-id>
synapseone detach <role-id> <policy-id>
synapseone assign <user-id> <role-id>
synapseone unassign <user-id> <role-id>
```

```bash
synapseone attach rol_abc123 pol_abc123
synapseone assign usr_abc123 rol_abc123
```

### Organization administrators

```bash
synapseone org-admin <user-id> on|off
```

### Authorization and policy simulation

```bash
synapseone authz <user-id> <action> <resource> [--context k=v]
synapseone sim --file <policy.json> <action> <resource> [--context k=v]
```

`sim --file` can contain a single policy object or an array of policies.

```bash
synapseone authz usr_abc123 workflow:Execute "wf_123" --context team=etl
synapseone sim --file policies.json workflow:Execute "*" --context env=prod
```

### Audit, usage and SCIM

```bash
synapseone audit [--limit <N>] [--actor <id>]
synapseone usage summary [--from ISO] [--to ISO] [--feature base] \
  [--account UUID] [--actor UUID] [--method GET] [--status 200] \
  [--status-class 4xx] [--q TEXT]
synapseone usage events [--from ISO] [--to ISO] [--limit 200] [--offset 0]

synapseone scim tokens
synapseone scim token create [--description okta] [--scopes scim:read,scim:write] [--ttl 86400]
synapseone scim token revoke <id>
```

`audit` is tenant-scoped and returns recent decisions. SCIM tokens are shown
once on create.

### API keys

```bash
synapseone keys create <account> [--name <name>] [--scopes a,b] [--user <user-id>]
synapseone keys list <account>
synapseone keys get <key-id>
synapseone keys rotate <key-id> [--grace <seconds>]
synapseone keys revoke <key-id>
synapseone keys verify <api-key>
```

`create` and `rotate` print the secret once. `rotate` accepts a zero-downtime
grace window (up to 7 days) during which the old key remains valid.

```bash
synapseone keys create acc_abc123 --name ci-deploy --scopes 'workflow:*,*:read'
synapseone keys rotate key_abc123 --grace 86400
```

### Service accounts

```bash
synapseone sa <account> [list]
synapseone sa create <account> <slug>
synapseone sa get <sa-id>
synapseone sa token <sa-id>                  # short-lived JWT, shown once
synapseone sa roles <sa-id>
synapseone sa grant <sa-id> <role-id>
synapseone sa revoke-role <sa-id> <role-id>
```

```bash
synapseone sa create acc_abc123 etl-bot
synapseone sa token sa_abc123
```

### Credentials (PROPOSED — backend in progress)

Account-scoped secrets for workflow nodes. Secrets are encrypted at rest and
**never returned**: `create`/`rotate` take a secret once; `list`/`get` return
metadata only (`{id, name, type, accountId, expiresAt, version}`).
Prefer `--secret-file` (or `$SYNAPSEONE_CREDENTIAL_SECRET`) over `--secret` —
flags leak via `ps` and shell history.

```bash
synapseone credentials create <account> --name <name> \
  --type bearer|basic|apiKey|oauth2 (--secret <S> | --secret-file <path>) [--expires-at <ISO>]
synapseone credentials [list] <account>
synapseone credentials get <credential-id>
synapseone credentials rotate <credential-id> (--secret <S> | --secret-file <path>)
synapseone credentials delete <credential-id>
```

```bash
echo -n 'tok_live_abc' > /tmp/stripe-secret
synapseone credentials create acc_abc123 --name stripe-live --type bearer \
  --secret-file /tmp/stripe-secret --expires-at 2027-01-01T00:00:00Z
synapseone credentials list acc_abc123
```

### Workflows

```bash
synapseone workflows [list]
synapseone workflows create --template <name> [--name <name>]
synapseone workflows create --file <definition.json> [--name <name>]
synapseone workflows get <workflow-id>
synapseone workflows activate <workflow-id>
synapseone workflows deactivate <workflow-id>
synapseone workflows update <workflow-id> [--name <name>] [--file <definition.json>]
synapseone workflows delete <workflow-id>    # rm is an alias
synapseone workflows test-run --file <definition.json> [--input '<json>'|<file>] [--workflow-id <id>]
synapseone workflows exec <workflow-id> [--data '<json>'|<file>] [--file <payload.json>] [--wait] [--timeout <MS>]
```

`workflows create --file` accepts a full body (`{"template": ...}` or
`{"definition": ..., "name": ...}`) or a bare definition. `test-run` executes a
definition without saving it. `exec` sends the workflow input directly and
returns `{queued:true, executionId}` unless `--wait` is used (default wait
timeout 60s).

```bash
synapseone workflows create --template code-transform --name demo-transform
synapseone workflows activate wf_abc123
synapseone workflows exec wf_abc123 --data '{"value":21}' --wait
synapseone templates code-transform --json > def.json
synapseone workflows test-run --file def.json --input '{"value":42}'
```

### Workflow runners

```bash
synapseone runners [list]
synapseone runners options
synapseone runners create --name <name> --account <account-id> \
  [--mode custom|hybrid] [--queue Q] [--scopes S]
synapseone runners get <runner-id>
synapseone runners connection <runner-id>
synapseone runners instances <runner-id>
synapseone runners command <runner-id> [--runner-key <key>]
synapseone runners rm-instance <runner-id> <instance-id>
synapseone runners delete <runner-id>
```

`runners create` mints a scoped API key, registers the runner, and prints a
copy-paste `docker run` command including the key (shown once).
`runners connection` returns `connected: true` once a heartbeat arrives.

```bash
synapseone runners create --name edge-eu --account "$ACCOUNT_ID"
synapseone runners connection <runner-id>
```

### Executions

The engine always returns the envelope `{data: [...]}` for `GET /v1/executions`.
The CLI unwraps it — list output is the plain execution array.

```bash
synapseone executions [list] [--limit <N>] [--offset <N>] \
  [--workflow-id <ID>] [--status success|error|running] \
  [--triggered-by manual|webhook|cron|test] [--include-data]
synapseone executions <execution-id> [--include-data]
```

```bash
synapseone executions list --workflow-id wf_abc123 --status success --limit 20
synapseone executions exe_abc123 --include-data
```

### Templates

```bash
synapseone templates [list]
synapseone templates <name>
synapseone templates <name> --json
```

```bash
synapseone templates webhook-to-log
```

### Human tasks

```bash
synapseone human-tasks [list] [--status pending] [--assignee u1] \
  [--workflow-id wf] [--execution-id exe] [--limit 50]
synapseone human-tasks get <id>
synapseone human-tasks create "Approve deploy" [--description D] [--assignee u1] \
  [--role approver]... [--deadline 2026-12-01T00:00:00Z] \
  [--workflow-id wf] [--execution-id exe] [--node approve] \
  [--data '{"k":"v"}'] [--decision-schema '<json>']
synapseone human-tasks claim <id>
synapseone human-tasks approve <id> [--note "LGTM"] [--decision '<json>']
synapseone human-tasks reject <id> --note "missing rollback plan"
synapseone human-tasks expire <id> [--force]
```

### Webhooks (public, no auth)

`ANY /webhook/:path` triggers the ACTIVE workflow whose webhook node declares
that `path`. No token is needed. The gateway does **not** proxy `/webhook/*` —
point `--base` at the workflow-service origin (default `http://localhost:4002`
for local dev), not the gateway.

```bash
synapseone webhook <path> [--data '{"k":v}'|payload.json] [--file payload.json] \
  [--method POST] [--base http://localhost:4002]
```

```bash
synapseone webhook transform --data '{"value":21}' --base http://localhost:4002
```

### Secrets

Versioned tenant secret vault. Values are never returned by `list`/`get`;
`read` is an explicit, audited operation.

```bash
synapseone secrets [list]
synapseone secrets create stripe --value-file ./secret.txt \
  [--description 'Stripe live key'] [--scope tenant|account|workflow] [--account <id>]
synapseone secrets get stripe
synapseone secrets read stripe [--secret-version 2]
synapseone secrets rotate stripe --value-file ./new.txt [--grace 86400]
synapseone secrets revoke stripe [--secret-version 2]
synapseone secrets delete stripe
```

### SynapseBase

Collections, documents, change feed, property graph, GeoJSON/GIS, vector
similarity and hybrid queries.

```bash
# Collections
synapseone base collections [list]
synapseone base collections create <name> [--description D] [--mapping '<json>'|--file <json>]
synapseone base collections get <name>
synapseone base collections update <name> [--name NEW] [--description D] [--mapping '<json>'|--file <json>]
synapseone base collections stats <name>
synapseone base collections delete <name>

# Documents
synapseone base documents list <col> [--limit 20] [--offset 0] [--as data|object] [--with-total]
synapseone base documents insert <col> [--id <id>] (--file doc.json | --data '{"k":"v"}')
synapseone base documents get <col> <id> [--as data|object]
synapseone base documents update <col> <id> (--file patch.json | --data '{"k":"v"}') \
  [--if-version N] [--replace] [--merge]
synapseone base documents increment <col> <id> --field views [--by 1] [--if-version N]
synapseone base documents batch <col> --file operations.json
synapseone base documents delete <col> <id> [--if-version N]

# Change feed
synapseone base changes <col> --since <ISO> [--after <eventId>] [--limit 100] [--as data|object]

# Property graph
synapseone base graph nodes <col> --file nodes.json
synapseone base graph edges <col> --file edges.json
synapseone base graph get <col> <node-id> [--depth 1] [--limit 200]
synapseone base graph query <col> --file query.json
synapseone base graph stats <col>
synapseone base graph delete <col> <node-id>

# GeoJSON / PostGIS
synapseone base geo features <col> [--bbox minLon,minLat,maxLon,maxLat] [--limit 200]
synapseone base geo add <col> --file features.json
synapseone base geo near <col> --lat <deg> --lng <deg> --radius <metres> [--limit 200]
synapseone base geo within <col> --file geometry.json [--limit 200]
synapseone base geo stats <col>
synapseone base geo delete <col> <feature-id>

# Vector and structured queries
synapseone base vector-search <col> --vector '[0.1, 0.2, 0.3]' \
  [--limit 10] [--metric cosine|l2|ip] [--where '{"category":"tech"}']
synapseone base vector-search <col> --query "authentication guide" [--limit 5]
synapseone base query <col> (--file query.json | --data '{"where":{"type":{"eq":"guide"}},"limit":10}')
```

Raw document objects are wrapped as `{"data": {...}}` automatically. A body
that already contains `data` or `object` is sent unchanged. `--replace` uses
`PUT`; the default update uses `PATCH` (deep merge, optional `unset`).

### SynapseSearch

```bash
synapseone search "<query>" [--mode fulltext|semantic|hybrid] \
  [--collection kb] [--limit 20] [--cursor C] [--filter status=published]
synapseone search reindex [--collection kb]... [--max-per-collection 50000]
synapseone search status
```

`--filter k=v` is repeatable; `--filters '{"status":"published"}'` accepts a
JSON object or file.

### Linked Data (SynapseLDS)

Publish licensed NGSI-LD open data. Reserved attribute names (id, type,
`@context`, `internalId`, `tenantId`, …) are rejected with
`400 reserved_attribute`; unregistered fields are stored but never exported
(default deny — register them with `public` visibility first). `_core` metadata
never appears in any response.

```bash
synapseone lds licenses
synapseone lds datasources list [--org <orgId>] [--account <accountId>]
synapseone lds datasources create --name "Business Registry" --entity-type Organization \
  --license CC-BY-4.0 [--slug business-registry] \
  [--context https://data.example.vn/context/organization.jsonld]... [--visibility internal|public]
synapseone lds datasources get <id>
synapseone lds datasources update <id> [--license ODbL-1.0] [--name N] [--visibility public|internal]
synapseone lds datasources delete <id>
synapseone lds attributes list <id>
synapseone lds attributes set <id> --file attributes.json   # [{name, ngsiLdType, visibility}]
synapseone lds ingest <id> --file record.json               # {"id":"55001","name":"ACME"}
synapseone lds entities <id> [--limit 20] [--offset 0] [--visibility public|restricted]
synapseone lds entity <id> <entityId>
synapseone lds stats <id>
```

`entities`/`entity` print pretty NGSI-LD JSON. The export read surface
(`lds licenses`, `lds entities`, `lds entity`) is public open data: without any
login it serves the public projection. `--visibility restricted` needs a
same-tenant session (other tenants get `404`; no token + restricted → `401`).

### Synapse Faststore

Tenant-scoped cache with Redis-compatible primitives. Values are JSON when
`--value` parses as JSON, otherwise the literal string. TTLs are seconds.

```bash
# Key/value
synapseone faststore stats
synapseone faststore keys [--prefix cache:] [--limit 100] [--cursor 0]
synapseone faststore get cache:demo
synapseone faststore set cache:demo --value '{"ok":true}' --ttl 300 [--if-not-exists|--if-exists]
synapseone faststore del cache:demo
synapseone faststore ttl cache:demo
synapseone faststore expire cache:demo --ttl 60
synapseone faststore incr page:views --by 1 --ttl 3600
synapseone faststore batch --file batch.json

# Hashes
synapseone faststore hashes set session --data '{"u1":"alice"}'
synapseone faststore hashes set session u1 --value alice
synapseone faststore hashes get session [u1]
synapseone faststore hashes del session [u1]
synapseone faststore hashes incr session u1 --by 1
synapseone faststore hashes len session

# Lists
synapseone faststore lists range jobs [--start 0] [--stop -1]
synapseone faststore lists push jobs --values a,b [--side left|right] [--ttl 300]
synapseone faststore lists pop jobs [--side left|right] [--count 1]
synapseone faststore lists trim jobs --start 0 --stop 99
synapseone faststore lists len jobs
synapseone faststore lists del jobs

# Sets
synapseone faststore sets members tags
synapseone faststore sets add tags --members a,b [--ttl 300]
synapseone faststore sets remove tags --members a
synapseone faststore sets contains tags --value a
synapseone faststore sets card tags
synapseone faststore sets del tags

# Sorted sets
synapseone faststore zsets add leaderboard --members alice,bob --score 10
synapseone faststore zsets add leaderboard --data '[{"member":"alice","score":10}]'
synapseone faststore zsets range leaderboard [--start 0] [--stop -1] [--with-scores] [--rev]
synapseone faststore zsets score leaderboard alice
synapseone faststore zsets rank leaderboard alice [--rev]
synapseone faststore zsets incr leaderboard alice --by 5
synapseone faststore zsets remove leaderboard --members alice
synapseone faststore zsets card leaderboard

# Distributed locks
synapseone faststore locks acquire deploy:prod --ttl 30 --wait-ms 5000
synapseone faststore locks extend deploy:prod <token> --ttl 30
synapseone faststore locks release deploy:prod <token>
```

### SynapseQueue

Queues with delayed/deduplicated publish, visibility timeouts, receipts, dead
letters and replay.

```bash
synapseone queue [list]
synapseone queue create emails --max-attempts 5 --visibility-timeout 30
synapseone queue get emails
synapseone queue stats emails
synapseone queue purge emails
synapseone queue delete emails

# Publish
synapseone queue send emails --payload '{"to":"a@b.c"}' \
  [--delay 60] [--dedupe-key K] [--max-attempts 3] [--header k=v] [--id ID]
synapseone queue send-batch emails --file messages.json

# Consume → receipt → ack/nack/heartbeat
synapseone queue consume emails [--count 10] [--wait-seconds 20] \
  [--visibility-timeout 30] [--consumer worker-1]
synapseone queue ack emails <receipt> [<receipt>...]
synapseone queue nack emails <receipt> [--no-requeue] [--delay 30] [--error "boom"]
synapseone queue heartbeat emails <receipt> [--visibility-timeout 60]

# Inspect and repair
synapseone queue peek emails [--limit 20] [--ready]
synapseone queue dead emails [--limit 20]
synapseone queue replay emails <message-id> [--delay 0] [--reset-attempts]
synapseone queue rm-dead emails <message-id>
```

`queue consume` prints the `receipt` verbatim (not truncated) so it can be
passed straight to `ack`/`nack`.

### SynapseStream

Append-only event topics with consumer groups.

```bash
synapseone stream [topics]
synapseone stream create telemetry [--max-len 100000] [--retention-ms 86400000] [--min-id 0-0]
synapseone stream get telemetry
synapseone stream stats telemetry
synapseone stream delete telemetry

synapseone stream publish telemetry --payload '{"value":25.4}' \
  [--key sensor-1] [--header k=v] [--id event-1]
synapseone stream publish-batch telemetry --file events.json
synapseone stream read telemetry [--from-id 0-0] [--count 100] [--block-ms 5000]
synapseone stream range telemetry [--start -] [--end +] [--count 100]

synapseone stream group create telemetry workers [--start-id '$']
synapseone stream group read telemetry workers [--consumer w1] [--count 10] \
  [--block-ms 5000] [--auto-ack]
synapseone stream group ack telemetry workers <event-id>...
synapseone stream group delete telemetry workers
```

### SynapseOCS

Object storage with buckets, binary upload/download, presigned URLs and
multipart uploads.

```bash
synapseone ocs buckets [--stats]
synapseone ocs bucket create city-assets [--quota-bytes 1073741824]
synapseone ocs bucket get city-assets
synapseone ocs bucket stats city-assets
synapseone ocs bucket delete city-assets

synapseone ocs ls city-assets [--prefix maps/] [--delimiter /] [--limit 100] [--cursor C]
synapseone ocs put city-assets maps/a.png --file ./a.png [--content-type image/png]
synapseone ocs put city-assets notes/readme.txt --data 'hello'
synapseone ocs get city-assets maps/a.png [--output ./a.png]
synapseone ocs head city-assets maps/a.png
synapseone ocs rm city-assets maps/a.png
synapseone ocs copy city-assets src.txt dst.txt [source-bucket]
synapseone ocs presign city-assets maps/a.png [--method GET] [--expires 3600]

# Multipart
synapseone ocs uploads create city-assets big.bin
synapseone ocs part city-assets 1 big.bin --upload-id <id> --file part1.bin
synapseone ocs uploads complete city-assets <id> big.bin --file parts.json
synapseone ocs uploads abort city-assets <id> big.bin
```

Without `--output`, `ocs get` writes the object bytes to stdout (safe for
pipes: `synapseone ocs get b key | jq .`).

### SynapseNotifications

Outbox-backed email/SMS/push/webhook notifications with templates, retries and
preferences.

```bash
synapseone notifications [list] [--status queued] [--limit 50]
synapseone notifications get <id>
synapseone notifications cancel <id>
synapseone notifications retry <id>

synapseone notifications send a@b.c --channel email --subject Hi --body Hello \
  [--data '{"name":"Lan"}'] [--idempotency-key K]
synapseone notifications send --to +84901234567 --channel sms --body '...'
synapseone notifications send --to https://example.com/hook --channel webhook --body '...'

# Templates
synapseone notifications templates [list] [--q TEXT] [--limit 50]
synapseone notifications templates create --slug welcome --name "Welcome" \
  --subject "Hello {{name}}" --body-file ./welcome.txt
synapseone notifications templates get <template-id>
synapseone notifications templates update <template-id> [--name N] [--subject S] [--body B]
synapseone notifications templates preview <template-id> --data '{"name":"Lan"}'
synapseone notifications templates delete <template-id>

# Preferences
synapseone notifications prefs get a@b.c
synapseone notifications prefs set a@b.c --channels email,sms [--unsubscribed]
synapseone notifications unsubscribe a@b.c
```

### Synapse Inference

```bash
synapseone inference health
synapseone inference chat "summarize the incident" \
  [--system "You are a terse SRE"] [--model <model>] [--temperature 0.7] [--max-tokens 1024]
synapseone inference chat --file request.json
synapseone inference embeddings "authentication guide" [--model <model>] [--dimensions 384]
synapseone inference decision --state "..." \
  --questions '{"intent":{"type":"choice","instructions":"Pick one","criteria":{"billing":"billing issue","tech":"technical issue"}}}'
synapseone inference route --input "payment failed" \
  --choice billing="billing question" --choice tech="technical issue"

synapseone inference jobs [list] [--status success] [--limit 20]
synapseone inference jobs get <id>
synapseone inference jobs submit --job-type chat --file payload.json \
  [--queue inference] [--wait] [--timeout-ms 120000]
```

`inference chat` prints only the assistant message by default; `--json` prints
the full OpenAI-compatible response.

### Synapse AI assistant

```bash
synapseone ai agent "What changed in the last deploy?" [--history '[{"role":"user","text":"..."}]']
```

The assistant uses the decision model to select an endpoint and an LLM to draft
path parameters and a JSON body. It is guidance only; review before executing.

### Synapse Warehouse

```bash
synapseone warehouse datasets
synapseone warehouse dataset create incidents \
  --column id:string --column severity:string --column opened_at:timestamp \
  [--description D] [--mode batch|stream] [--stream-topic telemetry]
synapseone warehouse dataset get <id>
synapseone warehouse dataset update <id> [--name N] [--description D]
synapseone warehouse dataset rows <id> --file rows.json
synapseone warehouse dataset delete <id>

synapseone warehouse query --sql 'SELECT severity, count(*) FROM incidents GROUP BY 1' [--limit 200]
synapseone warehouse templates

synapseone warehouse jobs
synapseone warehouse job create nightly --dataset incidents --mode batch \
  --sql 'SELECT * FROM incidents' [--write-mode append|replace]
synapseone warehouse job create ingest --dataset incidents --mode stream \
  --stream-topic telemetry [--stream-group g] [--batch-size 100] [--interval-ms 1000]
synapseone warehouse job get|run|pause|resume|delete <id>
synapseone warehouse job update <id> --name N
synapseone warehouse etl-batch --dataset incidents --sql '...' [--name N] [--write-mode replace]
synapseone warehouse etl-base --collection parks --dataset <id> [--database db] [--write-mode append]
synapseone warehouse etl-lakehouse --namespace analytics --table events --dataset <id> [--snapshot <id>]
synapseone warehouse etl-base-lakehouse --collection parks --namespace analytics \
  --table parks_changes [--database db] [--name N] [--backfill false]
synapseone warehouse ocs-preview --bucket data --key exports/sensors.csv [--format csv]
synapseone warehouse etl-ocs --bucket data --key exports/sensors.csv --dataset sensors \
  [--format csv|jsonl|parquet] [--write-mode replace|append] [--max-rows N]
```

### Synapse Lakehouse (Apache Iceberg)

```bash
synapseone lakehouse usage
synapseone lakehouse namespaces [list]
synapseone lakehouse namespaces create analytics
synapseone lakehouse namespaces delete analytics

synapseone lakehouse tables analytics
synapseone lakehouse table analytics events
synapseone lakehouse create analytics events --schema '[{"name":"id","type":"string"}]'
synapseone lakehouse append analytics events --rows '[{"id":"a","value":1}]' \
  [--idempotency-key batch-1]
synapseone lakehouse query analytics events [--limit 100] [--snapshot <id>]
synapseone lakehouse snapshots analytics events
synapseone lakehouse drop analytics events
```

### SynapseDNS

Organization-owned authoritative DNS zones and records. SynapseDNS serves DNS
over UDP/TCP; the CLI manages zones and records through the gateway
`/v1/dns` namespace. The gateway stamps the verified organization, and
cross-org access returns `404`.

Supported record types: `A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS`, `SOA`, `SRV`,
`CAA`, `PTR`.

```bash
synapseone dns zones [list]
synapseone dns zones create <zone> [--nameserver ns1]... [--ttl 3600]
synapseone dns zones get <zone>
synapseone dns zones delete <zone>

synapseone dns records list <zone>
synapseone dns records create <zone> --type <TYPE> --name <owner> [fields...] [--ttl N]
synapseone dns records create <zone> --file record.json
synapseone dns records update <zone> <record-id> [field flags | --file patch.json | --data '<json>']
synapseone dns records delete <zone> <record-id>
```

Record flags by type:

| Type | Required flags |
| --- | --- |
| `A`, `AAAA` | `--address <ip>` |
| `CNAME`, `NS`, `PTR` | `--target <name>` |
| `MX` | `--priority <n> --target <name>` |
| `TXT` | `--text <text>` (or `--file` / `--data` for multiple strings) |
| `SOA` | `--primary --admin --serial --refresh --retry --expiration --minimum` |
| `SRV` | `--priority --weight --port --target` |
| `CAA` | `--flags <n> --tag <tag> --value <value>` |

Zone and record names are normalized by the service (canonical lower-case with
a trailing dot). A `--data` / `--file` JSON body can always be used instead of
individual flags.

```bash
synapseone dns zones create example.com --nameserver ns1.example.com --nameserver ns2.example.com
synapseone dns records create example.com --type A --name www --address 203.0.113.10 --ttl 300
synapseone dns records create example.com --type MX --name @ --priority 10 --target mail.example.com
synapseone dns records create example.com --type TXT --name @ --text 'v=spf1 include:_spf.example.com ~all'
synapseone dns records update example.com <record-id> --ttl 60
synapseone dns records list example.com
```

> Do not delegate production NS until every record is migrated and verified.
> The MVP has no DNSSEC, AXFR, recursion or HA.

### Synapse Tunnel

Run the outbound-only connector from the same installed binary. The connector
opens one authenticated WebSocket to the ingress and forwards HTTP/HTTPS
requests to the configured upstream. It does **not** open an inbound listening
port. Response bodies, including SSE, stream back without waiting for the
upstream response to finish.

```bash
# ngrok-style managed subdomain, foreground
synapseone tunnel http 3000 --subdomain myapp

# background daemon
synapseone tunnel http 3000 --subdomain myapp -d
synapseone tunnel start 3000 --subdomain myapp
synapseone tunnel status [name]
synapseone tunnel logs myapp -f
synapseone tunnel stop myapp
synapseone tunnel restart myapp
synapseone tunnel list
synapseone tunnel quota
synapseone tunnel delete myapp
synapseone tunnel rotate-token myapp
```

Direct connector mode (token already provisioned in Console):

```bash
umask 077
printf '%s\n' "$SYNAPSETUNNEL_CONNECTOR_TOKEN" > ./connector.token

synapseone tunnel run \
  --token-file ./connector.token \
  --server-url https://tunnel.example.com \
  --reconnect-delay-ms 1000
```

`[connector-id]` is an optional display-only UUID; it never selects or
authenticates a connector. The bearer token selects the server-side connector.
Prefer a `0600` token file or `SYNAPSETUNNEL_CONNECTOR_TOKEN`; `--token` is
supported but discouraged because argv is visible in process listings and shell
history. Tokens are sent only in the WebSocket `Authorization: Bearer ...`
handshake and are never logged.

| Setting | Flag | Environment | Default |
|---|---|---|---|
| Connector token | `--token-file F` (preferred), `--token T` | `SYNAPSETUNNEL_CONNECTOR_TOKEN`, then `SYNAPSETUNNEL_TOKEN` | required |
| Ingress URL | `--server-url URL` | `SYNAPSETUNNEL_SERVER_URL` | `http://127.0.0.1:4016` |
| WebSocket path | — | `SYNAPSETUNNEL_WS_PATH` | `/_synapse/tunnel/connect` |
| Initial reconnect delay | `--reconnect-delay-ms MS` | `SYNAPSETUNNEL_RECONNECT_DELAY_MS` | `1000` ms |
| Log level | — | `SYNAPSETUNNEL_LOG_LEVEL` | `info` |

Explicit flags override environment settings, and `--token-file` takes precedence
over `--token`. Server URLs must be HTTP(S) without embedded credentials, query
strings, or fragments. Reconnects use exponential backoff with jitter. Request
body/response limits, timeouts, and maximum concurrency come from the v1
`welcome` message; oversized bodies, aborted requests, and busy connectors are
reported using the tunnel protocol. Hop-by-hop headers are stripped and redirects
are not followed. Logs are JSON lines on stderr. Stop with Ctrl-C (`SIGINT`) or
`SIGTERM`; the connector aborts active upstream work and closes the WebSocket
cleanly.

### SynapseTSA / digital signatures

Tier-1 detached signatures for evidence that must survive a database or object
store change. Private keys are generated and sealed inside IAM with AES-256-GCM
and are never returned by any route. JSON payloads are canonicalized with RFC
8785 (JCS); files and snapshots should be signed by their `sha256:<hex>` digest.
Signing key lifecycle requires an organization administrator or a machine
credential with `signing:admin`/`*`.

```bash
# Key lifecycle
synapseone signing keys [list] [--name N] [--status active|retired|revoked] [--limit 50] [--offset 0]
synapseone signing keys create <name> [--algorithm ed25519|rsa-pss-sha256|ecdsa-p256-sha256] \
  [--metadata '{"team":"dss"}']
synapseone signing keys get <key-id>
synapseone signing keys rotate <key-id> [--algorithm ...]
synapseone signing keys revoke <key-id> [--reason "lost key"]

# Sign exactly one payload form
synapseone signing sign (--key-id <id> | --key-name <name>) \
  (--payload '<json>' | --payload-text '<text>' | --payload-base64 '<b64>' \
   | --payload-file <path> | --payload-hash sha256:<hex>) \
  [--purpose '<text>']

# Verify by signature id, envelope file or inline envelope
synapseone signing verify --signature-id <sig-id> [--payload ...]
synapseone signing verify --envelope-file envelope.json [--payload ...]
synapseone signing verify --envelope '<json>' [--payload ...]

# Immutable audit records
synapseone signing signatures [list] [--key-id <id>] [--payload-hash sha256:<hex>] \
  [--timestamp-status none|valid|invalid|failed] [--limit 50] [--offset 0]
synapseone signing signatures get <signature-id>
```

`sign` prints the full envelope JSON (never a truncated table), so it can be
stored beside the signed artifact and posted back to `verify`.

```bash
synapseone signing keys create evidence --algorithm ed25519
synapseone signing sign --key-name evidence --payload '{"invoice":42}' --purpose invoice:42 > envelope.json
synapseone signing verify --envelope-file envelope.json --payload '{"invoice":42}'
synapseone signing signatures list --key-id <key-id>
```

Verification returns `valid` (cryptographic) and `trusted` (key-revocation and
RFC 3161 timestamp policy). A revoked key keeps historical trust only when a
valid timestamp proves the signature predates `revokedAt`; otherwise the
envelope is `trusted:false` with a `reason`. See
[`docs/signing-tsa-phase2.md`](signing-tsa-phase2.md) for TSA/HSM/LTV rollout.

### Generic call (escape hatch)

Every service above has first-class commands. `call` is only for new endpoints
that do not have a command yet.

```bash
synapseone call <METHOD> <path> [--data '{...}'|body.json] [--file body.json]
```

```bash
synapseone call GET /v1/accounts/acc_abc123/credentials
synapseone call POST /v1/workflows/test-run --data '{"definition":{"nodes":[],"connections":{}},"input":{}}'
```

## Output format

By default, the CLI prints a compact table (arrays) or key-value pairs
(objects). Use `--json` for raw JSON output:

```bash
synapseone --json orgs
synapseone --json workflows list
```

Binary `ocs get` output goes to stdout unless `--output` is used. `signing sign`
and key/signature detail commands always print JSON because the envelope or
public key must be copied exactly.

## Environment variables

| Variable | Description |
|---|---|
| `SYNAPSEONE_BASE_URL` | Gateway URL |
| `SYNAPSEONE_TOKEN` | Bearer JWT |
| `SYNAPSEONE_API_KEY` | API key |
| `SYNAPSEONE_REFRESH_TOKEN` | Refresh token (for `refresh` / `logout-all`) |
| `SYNAPSEONE_CREDENTIAL_SECRET` | Credential secret (for `credentials create` / `rotate`) |
| `SYNAPSEONE_TIMEOUT_MS` | Request timeout in milliseconds |
| `SYNAPSEONE_MAX_REDIRECTS` | Redirect budget |
| `SYNAPSEONE_TRUSTED_REDIRECT_ORIGINS` | Comma-separated trusted redirect origins |
| `SYNAPSEONE_MAX_JSON_BYTES` | JSON response cap (default 8 MiB) |
| `SYNAPSEONE_MAX_BINARY_BYTES` | Binary response cap (default 128 MiB) |
| `SYNAPSEONE_TUNNEL_DIR` | Tunnel daemon state directory |
| `SYNAPSETUNNEL_CONNECTOR_TOKEN` | Tunnel connector token |
| `SYNAPSETUNNEL_SERVER_URL` | Tunnel ingress URL |
| `SYNAPSETUNNEL_WS_PATH` | Tunnel WebSocket path |
| `SYNAPSETUNNEL_RECONNECT_DELAY_MS` | Initial tunnel reconnect delay |
| `SYNAPSETUNNEL_LOG_LEVEL` | Tunnel log level |
| `DEMO_ORG_SLUG` | Default org slug when auto-resolving org ID (defaults to `acme`) |

## Full workflow example

```bash
# 1. Login
synapseone login --email demo@acme.local

# 2. Create org + account
synapseone orgs create acme "ACME Corp"
synapseone accounts create prod Production

# 3. Create role + policy
synapseone roles create acc_abc123 wf-runner
synapseone policies create acc_abc123 wf-exec --file policy.json
synapseone attach rol_abc123 pol_abc123
synapseone assign usr_abc123 rol_abc123

# 4. Deploy + execute workflow
synapseone workflows create --template webhook-to-log --name demo
synapseone workflows activate wf_abc123
synapseone workflows exec wf_abc123 --data '{"value":21}'

# 5. Try a definition without saving + check history
synapseone workflows test-run --file def.json --input input.json
synapseone executions list --workflow-id wf_abc123 --limit 20

# 6. Check audit log
synapseone audit --limit 20

# 7. Publish an edge service and sign the release evidence
synapseone dns zones create example.com --nameserver ns1.example.com
synapseone tunnel http 3000 --subdomain demo -d
synapseone signing keys create release-evidence
synapseone signing sign --key-name release-evidence --payload-file ./artifact.tar.gz \
  --purpose release:demo
```

## Secure releases

Stable CLI packages are published from `cli-v<version>` tags (for example
`cli-v0.13.0`). The tag must match `tools/cli/package.json`. The release workflow
runs the CLI test suite, publishes `@synapseone/cli` to npm and verifies the
registry version before the release is considered complete.
