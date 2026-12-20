-- =============================================================================
-- EASEZ TECH — EasezPMS PostgreSQL 16 Schema (Phase 0 Baseline)
-- Specification: PMS-SRS-001 (v0.1 Draft)
--
-- Core guarantees enforced directly in PostgreSQL:
--   1. Multi-tenant isolation via composite (property_id, id) foreign keys
--      AND Row-Level Security policies keyed on app.current_property_id (NFR-010).
--   2. Zero overlapping active room assignments via GiST exclusion constraint (FR-014).
--   3. Fixed-precision BIGINT minor-unit currency (zero floating-point money) (Sec 8.1).
--   4. Append-only immutable triggers on financial ledger & audit logs (FR-053, BR-005).
--   5. Property-local DATE for stays/business date; UTC TIMESTAMPTZ for events (BR-006).
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- -----------------------------------------------------------------------------
-- Utility Functions & Triggers
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION prevent_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only and cannot be modified or deleted (BR-005 / BR-008).', TG_TABLE_NAME
    USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

-- Returns NULL when app.current_property_id is unset so RLS fails closed (never leaks).
CREATE OR REPLACE FUNCTION app_current_property_id()
RETURNS UUID AS $$
BEGIN
  RETURN NULLIF(current_setting('app.current_property_id', true), '')::UUID;
EXCEPTION
  WHEN invalid_text_representation THEN
    RETURN NULL;
END;
$$ LANGUAGE plpgsql STABLE;

-- -----------------------------------------------------------------------------
-- Enum Types (Domain Constraints)
-- -----------------------------------------------------------------------------

CREATE TYPE staff_role AS ENUM (
  'owner_admin',
  'manager',
  'front_desk',
  'housekeeping',
  'finance',
  'platform_support'
);

CREATE TYPE room_occupancy_status AS ENUM ('vacant', 'occupied');
CREATE TYPE room_cleanliness_status AS ENUM ('dirty', 'cleaning_in_progress', 'clean', 'inspected');
CREATE TYPE room_operational_status AS ENUM ('in_service', 'out_of_order');

CREATE TYPE reservation_status AS ENUM (
  'confirmed',
  'checked_in',
  'checked_out',
  'cancelled',
  'no_show'
);

CREATE TYPE task_priority AS ENUM ('low', 'normal', 'high', 'urgent');
CREATE TYPE hk_task_status AS ENUM ('unassigned', 'assigned', 'in_progress', 'completed', 'cancelled');
CREATE TYPE maintenance_status AS ENUM ('open', 'in_progress', 'resolved', 'closed');

CREATE TYPE tax_mode AS ENUM ('exclusive', 'inclusive');
CREATE TYPE rounding_mode AS ENUM ('half_up', 'half_even');

CREATE TYPE folio_entry_type AS ENUM (
  'room_night_charge',
  'manual_charge',
  'tax_charge',
  'cancellation_fee',
  'payment',
  'refund',
  'adjustment',
  'reversal'
);

CREATE TYPE payment_method AS ENUM (
  'cash',
  'external_card_terminal',
  'bank_transfer',
  'check',
  'other'
);

CREATE TYPE payment_status AS ENUM ('pending', 'completed', 'failed', 'reversed');
CREATE TYPE night_audit_status AS ENUM ('in_progress', 'completed', 'failed');
CREATE TYPE audit_outcome AS ENUM ('success', 'denied', 'failed');

-- =============================================================================
-- 1. IDENTITY & TENANCY (FR-001 to FR-010, NFR-010, NFR-014)
-- =============================================================================

