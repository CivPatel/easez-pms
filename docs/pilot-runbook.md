# EasezPMS — Pilot Release Gate & Operations Runbook (Phase 6)

**Company:** EASEZ TECH  
**Baseline:** PMS-SRS-001 (v0.1 Draft) · Sections 12, 13 (`BR-009`), 14 (`UAT-08`/`UAT-09`), and 15.1.

## 1. Pilot Release Gate Checklist (`Sec 15.1`)

- [ ] Stakeholder sign-off on property operating policies (check-in/out times, taxes, rounding, deposit, cancellation/no-show, inspection rule).
- [ ] All automated UAT suites green (`npm test` passing Phases 0–6: `UAT-01` through `UAT-09`).
- [ ] PostgreSQL 16 live instance initialized with `db/schema.sql`, RLS enabled with non-owner app role, and PITR backups active (`docs/postgres-migration-guide.md`).
- [ ] TLS termination enforced in production (`NODE_ENV=production`, `Strict-Transport-Security` active).
- [ ] Admin & Platform Support MFA verified (`FR-006`).
- [ ] Backup restoration drill completed in staging within **RTO ≤ 2 hr** / **RPO ≤ 15 min** (`NFR-016`).
- [ ] Front desk & housekeeping staff trained (target: ≤ 15 min training per `NFR-001`).
- [ ] Printed outage fallback pack placed at the front desk binder (`Sec 2` below).

## 2. Outage Manual Fallback Procedure (`BR-009`)

1. **Detect & Notify:** Check `/api/health/ready`; alert EASEZ TECH on-call owner with correlation ID(s).
2. **Switch to Paper Binder:** Front desk prints/keeps a daily snapshot (expected arrivals, in-house rooms, departures, rates).
3. **Record Manually During Outage:** Log walk-ins, room moves, check-outs, and external terminal receipts (never write raw card numbers or CVVs).
4. **Reconcile After Recovery:** Re-enter events chronologically using unique **external payment reference numbers** and **Idempotency-Key** headers to guarantee zero duplicate bookings or charges (`FR-049`, `FR-051`).

## 3. Backup & Restore Drill (`NFR-016`, `UAT-09`)

- **Application Snapshot Test:** `exportStoreSnapshot` / `restoreStoreSnapshot` in `src/store/snapshot.ts` enforces SHA-256 checksum verification and lossless `bigint` round-tripping.
- **Production PostgreSQL 16 Targets:**
  - Continuous WAL archiving / PITR supporting **RPO ≤ 15 min**.
  - Nightly encrypted `pg_dump` to off-region object storage (retained 30 days minimum, subject to jurisdiction tax retention laws).
  - Quarterly restore drill into an isolated staging database verifying row counts, folio balances (`SUM(amount_minor)`), and latest `night_audit_runs`.

## 4. Monitoring & Alert Thresholds (`NFR-018`)

| Signal | Target / Healthy | Alert Threshold |
| :--- | :--- | :--- |
| Availability (`NFR-015`) | ≥ 99.9% monthly | `/api/health/live` fails 2 consecutive checks |
| Latency (`NFR-005`) | p95 ≤ 2.0 s | p95 > 2.0 s for 5 min |
| Error Rate | < 0.5% 5xx | > 1% 5xx over 5 min |
| Night Audit Close | 1 success / property / day | Any failed close or missed close > 2 hr past cutoff |
| Backups | Latest WAL < 15 min old | Gap > 15 min or failed restore check |

## 5. Staff 15-Minute Training Plan (`NFR-001`)

- **Front Desk (15 min):** Sign-in & active business date → Availability search & quote → Create booking & print confirmation → Check-in (and what triggers an exception) → Room transfer / extend → Check-out & manual external payment receipt.
- **Housekeeping (10 min):** Mobile sign-in (`390×844`) → View assigned rooms only → Start cleaning → Mark clean → Log a maintenance issue (photo/description).
- **Manager / Finance (15 min):** Pass/fail inspection → Return to service (cleaning still required!) → Night audit preview & blocking exceptions → Business-date close → Financial summary & CSV export.
