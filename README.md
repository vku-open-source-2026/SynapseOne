<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="apps/console/public/brand/logo-lockup-dark.png">
    <img src="apps/console/public/brand/logo-lockup-light.png" width="380" alt="SynapseOne">
  </picture>
</p>

<h3 align="center">The open-source Tier-1 PaaS for modern digital infrastructure</h3>

<p align="center">
  <a href="https://github.com/vku-open-source-2026/SynapseOne/actions/workflows/ci.yml"><img src="https://github.com/vku-open-source-2026/SynapseOne/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/vku-open-source-2026/SynapseOne/releases"><img src="https://img.shields.io/github/v/release/vku-open-source-2026/SynapseOne" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License"></a>
  <a href="https://www.npmjs.com/package/@synapseone/sdk"><img src="https://img.shields.io/npm/v/@synapseone/sdk" alt="npm SDK"></a>
  <a href="https://www.npmjs.com/package/@synapseone/cli"><img src="https://img.shields.io/npm/v/@synapseone/cli" alt="npm CLI"></a>
  <a href="https://pypi.org/project/synapseone-sdk/"><img src="https://img.shields.io/pypi/v/synapseone-sdk" alt="PyPI SDK"></a>
</p>

<p align="center">
  <a href="https://synapseone.space">Live Portal</a> ·
  <a href="https://cloud.synapseone.space">Admin Console</a> ·
  <a href="https://cloud.synapseone.space/api-docs">Interactive API Docs</a> ·
  <a href="docs/README.md">Documentation</a>
</p>

---

**SynapseOne** is a self-hostable Tier-1 Platform-as-a-Service (`Apache-2.0`) bundling an API gateway, AWS-style IAM, managed data primitives, linked-data publishing, AI inference, and a DAG workflow engine behind one unified contract. Operate it from the web Console, a single-install CLI, or typed SDKs in TypeScript, Python, Go, and Rust.

## Preview

| Platform Landing (`synapseone.space`) | Interactive API Reference (`cloud.synapseone.space/api-docs`) |
| :---: | :---: |
| ![SynapseOne Landing](docs/screenshots/landing-light.png) | ![SynapseOne API Docs](docs/screenshots/api-docs-light.png) |

### Demo

![SynapseOne Developer CLI and Python SDK live workbench demo](docs/demos/synapseone.gif)

