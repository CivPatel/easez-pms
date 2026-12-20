import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateTotpCode } from '../src/modules/identity/crypto.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { InventoryService } from '../src/modules/inventory/service.ts';
import { ReservationService } from '../src/modules/reservations/service.ts';
import { createSeededStore, DEMO_DEV_PASSWORD, DEMO_OWNER_MFA_SECRET, PROP_CRESTLINE_ID, PROP_HARBORVIEW_ID } from '../src/store/seed.ts';

function setup() {
  const store = createSeededStore();
  const identity = new IdentityService(store);
  const inventory = new InventoryService(store);
  const reservations = new ReservationService(store, inventory);
  const owner = identity.signIn({
    email: 'owner@harborview.example',
    password: DEMO_DEV_PASSWORD,
    mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
  });
  const desk = identity.signIn({
    email: 'desk@harborview.example',
    password: DEMO_DEV_PASSWORD,
  });
  return { store, identity, inventory, reservations, ownerCtx: owner.context, deskCtx: desk.context };
}

describe('UAT-03 — Reservations, guests, snapshots, merge & 30-day calendar (FR-015, FR-019–029)', () => {
  it('creates booking, snapshots rates immutably, searches, modifies w/ optimistic lock, cancels & releases capacity', async () => {
    const { store, inventory, reservations, ownerCtx, deskCtx } = setup();
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    // 1. Create booking (Dec 23 fallback $149 + Dec 24 peak $199)
    const created = await reservations.createReservation(deskCtx, {
      guest: { firstName: 'Nadia', lastName: 'Kim', email: 'nadia.kim@example.com', phone: '+1-312-555-0301' },
      roomTypeId: rtStdQ,
      checkInDate: '2026-12-23',
      checkOutDate: '2026-12-25',
      adults: 2,
      sendEmailConfirmation: true,
    });
    const res = created.reservation;
    assert.match(res.confirmationNumber, /^HA-2026-\d+$/);
    assert.equal(res.quotedSubtotalMinor, '34800');
    assert.equal(created.emailDelivery?.status, 'not_configured');

    // 2. FR-019: Changing fallback rate plan later does NOT silently mutate booked snapshot
    const plan = store.ratePlans.get('55555555-5555-4555-8555-000000000001')!;
    plan.fallbackRateMinor = 99900n;
    const fetched = reservations.getReservation(deskCtx, res.id);
    assert.equal(fetched.rateSnapshots[0]?.effectiveRateMinor, '14900');

    // Restore fallback rate for modification quote check
    plan.fallbackRateMinor = 14900n;

    // 3. FR-027: Search by confirmation number & guest name
    assert.equal(reservations.searchReservations(deskCtx, { query: res.confirmationNumber }).length, 1);
    assert.equal(reservations.searchReservations(deskCtx, { query: 'Nadia' }).length, 1);

    // 4. FR-022 + BR-007: Modify dates (extend to Dec 26) & reject stale version
    const modified = await reservations.modifyReservation(deskCtx, res.id, {
      expectedVersion: 1,
      checkOutDate: '2026-12-26',
    });
    assert.equal(modified.reservation.version, 2);
    assert.ok(BigInt(modified.priceDeltaMinor) > 0n);

    await assert.rejects(
      () => reservations.modifyReservation(deskCtx, res.id, { expectedVersion: 1, notes: 'stale' } as never),
      /updated by someone else/i,
    );

    // 5. FR-023: Cancel with policy fee & verify capacity released & record preserved
    const availBeforeCancel = inventory.searchAvailability(deskCtx, {
      checkInDate: '2026-12-23',
      checkOutDate: '2026-12-24',
      adults: 2,
      roomTypeId: rtStdQ,
    }).results[0]!.availableCount;

    const cancelled = reservations.cancelReservation(deskCtx, res.id, 'Guest flight delayed', true);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.assessedFeeMinor, '14900'); // 100% first night policy

    const availAfterCancel = inventory.searchAvailability(deskCtx, {
      checkInDate: '2026-12-23',
      checkOutDate: '2026-12-24',
      adults: 2,
      roomTypeId: rtStdQ,
    }).results[0]!.availableCount;
    assert.equal(availAfterCancel, availBeforeCancel + 1);

    // Record retained in history (BR-008) & timeline populated
    assert.equal(reservations.getReservation(deskCtx, res.id).timeline.length, 3);

    // Reinstatement requires frontdesk.exception (denied for desk, allowed for owner)
    await assert.rejects(
      () => reservations.reinstateReservation(deskCtx, res.id, 'Flight rescheduled'),
      /permission/i,
    );
    const reinstated = await reservations.reinstateReservation(ownerCtx, res.id, 'Guest called back');
    assert.equal(reinstated.status, 'confirmed');
  });

  it('enforces walk-in readiness check & rejects dirty/wrong-date walk-ins (FR-025)', async () => {
    const { reservations, deskCtx } = setup();
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    // Wrong date walk-in rejected
    await assert.rejects(
      () =>
        reservations.createReservation(deskCtx, {
          guest: { firstName: 'Sam', lastName: 'Walk' },
          roomTypeId: rtStdQ,
          checkInDate: '2026-12-23',
          checkOutDate: '2026-12-24',
          adults: 1,
          bookingSource: 'walk_in',
        }),
      /current business date/i,
    );

    // Dirty room 104 walk-in rejected
    await assert.rejects(
      () =>
        reservations.createReservation(deskCtx, {
          guest: { firstName: 'Sam', lastName: 'Walk' },
          roomTypeId: rtStdQ,
          assignedRoomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-104`,
          checkInDate: '2026-12-20',
          checkOutDate: '2026-12-21',
          adults: 1,
          bookingSource: 'walk_in',
        }),
      /not ready/i,
    );

    // Inspected room 102 walk-in succeeds
    const walkIn = await reservations.createReservation(deskCtx, {
      guest: { firstName: 'Sam', lastName: 'Walk' },
      roomTypeId: rtStdQ,
      assignedRoomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-102`,
      checkInDate: '2026-12-20',
      checkOutDate: '2026-12-21',
      adults: 1,
      bookingSource: 'walk_in',
    });
    assert.equal(walkIn.reservation.bookingSource, 'walk_in');
  });

  it('detects duplicate guests and merges non-destructively while re-linking stays (FR-028)', async () => {
    const { reservations, ownerCtx, deskCtx } = setup();
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    const dup = reservations.createGuest(deskCtx, {
      firstName: 'Elena',
      lastName: 'Rostova',
      email: 'elena.rostova@example.com',
    });
    assert.equal(dup.duplicateWarnings.length, 1);

    // Book stay on the duplicate guest
    const booking = await reservations.createReservation(deskCtx, {
      guestId: dup.guest.id,
      roomTypeId: rtStdQ,
      checkInDate: '2026-12-27',
      checkOutDate: '2026-12-28',
      adults: 1,
    });

    // Desk cannot merge guests
    assert.throws(
      () => reservations.mergeGuests(deskCtx, dup.guest.id, 'guest-hv-1', 'duplicate'),
      /permission/i,
    );

    // Owner merges duplicate -> survivor guest-hv-1
    const merged = reservations.mergeGuests(ownerCtx, dup.guest.id, 'guest-hv-1', 'Confirmed same email');
    assert.equal(merged.relinkedStays, 1);
    assert.equal(reservations.getReservation(ownerCtx, booking.reservation.id).guestId, 'guest-hv-1');
  });

  it('renders XSS-safe printable confirmation & accurate 30-day calendar (FR-015, FR-021)', async () => {
    const { identity, reservations, ownerCtx, deskCtx } = setup();
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    const created = await reservations.createReservation(deskCtx, {
      guest: { firstName: '<script>alert(1)</script>', lastName: 'Safe' },
      roomTypeId: rtStdQ,
      checkInDate: '2026-12-29',
      checkOutDate: '2026-12-30',
      adults: 1,
    });
    const html = reservations.renderPrintableConfirmationHtml(deskCtx, created.reservation.id);
    assert.equal(html.includes('<script>'), false);
    assert.equal(html.includes('&lt;script&gt;'), true);

    const cal = reservations.getRoomCalendar(deskCtx, { startDate: '2026-12-20', days: 30 });
    assert.equal(cal.dates.length, 30);
    assert.equal(cal.rooms.length, 24);
    assert.equal(cal.arrivalsCount, 1); // Elena Rostova arrives 2026-12-20
    assert.ok(cal.rooms.find((r) => r.roomNumber === '305')?.blocks.length === 1);

    // Cross-tenant isolation: Crestline cannot see Harborview's reservation
    const crestline = identity.switchActiveProperty(ownerCtx, PROP_CRESTLINE_ID);
    assert.throws(() => reservations.getReservation(crestline, created.reservation.id), /not found/i);
  });

  it('supports audited rate overrides on create & walk-in reservations and enforces permissions (FR-017)', async () => {
    const { store, reservations, ownerCtx, deskCtx } = setup();
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    // Desk without delegated reservations.rate_override is denied
    await assert.rejects(
      () =>
        reservations.createReservation(deskCtx, {
          guest: { firstName: 'Alex', lastName: 'Rate' },
          roomTypeId: rtStdQ,
          checkInDate: '2026-12-20',
          checkOutDate: '2026-12-22',
          adults: 2,
          bookingSource: 'walk_in',
          rateOverride: { nightlyRateMinor: 11900, reason: 'Walk-in special' },
        }),
      /permission/i,
    );

    // Owner/Manager must provide a non-empty reason
    await assert.rejects(
      () =>
        reservations.createReservation(ownerCtx, {
          guest: { firstName: 'Alex', lastName: 'Rate' },
          roomTypeId: rtStdQ,
          checkInDate: '2026-12-20',
          checkOutDate: '2026-12-22',
          adults: 2,
          bookingSource: 'walk_in',
          rateOverride: { nightlyRateMinor: 11900, reason: '   ' },
        }),
      /reason is required/i,
    );

    // Owner walk-in with $119.00/nt override (2 nights = $238.00 + 15% tax $35.70 = $273.70)
    const walkIn = await reservations.createReservation(ownerCtx, {
      guest: { firstName: 'Alex', lastName: 'Rate' },
      roomTypeId: rtStdQ,
      checkInDate: '2026-12-20',
      checkOutDate: '2026-12-22',
      adults: 2,
      bookingSource: 'walk_in',
      rateOverride: { nightlyRateMinor: 11900, reason: 'Walk-in negotiation' },
    });
    assert.equal(walkIn.reservation.quotedSubtotalMinor, '23800');
    assert.equal(walkIn.reservation.quotedTaxTotalMinor, '3570');
    assert.equal(walkIn.reservation.quotedTotalMinor, '27370');
    assert.equal(walkIn.reservation.rateSnapshots[0]?.originalRateMinor, '14900');
    assert.equal(walkIn.reservation.rateSnapshots[0]?.effectiveRateMinor, '11900');
    assert.equal(walkIn.reservation.rateSnapshots[0]?.overrideReason, 'Walk-in negotiation');
    assert.equal(store.getRateOverridesForProperty(PROP_HARBORVIEW_ID).length, 2);
  });
});
