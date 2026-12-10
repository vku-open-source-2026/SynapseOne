# `synapseone` CLI — Node 18+

Apache-2.0. Part of [SynapseOne](../../README.md) Tier-1 PaaS. API commands use
Node's built-in `fetch`. The tunnel connector uses the small, pinned `ws` runtime
dependency, installed automatically with the CLI; no separate connector binary
is needed.

One install covers the platform and every deployed service:

| Area | Commands |
| --- | --- |
| Gateway | `health` |
| Platform as Code | `pac` (alias `iac`) |
| IAM / auth | `login`, `mfa`, `refresh`, `logout-all`, `verify`, `use-key`, `whoami`, `orgs`, `accounts`, `users`, `roles`, `policies`, `managed-policies`, `org-admin`, `sessions`, `attach`, `detach`, `assign`, `unassign`, `authz`, `sim`, `audit`, `keys`, `sa`, `credentials`, `usage`, `scim` |
| SynapseTSA | `signing` |
| Workflow | `workflows`, `runners`, `executions`, `templates`, `human-tasks`, `webhook` |
| Secrets | `secrets` |
| SynapseBase / Search | `base`, `search` |
| SynapseLDS | `lds` |
| Faststore / Queue / Stream | `faststore`, `queue`, `stream` |
| SynapseOCS | `ocs` |
| Notifications | `notifications` |
| Inference / AI | `inference`, `ai` |
| Warehouse / Lakehouse | `warehouse`, `lakehouse` |
| SynapseDNS | `dns` |
| Synapse Tunnel | `tunnel` |
| New endpoints | `call` |

## Install

```bash
# one-line installer (installs @synapseone/cli@latest globally)
curl -fsSL https://synapseone.space/install.sh | sh

# ..or from the registry directly:
npm install -g @synapseone/cli@latest

# ..or run without installing anything:
npx -y @synapseone/cli@latest --help

# ..or from source:
node tools/cli/bin/synapseone.js --help
# or link globally:
npm link ./tools/cli   # then call `synapseone ...` anywhere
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
synapseone base collections create kb
synapseone faststore set cache:demo --value '{"ok":true}' --ttl 300
synapseone queue send emails --payload '{"to":"a@b.c"}'
synapseone stream publish telemetry --payload '{"value":25.4}'
synapseone ocs put city-assets map.png --file ./map.png
synapseone notifications send a@b.c --channel email --subject Hi --body Hello
synapseone inference chat "summarize the incident"

# Edge and evidence
synapseone dns zones create example.com --nameserver ns1.example.com
synapseone dns records create example.com --type A --name www --address 203.0.113.10
synapseone tunnel http 3000 --subdomain myapp -d
synapseone signing keys create evidence
synapseone signing sign --key-name evidence --payload '{"invoice":42}' --purpose invoice:42
```

For local container development: add `--base http://localhost:8080` (or `export SYNAPSEONE_BASE_URL=http://localhost:8080`).

MFA is disabled by default in the current deployment. If an operator sets
`SYNAPSEONE_MFA_ENABLED=true`, enrolled accounts can use
`synapseone login --email … --password … --code 123456`.
Manage it with `synapseone mfa status|setup|enable|recovery-codes|disable`
(org admins: `mfa reset|unlock <user-id>`).

## Platform as Code

Export a versioned JSON manifest with the source credential and preview or
apply it with the destination credential. The same file works in **Platform
as Code** in the SynapseOne Console.

```bash
synapseone pac export --output platform.json
synapseone pac validate --file platform.json
synapseone pac plan --file platform.json --base https://api.example.com
synapseone pac apply --file platform.json --base https://api.example.com
```

`iac` aliases `pac`, and `import` aliases `apply`. Without `--output`,
export writes JSON to stdout. Use `--kinds BaseCollection,Queue,StreamTopic`
to select types and `--name-prefix` to select by resource name. To preview a
machine-readable plan, add `--json`.

Each `synapseone.space/v1` manifest contains `apiVersion` and a `resources`
array. Resources are identified by `kind` and `name`. Each resource has a
`spec` object with the settings it manages.

| Kind | Managed settings |
| --- | --- |
| `BaseCollection` (default database) | `description` (string or null), `mapping` (canonical `additional` and `fields` object) |
| `Queue` | `maxAttempts`, `visibilityTimeoutSeconds` |
| `StreamTopic` | `maxLen`, `minId`, `retentionMs` |

The manifest handles configuration only. Credentials, document contents,
queued messages, and stream events stay in their respective services. Omitted
settings stay unmanaged. Apply creates and updates entries in the manifest and
leaves other resources intact. Apply stops on the first API failure. Changes
already applied persist. The next plan shows the remaining work. The limit is
500 resources and 2 MiB per manifest.

The CLI and Console use the selected credential's normal gateway permissions.
Use Base, Queue, and Stream read scopes for exported or planned kinds and
corresponding write scopes to apply. Machine-only collection prefixes such
as `synapsedx_` require an account-level API key or service-account token.
When signing in with an API key in the Console, select the key for the
intended destination. Tenant and account IDs stay out of the manifest.

## SynapseDNS

