import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { conflictError, toSafeErrorBody } from '../src/core/errors.ts';
import {
  assertReservationTransition,
  calculateSellableCapacity,
  evaluateRoomReadiness,
  getStayNights,
  rangesOverlap,
} from '../src/core/inventory.ts';
import {
  addMoney,
  calculateKpis,
  calculateTax,
  divideRound,
  formatMoney,
  money,
  subtractMoney,
} from '../src/core/money.ts';
import { assertPermission, evaluatePermission, type PropertyMembership } from '../src/core/rbac.ts';

const PROP_A = '11111111-1111-4111-8111-111111111111';
const PROP_B = '22222222-2222-4222-8222-222222222222';

describe('money & KPI invariants (Sec 8.1, FR-065)', () => {
  it('performs exact integer minor-unit arithmetic and rejects currency mismatch', () => {
    const room = money(14900, 'USD');
    const fee = money(2500, 'USD');
    assert.equal(formatMoney(addMoney(room, fee)), '174.00 USD');
    assert.equal(formatMoney(subtractMoney(room, fee)), '124.00 USD');
    assert.throws(() => addMoney(room, money(100, 'EUR')), /Cannot combine USD and EUR/);
  });

  it('rounds deterministically under half_up and half_even', () => {
    assert.equal(divideRound(5n, 2n, 'half_up'), 3n);
    assert.equal(divideRound(5n, 2n, 'half_even'), 2n);
    assert.equal(divideRound(7n, 2n, 'half_even'), 4n);
    assert.equal(divideRound(-5n, 2n, 'half_up'), -3n);
  });

  it('calculates exclusive and inclusive taxes accurately', () => {
    const base = money(18999, 'USD'); // $189.99
    // 10% exclusive => 1899.9 cents => 1900 ($19.00)
    const excl = calculateTax(base, { code: 'OCC', rateBps: 1000, mode: 'exclusive' });
    assert.equal(excl.amountMinor, 1900n);

    // $110.00 inclusive of 10% => tax is $10.00
    const incl = calculateTax(money(11000, 'USD'), { code: 'VAT', rateBps: 1000, mode: 'inclusive' });
    assert.equal(incl.amountMinor, 1000n);
  });

  it('computes Occupancy, ADR, and RevPAR and returns null on zero denominators', () => {
    const kpi = calculateKpis({
      occupiedRoomNights: 18,
      sellableRoomNights: 24,
      eligibleRoomRevenueMinor: 342000n, // $3,420.00
    });
    assert.equal(kpi.occupancyPercent, 75);
    assert.equal(kpi.adrMinor, 19000n); // $190.00
    assert.equal(kpi.revParMinor, 14250n); // $142.50

    const zero = calculateKpis({
      occupiedRoomNights: 0,
      sellableRoomNights: 0,
      eligibleRoomRevenueMinor: 0n,
    });
    assert.deepEqual(zero, { occupancyPercent: null, adrMinor: null, revParMinor: null });
  });
});

describe('RBAC & tenant isolation (Sec 2, FR-003–006, NFR-010)', () => {
  const frontDesk: PropertyMembership = {
    userId: 'u-desk',
    propertyId: PROP_A,
    role: 'front_desk',
    isActive: true,
    userIsActive: true,
    delegatedGrants: ['charges.post'],
  };

  it('allows baseline and explicitly delegated (*) permissions inside active property', () => {
    assert.equal(evaluatePermission(frontDesk, PROP_A, 'reservations.write').allowed, true);
    assert.equal(evaluatePermission(frontDesk, PROP_A, 'charges.post').allowed, true);
  });

  it('denies non-granted, non-delegable, cross-tenant, and deactivated access', () => {
    assert.equal(evaluatePermission(frontDesk, PROP_A, 'users.manage').allowed, false);
    assert.equal(evaluatePermission(frontDesk, PROP_A, 'finance.adjust').allowed, false);
    assert.equal(evaluatePermission(frontDesk, PROP_B, 'reservations.write').allowed, false);
    assert.throws(() => assertPermission(frontDesk, PROP_B, 'reservations.read'), /permission/);

    const deactivated: PropertyMembership = { ...frontDesk, userIsActive: false };
    assert.equal(evaluatePermission(deactivated, PROP_A, 'reservations.read').allowed, false);
  });

  it('enforces time-bounded access for platform_support', () => {
    const expired: PropertyMembership = {
      userId: 'u-sup',
      propertyId: PROP_A,
      role: 'platform_support',
      isActive: true,
      userIsActive: true,
      delegatedGrants: [],
      supportGrantExpiresAt: '2026-12-20T10:00:00.000Z',
    };
    const active: PropertyMembership = {
      ...expired,
      supportGrantExpiresAt: '2026-12-20T22:00:00.000Z',
    };
    const now = new Date('2026-12-20T15:00:00.000Z');
    assert.equal(evaluatePermission(expired, PROP_A, 'audit.read', now).allowed, false);
    assert.equal(evaluatePermission(active, PROP_A, 'audit.read', now).allowed, true);
  });

  it('restricts housekeeping from financial & full guest PII access', () => {
    const hk: PropertyMembership = {
      userId: 'u-hk',
      propertyId: PROP_A,
      role: 'housekeeping',
      isActive: true,
      userIsActive: true,
      delegatedGrants: [],
    };
    assert.equal(evaluatePermission(hk, PROP_A, 'rooms.cleanliness.update').allowed, true);
    assert.equal(evaluatePermission(hk, PROP_A, 'folios.read').allowed, false);
    assert.equal(evaluatePermission(hk, PROP_A, 'guests.read.full').allowed, false);
  });
});

