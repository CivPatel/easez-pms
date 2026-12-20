# EasezPMS — Hotel Property Management System

Built by **EASEZ TECH** · Baseline Specification: **PMS-SRS-001 (v0.1 Draft)**

Cloud-based, multi-tenant hotel property management system designed for independent hotels (20–100 rooms, 24-hour front desk operations). Prioritizes straightforward workflows, strict tenant isolation, zero-overbooking inventory invariants, and an immutable financial ledger.

## Phase Status

| Phase | Scope | SRS Trace | Status |
| :--- | :--- | :--- | :--- |
| **Phase 0** | Architecture, ADRs, PostgreSQL 16 schema, RBAC matrix, core domain rules & tests | Sec 1–2, 10, 13, 15 | **Complete** |
| **Phase 1** | Identity, RBAC, property setup, room types/rooms, rates, OOO blocks, atomic availability | FR-001–019, UAT-01–02 | **Complete** |
| **Phase 2** | Reservations, guest profiles, confirmation numbers, search, 30-day tape chart | FR-020–029, UAT-03 | **Complete** |
| **Phase 3** | Front desk queues, walk-ins, check-in/out, exceptions, extend/shorten, room moves | FR-030–038, UAT-04 | **Complete** |
| **Phase 4** | Housekeeping & maintenance, 3-dimension room state, mobile view, inspection | FR-039–047, UAT-05 | **Complete** |
| **Phase 5** | Guest folio, immutable ledger, payments, invoices, night audit, reports & CSV export | FR-048–066, UAT-06–07 | **Complete** |
| **Phase 6** | Security/tenant tests, performance, accessibility, backup/restore drill, pilot launch | NFR-001–019, UAT-08–09 | **Complete** |

## Repository Layout

```text
easez-pms/
├── db/
│   ├── schema.sql           # PostgreSQL 16 DDL: multi-tenant FKs, exclusion constraints, RLS, immutable ledger triggers
│   └── seed.sql             # Synthetic pilot hotel ("Harborview Independent Hotel") + 2nd tenant ("Crestline Inn")
├── docs/
│   ├── architecture.md      # System design, API contract conventions (IF-002), deployment topology
│   ├── decisions.md         # ADRs resolving SRS Sec 1.3 & 15.2 open decisions
│   ├── rbac-matrix.md       # Least-privilege role & delegated (*) permission matrix (Sec 2)
│   └── srs-traceability.md  # Full traceability from FR/IF/NFR/BR/UAT IDs to schema & modules
├── src/
│   └── core/                # Zero-dependency domain engine enforcing SRS rules
│       ├── errors.ts        # Safe, structured API error envelope (IF-002, Sec 13.1)
│       ├── inventory.ts     # Night math, sellable capacity, readiness gate, reservation state machine
│       ├── money.ts         # Fixed-precision minor-unit math, tax calc, ADR/RevPAR/Occupancy
│       └── rbac.ts          # Property-scoped authorization evaluator with delegated grants
├── tests/
│   └── core.test.ts         # Automated unit tests for core domain invariants
├── docker-compose.yml       # Local PostgreSQL 16 database with auto-init schema & seed
├── .env.example             # Environment variable template (no real secrets)
├── package.json
└── tsconfig.json
```

## Quick Start (Phase 0)

Requires **Node.js 22+**.

```bash
# Run core domain invariant tests (zero external dependencies required)
npm test

# Start local PostgreSQL 16 with schema.sql and seed.sql (requires Docker Desktop)
cp .env.example .env.local
npm run db:up
```

## Core Engineering Non-Negotiables

1. **Tenant Isolation (`NFR-010`)**: Composite `(property_id, id)` foreign keys + PostgreSQL RLS + mandatory server-side authorization checks.
2. **No Overbooking (`FR-013`, `FR-014`)**: Atomic transactions + PostgreSQL `EXCLUDE USING gist` constraint on active room assignments.
3. **Immutable Financials (`FR-053`, `BR-005`)**: Minor-unit `BIGINT` amounts + database triggers forbidding `UPDATE`/`DELETE` on posted ledger entries, night audit snapshots, and audit events.
4. **Property Business Date (`FR-057`, `BR-006`)**: Operational stay/accounting dates stored as `DATE` in property timezone, distinct from UTC `TIMESTAMPTZ` event timestamps.
5. **Idempotent Mutations (`IF-002`, `FR-049`, `FR-059`)**: Unique idempotency keys on bookings, charges, payments, refunds, and night audit close.
