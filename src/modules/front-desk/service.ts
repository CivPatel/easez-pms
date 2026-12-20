/**
 * Front Desk Operations Service (Phase 3).
 * Enforces FR-030 to FR-038, BR-002 to BR-004, BR-007, and UAT-04.
 */

import { randomUUID } from 'node:crypto';
import { conflictError, PmsError, validationError } from '../../core/errors.ts';
import { assertReservationTransition, evaluateRoomReadiness, rangesOverlap } from '../../core/inventory.ts';
import { assertPermission } from '../../core/rbac.ts';
import type { MemoryStore } from '../../store/memory-store.ts';
import type { HousekeepingTaskRecord, ReservationRecord, RoomRecord } from '../../store/types.ts';
import type { AuthContext } from '../identity/service.ts';
import { ReservationService } from '../reservations/service.ts';

export class FrontDeskService {
  private readonly store: MemoryStore;
  private readonly reservations: ReservationService;

  constructor(store: MemoryStore, reservations: ReservationService) {
    this.store = store;
    this.reservations = reservations;
  }

  private getScopedReservation(propertyId: string, reservationId: string): ReservationRecord {
    const r = this.store.reservations.get(reservationId);
    if (!r || r.propertyId !== propertyId) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    return r;
  }

  private getScopedRoom(propertyId: string, roomId: string): RoomRecord {
    const room = this.store.rooms.get(roomId);
    if (!room || room.propertyId !== propertyId || !room.isActive) {
      throw validationError('INVALID_ROOM', 'Room not found in active property.', 'roomId');
    }
    return room;
  }

  private assertNoRoomConflicts(propertyId: string, room: RoomRecord, checkInDate: string, checkOutDate: string, excludeResId?: string) {
    const bookingConflict = Array.from(this.store.commitments.values()).some(
      (c) =>
        c.propertyId === propertyId &&
        c.id !== excludeResId &&
        c.assignedRoomId === room.id &&
        (c.status === 'confirmed' || c.status === 'checked_in') &&
        rangesOverlap(c.checkInDate, c.checkOutDate, checkInDate, checkOutDate),
    );
    if (bookingConflict) {
      throw conflictError('ROOM_CONFLICT', `Room ${room.roomNumber} is already assigned during those dates.`, 'roomId');
    }

    const blockConflict = Array.from(this.store.roomBlocks.values()).some(
      (b) =>
        b.propertyId === propertyId &&
        b.isActive &&
        b.roomId === room.id &&
        rangesOverlap(b.startDate, b.endDate, checkInDate, checkOutDate),
    );
    if (blockConflict) {
      throw conflictError('ROOM_BLOCKED', `Room ${room.roomNumber} is out of order during those dates.`, 'roomId');
    }
  }