CREATE TABLE properties (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9-]+$'),
  name TEXT NOT NULL,
  legal_name TEXT,
  address_line1 TEXT NOT NULL,
  address_line2 TEXT,
  city TEXT NOT NULL,
  state_region TEXT NOT NULL,
  postal_code TEXT NOT NULL,
  country_code CHAR(2) NOT NULL,
  phone TEXT,
  email TEXT,
  timezone TEXT NOT NULL,                          -- IANA TZ, e.g. America/Chicago
  currency_code CHAR(3) NOT NULL,                  -- ISO-4217, e.g. USD
  check_in_time TIME NOT NULL DEFAULT '15:00',
  check_out_time TIME NOT NULL DEFAULT '11:00',
  current_business_date DATE NOT NULL,             -- FR-057: distinct from clock date
  inspection_required BOOLEAN NOT NULL DEFAULT TRUE, -- FR-043
  allow_unsettled_checkout BOOLEAN NOT NULL DEFAULT FALSE,
  cancellation_window_hours INT NOT NULL DEFAULT 24 CHECK (cancellation_window_hours >= 0),
  cancellation_fee_bps INT NOT NULL DEFAULT 10000 CHECK (cancellation_fee_bps BETWEEN 0 AND 10000),
  no_show_fee_bps INT NOT NULL DEFAULT 10000 CHECK (no_show_fee_bps BETWEEN 0 AND 10000),
  deposit_policy_bps INT NOT NULL DEFAULT 0 CHECK (deposit_policy_bps BETWEEN 0 AND 10000),
  rounding_mode rounding_mode NOT NULL DEFAULT 'half_up',
  confirmation_seq BIGINT NOT NULL DEFAULT 1000,
  invoice_seq BIGINT NOT NULL DEFAULT 1000,
  is_setup_complete BOOLEAN NOT NULL DEFAULT FALSE, -- FR-010
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,                     -- Argon2id / scrypt hash, never plaintext
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,      -- FR-006
  mfa_secret_encrypted TEXT,                       -- Envelope-encrypted (NFR-011)
  is_active BOOLEAN NOT NULL DEFAULT TRUE,         -- FR-004
  failed_login_attempts INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE property_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role staff_role NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  invited_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, user_id),
  UNIQUE (property_id, id)
);

-- Explicit delegated (*) permissions from SRS Sec 2
CREATE TABLE membership_permission_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  membership_id UUID NOT NULL,
  permission_key TEXT NOT NULL,
  granted_by_user_id UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (property_id, membership_id) REFERENCES property_memberships(property_id, id)
);

CREATE UNIQUE INDEX idx_active_permission_grant
  ON membership_permission_grants (property_id, membership_id, permission_key)
  WHERE revoked_at IS NULL;

CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  active_property_id UUID REFERENCES properties(id),
  token_hash TEXT NOT NULL UNIQUE,                 -- SHA-256 of opaque session token
  ip_address INET,
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_sessions_user_active ON sessions (user_id) WHERE revoked_at IS NULL;

CREATE TABLE password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Time-bounded, owner-authorized platform support access (Sec 2.1, NFR-010)
CREATE TABLE support_access_grants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  support_user_id UUID NOT NULL REFERENCES users(id),
  approved_by_user_id UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (expires_at > created_at)
);

-- =============================================================================
-- 2. INVENTORY, RATES & TAXES (FR-008 to FR-019)
-- =============================================================================

CREATE TABLE tax_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  rate_bps INT NOT NULL CHECK (rate_bps BETWEEN 0 AND 10000), -- 1000 = 10.00%
  mode tax_mode NOT NULL DEFAULT 'exclusive',
  applies_to_room_nights BOOLEAN NOT NULL DEFAULT TRUE,
  applies_to_fees BOOLEAN NOT NULL DEFAULT FALSE,
  effective_from DATE NOT NULL,
  effective_to DATE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  UNIQUE (property_id, id),
  UNIQUE (property_id, code, effective_from)
);

CREATE TABLE room_types (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  max_adults INT NOT NULL CHECK (max_adults >= 1),
  max_children INT NOT NULL DEFAULT 0 CHECK (max_children >= 0),
  max_occupancy INT NOT NULL CHECK (max_occupancy >= 1),
  base_rate_minor BIGINT NOT NULL CHECK (base_rate_minor >= 0),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  UNIQUE (property_id, code)
);

CREATE TABLE rooms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  room_type_id UUID NOT NULL,
  room_number TEXT NOT NULL,
  floor TEXT,
  notes TEXT,
  -- FR-039: three independent status dimensions
  occupancy_status room_occupancy_status NOT NULL DEFAULT 'vacant',
  cleanliness_status room_cleanliness_status NOT NULL DEFAULT 'clean',
  operational_status room_operational_status NOT NULL DEFAULT 'in_service',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  version INT NOT NULL DEFAULT 1,                  -- BR-007 optimistic concurrency
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  UNIQUE (property_id, room_number),
  FOREIGN KEY (property_id, room_type_id) REFERENCES room_types(property_id, id)
);

CREATE INDEX idx_rooms_property_type ON rooms (property_id, room_type_id) WHERE is_active = TRUE;

