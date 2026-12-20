# PostgreSQL 16 Migration & Production Deployment Guide

The Phase 0–6 modular monolith keeps **all domain rules and services independent of storage** (`src/modules/*` never issue raw driver queries). Follow these steps to move from the local `MemoryStore` harness to live **PostgreSQL 16** for pilot and production.

## 1. Start Local PostgreSQL 16

```bash
cd /Users/shivpatel/.gemini/antigravity/scratch/easez-pms
cp .env.example .env.local
npm run db:up          # Runs postgres:16-alpine and auto-loads db/schema.sql + db/seed.sql
npm run db:logs
```

Verify key constraints are active:
- `btree_gist` extension installed (`\dx`).
- `room_assignments` exclusion constraint rejects overlapping active assignments (`FR-014`).
- `folio_entries` trigger rejects `UPDATE` and `DELETE` (`BR-005`).
- `RLS` enabled on all 22 tenant-scoped tables (`NFR-010`).

## 2. Create Least-Privilege Application DB Role

Never run the app server as the Postgres superuser (superusers bypass RLS):

```sql
CREATE ROLE easez_app LOGIN PASSWORD 'REPLACE_WITH_SECRET';
GRANT USAGE ON SCHEMA public TO easez_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO easez_app;
REVOKE UPDATE, DELETE ON folio_entries, reservation_status_events, room_status_events, night_audit_runs, audit_events FROM easez_app;
```

## 3. Swap `MemoryStore` → `PostgresStore`

1. Install `pg` (and optionally `drizzle-orm`).
2. Inside each request transaction:
   ```sql
   BEGIN;
   SELECT set_config('app.current_property_id', $1, true);
   -- execute scoped repository queries
   COMMIT;
   ```
3. Replace `withLock('inv:prop:type', ...)` with `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))` inside the booking transaction.
4. Store `idempotency_keys` inside the **same** database transaction as mutating charges, payments, refunds, and night audit close.

## 4. Deploy Container (Staging & Production — `NFR-019`)

```bash
docker build -t easez-pms:0.1.0 .
docker run -d -p 3000:3000 --env-file .env.prod --name easez-pms easez-pms:0.1.0
```

Keep **isolated environments** (`development`, `staging`, `production`) with separate databases, `SESSION_SECRET`s, and synthetic-only data outside production.
