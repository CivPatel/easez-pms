# Architecture Decision Records (ADRs)

Resolves the open technical and pilot-default decisions flagged in **PMS-SRS-001 Section 1.3 & 15.2**.  
Status values: `Proposed` (ready for stakeholder sign-off) · `Accepted` · `Superseded`.

---

## ADR-001: Application & Database Stack
- **Status:** Proposed (Phase 0 baseline)
- **Context:** SRS Sec 1.3 leaves hosting provider, technology stack, and deployment topology open. We need fast delivery, strict transactional integrity, responsive desktop/mobile UI, and easy hiring/maintenance.
- **Decision:** Full-stack **TypeScript** with **Next.js (App Router)** + **Tailwind CSS** + **PostgreSQL 16**. Keep pure domain rules in `src/core/` with zero framework dependencies.
- **Consequences:** Single language across UI, API, domain rules, and tests. Straightforward container/managed hosting later (e.g., Railway, Render, Fly.io, AWS ECS + RDS, or Supabase Postgres).

## ADR-002: Database-Backed Sessions & Local MFA-Ready Auth
- **Status:** Proposed
- **Context:** `FR-004` requires immediate session invalidation when an employee account is deactivated. `FR-006` requires MFA for Owner/Admin and Platform Support accounts.
- **Decision:** Store opaque hashed session tokens in a PostgreSQL `sessions` table with HTTP-only secure cookies, absolute + idle expiry, and `revoked_at` checking on every request. Passwords hashed with Argon2id (Node `crypto.scrypt` acceptable fallback in zero-dep harnesses). MFA secrets encrypted at rest with envelope encryption (`NFR-011`).
- **Consequences:** Instant deactivation (`UAT-01`), zero vendor lock-in, full auditability (`NFR-013`). External SSO/IdP can be layered in later without changing authorization logic.

## ADR-003: Fixed-Precision Minor-Unit Currency & Immutable Ledger
- **Status:** Proposed
- **Context:** `FR-048`–`FR-055`, Sec 8.1, and `BR-005` require fixed-precision arithmetic, rate snapshots, and non-destructive financial history.
- **Decision:** Store all monetary values as `BIGINT` minor units paired with `currency_code` (ISO-4217). `folio_entries` is strictly **append-only** (DB trigger blocks `UPDATE` and `DELETE`). Corrections use reversal/adjustment rows referencing `reverses_entry_id` with actor and reason.
- **Consequences:** Zero floating-point drift; guaranteed audit trail; closed-period totals never mutate retroactively (`FR-061`).

## ADR-004: Atomic Inventory & Zero-Overlap Room Assignments
- **Status:** Proposed
- **Context:** `FR-013` and `FR-014` forbid overbooking a room type or double-assigning a physical room under concurrent requests (`UAT-02`).
- **Decision:**
  1. For room-type capacity: execute booking/modify/extend inside a transaction locking the property + affected `room_type_id` inventory rows (via `SELECT ... FOR UPDATE` on per-day lock rows or advisory lock keyed on `(property_id, room_type_id)`), then verify `active_rooms - ooo_blocks - active_commitments >= 1` for **every night** in `[check_in_date, check_out_date)`.
  2. For physical room assignment: enforce a PostgreSQL `EXCLUDE USING gist` constraint on `room_assignments` using `daterange(check_in_date, check_out_date, '[)')` where `is_active = true`.
- **Consequences:** Impossible to overbook even under 50 concurrent requests hitting the last room simultaneously. Same-day check-out and check-in (`[d1, d2)` and `[d2, d3)`) are cleanly allowed (`Sec 4.1`).

## ADR-005: Pilot Property & Regional Defaults (Pending Validation — Sec 15.2)
- **Status:** Proposed (confirm before pilot go-live)
- **Defaults seeded in `db/seed.sql`:**
  - Pilot property: *Harborview Independent Hotel* (synthetic 24-room demo property; real pilot to be finalized with hotel owner).
  - Currency & Time Zone: `USD` (2 decimal minor units), `America/Chicago` (configurable per property).
  - Check-in / Check-out: `15:00` / `11:00` local property time.
  - Inspection policy: Mandatory inspection before room is marked ready (`inspection_required = true`, `FR-043`).
  - Payments: `manual_external` recording in MVP (`Sec 1.2`, `FR-051`); no raw card data stored ever.
  - Tax example: Occupancy tax `10.00%` (1000 bps) + State lodging tax `5.00%` (500 bps), exclusive, `HALF_UP` rounding.

## ADR-006: Versioned API & Idempotency Table
- **Status:** Proposed
- **Context:** `IF-002`, `FR-049`, `FR-051`, `FR-059`, and `NFR-017` require safe retries with zero duplicate bookings, charges, payments, or night-audit closes.
- **Decision:** Every mutating retry-sensitive operation writes its outcome into `idempotency_keys` inside the **same database transaction** as the business write. Nightly charges also carry a unique `charge_key` (`reservation_id:business_date:ROOM_NIGHT`) and night audit carries a unique `(property_id, business_date)` lock.
- **Consequences:** Double-click, proxy timeout, or interrupted night close retry returns the exact original result without duplicating side effects.
