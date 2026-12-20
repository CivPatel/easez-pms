# SRS Traceability Matrix (PMS-SRS-001 → EasezPMS)

Every `[M]` (must-have) requirement maps to database tables, domain module(s), build phase, and verification scenario.

## Functional Requirements

| IDs | Area | Phase | Primary Tables | Domain Module | UAT |
| :--- | :--- | :---: | :--- | :--- | :---: |
| FR-001–FR-006 | Auth, recovery, RBAC, lifecycle, property switching, MFA | 1 | `users`, `sessions`, `password_reset_tokens`, `properties`, `property_memberships`, `membership_permission_grants`, `support_access_grants` | `src/core/rbac.ts`, `identity` | UAT-01 |
| FR-007–FR-010 | Hotel profile, policies, taxes, room setup, go-live validation | 1 | `properties`, `tax_rules`, `room_types`, `rooms` | `property-setup` | UAT-02 |
| FR-011–FR-019 | Rate plans, search, atomic inventory, conflicts, calendar, quote, override, OOO blocks, snapshots | 1–2 | `rate_plans`, `rate_plan_dates`, `room_blocks`, `room_assignments`, `reservation_rate_snapshots` | `src/core/inventory.ts`, `inventory` | UAT-02 |
| FR-020–FR-029 | Create/confirm/modify/cancel/no-show/walk-in, guests, search, [S] merge, [S] email | 2 | `guests`, `reservations`, `reservation_status_events` | `reservations` | UAT-03 |
| FR-030–FR-038 | Queues, assignment, check-in/exceptions, extend/shorten, transfer, check-out, [S] reopen, timeline | 3 | `reservations`, `room_assignments`, `reservation_status_events`, `audit_events` | `front-desk` | UAT-04 |
| FR-039–FR-047 | 3-dim room status, turnover task, assign, mobile HK, inspect, live visibility, maintenance, RTS, summary | 4 | `rooms`, `housekeeping_tasks`, `room_status_events`, `maintenance_issues`, `room_blocks` | `housekeeping` | UAT-05 |
| FR-048–FR-056 | Folio, nightly charges, manual charges, payment record, refund/reversal, immutable corrections, settlement, invoice, [S] processor | 5 | `folios`, `folio_entries`, `payments`, `invoices`, `idempotency_keys` | `src/core/money.ts`, `billing` | UAT-06 |
| FR-057–FR-066 | Business date, audit preview/close, exceptions, closed-period protection, dashboard, reports, export, KPI formulas, history | 5 | `properties.current_business_date`, `night_audit_runs`, `night_audit_exceptions`, `folio_entries` | `night-audit`, `reporting` | UAT-07 |

## Interfaces & Data Rules

| ID | Summary | Phase 0 Artifact |
| :--- | :--- | :--- |
| IF-001 | Responsive web across desktop (1440×900) & mobile (390×844) | `docs/architecture.md` |
| IF-002 | Versioned `/api/v1` contract, structured errors, idempotent writes | `docs/architecture.md`, `src/core/errors.ts`, `idempotency_keys` |
| IF-003 | External service adapters with verification & reconciliation | `integration_events` table, `docs/architecture.md` |

## Business Rules

| Rule | Enforced By |
| :--- | :--- |
| BR-001 Dates | `CHECK (check_out_date > check_in_date)`, `DATE` columns, `src/core/inventory.ts` (`getStayNights`) |
| BR-002 Inventory | Atomic booking transaction + `room_assignments` GiST exclusion constraint + `src/core/inventory.ts` (`calculateSellableCapacity`) |
| BR-003 Readiness | `src/core/inventory.ts` (`evaluateRoomReadiness`) — independent occupancy, cleanliness, operational state |
| BR-004 Status | `src/core/inventory.ts` (`canTransitionReservation`, `assertReservationTransition`) |
| BR-005 Financial integrity | `folio_entries` append-only trigger, `BIGINT` minor units, `reverses_entry_id`, `charge_key` uniqueness |
| BR-006 Dates and taxes | `properties.timezone`, `properties.current_business_date`, effective-dated `tax_rules`, `src/core/money.ts` |
| BR-007 Concurrency | `version` optimistic-lock column + `idempotency_keys` + `409 CONFLICT` error envelope |
| BR-008 Deletes | No hard-delete routes; soft deactivation/status transitions; immutable ledger & audit triggers |
| BR-009 Connectivity | Outage fallback runbook planned in Phase 6; idempotent re-entry keys from Phase 0 |

## Non-Functional Requirements Summary

| IDs | Focus | Design Mechanism |
| :--- | :--- | :--- |
| NFR-001–004 | Usability, speed, a11y, responsive | Keyboard-first front desk + non-color-only badges + 1440×900 & 390×844 layouts (Phases 1–6) |
| NFR-005–007 | p95 ≤ 2s, 30d×100rm calendar ≤ 3s, report ≤ 5s | Composite property+date indexes in `db/schema.sql`; load tests in Phase 6 |
| NFR-010 | Tenant isolation | Composite `(property_id, id)` FKs + PostgreSQL RLS + `src/core/rbac.ts` |
| NFR-011–014 | Encryption, privacy, audit, sessions | `.env.example`, hashed session tokens, `audit_events` immutable trigger, HK limited view |
| NFR-015–019 | Availability, RPO 15m/RTO 2h, failure handling, monitoring, env safety | `docs/architecture.md`, correlation IDs, isolated dev/staging/prod |
