/**
 * Core inventory, date-range, room readiness, and reservation state-machine rules.
 * Enforces SRS Sec 4.1, Sec 5.1, FR-013, FR-014, FR-039, BR-001 to BR-004.
 */

import { conflictError, validationError } from './errors.ts';

export type OccupancyStatus = 'vacant' | 'occupied';
export type CleanlinessStatus = 'dirty' | 'cleaning_in_progress' | 'clean' | 'inspected';
export type OperationalStatus = 'in_service' | 'out_of_order';

export type ReservationStatus = 'confirmed' | 'checked_in' | 'checked_out' | 'cancelled' | 'no_show';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDateUtc(dateStr: string, field: string): Date {
  if (!ISO_DATE_RE.test(dateStr)) {
    throw validationError('INVALID_DATE', `Date must use YYYY-MM-DD format: ${dateStr}`, field);
  }
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dateStr) {
    throw validationError('INVALID_DATE', `Calendar date is invalid: ${dateStr}`, field);
  }
  return d;
}

/**
 * BR-001: Returns arrival-inclusive, departure-exclusive stay nights [checkIn, checkOut).
 * Rejects departure <= arrival for overnight stays.
 */
export function getStayNights(checkInDate: string, checkOutDate: string): string[] {
  const start = parseIsoDateUtc(checkInDate, 'checkInDate');
  const end = parseIsoDateUtc(checkOutDate, 'checkOutDate');
  if (end <= start) {
    throw validationError(
      'INVALID_STAY_DATES',
      'Departure date must be later than arrival date.',
      'checkOutDate',
    );
  }
  const nights: string[] = [];
  const cursor = new Date(start.getTime());
  while (cursor < end) {
    nights.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return nights;
}

/**
 * Half-open range overlap test [aStart, aEnd) vs [bStart, bEnd).
 * Same-day departure and arrival (aEnd === bStart) do NOT overlap (Sec 4.1).
 */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/**
 * Sec 4.1 core inventory formula:
 *   available_sellable_capacity = activeRooms - outOfOrderBlocks - activeCommitments
 * Assigned reservations are already part of activeCommitments and must NEVER be double-counted.
 */
export function calculateSellableCapacity(input: {
  activeRooms: number;
  outOfOrderBlocks: number;
  activeCommitments: number;
}): number {
  if (input.activeRooms < 0 || input.outOfOrderBlocks < 0 || input.activeCommitments < 0) {
    throw validationError('INVALID_CAPACITY_INPUT', 'Inventory counts cannot be negative.');
  }
  return input.activeRooms - input.outOfOrderBlocks - input.activeCommitments;
}

export interface RoomReadinessInput {
  occupancyStatus: OccupancyStatus;
  cleanlinessStatus: CleanlinessStatus;
  operationalStatus: OperationalStatus;
  inspectionRequired: boolean;
}

export interface ReadinessResult {
  readonly ready: boolean;
  readonly blockers: readonly string[];
}

/**
 * FR-039 & BR-003: Availability does not guarantee readiness.
 * A room is ready ONLY when vacant, in service, and meeting the property's cleanliness requirement.
 */
export function evaluateRoomReadiness(room: RoomReadinessInput): ReadinessResult {
  const blockers: string[] = [];
  if (room.occupancyStatus !== 'vacant') {
    blockers.push('Room is currently occupied.');
  }
  if (room.operationalStatus !== 'in_service') {
    blockers.push('Room is out of order.');
  }
  if (room.inspectionRequired) {
    if (room.cleanlinessStatus !== 'inspected') {
      blockers.push('Room must be inspected before check-in.');
    }
  } else if (room.cleanlinessStatus !== 'clean' && room.cleanlinessStatus !== 'inspected') {
    blockers.push('Room must be clean before check-in.');
  }
  return { ready: blockers.length === 0, blockers };
}

/**
 * Sec 5.1 & BR-004: Valid reservation lifecycle transitions.
 * Checked-out -> checked_in is allowed ONLY via explicit manager reopen permission (FR-037).
 */
const ALLOWED_TRANSITIONS: Readonly<Record<ReservationStatus, readonly ReservationStatus[]>> = {
  confirmed: ['checked_in', 'cancelled', 'no_show'],
  checked_in: ['checked_out'],
  checked_out: [],
  cancelled: [],
  no_show: [],
};

export function canTransitionReservation(
  from: ReservationStatus,
  to: ReservationStatus,
  options?: { allowReopen?: boolean; allowReinstate?: boolean },
): boolean {
  if (ALLOWED_TRANSITIONS[from].includes(to)) return true;
  if (from === 'checked_out' && to === 'checked_in' && options?.allowReopen) return true;
  if ((from === 'cancelled' || from === 'no_show') && to === 'confirmed' && options?.allowReinstate) {
    return true;
  }
  return false;
}

export function assertReservationTransition(
  from: ReservationStatus,
  to: ReservationStatus,
  options?: { allowReopen?: boolean; allowReinstate?: boolean },
): void {
  if (!canTransitionReservation(from, to, options)) {
    throw conflictError(
      'INVALID_STATE_TRANSITION',
      `Cannot transition reservation from "${from}" to "${to}".`,
      'status',
    );
  }
}
