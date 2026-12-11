# CLAUDE.md — DPDP Compliance Platform

> Context primer for every working session. The full source of truth is
> [docs/DPDP_Platform_Master_Build_Document.md](docs/DPDP_Platform_Master_Build_Document.md).
> Read this file first; open the master document for detail. Requirement IDs
> (`FR-INV-09`, `S2`, `I3`, …) are stable — pin every task to one.

## What this is, in one sentence

A **compliance operating system for India's DPDP Act**. It sits _alongside_ a
client's systems and helps them _prove_ they handle personal data lawfully.

> **The one rule everything defers to:** _Business data stays with the client.
> Compliance data lives on the platform._ The platform stores metadata, events,
> tickets, and logs — it **never persists a customer data value** (see I1's
> two-mode model: under an explicitly enabled Mode-B source a raw value may
> transit transiently to an authorized viewer, but is never stored). This is not
> a preference; it is the product.

## Where we are

**Stage 1 — The Working Product.** Boring infrastructure only: a **NestJS modular
monolith** on a **single PostgreSQL 16** database, jobs/deadlines on **pg-boss
inside that same PostgreSQL** (no Redis), a **Next.js** frontend, and the backend
image run as **two processes (API + exactly one worker)**.

> **Redis/BullMQ are not used.** Earlier drafts of this file and of the master
> build document named Redis (BullMQ) as the job engine; the code never adopted
> it — no dependency, no `REDIS_URL`, CI removed its Redis service. Ignore any
> Redis/BullMQ instruction unless the application actually starts using them
> (which would be a Stage change under R1).

## Production deployment (active)

The **active AWS deployment guide is
[`deploy/single-server/README.md`](deploy/single-server/README.md)**: one EC2
server in Asia Pacific (Sydney), `ap-southeast-2`, running
`docker-compose.prod.yml` (Caddy for HTTPS, API, one worker, frontend,
PostgreSQL 16), provisioned by `deploy/single-server/terraform/` with the
least-privilege IAM policies in `deploy/single-server/iam/`. The ECS/Fargate
design (`deploy/aws/ecs/`, `.env.production.example`,
`docs/aws-deployment.md`) is **superseded** and kept only for reference and
its existing test. Customers run only the outbound Gateway agent
(`gateway-installer/`), never the central services.

**Explicitly NOT in Stage 1** (they arrive later, only when a trigger metric forces
them — see R1): **Kafka** (Stage 3), **ClickHouse** (Stage 4), **Temporal**
(Stage 5), **Kubernetes** (Stage 3), **DB introspection connectors / on-prem
agent** (Stage 6), **SSO/SCIM** (Stage 2). Do not add them. Do not add
microservices — ever, forcibly.

## The four invariants (I1–I4) — if a feature can't honour these, it doesn't ship

- **I1 — The central platform never PERSISTS customer data values.** It stores
  only metadata, categories, events, tickets, logs — never a customer record in
  any durable store. Data access is **per data source** and **two-mode**:
  - **Mode A — metadata-only (the default for every source).** Structure and
    descriptions only; no code path reads a customer row. The
    metadata/introspection path (S4 `SchemaSource`) stays this way permanently
    and must never gain a raw-value read capability.
  - **Mode B — Gateway-connected (explicit opt-in, per source, role-gated,
    tenant-scoped, auditable).** Raw values may be read live and shown to an
    authorized user, **transiently only** — never persisted to central
    PostgreSQL, normal logs, audit annotations, error messages, temporary
    persistence layers, or any other durable storage. A tenant may run one
    source in Mode A and another in Mode B; enabling Mode B on one source grants
    nothing about any other source.
- **I2 — Customer references are pseudonymised and irreversible to the platform.**
  The client's internal customer ID is HMAC'd with a per-tenant secret. The client
  can re-derive it (they hold the ID); the platform never can.
- **I3 — Tenant isolation is absolute.** Enforced by the **database engine
  (Postgres Row-Level Security)**, never by application code alone. A forgotten
  `WHERE` clause or a SQL injection must still return zero rows from other tenants.