CREATE TABLE rate_plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  room_type_id UUID NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  fallback_rate_minor BIGINT NOT NULL CHECK (fallback_rate_minor >= 0),
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  UNIQUE (property_id, code),
  FOREIGN KEY (property_id, room_type_id) REFERENCES room_types(property_id, id)
);

CREATE TABLE rate_plan_dates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  rate_plan_id UUID NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,                          -- inclusive date range for pricing
  nightly_rate_minor BIGINT NOT NULL CHECK (nightly_rate_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date >= start_date),
  FOREIGN KEY (property_id, rate_plan_id) REFERENCES rate_plans(property_id, id),
  EXCLUDE USING gist (
    property_id WITH =,
    rate_plan_id WITH =,
    daterange(start_date, end_date, '[]') WITH &&
  )
);

-- =============================================================================
-- 3. GUESTS & RESERVATIONS (FR-020 to FR-038)
-- =============================================================================

CREATE TABLE guests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  address_line1 TEXT,
  city TEXT,
  state_region TEXT,
  postal_code TEXT,
  country_code CHAR(2),
  notes TEXT,
  merged_into_guest_id UUID,                       -- FR-028 non-destructive merge
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  FOREIGN KEY (property_id, merged_into_guest_id) REFERENCES guests(property_id, id)
);

CREATE INDEX idx_guests_property_name ON guests (property_id, lower(last_name), lower(first_name));
CREATE INDEX idx_guests_property_email ON guests (property_id, lower(email)) WHERE email IS NOT NULL;

CREATE TABLE reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  confirmation_number TEXT NOT NULL,               -- FR-021 property-unique
  guest_id UUID NOT NULL,
  room_type_id UUID NOT NULL,
  rate_plan_id UUID NOT NULL,
  status reservation_status NOT NULL DEFAULT 'confirmed',
  check_in_date DATE NOT NULL,                     -- BR-001 arrival-inclusive
  check_out_date DATE NOT NULL,                    -- BR-001 departure-exclusive
  adults INT NOT NULL CHECK (adults >= 1),
  children INT NOT NULL DEFAULT 0 CHECK (children >= 0),
  booking_source TEXT NOT NULL DEFAULT 'direct',   -- direct, phone, walk_in
  currency_code CHAR(3) NOT NULL,
  quoted_total_minor BIGINT NOT NULL CHECK (quoted_total_minor >= 0),
  deposit_required_minor BIGINT NOT NULL DEFAULT 0 CHECK (deposit_required_minor >= 0),
  special_requests TEXT,
  internal_notes TEXT,
  actual_check_in_at TIMESTAMPTZ,
  actual_check_out_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  cancellation_reason TEXT,
  no_show_at TIMESTAMPTZ,
  created_by_user_id UUID REFERENCES users(id),
  version INT NOT NULL DEFAULT 1,                  -- BR-007 optimistic concurrency
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (check_out_date > check_in_date),          -- BR-001
  UNIQUE (property_id, id),
  UNIQUE (property_id, confirmation_number),
  FOREIGN KEY (property_id, guest_id) REFERENCES guests(property_id, id),
  FOREIGN KEY (property_id, room_type_id) REFERENCES room_types(property_id, id),
  FOREIGN KEY (property_id, rate_plan_id) REFERENCES rate_plans(property_id, id)
);

CREATE INDEX idx_reservations_property_dates
  ON reservations (property_id, check_in_date, check_out_date)
  WHERE status IN ('confirmed', 'checked_in');
CREATE INDEX idx_reservations_property_status ON reservations (property_id, status);

-- FR-019: Booked nightly rate snapshots (never silently mutated by rate-plan edits)
CREATE TABLE reservation_rate_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  reservation_id UUID NOT NULL,
  stay_date DATE NOT NULL,
  original_rate_minor BIGINT NOT NULL CHECK (original_rate_minor >= 0),
  effective_rate_minor BIGINT NOT NULL CHECK (effective_rate_minor >= 0),
  currency_code CHAR(3) NOT NULL,
  override_reason TEXT,
  override_by_user_id UUID REFERENCES users(id),
  snapshot_version INT NOT NULL DEFAULT 1,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (property_id, reservation_id) REFERENCES reservations(property_id, id)
);

CREATE INDEX idx_rate_snapshots_res_date
  ON reservation_rate_snapshots (property_id, reservation_id, stay_date)
  WHERE is_current = TRUE;

