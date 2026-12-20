-- =============================================================================
-- EASEZ TECH — EasezPMS Synthetic Seed Data (Phase 0 Development & UAT)
-- Non-production synthetic data only (NFR-019).
-- Seeds TWO independent hotels so tenant isolation tests (UAT-01 / NFR-010)
-- can prove Property A staff can never read or mutate Property B records.
-- =============================================================================

BEGIN;

-- Deterministic UUIDs for repeatable local testing
-- Property A: Harborview Independent Hotel (24 rooms, USD, America/Chicago)
-- Property B: Crestline Inn (4 rooms, isolation test tenant)

INSERT INTO properties (
  id, code, name, legal_name, address_line1, city, state_region, postal_code,
  country_code, phone, email, timezone, currency_code,
  check_in_time, check_out_time, current_business_date,
  inspection_required, cancellation_window_hours, is_setup_complete
) VALUES
(
  '11111111-1111-4111-8111-111111111111',
  'harborview',
  'Harborview Independent Hotel',
  'Harborview Hospitality LLC',
  '420 Lakeshore Drive',
  'Chicago', 'IL', '60611', 'US',
  '+1-312-555-0140', 'frontdesk@harborview.example',
  'America/Chicago', 'USD',
  '15:00', '11:00', '2026-12-20',
  TRUE, 24, TRUE
),
(
  '22222222-2222-4222-8222-222222222222',
  'crestline',
  'Crestline Inn',
  'Crestline Properties Inc',
  '88 Ridge Road',
  'Austin', 'TX', '78701', 'US',
  '+1-512-555-0199', 'desk@crestline.example',
  'America/Chicago', 'USD',
  '15:00', '11:00', '2026-12-20',
  TRUE, 24, TRUE
)
ON CONFLICT (code) DO NOTHING;

-- Synthetic users (password hashes are placeholder markers; replaced in Phase 1 auth seed)
INSERT INTO users (id, email, full_name, password_hash, mfa_enabled) VALUES
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000001', 'owner@harborview.example',    'Shiv Patel',        'PHASE1_HASH_REQUIRED', TRUE),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000002', 'manager@harborview.example',  'Maya Lin',          'PHASE1_HASH_REQUIRED', FALSE),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000003', 'desk@harborview.example',     'Jordan Brooks',     'PHASE1_HASH_REQUIRED', FALSE),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000004', 'hk@harborview.example',       'Sofia Alvarez',     'PHASE1_HASH_REQUIRED', FALSE),
  ('aaaaaaaa-aaaa-4aaa-8aaa-000000000005', 'finance@harborview.example',  'Daniel Okafor',     'PHASE1_HASH_REQUIRED', FALSE),
  ('bbbbbbbb-bbbb-4bbb-8bbb-000000000001', 'owner@crestline.example',     'Taylor Morgan',     'PHASE1_HASH_REQUIRED', TRUE)
ON CONFLICT (email) DO NOTHING;