describe('inventory, readiness & reservation lifecycle (BR-001 to BR-004)', () => {
  it('computes arrival-inclusive, departure-exclusive nights and rejects invalid ranges', () => {
    assert.deepEqual(getStayNights('2026-12-20', '2026-12-23'), [
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
    ]);
    assert.throws(() => getStayNights('2026-12-20', '2026-12-20'), /later than arrival/);
    assert.throws(() => getStayNights('2026-12-22', '2026-12-20'), /later than arrival/);
    assert.throws(() => getStayNights('2026-02-30', '2026-03-01'), /invalid/i);
  });

  it('allows same-day check-out and check-in without overlap', () => {
    assert.equal(rangesOverlap('2026-12-20', '2026-12-22', '2026-12-22', '2026-12-24'), false);
    assert.equal(rangesOverlap('2026-12-20', '2026-12-23', '2026-12-22', '2026-12-24'), true);
  });

  it('computes sellable capacity cleanly', () => {
    assert.equal(
      calculateSellableCapacity({ activeRooms: 10, outOfOrderBlocks: 2, activeCommitments: 7 }),
      1,
    );
  });

  it('enforces independent room readiness checks', () => {
    assert.equal(
      evaluateRoomReadiness({
        occupancyStatus: 'vacant',
        cleanlinessStatus: 'clean',
        operationalStatus: 'in_service',
        inspectionRequired: true,
      }).ready,
      false,
    );
    assert.equal(
      evaluateRoomReadiness({
        occupancyStatus: 'vacant',
        cleanlinessStatus: 'inspected',
        operationalStatus: 'out_of_order',
        inspectionRequired: true,
      }).ready,
      false,
    );
    assert.equal(
      evaluateRoomReadiness({
        occupancyStatus: 'vacant',
        cleanlinessStatus: 'inspected',
        operationalStatus: 'in_service',
        inspectionRequired: true,
      }).ready,
      true,
    );
  });

  it('enforces reservation state transitions', () => {
    assert.doesNotThrow(() => assertReservationTransition('confirmed', 'checked_in'));
    assert.doesNotThrow(() => assertReservationTransition('checked_in', 'checked_out'));
    assert.throws(() => assertReservationTransition('checked_out', 'checked_in'), /Cannot transition/);
    assert.doesNotThrow(() =>
      assertReservationTransition('checked_out', 'checked_in', { allowReopen: true }),
    );
  });
});

describe('safe error envelope (IF-002, Sec 13.1)', () => {
  it('preserves structured conflict errors and sanitizes unknown exceptions', () => {
    const conflict = toSafeErrorBody(
      conflictError('ROOM_CONFLICT', 'Room 201 is already assigned.', 'roomId'),
      'req_123',
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'ROOM_CONFLICT');
    assert.equal(conflict.body.error.correlationId, 'req_123');

    const unexpected = toSafeErrorBody(new Error('SECRET_DB_PASSWORD leaked'), 'req_456');
    assert.equal(unexpected.status, 500);
    assert.equal(JSON.stringify(unexpected.body).includes('SECRET_DB_PASSWORD'), false);
  });
});