Live developer workbench recording against `https://api.synapseone.space` (`acme` tenant) with English captions: inspect 13/13 Tier-1 service readiness (`synapseone health --ready`) and IAM context (`whoami`, `orgs`) → write & read Valkey Faststore TTL state (`sensor:dn-pump-01`) and list active workflows via CLI → author `danang_ingest_worker.py` using `synapseone-sdk` (`SynapseBase`, `Faststore`, `SynapseQueue`, and `SynapseFlow` templates) → execute the live Python worker and verify immutable `synapseone audit --limit 5` entries. All temporary demo collections, queues, and KV keys were cleaned up and verified (`404`) afterwards.
Full-quality video: [synapseone.mp4](docs/demos/synapseone.mp4) (poster: [synapseone-poster.png](docs/demos/synapseone-poster.png)). Recorded 2026-12-02 against the live production gateway.
Product launch film (hosted on [`synapseone.space`](https://synapseone.space)): [synapseone-launch.mp4](docs/demos/synapseone-launch.mp4) (poster: [synapseone-launch-poster.jpg](docs/demos/synapseone-launch-poster.jpg)).

## Key Capabilities

| Layer | Service | Description |
| :--- | :--- | :--- |
| **Edge & Auth** | **Gateway, IAM, DNS & Tunnel** | Single API entry point (`:8080`), JWT/API-key auth, Organization → Account → Role → JSON Policy (`Allow`/`Deny` + Conditions), optional TOTP MFA, OIDC federation (Authentik/Keycloak), audit trail, plus standalone **SynapseDNS** (`:4014`) and zero-inbound **Synapse Tunnel** (`:4015`/`:4016`) WSS relay for publishing isolated Tier-2/3 deployments. |
| **Documents & KV** | **SynapseBase & Faststore** | Validated document collections with cursors, optimistic concurrency, and change feeds (`/v1/base`); Valkey-backed TTL KV, data structures, and distributed locks (`/v1/faststore`). |
| **Messaging & Events** | **SynapseQueue & Stream** | At-least-once queues with leases, retries, and DLQ (`/v1/queue`); tenant-scoped event streams with consumer groups (`/v1/stream`). |
| **Analytics & Storage** | **Warehouse, Lakehouse & OCS** | DuckDB OLAP SQL & stream ETL (`/v1/warehouse`); Apache Iceberg v2 Parquet tables (`/v1/lakehouse`); S3-compatible SeaweedFS buckets & presigned URLs (`/v1/ocs`). |
| **Open Data & Ops** | **SynapseLDS, Workflows & AI** | Licensed NGSI-LD projections (`/v1/lds`), DAG workflow runner with cron/webhook triggers (`/v1/workflows`), durable notification outbox (`/v1/notifications`), and LLM/embedding routes (`/v1/inference`). |

## Architecture

<p align="center">
  <img src="docs/screenshots/architecture-light.png" width="100%" alt="SynapseOne Tier-1 PaaS Architecture">
</p>

```mermaid
erDiagram
    organizations ||--o{ accounts : "org_id"
    organizations ||--o{ users : "org_id"
    accounts ||--o{ roles : "account_id"
    accounts ||--o{ policies : "account_id"
    users ||--o{ user_roles : "user_id"
    roles ||--o{ user_roles : "role_id"
    roles ||--o{ role_policies : "role_id"
    policies ||--o{ role_policies : "policy_id"
    synapseone_base_databases ||--o{ synapseone_base_collections : "database_id"
    synapseone_base_collections ||--o{ synapseone_base_documents : "collection_id"
    synapseone_workflows |o..o{ synapseone_executions : "workflow_id lookup"
    WarehouseDataset |o..o{ WarehouseJob : "target_dataset_id lookup"
    WarehouseDataset ||..o{ WarehouseIngestEvent : "dataset_id lookup"
    WarehouseJob |o..o{ WarehouseIngestEvent : "job_id lookup"
    WarehouseJob }o..o| iceberg_tables : "Lakehouse table API"
    organizations {
        uuid id PK
        text slug UK
    }
    accounts {
        uuid id PK
        uuid org_id FK
    }
    users {
        uuid id PK
        uuid org_id FK
        text email
    }
    roles {
        uuid id PK
        uuid account_id FK
    }
    policies {
        uuid id PK
        uuid account_id FK
        jsonb document
    }
    user_roles {
        uuid user_id PK, FK
        uuid role_id PK, FK
    }
    role_policies {
        uuid role_id PK, FK
        uuid policy_id PK, FK
    }
    synapseone_base_databases {
        text id PK
        text name
    }
    synapseone_base_collections {
        text id PK
        text database_id FK
        jsonb mapping
    }
    synapseone_base_documents {
        text collection_id PK, FK
        text id PK
        jsonb data
        integer version
    }
    synapseone_workflows {
        text id PK
        integer revision
        jsonb nodes
    }
    synapseone_executions {
        text id PK
        text workflow_id
        integer workflow_revision
        text pause_task_id
    }
    WarehouseDataset["DuckDB · _datasets"] {
        varchar id PK
        varchar columns_json
    }
    WarehouseJob["DuckDB · _jobs"] {
        varchar id PK
        varchar target_dataset_id
        varchar lakehouse_namespace
        varchar lakehouse_table
    }
    WarehouseIngestEvent["DuckDB · _ingest_events"] {
        varchar event_id PK
        varchar dataset_id PK
        varchar job_id
    }
    iceberg_tables["Lakehouse · iceberg_tables"] {
        varchar catalog_name PK
        varchar table_namespace PK
        varchar table_name PK
        varchar metadata_location "Iceberg JSON URI"
    }
```

### Data Standards and Schema Constraints

| Standard | What it defines | Role in this repository |
| --- | --- | --- |
| [CAP](https://docs.oasis-open.org/emergency/cap/v1.2/CAP-v1.2-os.html) | OASIS Common Alerting Protocol, a message format for exchanging emergency alerts. | Reference only. |
| [NGSI-LD](https://www.etsi.org/deliver/etsi_gs/CIM/001_099/009/01.09.01_60/gs_CIM009v010901p.pdf) | ETSI context information model and API for entities, properties, and relationships. | SynapseLDS provides entity reads and writes at `/ngsi-ld/v1/entities` and exports datasource projections via `/v1/lds`. [LDS routes](apps/lds-service/src/main.rs#L3543) |
| [SOSA](https://www.w3.org/TR/vocab-ssn/) | W3C Sensor, Observation, Sample, and Actuator vocabulary. | Reference only. SynapseLDS accepts datasource-supplied JSON-LD contexts. [Context handling](apps/lds-service/src/projector.rs#L545) |
| [GeoJSON](https://www.rfc-editor.org/rfc/rfc7946.html) | RFC 7946 format for geographic geometries and features. Positions put longitude before latitude. | SynapseBase converts incoming GeoJSON geometry to PostGIS for storage and returns GeoJSON in GIS query results. [GIS storage](apps/base-service/src/gis.rs#L157) · [Spatial query](apps/base-service/src/gis.rs#L509) |

A **standard** defines shared interoperability rules. A **schema** defines a record’s fields, types, and required values. A **constraint** is a rule enforced by the system.

SynapseLDS adds a SQL foreign key in PostgreSQL that requires every `lds_records.datasource_id` to reference an existing `lds_datasources.id`. [SQL migration](apps/lds-service/drizzle/0000_absent_nemesis.sql#L48)

## Quickstart

### 1. Try the Live Demo (Zero Install)

Create a free account at [`cloud.synapseone.space/register`](https://cloud.synapseone.space/register) (requires **Node.js 18+** for the CLI):

```bash
npx -y @synapseone/cli@latest --base https://api.synapseone.space \
  login --email you@example.com --org your-org --password '<your-password>'
npx -y @synapseone/cli@latest --base https://api.synapseone.space orgs
```

### 2. Self-Host with Docker Compose (Recommended)

Requires **Docker Engine 24+**, **Docker Compose v2.24+**, and ~4 GB RAM. Prebuilt `Apache-2.0` images are published to GHCR:

```bash
git clone https://github.com/vku-open-source-2026/SynapseOne.git
cd SynapseOne
cp .env.example .env                 # replace *_change_me_* secrets before production use
export SYNAPSEONE_VERSION=v0.10.0    # or latest

docker compose pull
docker compose up -d --no-build
curl http://localhost:8080/health && curl http://localhost:8080/ready
```

Open `http://localhost:3000` to access the Admin Console (`demo@acme.local`, org `acme`).

### 3. Build from Source

Requires **Node.js 20+** and **Docker Compose v2.24+**:

```bash
cp .env.example .env
npm ci
npm run build
docker compose up -d --build
```

## Usage

### Install Clients

```bash
# TypeScript / JavaScript
npm install @synapseone/sdk

# Python (3.9+)
pip install synapseone-sdk

# Go (1.22+) & Rust
go get github.com/vku-open-source-2026/SynapseOne/sdks/sdk-go@latest
cargo add synapseone

# Zero-dependency CLI
curl -fsSL https://synapseone.space/install.sh | sh
```

### TypeScript SDK

```ts
import { SynapseOneClient } from '@synapseone/sdk';

const client = new SynapseOneClient({ baseUrl: 'https://api.synapseone.space' });
const { accessToken } = await client.iam.login('demo@acme.local');
client.setToken(accessToken);

await client.faststore.set('cache:demo', { ready: true }, { ttlSeconds: 300 });
await client.queue.publish('jobs', { task: 'sync-metrics' });
await client.workflow.createWorkflowFromTemplate('webhook-to-log', 'demo-flow');
```

### Python SDK

```python
from synapseone_sdk import SynapseOneClient

client = SynapseOneClient("https://api.synapseone.space")
client.set_api_key("<your-api-key>")  # create a key in Console -> Keys

print(client.iam.list_orgs())
client.faststore.set("status:node-1", {"healthy": True}, ttl_seconds=120)
```

## Repository Layout

```text
apps/        gateway, console, iam, workflow, lds, base, faststore, queue, stream, warehouse, ocs, notifications, inference, dns-service, tunnel-service
sdks/        sdk-js (@synapseone/sdk), sdk-python (synapseone-sdk), sdk-go, sdk-rust
tools/       cli (@synapseone/cli) and Postgres/S3 backup scripts
infra/       production nginx + Certbot overlay, Prometheus rules, Kustomize k8s manifests
docs/        architecture, API reference, IAM guide, service guides, production checklist
tests/e2e/   API smoke tests and live multi-SDK verification suites
```

## Documentation

- [Quickstart Guide](docs/quickstart.md) — first end-to-end flow in 3 commands
- [API Reference](docs/api.md) — complete gateway route & payload contract
- [IAM & Policy Model](docs/iam-model.md) — organizations, roles, policies, OIDC
- [SynapseDNS](docs/synapsedns.md) — authoritative DNS and zone/record API
- [Synapse Tunnel](docs/synapse-tunnel.md) — outbound-only HTTP application exposure
- [Production Checklist](docs/production.md) — TLS, secrets, backups, monitoring (`docker-compose.prod.yml`)
- [Troubleshooting](docs/troubleshooting.md) — common operational issues and fixes

## Development & Contributing

```bash
make bootstrap          # copy .env and install workspace dependencies
make build              # build all services, SDKs, CLI, and Console
make test               # run unit and integration test suites
bash tests/e2e/api-check.sh   # run full end-to-end API checks (requires jq)
```

Contributions are welcome! Please review [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [GOVERNANCE.md](GOVERNANCE.md). Report security vulnerabilities privately per [SECURITY.md](SECURITY.md). Release history is tracked in [CHANGELOG.md](CHANGELOG.md).

## License

Licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) and [THIRD-PARTY.md](THIRD-PARTY.md) for attribution details.