-- FR-014: Zero overlapping active physical room assignments enforced by PostgreSQL GiST
CREATE TABLE room_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  reservation_id UUID NOT NULL,
  room_id UUID NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by_user_id UUID REFERENCES users(id),
  released_at TIMESTAMPTZ,
  release_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date > start_date),
  FOREIGN KEY (property_id, reservation_id) REFERENCES reservations(property_id, id),
  FOREIGN KEY (property_id, room_id) REFERENCES rooms(property_id, id),
  EXCLUDE USING gist (
    property_id WITH =,
    room_id WITH =,
    daterange(start_date, end_date, '[)') WITH &&
  ) WHERE (is_active = TRUE)
);

CREATE INDEX idx_room_assignments_calendar
  ON room_assignments (property_id, start_date, end_date)
  WHERE is_active = TRUE;

-- FR-038: Immutable front desk & reservation activity timeline
CREATE TABLE reservation_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  reservation_id UUID NOT NULL,
  event_type TEXT NOT NULL,
  from_status reservation_status,
  to_status reservation_status,
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  actor_user_id UUID REFERENCES users(id),
  correlation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (property_id, reservation_id) REFERENCES reservations(property_id, id)
);

CREATE INDEX idx_res_events_timeline
  ON reservation_status_events (property_id, reservation_id, created_at);

-- =============================================================================
-- 4. HOUSEKEEPING & MAINTENANCE (FR-018, FR-039 to FR-047)
-- =============================================================================

CREATE TABLE maintenance_issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  room_id UUID NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  priority task_priority NOT NULL DEFAULT 'normal',
  status maintenance_status NOT NULL DEFAULT 'open',
  removes_inventory BOOLEAN NOT NULL DEFAULT FALSE,
  reported_by_user_id UUID REFERENCES users(id),
  assigned_to_user_id UUID REFERENCES users(id),
  resolved_by_user_id UUID REFERENCES users(id),
  resolved_at TIMESTAMPTZ,
  resolution_notes TEXT,
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  FOREIGN KEY (property_id, room_id) REFERENCES rooms(property_id, id)
);

CREATE TABLE room_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  room_id UUID NOT NULL,
  maintenance_issue_id UUID,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,                          -- departure-exclusive [start, end)
  reason TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by_user_id UUID REFERENCES users(id),
  released_by_user_id UUID REFERENCES users(id),
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (end_date > start_date),
  FOREIGN KEY (property_id, room_id) REFERENCES rooms(property_id, id),
  FOREIGN KEY (property_id, maintenance_issue_id) REFERENCES maintenance_issues(property_id, id)
);

CREATE INDEX idx_room_blocks_active_dates
  ON room_blocks (property_id, start_date, end_date)
  WHERE is_active = TRUE;

CREATE TABLE housekeeping_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  room_id UUID NOT NULL,
  task_type TEXT NOT NULL DEFAULT 'turnover',      -- turnover, stayover, deep_clean, inspection
  due_date DATE NOT NULL,
  priority task_priority NOT NULL DEFAULT 'normal',
  status hk_task_status NOT NULL DEFAULT 'unassigned',
  assigned_to_user_id UUID REFERENCES users(id),
  operational_notes TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  inspected_by_user_id UUID REFERENCES users(id),
  inspected_at TIMESTAMPTZ,
  inspection_notes TEXT,
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (property_id, room_id) REFERENCES rooms(property_id, id)
);

CREATE INDEX idx_hk_tasks_property_due ON housekeeping_tasks (property_id, due_date, status);

CREATE TABLE room_status_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  room_id UUID NOT NULL,
  dimension TEXT NOT NULL CHECK (dimension IN ('occupancy', 'cleanliness', 'operational')),
  from_value TEXT,
  to_value TEXT NOT NULL,
  reason TEXT,
  actor_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (property_id, room_id) REFERENCES rooms(property_id, id)
);

-- =============================================================================
-- 5. BILLING, IMMUTABLE LEDGER & NIGHT AUDIT (FR-048 to FR-066)
-- =============================================================================

CREATE TABLE folios (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  reservation_id UUID NOT NULL,
  currency_code CHAR(3) NOT NULL,
  is_settled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  UNIQUE (property_id, reservation_id),
  FOREIGN KEY (property_id, reservation_id) REFERENCES reservations(property_id, id)
);

