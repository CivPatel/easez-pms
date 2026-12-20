# EasezPMS — System Architecture (Phase 0)

**Company:** EASEZ TECH  
**Baseline:** PMS-SRS-001 (v0.1 Draft)  
**Target Scale (MVP):** Independent hotels, 20–100 rooms, 24-hour front desk, 50 concurrent active sessions per 100-room property (`NFR-005`).

## 1. High-Level Architecture

We are building a **modular monolith** web application backed by **PostgreSQL 16**. For an independent-hotel SaaS MVP where atomic transactions across inventory, room assignments, folios, and night audit are critical, a modular monolith outperforms microservices on reliability, latency, development speed, and operational simplicity.

```mermaid
flowchart TB
  subgraph Clients["Responsive Web Clients (IF-001, NFR-004)"]
    Desk["Front Desk / Manager / Finance<br/>(Desktop 1440x900+)"]
    HK["Housekeeping Mobile<br/>(Phone 390x844+)"]
  end

  subgraph App["EasezPMS Modular Monolith (Next.js App Router + TypeScript)"]
    API["Versioned API Layer (/api/v1/*)<br/>Auth, RBAC, Tenant Context, Idempotency"]
    subgraph Modules["Domain Modules"]
      M1["identity & tenancy"]
      M2["inventory & rates"]
      M3["reservations & guests"]
      M4["front-desk"]
      M5["housekeeping & maintenance"]
      M6["billing & ledger"]
      M7["night-audit & reporting"]
    end
    Audit["Audit Logger & Correlation IDs"]
  end

  subgraph Data["PostgreSQL 16 (Single Source of Truth)"]
    DB["Tenant-Scoped Tables + Composite FKs<br/>RLS + GiST Exclusion + Immutable Ledger Triggers"]
  end

  Ext["Future External Services (IF-003)<br/>Email / Payment Processor / OTAs"]

  Desk --> API
  HK --> API
  API --> Modules
  Modules --> Audit
  Modules --> DB
  Modules -.->|"Adapters + Reconciliation"| Ext
```

## 2. Recommended Target Stack (see `docs/decisions.md` ADR-001)

- **Frontend + API:** Next.js (App Router) + React + TypeScript + Tailwind CSS (responsive desktop & mobile-first HK views; accessible keyboard workflows per `NFR-003`).
- **Database:** PostgreSQL 16 (strict ACID transactions, `btree_gist` exclusion constraints for zero-overlap room assignments, Row-Level Security, immutable triggers).
- **Data Access:** Typed SQL query layer / Drizzle ORM with explicit transactions for inventory, check-in/out, folio posting, and night audit close.
- **Validation:** Zod schemas at every API boundary matching the versioned contract (`IF-002`).
- **Authentication:** Secure HTTP-only, `SameSite=Lax`, `Secure` cookie sessions backed by a `sessions` table in PostgreSQL (instant revocation on user deactivation per `FR-004`, `NFR-014`). Argon2id password hashing; TOTP MFA for Owner/Admin and Platform Support (`FR-006`).
- **Testing:** Node built-in test runner (`node:test`) for domain/unit tests + integration tests against real PostgreSQL 16 + Playwright E2E for `UAT-01`–`UAT-08`.

## 3. Multi-Tenant Isolation Model (`NFR-010`, Sec 10.3)

Defense in depth across **three independent layers**:

1. **Application Layer:** Every authenticated request resolves the active `property_id` from the session's verified `property_memberships` record. The client can never supply an unverified `property_id` to access another hotel.
2. **Composite Foreign Keys (Physical DB Integrity):** Every tenant-owned table includes `property_id` and exposes a unique constraint on `(property_id, id)`. All cross-table foreign keys reference `(property_id, target_id)` — making it physically impossible for a reservation in Property A to reference a room, rate plan, or guest from Property B.
3. **PostgreSQL Row-Level Security (RLS):** Every request transaction sets `SET LOCAL app.current_property_id = '<uuid>'`. RLS policies restrict all `SELECT`/`INSERT`/`UPDATE`/`DELETE` operations to that property.

## 4. API Contract Conventions (`IF-002`, Sec 13.1)

- **Base path:** `/api/v1`
- **Active property context:** Selected via `POST /api/v1/auth/active-property` (validated against membership).
- **Idempotency:** Mutating endpoints with retry risk (create reservation, post charge, record payment, issue refund, close business date) require an `Idempotency-Key` header. Keys are scoped by `(property_id, endpoint, idempotency_key)` and stored in `idempotency_keys` with the original response payload and status.
- **Optimistic concurrency:** Editable operational records (`reservations`, `rooms`, `housekeeping_tasks`, `maintenance_issues`) carry a monotonically increasing `version` integer. Updates pass `expectedVersion`; stale edits return `409 CONFLICT` (`BR-007`).
- **Correlation IDs:** Every request gets an `X-Correlation-Id` propagated into logs and `audit_events` (`NFR-018`).
- **Error envelope (no stack traces, no secrets, no cross-tenant leaks):**
  ```json
  {
    "error": {
      "code": "INVENTORY_UNAVAILABLE",
      "category": "conflict",
      "message": "No sellable rooms remain for King Suite on 2026-12-24.",
      "field": "roomTypeId",
      "retryable": false,
      "correlationId": "req_01J..."
    }
  }
  ```

## 5. Date, Time & Currency Rules (`BR-001`, `BR-006`, Sec 8.1)

- **Operational stay dates & business date:** Stored as PostgreSQL `DATE` (`YYYY-MM-DD`). Treated strictly as arrival-inclusive, departure-exclusive (`[check_in_date, check_out_date)`).
- **Event timestamps:** Stored as PostgreSQL `TIMESTAMPTZ` in UTC; formatted in the property's IANA time zone (`properties.timezone`) in UI and exports.
- **Money:** Stored as `BIGINT` minor units (`amount_minor`, e.g., cents for USD) plus ISO-4217 `currency_code` (3 chars). Never store money in IEEE-754 floating-point columns.
- **Tax rates:** Stored as integer basis points (`rate_bps`, e.g., `1250` = 12.50%) with explicit effective dates (`effective_from`, `effective_to`) and rounding mode (`HALF_UP` default, `HALF_EVEN` optional).

## 6. Deployment Topology (`NFR-015`, `NFR-016`, `NFR-019`)

- **Isolated environments:** `development` (local + Docker Postgres), `staging` (production-like for UAT-01–09), `production`.
- **Backup & Recovery target:** Continuous WAL archiving (PITR) supporting **RPO ≤ 15 min** and documented restore runbooks meeting **RTO ≤ 2 hr**.
- **Secrets:** Managed in environment secret store (never committed to Git).
- **Observability:** Structured JSON logs (with correlation IDs, redacting PII/tokens/secrets), health endpoints (`/api/health/live`, `/api/health/ready`), alerts on elevated 5xx, p95 > 2s, DB saturation, backup failures, and night-audit close failures.