- **I4 — Everything stored is evidence.** Append-only, hash-chained, versioned.
  Nothing is overwritten or hard-deleted. Every write carries actor, timestamp,
  reason, before-state, after-state.

## Documented exception to I1/R6 — submission delivery staging

**One narrow, deliberate carve-out exists, and it is the only one.** A
hosted-link consent form is filled by a CUSTOMER on their OWN device, which
must never touch a tenant's local/Enterprise filesystem directly (correct,
unconditional). If that tenant's own machine (Electron closed, or its local
delivery agent offline) is not reachable at the moment of submission, the
field values/documents cannot be written anywhere real yet — and "never lose
a submission because the tenant's machine happened to be offline" is an
explicit product requirement. Those two facts are jointly unsatisfiable
without _some_ durable holding point between "customer submits" and "the
tenant's machine is next online".

`consent_form_submission_deliveries`
(`backend/migrations/1737005000000_submission-delivery-queue.sql`,
`backend/src/modules/delivery/`) is that holding point — PENDING →
DELIVERING → DELIVERED/FAILED, encrypted at rest (AES-256-GCM, a key
dedicated to this table only), decrypted only in-memory inside one service
method for the span of one authenticated HTTPS response to the tenant's own
enrolled delivery agent, and **deleted (columns nulled) the instant that
agent confirms the local filesystem write succeeded** — never kept "for
later," never I4-style evidence-retained the way an audit/consent row is.

This does not weaken I1/R6 anywhere else. Every other write path — the
site-wide widget's browser dual-write, the Electron renderer's own
synchronous dual-write, the Enterprise `'server'`-provider synchronous write
(`EnterpriseStorageSyncService`) — is untouched and still never lets a field
value reach Postgres. Do not generalize this pattern: a new feature that
wants to "stage" or "queue" customer data for later needs the same explicit
review and sign-off this one got, not a precedent to cite.

## The five seams (S1–S5) — build these now; the systems behind them come later

A seam is a place you can cut without bleeding: a simple interface today, a big
system behind it tomorrow. **Build the seams now, build the systems later.**

- **S1 — Tenant context.** Postgres RLS on every table from migration #1. Tenant
  from JWT → async-local context → Postgres session GUC on connection checkout.
  Later: schema-per-tenant → dedicated DB. Retrofit cost: **catastrophic.**
- **S2 — `EventSink` interface.** Consent events written through one interface.
  Stage 1 impl: append-only, partitioned Postgres table. Later: publishes to Kafka,
  fans out to Postgres + ClickHouse. Retrofit cost: **severe.**
- **S3 — `WorkflowRunner` interface.** Deadlines/SLAs run through one interface.
  Stage 1 impl: jobs table + pg-boss worker (in Postgres) + deadline ticker. Later: Temporal.
  Shared by Breach, Grievance, and DPRequest (same physics). Retrofit cost: **severe.**
- **S4 — `SchemaSource` interface — with NO `readRows()`.** Only `ManualEntry` and
  `FileImport` implementations exist in Stage 1. `readRows()` must never exist in
  the contract, so no connector can ever exfiltrate customer data — I1's **Mode-A**
  metadata path enforced by the type system. **Mode-B** raw-value access (I1) is a
  SEPARATE Gateway capability that never routes through `SchemaSource`; this
  interface stays introspection-only, permanently. Later: DB drivers, SaaS
  adapters, on-prem agent.
- **S5 — Audit interceptor.** Hash-chained, append-only Postgres table, written by
  **one interceptor** — never by individual services. Later: ClickHouse + daily
  Merkle roots in S3 Object Lock. Retrofit cost: **impossible** — you cannot
  backfill an audit trail.

## The "never" rules (R1–R6) — the rules that keep this honest

- **R1 — Never cross a stage boundary without a trigger metric.** "The architecture
  feels incomplete" is not a trigger; a p99 latency number is. Premature Kafka has
  killed more startups than missing Kafka ever has.
- **R2 — Never let a module reach into another module's tables.** Service interfaces
  only. This is the entire reason a service split is possible later.
- **R3 — Never write an ad-hoc `INSERT`** into consent, audit, or workflow tables.
  Everything goes through the sink (S2) / runner (S3) / interceptor (S5). One
  exception, once, and the seam is gone.