-- Append-only immutable financial ledger (FR-053, BR-005).
-- Debits (charges/taxes/fees) are positive; Credits (payments/refund adjustments) are negative.
CREATE TABLE folio_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  folio_id UUID NOT NULL,
  entry_type folio_entry_type NOT NULL,
  business_date DATE NOT NULL,                     -- FR-057 accounting date
  description TEXT NOT NULL,
  quantity INT NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_amount_minor BIGINT NOT NULL,
  amount_minor BIGINT NOT NULL,                    -- signed minor units (+debit / -credit)
  currency_code CHAR(3) NOT NULL,
  charge_key TEXT,                                 -- e.g. '<res_id>:2026-12-20:ROOM_NIGHT'
  tax_rule_id UUID,
  reverses_entry_id UUID,                          -- compensating link (FR-052, FR-053)
  reason TEXT,
  actor_user_id UUID REFERENCES users(id),
  correlation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  FOREIGN KEY (property_id, folio_id) REFERENCES folios(property_id, id),
  FOREIGN KEY (property_id, tax_rule_id) REFERENCES tax_rules(property_id, id),
  FOREIGN KEY (property_id, reverses_entry_id) REFERENCES folio_entries(property_id, id)
);

CREATE UNIQUE INDEX idx_folio_entries_charge_key
  ON folio_entries (property_id, charge_key)
  WHERE charge_key IS NOT NULL;
CREATE INDEX idx_folio_entries_folio ON folio_entries (property_id, folio_id, created_at);
CREATE INDEX idx_folio_entries_business_date ON folio_entries (property_id, business_date);

-- External / manual payment records (no raw card data ever stored — Sec 8.1)
CREATE TABLE payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  folio_id UUID NOT NULL,
  folio_entry_id UUID,                             -- populated once status = 'completed'
  original_payment_id UUID,                        -- set for refunds (FR-052)
  is_refund BOOLEAN NOT NULL DEFAULT FALSE,
  method payment_method NOT NULL,
  reference_number TEXT NOT NULL,                  -- external receipt/terminal ref
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency_code CHAR(3) NOT NULL,
  status payment_status NOT NULL DEFAULT 'pending',
  transaction_date DATE NOT NULL,
  reason TEXT,
  recorded_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, id),
  UNIQUE (property_id, reference_number),
  FOREIGN KEY (property_id, folio_id) REFERENCES folios(property_id, id),
  FOREIGN KEY (property_id, folio_entry_id) REFERENCES folio_entries(property_id, id),
  FOREIGN KEY (property_id, original_payment_id) REFERENCES payments(property_id, id)
);

CREATE TABLE invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL,
  folio_id UUID NOT NULL,
  invoice_number TEXT NOT NULL,                    -- FR-055 property-unique
  issued_business_date DATE NOT NULL,
  currency_code CHAR(3) NOT NULL,
  subtotal_minor BIGINT NOT NULL,
  tax_total_minor BIGINT NOT NULL,
  total_charges_minor BIGINT NOT NULL,
  total_payments_minor BIGINT NOT NULL,
  balance_minor BIGINT NOT NULL,
  issued_by_user_id UUID REFERENCES users(id),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, invoice_number),
  FOREIGN KEY (property_id, folio_id) REFERENCES folios(property_id, id)
);

-- FR-059 / FR-066: Night audit close snapshot (idempotent per property + business_date)
CREATE TABLE night_audit_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  business_date DATE NOT NULL,
  status night_audit_status NOT NULL DEFAULT 'completed',
  sellable_rooms INT NOT NULL CHECK (sellable_rooms >= 0),
  occupied_rooms INT NOT NULL CHECK (occupied_rooms >= 0),
  arrivals_count INT NOT NULL DEFAULT 0,
  departures_count INT NOT NULL DEFAULT 0,
  no_shows_count INT NOT NULL DEFAULT 0,
  posted_room_charges_count INT NOT NULL DEFAULT 0,
  room_revenue_minor BIGINT NOT NULL DEFAULT 0,
  ancillary_revenue_minor BIGINT NOT NULL DEFAULT 0,
  tax_total_minor BIGINT NOT NULL DEFAULT 0,
  payments_collected_minor BIGINT NOT NULL DEFAULT 0,
  refunds_minor BIGINT NOT NULL DEFAULT 0,
  outstanding_balance_minor BIGINT NOT NULL DEFAULT 0,
  currency_code CHAR(3) NOT NULL,
  closed_by_user_id UUID NOT NULL REFERENCES users(id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, business_date)
);