Manage organization-owned authoritative zones and records through the gateway
`/v1/dns` namespace. Cross-org access returns `404`.

```bash
synapseone dns zones list
synapseone dns zones create example.com --nameserver ns1.example.com --nameserver ns2.example.com
synapseone dns zones get example.com
synapseone dns records list example.com
synapseone dns records create example.com --type A --name www --address 203.0.113.10 --ttl 300
synapseone dns records create example.com --type MX --name @ --priority 10 --target mail.example.com
synapseone dns records create example.com --type TXT --name @ --text 'v=spf1 ~all'
synapseone dns records update example.com <record-id> --ttl 60
synapseone dns records delete example.com <record-id>
synapseone dns zones delete example.com
```

Supported types: `A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS`, `SOA`, `SRV`, `CAA`,
`PTR`. Any create/update also accepts a full JSON body with `--file` or
`--data`.

## SynapseTSA / signing

Detached Ed25519/RSA-PSS/ECDSA envelopes over RFC 8785 canonical JSON or a
SHA-256 digest. Private keys never leave IAM.

```bash
synapseone signing keys create evidence --algorithm ed25519
synapseone signing keys list
synapseone signing keys get <key-id>
synapseone signing keys rotate <key-id>
synapseone signing keys revoke <key-id> --reason "retired"

synapseone signing sign --key-name evidence --payload '{"invoice":42}' --purpose invoice:42 > envelope.json
synapseone signing sign --key-name evidence --payload-file ./artifact.tar.gz --purpose release:1
synapseone signing verify --envelope-file envelope.json --payload '{"invoice":42}'
synapseone signing verify --signature-id <sig-id>
synapseone signing signatures list --key-id <key-id>
```

`sign` prints the full envelope JSON so it can be stored beside the artifact.

## Redirects, timeouts and response limits

- Redirects are handled manually. Same-origin redirects keep the
  `Authorization`/`X-API-Key` headers. Cross-origin redirects are refused
  unless the target origin is passed with `--trusted-redirect-origin` (or
  listed in `SYNAPSEONE_TRUSTED_REDIRECT_ORIGINS`); trusted hops are followed
  **without** credentials. Other cross-origin redirects fail before contacting
  the target.
- `--timeout MS` (or `SYNAPSEONE_TIMEOUT_MS`, default 30000) covers
  connection, headers and body reads, so a stalled body exits non-zero instead
  of hanging. `--max-redirects N` / `SYNAPSEONE_MAX_REDIRECTS` defaults to 10.
- JSON responses are capped at 8 MiB and binary downloads at 128 MiB. Override
  with `SYNAPSEONE_MAX_JSON_BYTES` / `SYNAPSEONE_MAX_BINARY_BYTES`; `0` disables
  a cap. Overflow is an explicit error, never a silently truncated file.
- The gateway does not redirect normal API routes; use the canonical HTTPS
  base URL instead of relying on an HTTP→HTTPS redirect (cross-origin, so it
  is unauthenticated even when trusted).

## Synapse Tunnel connector

Run an outbound-only tunnel from a machine that can reach both the local upstream
and the tunnel ingress. The connector opens one authenticated WebSocket to the
ingress and forwards HTTP/HTTPS requests to the upstream configured on the
server. It does **not** open an inbound listening port. Response bodies, including
SSE, stream back without waiting for the upstream response to finish.

```bash
# Store the connector's st_... bearer token with owner-only permissions.
umask 077
printf '%s\n' "$SYNAPSETUNNEL_CONNECTOR_TOKEN" > ./connector.token

# The same installed synapseone command is the connector process.
synapseone tunnel run \
  --token-file ./connector.token \
  --server-url https://tunnel.example.com \
  --reconnect-delay-ms 1000
```

`[connector-id]` is an optional display-only UUID; it never selects or authenticates
a connector. The bearer token selects the server-side connector. Prefer a
`0600` token file or `SYNAPSETUNNEL_CONNECTOR_TOKEN`; `--token` is supported but
discouraged because argv is visible in process listings and shell history.
Tokens are sent only in the WebSocket `Authorization: Bearer ...` handshake and
are never logged.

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
are not followed.

Logs are JSON lines on stderr. Stop with Ctrl-C (`SIGINT`) or `SIGTERM`; the
connector aborts active upstream work and closes the WebSocket cleanly.

```bash
synapseone tunnel http 3000 --subdomain myapp -d
synapseone tunnel start 3000 --subdomain myapp
synapseone tunnel status
synapseone tunnel logs myapp -f
synapseone tunnel stop myapp
synapseone tunnel restart myapp
synapseone tunnel list
synapseone tunnel quota
synapseone tunnel delete myapp
synapseone tunnel rotate-token myapp
synapseone tunnel run --help
```

## Stable releases

Stable CLI packages are published from `cli-v<version>` tags (for example
`cli-v0.13.0`). The tag must match this package's version. The release workflow
runs the CLI tests, publishes `@synapseone/cli` to npm and verifies the registry
version before the release is considered complete.

## Full documentation

See **[docs/cli.md](../../docs/cli.md)** for the complete CLI reference —
configuration, global flags, all commands with usage, parameters, and examples.
