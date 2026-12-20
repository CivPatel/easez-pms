/**
 * Synthetic Phase 1 seed data mirroring db/seed.sql (NFR-019: synthetic data only).
 * Default local dev credentials are documented in DEMO_USERS for Phase 1 walkthrough & testing.
 */

import { hashPassword } from '../modules/identity/crypto.ts';
import { MemoryStore } from './memory-store.ts';

export const PROP_HARBORVIEW_ID = '11111111-1111-4111-8111-111111111111';
export const PROP_CRESTLINE_ID = '22222222-2222-4222-8222-222222222222';

export const DEMO_DEV_PASSWORD = 'EasezDemo!2026';
export const DEMO_OWNER_MFA_SECRET = '484152424f5256494557323032364d4641'; // dev-only hex secret

export const DEMO_USERS = [
  { email: 'owner@harborview.example', role: 'owner_admin', property: 'Harborview Independent Hotel', mfa: true },
  { email: 'manager@harborview.example', role: 'manager', property: 'Harborview Independent Hotel', mfa: false },
  { email: 'desk@harborview.example', role: 'front_desk', property: 'Harborview Independent Hotel', mfa: false },
  { email: 'hk@harborview.example', role: 'housekeeping', property: 'Harborview Independent Hotel', mfa: false },
  { email: 'finance@harborview.example', role: 'finance', property: 'Harborview Independent Hotel', mfa: false },
  { email: 'owner@crestline.example', role: 'owner_admin', property: 'Crestline Inn', mfa: true },
] as const;