INSERT INTO property_memberships (id, property_id, user_id, role) VALUES
  ('cccccccc-cccc-4ccc-8ccc-000000000001', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', 'owner_admin'),
  ('cccccccc-cccc-4ccc-8ccc-000000000002', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', 'manager'),
  ('cccccccc-cccc-4ccc-8ccc-000000000003', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003', 'front_desk'),
  ('cccccccc-cccc-4ccc-8ccc-000000000004', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004', 'housekeeping'),
  ('cccccccc-cccc-4ccc-8ccc-000000000005', '11111111-1111-4111-8111-111111111111', 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005', 'finance'),
  ('dddddddd-dddd-4ddd-8ddd-000000000001', '22222222-2222-4222-8222-222222222222', 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001', 'owner_admin')
ON CONFLICT (property_id, user_id) DO NOTHING;

-- Delegated (*) example: allow Harborview front desk to record external payments (charges.post)
INSERT INTO membership_permission_grants (property_id, membership_id, permission_key, granted_by_user_id, reason)
VALUES (
  '11111111-1111-4111-8111-111111111111',
  'cccccccc-cccc-4ccc-8ccc-000000000003',
  'charges.post',
  'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
  'Pilot delegation: front desk may record external card terminal payments and approved snacks.'
)
ON CONFLICT DO NOTHING;

-- Tax rules (Harborview: 10% occupancy + 5% state lodging = 15% exclusive)
INSERT INTO tax_rules (id, property_id, code, name, rate_bps, mode, applies_to_room_nights, applies_to_fees, effective_from) VALUES
  ('33333333-3333-4333-8333-000000000001', '11111111-1111-4111-8111-111111111111', 'CITY_OCC', 'City Occupancy Tax', 1000, 'exclusive', TRUE, FALSE, '2026-01-01'),
  ('33333333-3333-4333-8333-000000000002', '11111111-1111-4111-8111-111111111111', 'STATE_LODGE', 'State Lodging Tax', 500, 'exclusive', TRUE, TRUE, '2026-01-01'),
  ('33333333-3333-4333-8333-000000000003', '22222222-2222-4222-8222-222222222222', 'CITY_OCC', 'Austin Hotel Tax', 1500, 'exclusive', TRUE, FALSE, '2026-01-01')
ON CONFLICT DO NOTHING;

-- Room types
INSERT INTO room_types (id, property_id, code, name, max_adults, max_children, max_occupancy, base_rate_minor) VALUES
  ('44444444-4444-4444-8444-000000000001', '11111111-1111-4111-8111-111111111111', 'STD_Q', 'Standard Queen', 2, 1, 3, 14900),
  ('44444444-4444-4444-8444-000000000002', '11111111-1111-4111-8111-111111111111', 'DLX_K', 'Deluxe King',    2, 2, 4, 18900),
  ('44444444-4444-4444-8444-000000000003', '11111111-1111-4111-8111-111111111111', 'SUITE', 'Lakeview Suite', 4, 2, 4, 27900),
  ('44444444-4444-4444-8444-000000000004', '22222222-2222-4222-8222-222222222222', 'STD_K', 'Standard King',  2, 0, 2, 12900)
ON CONFLICT DO NOTHING;

-- 24 Rooms for Harborview (8 STD_Q on floor 1, 10 DLX_K on floor 2, 6 SUITE on floor 3)
INSERT INTO rooms (property_id, room_type_id, room_number, floor, cleanliness_status) VALUES
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '101', '1', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '102', '1', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '103', '1', 'clean'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '104', '1', 'dirty'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '105', '1', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '106', '1', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '107', '1', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', '108', '1', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '201', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '202', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '203', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '204', '2', 'clean'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '205', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '206', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '207', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '208', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '209', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', '210', '2', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', '301', '3', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', '302', '3', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', '303', '3', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', '304', '3', 'inspected'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', '305', '3', 'dirty'),
  ('11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', '306', '3', 'inspected')
ON CONFLICT (property_id, room_number) DO NOTHING;

-- 2 Rooms for Crestline Inn (UAT-01 tenant-isolation verification)
INSERT INTO rooms (property_id, room_type_id, room_number, floor, cleanliness_status) VALUES
  ('22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-000000000004', '101', '1', 'inspected'),
  ('22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-000000000004', '102', '1', 'inspected')
ON CONFLICT (property_id, room_number) DO NOTHING;

-- Default Rate Plans + Holiday Peak Date Overrides
INSERT INTO rate_plans (id, property_id, room_type_id, code, name, fallback_rate_minor, is_default) VALUES
  ('55555555-5555-4555-8555-000000000001', '11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000001', 'BAR_STD_Q', 'Best Available — Queen', 14900, TRUE),
  ('55555555-5555-4555-8555-000000000002', '11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000002', 'BAR_DLX_K', 'Best Available — King',  18900, TRUE),
  ('55555555-5555-4555-8555-000000000003', '11111111-1111-4111-8111-111111111111', '44444444-4444-4444-8444-000000000003', 'BAR_SUITE', 'Best Available — Suite', 27900, TRUE),
  ('55555555-5555-4555-8555-000000000004', '22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-000000000004', 'BAR_STD_K', 'Standard Rate',          12900, TRUE)
ON CONFLICT DO NOTHING;

INSERT INTO rate_plan_dates (property_id, rate_plan_id, start_date, end_date, nightly_rate_minor) VALUES
  ('11111111-1111-4111-8111-111111111111', '55555555-5555-4555-8555-000000000001', '2026-12-24', '2027-01-02', 19900),
  ('11111111-1111-4111-8111-111111111111', '55555555-5555-4555-8555-000000000002', '2026-12-24', '2027-01-02', 24900),
  ('11111111-1111-4111-8111-111111111111', '55555555-5555-4555-8555-000000000003', '2026-12-24', '2027-01-02', 35900);

COMMIT;