- **R4 — Never build a connector before a paying customer names that specific
  database.**
- **R5 — Never skip the cross-tenant isolation suite** (`NFR-SEC-05`) — even in
  Stage 0. It runs on every PR and protects the only promise we actually sell.
- **R6 — Never PERSIST customer data "just temporarily."** There is no such thing
  as temporary durable storage: one row of patient data written to our DB (or a
  temp table, cache, file, or log) and the product's premise — and legal position
  — is dead. This governs PERSISTENCE; a Mode-B raw value held in memory for the
  duration of one authorized operation and never written down is transit, not
  storage (see I1).

## The five modules

| Module                         | Backend module | Stores                                                              |
| ------------------------------ | -------------- | ------------------------------------------------------------------- |
| Data Inventory                 | `inventory`    | Categories of data, purposes, retention — descriptions, not records |
| Consent Register               | `consent`      | Append-only, bitemporal consent events (HMAC'd subject refs)        |
| Breach Register                | `breach`       | Incident workflows, versioned deadline policies, evidence hashes    |
| Grievance Register             | `grievance`    | Complaint tickets on the shared portal/SLA substrate                |
| Data Principal Request Tracker | `dprequest`    | Rights requests + two-tier Personal Data Summary                    |

Cross-cutting backend modules: `identity` (tenancy, auth, RBAC), `audit` (S5
interceptor + hash chain), `notify` (email/SMS/webhooks).

> Grievance handles **complaints** (Act §13); DPRequest handles **rights requests**
> (§§11–14, above all the right to access). They share one substrate — portal, OTP,
> identity-verification handoff, ticketing, SLA timers, webhooks — so DPRequest is a
> specialised workflow on shared foundations, not a second ticketing system.

## Architectural non-negotiables for day-to-day work

- **Tenant is never optional.** Every table has `tenant_id`; every query runs under
  an RLS session variable; every log line and trace span carries tenant +
  correlation ID.
- **Everything user-facing is versioned** (notices, inventory, policies, templates).
  **Nothing is hard-deleted** (soft-delete + tombstone; deleting _platform_ data is
  itself an audited, approval-gated event).
- **Deadlines are data, not code** (`FR-BRC-02`). No statutory timeline is ever
  hardcoded; each is a versioned configuration record validated by counsel.
- **We are a Data Processor.** Pseudonymised refs, IPs, and grievance correspondence
  _are_ personal data. Be exemplary.

## Migrations

Raw SQL migrations via **node-pg-migrate** (justification in the README). RLS
policies, table partitioning, hash-chain triggers, and bitemporal columns are all
hand-written SQL — never an ORM's inferred schema.

## Before declaring work done (and before every push)

**Pushing to `main` deploys production** (`.github/workflows/ci.yml` →
`deploy-production`), and CI blocks the deploy on: `pnpm install
--frozen-lockfile` → `pnpm format:check` → `pnpm lint` → `pnpm typecheck` →
`pnpm build` → migrations → `pnpm test` → the isolation suite
(`pnpm --filter @dpdp/api run test:isolation`) → both Docker image builds.

Run, from the repo root:

```
pnpm verify
```

It runs format check, lint, typecheck, build and tests in CI order and must
exit 0. If the format check fails, `pnpm format` fixes it (Prettier only;
behaviour is unchanged). Format every file you create or edit — CI checks the
whole repo.

- **Windows line endings:** with `core.autocrlf=true` the working tree is CRLF
  while git stores LF, so plain `pnpm format:check` flags every untouched CRLF
  file locally. `pnpm verify` uses `format:check:local`
  (`--end-of-line auto`), which reports exactly what CI will see. Never commit
  `.prettierrc.json`/`.gitattributes` changes to hide this.
- **Migrations and the isolation suite need Postgres:** a change to
  `backend/migrations/` or to RLS must also be checked against a disposable
  database (`pnpm db:local`, or a `postgres:16` container), never the hosted
  one.
- Do not weaken CI (`continue-on-error`, skipped steps, widened ignores) to
  make a push pass.