export function createSeededStore(): MemoryStore {
  const store = new MemoryStore();
  const now = new Date().toISOString();
  const devHash = hashPassword(DEMO_DEV_PASSWORD);

  // Properties
  store.properties.set(PROP_HARBORVIEW_ID, {
    id: PROP_HARBORVIEW_ID,
    code: 'harborview',
    name: 'Harborview Independent Hotel',
    legalName: 'Harborview Hospitality LLC',
    addressLine1: '420 Lakeshore Drive',
    city: 'Chicago',
    stateRegion: 'IL',
    postalCode: '60611',
    countryCode: 'US',
    phone: '+1-312-555-0140',
    email: 'frontdesk@harborview.example',
    timezone: 'America/Chicago',
    currencyCode: 'USD',
    checkInTime: '15:00',
    checkOutTime: '11:00',
    currentBusinessDate: '2026-12-20',
    inspectionRequired: true,
    cancellationWindowHours: 24,
    cancellationFeeBps: 10000,
    noShowFeeBps: 10000,
    depositPolicyBps: 2500, // 25% deposit
    roundingMode: 'half_up',
    isSetupComplete: true,
    isActive: true,
    updatedAt: now,
  });

  store.properties.set(PROP_CRESTLINE_ID, {
    id: PROP_CRESTLINE_ID,
    code: 'crestline',
    name: 'Crestline Inn',
    legalName: 'Crestline Properties Inc',
    addressLine1: '88 Ridge Road',
    city: 'Austin',
    stateRegion: 'TX',
    postalCode: '78701',
    countryCode: 'US',
    phone: '+1-512-555-0199',
    email: 'desk@crestline.example',
    timezone: 'America/Chicago',
    currencyCode: 'USD',
    checkInTime: '15:00',
    checkOutTime: '11:00',
    currentBusinessDate: '2026-12-20',
    inspectionRequired: true,
    cancellationWindowHours: 24,
    cancellationFeeBps: 10000,
    noShowFeeBps: 10000,
    depositPolicyBps: 0,
    roundingMode: 'half_up',
    isSetupComplete: true,
    isActive: true,
    updatedAt: now,
  });

  // Users
  const users = [
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', email: 'owner@harborview.example', fullName: 'Shiv Patel', mfaEnabled: true, mfaSecret: DEMO_OWNER_MFA_SECRET },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', email: 'manager@harborview.example', fullName: 'Maya Lin', mfaEnabled: false, mfaSecret: null },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003', email: 'desk@harborview.example', fullName: 'Jordan Brooks', mfaEnabled: false, mfaSecret: null },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004', email: 'hk@harborview.example', fullName: 'Sofia Alvarez', mfaEnabled: false, mfaSecret: null },
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005', email: 'finance@harborview.example', fullName: 'Daniel Okafor', mfaEnabled: false, mfaSecret: null },
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001', email: 'owner@crestline.example', fullName: 'Taylor Morgan', mfaEnabled: true, mfaSecret: DEMO_OWNER_MFA_SECRET },
  ];

  for (const u of users) {
    store.users.set(u.id, {
      ...u,
      passwordHash: devHash,
      isActive: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
      lastLoginAt: null,
      createdAt: now,
    });
  }

  // Memberships (note: Shiv Patel owns Harborview AND is invited to Crestline as manager to demo FR-005 switching!)
  const memberships = [
    { id: 'cccccccc-cccc-4ccc-8ccc-000000000001', propertyId: PROP_HARBORVIEW_ID, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', role: 'owner_admin' as const, delegatedGrants: [] },
    { id: 'cccccccc-cccc-4ccc-8ccc-000000000002', propertyId: PROP_HARBORVIEW_ID, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002', role: 'manager' as const, delegatedGrants: [] },
    { id: 'cccccccc-cccc-4ccc-8ccc-000000000003', propertyId: PROP_HARBORVIEW_ID, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003', role: 'front_desk' as const, delegatedGrants: ['charges.post' as const] },
    { id: 'cccccccc-cccc-4ccc-8ccc-000000000004', propertyId: PROP_HARBORVIEW_ID, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004', role: 'housekeeping' as const, delegatedGrants: [] },
    { id: 'cccccccc-cccc-4ccc-8ccc-000000000005', propertyId: PROP_HARBORVIEW_ID, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000005', role: 'finance' as const, delegatedGrants: [] },
    { id: 'dddddddd-dddd-4ddd-8ddd-000000000001', propertyId: PROP_CRESTLINE_ID, userId: 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001', role: 'owner_admin' as const, delegatedGrants: [] },
    { id: 'dddddddd-dddd-4ddd-8ddd-000000000002', propertyId: PROP_CRESTLINE_ID, userId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001', role: 'manager' as const, delegatedGrants: [] },
  ];

  for (const m of memberships) {
    store.memberships.set(m.id, { ...m, isActive: true, createdAt: now });
  }

  // Tax rules
  const taxes = [
    { id: '33333333-3333-4333-8333-000000000001', propertyId: PROP_HARBORVIEW_ID, code: 'CITY_OCC', name: 'City Occupancy Tax', rateBps: 1000, mode: 'exclusive' as const, appliesToRoomNights: true, appliesToFees: false, effectiveFrom: '2026-01-01', effectiveTo: null, isActive: true },
    { id: '33333333-3333-4333-8333-000000000002', propertyId: PROP_HARBORVIEW_ID, code: 'STATE_LODGE', name: 'State Lodging Tax', rateBps: 500, mode: 'exclusive' as const, appliesToRoomNights: true, appliesToFees: true, effectiveFrom: '2026-01-01', effectiveTo: null, isActive: true },
    { id: '33333333-3333-4333-8333-000000000003', propertyId: PROP_CRESTLINE_ID, code: 'CITY_OCC', name: 'Austin Hotel Tax', rateBps: 1500, mode: 'exclusive' as const, appliesToRoomNights: true, appliesToFees: false, effectiveFrom: '2026-01-01', effectiveTo: null, isActive: true },
  ];
  for (const t of taxes) store.taxRules.set(t.id, t);

  // Room types
  const rtStdQ = '44444444-4444-4444-8444-000000000001';
  const rtDlxK = '44444444-4444-4444-8444-000000000002';
  const rtSuite = '44444444-4444-4444-8444-000000000003';
  const rtCrest = '44444444-4444-4444-8444-000000000004';

  store.roomTypes.set(rtStdQ, { id: rtStdQ, propertyId: PROP_HARBORVIEW_ID, code: 'STD_Q', name: 'Standard Queen', description: 'Cozy queen room overlooking the courtyard.', maxAdults: 2, maxChildren: 1, maxOccupancy: 3, baseRateMinor: 14900n, isActive: true });
  store.roomTypes.set(rtDlxK, { id: rtDlxK, propertyId: PROP_HARBORVIEW_ID, code: 'DLX_K', name: 'Deluxe King', description: 'Spacious king room with work desk.', maxAdults: 2, maxChildren: 2, maxOccupancy: 4, baseRateMinor: 18900n, isActive: true });
  store.roomTypes.set(rtSuite, { id: rtSuite, propertyId: PROP_HARBORVIEW_ID, code: 'SUITE', name: 'Lakeview Suite', description: 'Corner suite with separate lounge.', maxAdults: 4, maxChildren: 2, maxOccupancy: 4, baseRateMinor: 27900n, isActive: true });
  store.roomTypes.set(rtCrest, { id: rtCrest, propertyId: PROP_CRESTLINE_ID, code: 'STD_K', name: 'Standard King', description: 'Ridge-view king room.', maxAdults: 2, maxChildren: 0, maxOccupancy: 2, baseRateMinor: 12900n, isActive: true });

  // 24 Harborview rooms
  const addRooms = (propertyId: string, roomTypeId: string, numbers: string[], floor: string, dirtyNums: string[] = [], cleanNums: string[] = []) => {
    for (const num of numbers) {
      const id = `room-${propertyId.slice(0, 4)}-${num}`;
      const cleanlinessStatus = dirtyNums.includes(num) ? 'dirty' : cleanNums.includes(num) ? 'clean' : 'inspected';
      store.rooms.set(id, {
        id,
        propertyId,
        roomTypeId,
        roomNumber: num,
        floor,
        notes: null,
        occupancyStatus: 'vacant',
        cleanlinessStatus,
        operationalStatus: 'in_service',
        isActive: true,
        version: 1,
      });
    }
  };
  addRooms(PROP_HARBORVIEW_ID, rtStdQ, ['101', '102', '103', '104', '105', '106', '107', '108'], '1', ['104'], ['103']);
  addRooms(PROP_HARBORVIEW_ID, rtDlxK, ['201', '202', '203', '204', '205', '206', '207', '208', '209', '210'], '2', [], ['204']);
  addRooms(PROP_HARBORVIEW_ID, rtSuite, ['301', '302', '303', '304', '305', '306'], '3', ['305']);
  addRooms(PROP_CRESTLINE_ID, rtCrest, ['101', '102'], '1');

  // Rate plans & holiday overrides
  const rpStdQ = '55555555-5555-4555-8555-000000000001';
  const rpDlxK = '55555555-5555-4555-8555-000000000002';
  const rpSuite = '55555555-5555-4555-8555-000000000003';
  const rpCrest = '55555555-5555-4555-8555-000000000004';

  store.ratePlans.set(rpStdQ, { id: rpStdQ, propertyId: PROP_HARBORVIEW_ID, roomTypeId: rtStdQ, code: 'BAR_STD_Q', name: 'Best Available — Queen', fallbackRateMinor: 14900n, isDefault: true, isActive: true });
  store.ratePlans.set(rpDlxK, { id: rpDlxK, propertyId: PROP_HARBORVIEW_ID, roomTypeId: rtDlxK, code: 'BAR_DLX_K', name: 'Best Available — King', fallbackRateMinor: 18900n, isDefault: true, isActive: true });
  store.ratePlans.set(rpSuite, { id: rpSuite, propertyId: PROP_HARBORVIEW_ID, roomTypeId: rtSuite, code: 'BAR_SUITE', name: 'Best Available — Suite', fallbackRateMinor: 27900n, isDefault: true, isActive: true });
  store.ratePlans.set(rpCrest, { id: rpCrest, propertyId: PROP_CRESTLINE_ID, roomTypeId: rtCrest, code: 'BAR_STD_K', name: 'Standard Rate', fallbackRateMinor: 12900n, isDefault: true, isActive: true });

  store.ratePlanDates.set('rpd-1', { id: 'rpd-1', propertyId: PROP_HARBORVIEW_ID, ratePlanId: rpStdQ, startDate: '2026-12-24', endDate: '2027-01-02', nightlyRateMinor: 19900n });
  store.ratePlanDates.set('rpd-2', { id: 'rpd-2', propertyId: PROP_HARBORVIEW_ID, ratePlanId: rpDlxK, startDate: '2026-12-24', endDate: '2027-01-02', nightlyRateMinor: 24900n });
  store.ratePlanDates.set('rpd-3', { id: 'rpd-3', propertyId: PROP_HARBORVIEW_ID, ratePlanId: rpSuite, startDate: '2026-12-24', endDate: '2027-01-02', nightlyRateMinor: 35900n });

  // Synthetic guests & active reservations so the 30-day calendar & search are alive immediately (Phase 2)
  const sampleGuests = [
    { id: 'guest-hv-1', firstName: 'Elena', lastName: 'Rostova', email: 'elena.rostova@example.com', phone: '+1-312-555-0211' },
    { id: 'guest-hv-2', firstName: 'Marcus', lastName: 'Chen', email: 'marcus.chen@example.com', phone: '+1-312-555-0224' },
    { id: 'guest-hv-3', firstName: 'Priya', lastName: 'Desai', email: 'priya.desai@example.com', phone: '+1-630-555-0288' },
  ];
  for (const g of sampleGuests) {
    store.guests.set(g.id, {
      ...g,
      propertyId: PROP_HARBORVIEW_ID,
      addressLine1: null,
      city: 'Chicago',
      stateRegion: 'IL',
      postalCode: null,
      countryCode: 'US',
      notes: null,
      mergedIntoGuestId: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  const seedBookings = [
    {
      id: 'res-hv-1',
      guestId: 'guest-hv-1',
      roomTypeId: rtStdQ,
      ratePlanId: rpStdQ,
      assignedRoomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-101`,
      checkInDate: '2026-12-20',
      checkOutDate: '2026-12-23',
      adults: 2,
      children: 0,
      nights: [
        { d: '2026-12-20', r: 14900n },
        { d: '2026-12-21', r: 14900n },
        { d: '2026-12-22', r: 14900n },
      ],
      subtotal: 44700n,
      tax: 6705n,
      total: 51405n,
    },
    {
      id: 'res-hv-2',
      guestId: 'guest-hv-2',
      roomTypeId: rtDlxK,
      ratePlanId: rpDlxK,
      assignedRoomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-201`,
      checkInDate: '2026-12-22',
      checkOutDate: '2026-12-26',
      adults: 2,
      children: 1,
      nights: [
        { d: '2026-12-22', r: 18900n },
        { d: '2026-12-23', r: 18900n },
        { d: '2026-12-24', r: 24900n },
        { d: '2026-12-25', r: 24900n },
      ],
      subtotal: 87600n,
      tax: 13140n,
      total: 100740n,
    },
    {
      id: 'res-hv-3',
      guestId: 'guest-hv-3',
      roomTypeId: rtSuite,
      ratePlanId: rpSuite,
      assignedRoomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-301`,
      checkInDate: '2026-12-24',
      checkOutDate: '2026-12-28',
      adults: 3,
      children: 1,
      nights: [
        { d: '2026-12-24', r: 35900n },
        { d: '2026-12-25', r: 35900n },
        { d: '2026-12-26', r: 35900n },
        { d: '2026-12-27', r: 35900n },
      ],
      subtotal: 143600n,
      tax: 21540n,
      total: 165140n,
    },
  ];

  for (const b of seedBookings) {
    const conf = store.nextConfirmationNumber(PROP_HARBORVIEW_ID, 'harborview', '2026');
    store.commitments.set(b.id, {
      id: b.id,
      propertyId: PROP_HARBORVIEW_ID,
      roomTypeId: b.roomTypeId,
      assignedRoomId: b.assignedRoomId,
      checkInDate: b.checkInDate,
      checkOutDate: b.checkOutDate,
      status: 'confirmed',
      createdAt: now,
    });
    store.reservations.set(b.id, {
      id: b.id,
      propertyId: PROP_HARBORVIEW_ID,
      confirmationNumber: conf,
      guestId: b.guestId,
      roomTypeId: b.roomTypeId,
      ratePlanId: b.ratePlanId,
      assignedRoomId: b.assignedRoomId,
      status: 'confirmed',
      checkInDate: b.checkInDate,
      checkOutDate: b.checkOutDate,
      adults: b.adults,
      children: b.children,
      bookingSource: 'direct',
      currencyCode: 'USD',
      quotedSubtotalMinor: b.subtotal,
      quotedTaxTotalMinor: b.tax,
      quotedTotalMinor: b.total,
      depositRequiredMinor: b.total / 4n,
      assessedFeeMinor: 0n,
      specialRequests: null,
      internalNotes: null,
      actualCheckInAt: null,
      actualCheckOutAt: null,
      cancelledAt: null,
      cancellationReason: null,
      noShowAt: null,
      createdByUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003',
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    for (const n of b.nights) {
      store.appendRateSnapshot({
        propertyId: PROP_HARBORVIEW_ID,
        reservationId: b.id,
        stayDate: n.d,
        originalRateMinor: n.r,
        effectiveRateMinor: n.r,
        currencyCode: 'USD',
        overrideReason: null,
        overrideByUserId: null,
        snapshotVersion: 1,
        isCurrent: true,
      });
    }
    store.appendReservationEvent({
      propertyId: PROP_HARBORVIEW_ID,
      reservationId: b.id,
      eventType: 'created',
      fromStatus: null,
      toStatus: 'confirmed',
      reason: 'Seeded demo reservation',
      metadata: { confirmationNumber: conf },
      actorUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000003',
      correlationId: 'seed-init',
    });
  }

  // Seed one maintenance issue + linked OOO block on Room 305 for Phase 4 visibility
  store.maintenanceIssues.set('maint-hv-305', {
    id: 'maint-hv-305',
    propertyId: PROP_HARBORVIEW_ID,
    roomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-305`,
    title: 'HVAC Thermostat Unresponsive',
    description: 'Thermostat screen blank; parts ordered for replacement.',
    priority: 'high',
    status: 'open',
    removesInventory: true,
    reportedByUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004',
    assignedToUserId: null,
    resolvedByUserId: null,
    resolvedAt: null,
    resolutionNotes: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  store.roomBlocks.set('block-hv-305', {
    id: 'block-hv-305',
    propertyId: PROP_HARBORVIEW_ID,
    roomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-305`,
    maintenanceIssueId: 'maint-hv-305',
    startDate: '2026-12-20',
    endDate: '2026-12-23',
    reason: 'HVAC filter & thermostat replacement',
    isActive: true,
    createdByUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000002',
    releasedByUserId: null,
    releasedAt: null,
    createdAt: now,
  });
  const room305 = store.rooms.get(`room-${PROP_HARBORVIEW_ID.slice(0, 4)}-305`);
  if (room305) room305.operationalStatus = 'out_of_order';

  // Seed initial HK tasks (Room 104 dirty assigned to Sofia; Room 103 awaiting inspection)
  store.housekeepingTasks.set('hk-hv-104', {
    id: 'hk-hv-104',
    propertyId: PROP_HARBORVIEW_ID,
    roomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-104`,
    taskType: 'turnover',
    dueDate: '2026-12-20',
    priority: 'high',
    status: 'assigned',
    assignedToUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004',
    operationalNotes: 'Early check-in requested for Room 104.',
    startedAt: null,
    completedAt: null,
    inspectedByUserId: null,
    inspectedAt: null,
    inspectionNotes: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  store.housekeepingTasks.set('hk-hv-103', {
    id: 'hk-hv-103',
    propertyId: PROP_HARBORVIEW_ID,
    roomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-103`,
    taskType: 'inspection',
    dueDate: '2026-12-20',
    priority: 'normal',
    status: 'completed',
    assignedToUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004',
    operationalNotes: 'Cleaned and awaiting supervisor inspection.',
    startedAt: now,
    completedAt: now,
    inspectedByUserId: null,
    inspectedAt: null,
    inspectionNotes: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });

  store.appendAuditEvent({
    propertyId: PROP_HARBORVIEW_ID,
    actorUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001',
    action: 'property.seeded',
    targetType: 'property',
    targetId: PROP_HARBORVIEW_ID,
    reason: 'Phase 1 & 2 synthetic pilot initialization',
    outcome: 'success',
    metadata: { rooms: 24, roomTypes: 3, reservations: seedBookings.length },
    correlationId: 'seed-init',
  });

  return store;
}