CREATE TABLE night_audit_exceptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  business_date DATE NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('blocking', 'informational')),
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  entity_type TEXT,
  entity_id UUID,
  overridden_by_user_id UUID REFERENCES users(id),
  override_reason TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- 6. AUDIT, IDEMPOTENCY & INTEGRATIONS (IF-002, IF-003, NFR-013, NFR-018)
-- =============================================================================

CREATE TABLE audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID REFERENCES properties(id),      -- NULL only for global auth events
  actor_user_id UUID REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id UUID,
  reason TEXT,
  outcome audit_outcome NOT NULL DEFAULT 'success',
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,     -- strictly redacted (no passwords/tokens/cards)
  correlation_id TEXT,
  ip_address INET,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_events_property_time ON audit_events (property_id, created_at DESC);

CREATE TABLE idempotency_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  endpoint TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INT NOT NULL,
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (property_id, endpoint, idempotency_key)
);

CREATE TABLE integration_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id UUID NOT NULL REFERENCES properties(id),
  provider TEXT NOT NULL,                          -- email, payment_processor, ota
  external_event_id TEXT,
  direction TEXT NOT NULL CHECK (direction IN ('outbound', 'inbound')),
  event_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed', 'reconciled')),
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::JSONB,
  correlation_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- =============================================================================
-- Triggers: updated_at & Immutable Ledger Protection
-- =============================================================================

CREATE TRIGGER trg_properties_updated_at BEFORE UPDATE ON properties FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_memberships_updated_at BEFORE UPDATE ON property_memberships FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_room_types_updated_at BEFORE UPDATE ON room_types FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_rooms_updated_at BEFORE UPDATE ON rooms FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_rate_plans_updated_at BEFORE UPDATE ON rate_plans FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_guests_updated_at BEFORE UPDATE ON guests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_reservations_updated_at BEFORE UPDATE ON reservations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_maintenance_updated_at BEFORE UPDATE ON maintenance_issues FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_hk_tasks_updated_at BEFORE UPDATE ON housekeeping_tasks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_folios_updated_at BEFORE UPDATE ON folios FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_payments_updated_at BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_integrations_updated_at BEFORE UPDATE ON integration_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Strict immutability (BR-005, BR-008, FR-053, FR-066, NFR-013)
CREATE TRIGGER trg_folio_entries_immutable BEFORE UPDATE OR DELETE ON folio_entries FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER trg_res_events_immutable BEFORE UPDATE OR DELETE ON reservation_status_events FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER trg_room_events_immutable BEFORE UPDATE OR DELETE ON room_status_events FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER trg_night_audit_immutable BEFORE UPDATE OR DELETE ON night_audit_runs FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER trg_audit_events_immutable BEFORE UPDATE OR DELETE ON audit_events FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- =============================================================================
-- Row-Level Security (RLS) Tenant Isolation (NFR-010)
-- Every request transaction must run: SET LOCAL app.current_property_id = '<uuid>';
-- Note: Table owners bypass RLS unless FORCE ROW LEVEL SECURITY is enabled.
-- =============================================================================

ALTER TABLE tax_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_types ENABLE ROW LEVEL SECURITY;
ALTER TABLE rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE rate_plan_dates ENABLE ROW LEVEL SECURITY;
ALTER TABLE guests ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservation_rate_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservation_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE maintenance_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE housekeeping_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_status_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE folios ENABLE ROW LEVEL SECURITY;
ALTER TABLE folio_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE night_audit_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE night_audit_exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE integration_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_tax_rules ON tax_rules USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_room_types ON room_types USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_rooms ON rooms USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_rate_plans ON rate_plans USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_rate_plan_dates ON rate_plan_dates USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_guests ON guests USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_reservations ON reservations USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_rate_snapshots ON reservation_rate_snapshots USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_room_assignments ON room_assignments USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_res_events ON reservation_status_events USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_maintenance ON maintenance_issues USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_room_blocks ON room_blocks USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_hk_tasks ON housekeeping_tasks USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_room_events ON room_status_events USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_folios ON folios USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_folio_entries ON folio_entries USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_payments ON payments USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_invoices ON invoices USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_night_audit_runs ON night_audit_runs USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_night_audit_exc ON night_audit_exceptions USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_idempotency ON idempotency_keys USING (property_id = app_current_property_id());
CREATE POLICY tenant_isolation_integrations ON integration_events USING (property_id = app_current_property_id());