  private createTurnoverTask(propertyId: string, room: RoomRecord, dueDate: string, reason: string, actorUserId: string | null): HousekeepingTaskRecord {
    const now = new Date().toISOString();
    const task: HousekeepingTaskRecord = {
      id: randomUUID(),
      propertyId,
      roomId: room.id,
      taskType: 'turnover',
      dueDate,
      priority: 'normal',
      status: 'unassigned',
      assignedToUserId: null,
      operationalNotes: reason,
      startedAt: null,
      completedAt: null,
      inspectedByUserId: null,
      inspectedAt: null,
      inspectionNotes: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.store.housekeepingTasks.set(task.id, task);

    // Mark room vacant + dirty independently (FR-039, FR-040)
    const prevOcc = room.occupancyStatus;
    const prevClean = room.cleanlinessStatus;
    room.occupancyStatus = 'vacant';
    room.cleanlinessStatus = 'dirty';
    room.version += 1;

    this.store.appendRoomStatusEvent({
      propertyId,
      roomId: room.id,
      dimension: 'occupancy',
      fromValue: prevOcc,
      toValue: 'vacant',
      reason,
      actorUserId,
    });
    this.store.appendRoomStatusEvent({
      propertyId,
      roomId: room.id,
      dimension: 'cleanliness',
      fromValue: prevClean,
      toValue: 'dirty',
      reason,
      actorUserId,
    });
    return task;
  }

  // ---------------------------------------------------------------------------
  // FR-030: Arrival, In-House, Departure & Exception Queues
  // ---------------------------------------------------------------------------

  getQueues(ctx: AuthContext, targetDate?: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    const bizDate = ctx.activeProperty.currentBusinessDate;
    const viewDate = targetDate && /^\d{4}-\d{2}-\d{2}$/.test(targetDate) ? targetDate : bizDate;
    const isToday = viewDate === bizDate;
    const all = this.reservations.searchReservations(ctx);

    const arrivals = all.filter((r) => r.status === 'confirmed' && r.checkInDate === viewDate);
    const inHouse = isToday
      ? all.filter((r) => r.status === 'checked_in')
      : all.filter(
          (r) =>
            (r.status === 'confirmed' || r.status === 'checked_in') &&
            r.checkInDate <= viewDate &&
            viewDate < r.checkOutDate,
        );
    const departures = isToday
      ? all.filter((r) => r.status === 'checked_in' && r.checkOutDate <= viewDate)
      : all.filter(
          (r) =>
            (r.status === 'confirmed' || r.status === 'checked_in' || r.status === 'checked_out') &&
            r.checkOutDate === viewDate,
        );
    const exceptions = all.filter(
      (r) =>
        (r.status === 'confirmed' && r.checkInDate < viewDate) || // overdue arrival
        (r.status === 'checked_in' && r.checkOutDate < viewDate) || // overstay
        (r.status === 'confirmed' && r.checkInDate === viewDate && !r.assignedRoomId), // unassigned arrival
    );
    const checkedOut = all.filter(
      (r) =>
        r.status === 'checked_out' &&
        (r.checkOutDate === viewDate || (r.actualCheckOutAt ?? '').startsWith(viewDate)),
    );

    return { businessDate: bizDate, viewDate, isToday, arrivals, inHouse, departures, checkedOut, exceptions };
  }

  // ---------------------------------------------------------------------------
  // FR-031: Room Assignment
  // ---------------------------------------------------------------------------

  async assignRoom(ctx: AuthContext, reservationId: string, roomId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    const prop = ctx.activeProperty;
    const r = this.getScopedReservation(prop.id, reservationId);
    if (r.status !== 'confirmed') {
      throw conflictError('INVALID_STATUS', 'Room assignment before check-in applies only to confirmed reservations.');
    }

    return this.store.withLock(`inv:${prop.id}:${r.roomTypeId}`, () => {
      const room = this.getScopedRoom(prop.id, roomId);
      if (room.roomTypeId !== r.roomTypeId) {
        throw validationError('INCOMPATIBLE_ROOM_TYPE', `Room ${room.roomNumber} does not match the booked room type.`, 'roomId');
      }
      this.assertNoRoomConflicts(prop.id, room, r.checkInDate, r.checkOutDate, r.id);

      const previousRoomId = r.assignedRoomId;
      r.assignedRoomId = room.id;
      r.version += 1;
      r.updatedAt = new Date().toISOString();

      const commitment = this.store.commitments.get(r.id);
      if (commitment) commitment.assignedRoomId = room.id;

      this.store.appendReservationEvent({
        propertyId: prop.id,
        reservationId: r.id,
        eventType: 'room_assigned',
        fromStatus: r.status,
        toStatus: r.status,
        reason: null,
        metadata: { previousRoomId, roomId: room.id, roomNumber: room.roomNumber },
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      return this.reservations.getReservation(ctx, r.id);
    });
  }

  // ---------------------------------------------------------------------------
  // FR-032 & FR-033: Check-In (+ Audited Exceptions, hard block on OOO/occupied)
  // ---------------------------------------------------------------------------

  async checkIn(
    ctx: AuthContext,
    reservationId: string,
    input: {
      roomId?: string;
      depositSatisfied?: boolean;
      exceptionReason?: string;
      allowReadinessException?: boolean;
    } = {},
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    const prop = ctx.activeProperty;
    const r = this.getScopedReservation(prop.id, reservationId);
    assertReservationTransition(r.status, 'checked_in');

    const targetRoomId = input.roomId ?? r.assignedRoomId;
    if (!targetRoomId) {
      throw validationError('ROOM_REQUIRED', 'Assign a compatible physical room before checking in.', 'roomId');
    }

    return this.store.withLock(`inv:${prop.id}:${r.roomTypeId}`, () => {
      const room = this.getScopedRoom(prop.id, targetRoomId);
      if (room.roomTypeId !== r.roomTypeId) {
        throw validationError('INCOMPATIBLE_ROOM_TYPE', `Room ${room.roomNumber} does not match the booked room type.`, 'roomId');
      }
      this.assertNoRoomConflicts(prop.id, room, r.checkInDate, r.checkOutDate, r.id);

      // FR-033 HARD STOP: Occupied or out-of-order rooms can NEVER be checked into, even with exception.
      if (room.operationalStatus === 'out_of_order') {
        throw conflictError('ROOM_OUT_OF_ORDER', `Room ${room.roomNumber} is out of order and cannot be checked into.`);
      }
      if (room.occupancyStatus === 'occupied') {
        throw conflictError('ROOM_OCCUPIED', `Room ${room.roomNumber} is currently occupied and cannot be checked into.`);
      }

      const isEarly = r.checkInDate > prop.currentBusinessDate;
      const missingDeposit = r.depositRequiredMinor > 0n && input.depositSatisfied === false;
      const readiness = evaluateRoomReadiness({
        occupancyStatus: room.occupancyStatus,
        cleanlinessStatus: room.cleanlinessStatus,
        operationalStatus: room.operationalStatus,
        inspectionRequired: prop.inspectionRequired,
      });

      const needsException = isEarly || missingDeposit || !readiness.ready;
      const exceptionReasons: string[] = [];
      if (isEarly) exceptionReasons.push('early_check_in');
      if (missingDeposit) exceptionReasons.push('missing_deposit');
      if (!readiness.ready) {
        if (!input.allowReadinessException) {
          throw conflictError(
            'ROOM_NOT_READY',
            `Room ${room.roomNumber} is not ready: ${readiness.blockers.join(' ')}`,
            'roomId',
          );
        }
        exceptionReasons.push('readiness_override');
      }

      if (needsException) {
        assertPermission(ctx.membership, prop.id, 'frontdesk.exception');
        if (!input.exceptionReason?.trim()) {
          throw validationError(
            'EXCEPTION_REASON_REQUIRED',
            `Exception reason required for: ${exceptionReasons.join(', ')}.`,
            'exceptionReason',
          );
        }
      }

      const now = new Date().toISOString();
      r.status = 'checked_in';
      r.assignedRoomId = room.id;
      r.actualCheckInAt = now;
      r.version += 1;
      r.updatedAt = now;

      const commitment = this.store.commitments.get(r.id);
      if (commitment) {
        commitment.status = 'checked_in';
        commitment.assignedRoomId = room.id;
      }

      room.occupancyStatus = 'occupied';
      room.version += 1;
      this.store.appendRoomStatusEvent({
        propertyId: prop.id,
        roomId: room.id,
        dimension: 'occupancy',
        fromValue: 'vacant',
        toValue: 'occupied',
        reason: `Check-in ${r.confirmationNumber}`,
        actorUserId: ctx.user.id,
      });

      this.store.appendReservationEvent({
        propertyId: prop.id,
        reservationId: r.id,
        eventType: needsException ? 'checked_in_with_exception' : 'checked_in',
        fromStatus: 'confirmed',
        toStatus: 'checked_in',
        reason: needsException ? input.exceptionReason!.trim() : null,
        metadata: { roomNumber: room.roomNumber, exceptions: exceptionReasons, actualCheckInAt: now },
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      this.store.appendAuditEvent({
        propertyId: prop.id,
        actorUserId: ctx.user.id,
        action: needsException ? 'frontdesk.check_in_exception' : 'frontdesk.check_in',
        targetType: 'reservation',
        targetId: r.id,
        reason: needsException ? input.exceptionReason!.trim() : null,
        outcome: 'success',
        metadata: { confirmationNumber: r.confirmationNumber, roomNumber: room.roomNumber, exceptions: exceptionReasons },
        correlationId: ctx.correlationId,
      });

      return this.reservations.getReservation(ctx, r.id);
    });
  }

  // ---------------------------------------------------------------------------
  // FR-034: Extend or Shorten In-House / Confirmed Stay Atomically
  // ---------------------------------------------------------------------------

  async extendOrShortenStay(ctx: AuthContext, reservationId: string, newCheckOutDate: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    const prop = ctx.activeProperty;
    const r = this.getScopedReservation(prop.id, reservationId);
    if (r.status !== 'confirmed' && r.status !== 'checked_in') {
      throw conflictError('CANNOT_ADJUST_STAY', `Cannot adjust dates for a reservation in "${r.status}" status.`);
    }
    if (newCheckOutDate <= r.checkInDate) {
      throw validationError('INVALID_STAY_DATES', 'New departure date must be after arrival date.', 'newCheckOutDate');
    }
    if (newCheckOutDate === r.checkOutDate) {
      return { reservation: this.reservations.getReservation(ctx, r.id), priceDeltaMinor: '0' };
    }

    return this.store.withLock(`inv:${prop.id}:${r.roomTypeId}`, () => {
      if (r.assignedRoomId) {
        const room = this.getScopedRoom(prop.id, r.assignedRoomId);
        this.assertNoRoomConflicts(prop.id, room, r.checkInDate, newCheckOutDate, r.id);
      }
      // Check room-type capacity if extending
      if (newCheckOutDate > r.checkOutDate) {
        const typeRooms = Array.from(this.store.rooms.values()).filter(
          (rm) => rm.propertyId === prop.id && rm.isActive && rm.roomTypeId === r.roomTypeId,
        );
        const activeRoomIds = new Set(typeRooms.map((rm) => rm.id));
        const cursor = new Date(`${r.checkOutDate}T00:00:00.000Z`);
        const end = new Date(`${newCheckOutDate}T00:00:00.000Z`);
        while (cursor < end) {
          const d = cursor.toISOString().slice(0, 10);
          cursor.setUTCDate(cursor.getUTCDate() + 1);
          const next = cursor.toISOString().slice(0, 10);
          const ooo = Array.from(this.store.roomBlocks.values()).filter(
            (b) => b.propertyId === prop.id && b.isActive && activeRoomIds.has(b.roomId) && rangesOverlap(b.startDate, b.endDate, d, next),
          ).length;
          const committed = Array.from(this.store.commitments.values()).filter(
            (c) =>
              c.propertyId === prop.id &&
              c.id !== r.id &&
              c.roomTypeId === r.roomTypeId &&
              (c.status === 'confirmed' || c.status === 'checked_in') &&
              rangesOverlap(c.checkInDate, c.checkOutDate, d, next),
          ).length;
          if (typeRooms.length - ooo - committed <= 0) {
            throw conflictError('INVENTORY_UNAVAILABLE', `No sellable capacity available on ${d} to extend stay.`);
          }
        }
      }

      const prevOut = r.checkOutDate;
      const prevTotal = r.quotedTotalMinor;
      // Recalculate quoted total using active rate plan for simplicity of Phase 3 preview
      const quoteDays = [];
      const cur = new Date(`${r.checkInDate}T00:00:00.000Z`);
      const end = new Date(`${newCheckOutDate}T00:00:00.000Z`);
      while (cur < end) {
        quoteDays.push(cur.toISOString().slice(0, 10));
        cur.setUTCDate(cur.getUTCDate() + 1);
      }
      const plan = this.store.ratePlans.get(r.ratePlanId)!;
      const subtotalMinor = quoteDays.reduce((acc, stayDate) => {
        const snap = this.store.getRateSnapshotsForReservation(prop.id, r.id).find((s) => s.stayDate === stayDate);
        if (snap) return acc + snap.effectiveRateMinor;
        const ov = Array.from(this.store.ratePlanDates.values()).find(
          (d) => d.propertyId === prop.id && d.ratePlanId === plan.id && d.startDate <= stayDate && stayDate <= d.endDate,
        );
        return acc + (ov ? ov.nightlyRateMinor : plan.fallbackRateMinor);
      }, 0n);

      const taxRatioBps = Array.from(this.store.taxRules.values())
        .filter((t) => t.propertyId === prop.id && t.isActive && t.appliesToRoomNights && t.mode === 'exclusive')
        .reduce((acc, t) => acc + t.rateBps, 0);
      const taxMinor = (subtotalMinor * BigInt(taxRatioBps) + 5000n) / 10000n;

      r.checkOutDate = newCheckOutDate;
      r.quotedSubtotalMinor = subtotalMinor;
      r.quotedTaxTotalMinor = taxMinor;
      r.quotedTotalMinor = subtotalMinor + taxMinor;
      r.version += 1;
      r.updatedAt = new Date().toISOString();

      const commitment = this.store.commitments.get(r.id);
      if (commitment) commitment.checkOutDate = newCheckOutDate;

      const delta = r.quotedTotalMinor - prevTotal;
      this.store.appendReservationEvent({
        propertyId: prop.id,
        reservationId: r.id,
        eventType: newCheckOutDate > prevOut ? 'stay_extended' : 'stay_shortened',
        fromStatus: r.status,
        toStatus: r.status,
        reason: null,
        metadata: { previousCheckOutDate: prevOut, newCheckOutDate, priceDeltaMinor: delta.toString() },
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      return { reservation: this.reservations.getReservation(ctx, r.id), priceDeltaMinor: delta.toString() };
    });
  }

  // ---------------------------------------------------------------------------
  // FR-035: Room Transfer (marks old room vacant+dirty & queues turnover task)
  // ---------------------------------------------------------------------------

  async transferRoom(ctx: AuthContext, reservationId: string, newRoomId: string, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required for a room transfer.', 'reason');
    }
    const prop = ctx.activeProperty;
    const r = this.getScopedReservation(prop.id, reservationId);
    if (r.status !== 'checked_in' || !r.assignedRoomId) {
      throw conflictError('NOT_CHECKED_IN', 'Only checked-in guests with an assigned room can be transferred.');
    }
    if (r.assignedRoomId === newRoomId) {
      throw validationError('SAME_ROOM', 'Select a different room for transfer.', 'newRoomId');
    }

    return this.store.withLock(`inv:${prop.id}:${r.roomTypeId}`, () => {
      const oldRoom = this.getScopedRoom(prop.id, r.assignedRoomId!);
      const newRoom = this.getScopedRoom(prop.id, newRoomId);
      if (newRoom.roomTypeId !== r.roomTypeId) {
        throw validationError('INCOMPATIBLE_ROOM_TYPE', 'Target room must match the reservation room type.', 'newRoomId');
      }
      this.assertNoRoomConflicts(prop.id, newRoom, prop.currentBusinessDate, r.checkOutDate, r.id);

      const readiness = evaluateRoomReadiness({
        occupancyStatus: newRoom.occupancyStatus,
        cleanlinessStatus: newRoom.cleanlinessStatus,
        operationalStatus: newRoom.operationalStatus,
        inspectionRequired: prop.inspectionRequired,
      });
      if (!readiness.ready) {
        throw conflictError('ROOM_NOT_READY', `Room ${newRoom.roomNumber} is not ready for transfer: ${readiness.blockers.join(' ')}`);
      }

      // Release old room -> vacant + dirty + turnover task
      const turnoverTask = this.createTurnoverTask(
        prop.id,
        oldRoom,
        prop.currentBusinessDate,
        `Turnover after room transfer (${r.confirmationNumber} -> ${newRoom.roomNumber})`,
        ctx.user.id,
      );

      // Occupy new room
      newRoom.occupancyStatus = 'occupied';
      newRoom.version += 1;
      this.store.appendRoomStatusEvent({
        propertyId: prop.id,
        roomId: newRoom.id,
        dimension: 'occupancy',
        fromValue: 'vacant',
        toValue: 'occupied',
        reason: `Transfer in (${r.confirmationNumber})`,
        actorUserId: ctx.user.id,
      });

      r.assignedRoomId = newRoom.id;
      r.version += 1;
      r.updatedAt = new Date().toISOString();

      const commitment = this.store.commitments.get(r.id);
      if (commitment) commitment.assignedRoomId = newRoom.id;

      this.store.appendReservationEvent({
        propertyId: prop.id,
        reservationId: r.id,
        eventType: 'room_transferred',
        fromStatus: 'checked_in',
        toStatus: 'checked_in',
        reason: reason.trim(),
        metadata: {
          fromRoomNumber: oldRoom.roomNumber,
          toRoomNumber: newRoom.roomNumber,
          turnoverTaskId: turnoverTask.id,
        },
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      return { reservation: this.reservations.getReservation(ctx, r.id), turnoverTask };
    });
  }

  // ---------------------------------------------------------------------------
  // FR-036: Check-Out (releases room -> vacant+dirty & auto-creates HK turnover task)
  // ---------------------------------------------------------------------------

  checkOut(ctx: AuthContext, reservationId: string, options: { balanceSettled?: boolean; exceptionReason?: string } = {}) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    const prop = ctx.activeProperty;
    const r = this.getScopedReservation(prop.id, reservationId);
    assertReservationTransition(r.status, 'checked_out');

    if (options.balanceSettled === false && !options.exceptionReason?.trim()) {
      throw validationError(
        'UNSETTLED_BALANCE',
        'Settle the guest folio or provide an authorized exception reason before check-out.',
        'exceptionReason',
      );
    }

    const now = new Date().toISOString();
    const room = r.assignedRoomId ? this.store.rooms.get(r.assignedRoomId) : undefined;
    let turnoverTask: HousekeepingTaskRecord | null = null;
    if (room) {
      turnoverTask = this.createTurnoverTask(
        prop.id,
        room,
        prop.currentBusinessDate,
        `Turnover after check-out (${r.confirmationNumber})`,
        ctx.user.id,
      );
    }

    r.status = 'checked_out';
    r.actualCheckOutAt = now;
    r.version += 1;
    r.updatedAt = now;

    const commitment = this.store.commitments.get(r.id);
    if (commitment) commitment.status = 'checked_out';

    this.store.appendReservationEvent({
      propertyId: prop.id,
      reservationId: r.id,
      eventType: 'checked_out',
      fromStatus: 'checked_in',
      toStatus: 'checked_out',
      reason: options.exceptionReason?.trim() || null,
      metadata: { roomNumber: room?.roomNumber ?? null, actualCheckOutAt: now, turnoverTaskId: turnoverTask?.id ?? null },
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });

    this.store.appendAuditEvent({
      propertyId: prop.id,
      actorUserId: ctx.user.id,
      action: 'frontdesk.check_out',
      targetType: 'reservation',
      targetId: r.id,
      reason: options.exceptionReason?.trim() || null,
      outcome: 'success',
      metadata: { confirmationNumber: r.confirmationNumber, roomNumber: room?.roomNumber ?? null },
      correlationId: ctx.correlationId,
    });

    return { reservation: this.reservations.getReservation(ctx, r.id), turnoverTask };
  }

  // ---------------------------------------------------------------------------
  // FR-037: Reopen Completed Stay (manager-only stays.reopen)
  // ---------------------------------------------------------------------------

  reopenStay(ctx: AuthContext, reservationId: string, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'stays.reopen');
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required to reopen a completed stay.', 'reason');
    }
    const prop = ctx.activeProperty;
    const r = this.getScopedReservation(prop.id, reservationId);
    assertReservationTransition(r.status, 'checked_in', { allowReopen: true });

    if (r.assignedRoomId) {
      const room = this.getScopedRoom(prop.id, r.assignedRoomId);
      if (room.occupancyStatus === 'occupied' || room.operationalStatus === 'out_of_order') {
        throw conflictError('ROOM_UNAVAILABLE', `Room ${room.roomNumber} is no longer available to reopen this stay.`);
      }
      this.assertNoRoomConflicts(prop.id, room, prop.currentBusinessDate, r.checkOutDate > prop.currentBusinessDate ? r.checkOutDate : r.checkInDate, r.id);
      room.occupancyStatus = 'occupied';
      room.version += 1;
      this.store.appendRoomStatusEvent({
        propertyId: prop.id,
        roomId: room.id,
        dimension: 'occupancy',
        fromValue: 'vacant',
        toValue: 'occupied',
        reason: `Stay reopened (${r.confirmationNumber}): ${reason.trim()}`,
        actorUserId: ctx.user.id,
      });
    }

    r.status = 'checked_in';
    r.actualCheckOutAt = null;
    r.version += 1;
    r.updatedAt = new Date().toISOString();

    const commitment = this.store.commitments.get(r.id);
    if (commitment) commitment.status = 'checked_in';

    this.store.appendReservationEvent({
      propertyId: prop.id,
      reservationId: r.id,
      eventType: 'stay_reopened',
      fromStatus: 'checked_out',
      toStatus: 'checked_in',
      reason: reason.trim(),
      metadata: {},
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });

    this.store.appendAuditEvent({
      propertyId: prop.id,
      actorUserId: ctx.user.id,
      action: 'frontdesk.stay_reopened',
      targetType: 'reservation',
      targetId: r.id,
      reason: reason.trim(),
      outcome: 'success',
      metadata: { confirmationNumber: r.confirmationNumber },
      correlationId: ctx.correlationId,
    });

    return this.reservations.getReservation(ctx, r.id);
  }

  // ---------------------------------------------------------------------------
  // FR-038: Add Operational Note & Read Chronological Activity Timeline
  // ---------------------------------------------------------------------------

  addOperationalNote(ctx: AuthContext, reservationId: string, note: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.operate');
    if (!note.trim()) {
      throw validationError('NOTE_REQUIRED', 'Operational note cannot be empty.', 'note');
    }
    const r = this.getScopedReservation(ctx.activeProperty.id, reservationId);
    const event = this.store.appendReservationEvent({
      propertyId: ctx.activeProperty.id,
      reservationId: r.id,
      eventType: 'operational_note',
      fromStatus: r.status,
      toStatus: r.status,
      reason: note.trim(),
      metadata: {},
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });
    return event;
  }

  getTimeline(ctx: AuthContext, reservationId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.read');
    this.getScopedReservation(ctx.activeProperty.id, reservationId);
    return this.store.getReservationEvents(ctx.activeProperty.id, reservationId);
  }
}
