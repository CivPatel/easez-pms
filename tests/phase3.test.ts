import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FrontDeskService } from '../src/modules/front-desk/service.ts';
import { generateTotpCode } from '../src/modules/identity/crypto.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { InventoryService } from '../src/modules/inventory/service.ts';
import { ReservationService } from '../src/modules/reservations/service.ts';
import { createSeededStore, DEMO_DEV_PASSWORD, DEMO_OWNER_MFA_SECRET, PROP_HARBORVIEW_ID } from '../src/store/seed.ts';

function setup() {
  const store = createSeededStore();
  const identity = new IdentityService(store);
  const inventory = new InventoryService(store);
  const reservations = new ReservationService(store, inventory);
  const frontDesk = new FrontDeskService(store, reservations);
  const owner = identity.signIn({
    email: 'owner@harborview.example',
    password: DEMO_DEV_PASSWORD,
    mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
  });
  const manager = identity.signIn({ email: 'manager@harborview.example', password: DEMO_DEV_PASSWORD });
  const desk = identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD });
  return { store, inventory, reservations, frontDesk, ownerCtx: owner.context, managerCtx: manager.context, deskCtx: desk.context };
}

describe('UAT-04 — Front desk queues, check-in exceptions, transfer, extend, check-out & reopen (FR-030–038)', () => {
  it('blocks dirty/OOO check-in, allows audited readiness exception, hard-blocks OOO even with exception', async () => {
    const { store, frontDesk, inventory, reservations, managerCtx, deskCtx } = setup();
    const room104 = `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-104`; // dirty STD_Q
    const room105 = `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-105`; // inspected STD_Q -> will block OOO
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    inventory.scheduleOutOfOrderBlock(managerCtx, {
      roomId: room105,
      startDate: '2026-12-20',
      endDate: '2026-12-22',
      reason: 'Window seal repair',
    });

    const created = await reservations.createReservation(deskCtx, {
      guest: { firstName: 'Liam', lastName: 'Patel' },
      roomTypeId: rtStdQ,
      checkInDate: '2026-12-20',
      checkOutDate: '2026-12-22',
      adults: 1,
    });
    const resId = created.reservation.id;

    // 1. OOO room blocked even for manager with exception
    await assert.rejects(
      () =>
        frontDesk.checkIn(managerCtx, resId, {
          roomId: room105,
          depositSatisfied: true,
          allowReadinessException: true,
          exceptionReason: 'VIP override attempt',
        }),
      /out of order/i,
    );

    // 2. Dirty room rejected normally
    await assert.rejects(
      () => frontDesk.checkIn(deskCtx, resId, { roomId: room104, depositSatisfied: true }),
      /not ready/i,
    );

    // 3. Front desk cannot bypass readiness without frontdesk.exception
    await assert.rejects(
      () =>
        frontDesk.checkIn(deskCtx, resId, {
          roomId: room104,
          depositSatisfied: true,
          allowReadinessException: true,
          exceptionReason: 'Attempt',
        }),
      /permission/i,
    );

    // 4. Manager CAN check in with explicit audited exception (dirty -> not OOO)
    const checkedIn = await frontDesk.checkIn(managerCtx, resId, {
      roomId: room104,
      depositSatisfied: true,
      allowReadinessException: true,
      exceptionReason: 'Guest arrived early; touch-up complete verbally',
    });
    assert.equal(checkedIn.status, 'checked_in');
    assert.ok(checkedIn.actualCheckInAt);
    assert.equal(store.rooms.get(room104)?.occupancyStatus, 'occupied');
  });

  it('completes full lifecycle: queue -> check-in -> transfer -> extend -> check-out -> turnover -> reopen -> timeline', async () => {
    const { store, frontDesk, managerCtx, deskCtx } = setup();
    const room101 = `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-101`;
    const room102 = `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-102`;

    // Elena Rostova (res-hv-1) is expected arrival on 2026-12-20 in Room 101
    const qBefore = frontDesk.getQueues(deskCtx);
    assert.equal(qBefore.arrivals.length, 1);
    assert.equal(qBefore.arrivals[0]?.id, 'res-hv-1');

    // Check in
    const ci = await frontDesk.checkIn(deskCtx, 'res-hv-1', { depositSatisfied: true });
    assert.equal(ci.status, 'checked_in');
    assert.equal(store.rooms.get(room101)?.occupancyStatus, 'occupied');

    // Transfer Room 101 -> ready Room 102 (old room 101 becomes vacant+dirty + turnover task!)
    const transferred = await frontDesk.transferRoom(deskCtx, 'res-hv-1', room102, 'Guest requested quieter room');
    assert.equal(transferred.reservation.assignedRoomId, room102);
    assert.equal(store.rooms.get(room101)?.occupancyStatus, 'vacant');
    assert.equal(store.rooms.get(room101)?.cleanlinessStatus, 'dirty');
    assert.equal(store.rooms.get(room102)?.occupancyStatus, 'occupied');
    assert.equal(transferred.turnoverTask.roomId, room101);

    // Extend stay from 2026-12-23 -> 2026-12-25 (includes peak holiday night 24th)
    const ext = await frontDesk.extendOrShortenStay(deskCtx, 'res-hv-1', '2026-12-25');
    assert.equal(ext.reservation.checkOutDate, '2026-12-25');
    assert.ok(BigInt(ext.priceDeltaMinor) > 0n);

    // Add operational note (FR-038)
    frontDesk.addOperationalNote(deskCtx, 'res-hv-1', 'Extra pillows delivered.');

    // Check out requires settled balance or exception reason
    assert.throws(
      () => frontDesk.checkOut(deskCtx, 'res-hv-1', { balanceSettled: false }),
      /Settle the guest folio/i,
    );

    const co = frontDesk.checkOut(deskCtx, 'res-hv-1', { balanceSettled: true });
    assert.equal(co.reservation.status, 'checked_out');
    assert.ok(co.reservation.actualCheckOutAt);
    assert.equal(store.rooms.get(room102)?.occupancyStatus, 'vacant');
    assert.equal(store.rooms.get(room102)?.cleanlinessStatus, 'dirty');
    assert.equal(co.turnoverTask?.roomId, room102);

    // Front desk denied stay reopen (FR-037); Manager allowed
    assert.throws(() => frontDesk.reopenStay(deskCtx, 'res-hv-1', 'Forgot laptop'), /permission/i);
    const reopened = frontDesk.reopenStay(managerCtx, 'res-hv-1', 'Guest extended checkout by 1 day');
    assert.equal(reopened.status, 'checked_in');
    assert.equal(store.rooms.get(room102)?.occupancyStatus, 'occupied');

    // Timeline captures every single event chronologically (FR-038)
    const timeline = frontDesk.getTimeline(deskCtx, 'res-hv-1');
    const types = timeline.map((e) => e.eventType);
    assert.deepEqual(types, [
      'created',
      'checked_in',
      'room_transferred',
      'stay_extended',
      'operational_note',
      'checked_out',
      'stay_reopened',
    ]);
  });

  it('filters arrivals, in-house, and departures queues accurately for any selected date', () => {
    const { frontDesk, deskCtx } = setup();

    // Today (2026-12-20): Elena arrives; Marcus arrives on 22nd; Priya arrives on 24th
    const today = frontDesk.getQueues(deskCtx, '2026-12-20');
    assert.equal(today.isToday, true);
    assert.equal(today.arrivals.length, 1);
    assert.equal(today.arrivals[0]?.id, 'res-hv-1');

    // Future date 2026-12-22: Marcus arrives; Elena is staying over (in-house preview)
    const dec22 = frontDesk.getQueues(deskCtx, '2026-12-22');
    assert.equal(dec22.isToday, false);
    assert.equal(dec22.arrivals.length, 1);
    assert.equal(dec22.arrivals[0]?.id, 'res-hv-2');
    assert.equal(dec22.inHouse.some((r) => r.id === 'res-hv-1'), true);

    // Future date 2026-12-23: Elena departs
    const dec23 = frontDesk.getQueues(deskCtx, '2026-12-23');
    assert.equal(dec23.departures.length, 1);
    assert.equal(dec23.departures[0]?.id, 'res-hv-1');
  });
});
