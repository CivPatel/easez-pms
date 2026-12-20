/**
 * Reservations, Guests, Duplicate Merge, Email Confirmation & 30-Day Tape-Chart Calendar Service.
 * Enforces FR-015, FR-019, FR-020 to FR-029, Sec 5.1, BR-001 to BR-008, and UAT-03.
 */

import { randomUUID } from 'node:crypto';
import { conflictError, PmsError, validationError } from '../../core/errors.ts';
import {
  assertReservationTransition,
  calculateSellableCapacity,
  evaluateRoomReadiness,
  getStayNights,
  rangesOverlap,
} from '../../core/inventory.ts';
import { calculateTax, divideRound, formatMoney, money } from '../../core/money.ts';
import { assertPermission } from '../../core/rbac.ts';
import type { MemoryStore } from '../../store/memory-store.ts';
import type { BookingSource, GuestRecord, ReservationRecord } from '../../store/types.ts';
import type { AuthContext } from '../identity/service.ts';
import { InventoryService } from '../inventory/service.ts';

function normalizePhone(phone: string | null): string {
  return (phone ?? '').replace(/\D+/g, '');
}

function escapeHtml(value: string | null | undefined): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface GuestInput {
  firstName: string;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  addressLine1?: string | null;
  city?: string | null;
  stateRegion?: string | null;
  postalCode?: string | null;
  countryCode?: string | null;
  notes?: string | null;
}

export class ReservationService {
  private readonly store: MemoryStore;
  private readonly inventory: InventoryService;

  constructor(store: MemoryStore, inventory: InventoryService) {
    this.store = store;
    this.inventory = inventory;
  }

  // ---------------------------------------------------------------------------
  // FR-026, FR-027, FR-028: Guest Profiles, Search & Duplicate Merge
  // ---------------------------------------------------------------------------

  findDuplicateGuests(propertyId: string, candidate: { firstName: string; lastName: string; email?: string | null; phone?: string | null }, excludeId?: string): GuestRecord[] {
    const emailNorm = (candidate.email ?? '').trim().toLowerCase();
    const phoneNorm = normalizePhone(candidate.phone ?? null);
    const nameNorm = `${candidate.firstName.trim()} ${candidate.lastName.trim()}`.toLowerCase();

    const matches: GuestRecord[] = [];
    for (const g of this.store.guests.values()) {
      if (g.propertyId !== propertyId || g.mergedIntoGuestId !== null || g.id === excludeId) continue;
      const sameEmail = emailNorm !== '' && (g.email ?? '').trim().toLowerCase() === emailNorm;
      const samePhone = phoneNorm.length >= 7 && normalizePhone(g.phone) === phoneNorm;
      const sameName = `${g.firstName.trim()} ${g.lastName.trim()}`.toLowerCase() === nameNorm;
      if (sameEmail || samePhone || sameName) matches.push(g);
    }
    return matches;
  }

  createGuest(ctx: AuthContext, input: GuestInput) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'guests.write');
    if (!input.firstName.trim() || !input.lastName.trim()) {
      throw validationError('GUEST_NAME_REQUIRED', 'First and last name are required.', 'firstName');
    }
    const duplicates = this.findDuplicateGuests(ctx.activeProperty.id, input);
    const now = new Date().toISOString();
    const guest: GuestRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      email: input.email?.trim().toLowerCase() || null,
      phone: input.phone?.trim() || null,
      addressLine1: input.addressLine1?.trim() || null,
      city: input.city?.trim() || null,
      stateRegion: input.stateRegion?.trim() || null,
      postalCode: input.postalCode?.trim() || null,
      countryCode: input.countryCode?.trim().toUpperCase() || null,
      notes: input.notes?.trim() || null,
      mergedIntoGuestId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.guests.set(guest.id, guest);

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'guest.created',
      targetType: 'guest',
      targetId: guest.id,
      reason: null,
      outcome: 'success',
      metadata: { duplicateWarnings: duplicates.length },
      correlationId: ctx.correlationId,
    });

    return { guest, duplicateWarnings: duplicates };
  }

  updateGuest(ctx: AuthContext, guestId: string, patch: Partial<GuestInput>) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'guests.write');
    const guest = this.store.guests.get(guestId);
    if (!guest || guest.propertyId !== ctx.activeProperty.id || guest.mergedIntoGuestId !== null) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Guest profile not found.' });
    }
    if (patch.firstName !== undefined && !patch.firstName.trim()) {
      throw validationError('GUEST_NAME_REQUIRED', 'First name cannot be empty.', 'firstName');
    }
    if (patch.lastName !== undefined && !patch.lastName.trim()) {
      throw validationError('GUEST_NAME_REQUIRED', 'Last name cannot be empty.', 'lastName');
    }
    if (patch.firstName !== undefined) guest.firstName = patch.firstName.trim();
    if (patch.lastName !== undefined) guest.lastName = patch.lastName.trim();
    if (patch.email !== undefined) guest.email = patch.email?.trim().toLowerCase() || null;
    if (patch.phone !== undefined) guest.phone = patch.phone?.trim() || null;
    if (patch.addressLine1 !== undefined) guest.addressLine1 = patch.addressLine1?.trim() || null;
    if (patch.city !== undefined) guest.city = patch.city?.trim() || null;
    if (patch.stateRegion !== undefined) guest.stateRegion = patch.stateRegion?.trim() || null;
    if (patch.postalCode !== undefined) guest.postalCode = patch.postalCode?.trim() || null;
    if (patch.countryCode !== undefined) guest.countryCode = patch.countryCode?.trim().toUpperCase() || null;
    if (patch.notes !== undefined) guest.notes = patch.notes?.trim() || null;
    guest.updatedAt = new Date().toISOString();
    return guest;
  }

  searchGuests(ctx: AuthContext, query = '') {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'guests.read.full');
    const q = query.trim().toLowerCase();
    const list: Array<GuestRecord & { stayCount: number; potentialDuplicates: number }> = [];
    for (const g of this.store.guests.values()) {
      if (g.propertyId !== ctx.activeProperty.id || g.mergedIntoGuestId !== null) continue;
      if (q) {
        const hay = `${g.firstName} ${g.lastName} ${g.email ?? ''} ${g.phone ?? ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const stayCount = Array.from(this.store.reservations.values()).filter(
        (r) => r.propertyId === ctx.activeProperty.id && r.guestId === g.id,
      ).length;
      const dups = this.findDuplicateGuests(ctx.activeProperty.id, g, g.id);
      list.push({ ...g, stayCount, potentialDuplicates: dups.length });
    }
    return list;
  }

  /**
   * FR-028: Non-destructive authorized guest merge retaining historical links.
   */
  mergeGuests(ctx: AuthContext, sourceGuestId: string, targetGuestId: string, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'guests.merge');
    if (sourceGuestId === targetGuestId) {
      throw validationError('SAME_GUEST', 'Cannot merge a guest profile into itself.');
    }
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required to merge guest profiles.', 'reason');
    }
    const source = this.store.guests.get(sourceGuestId);
    const target = this.store.guests.get(targetGuestId);
    if (
      !source || source.propertyId !== ctx.activeProperty.id || source.mergedIntoGuestId !== null ||
      !target || target.propertyId !== ctx.activeProperty.id || target.mergedIntoGuestId !== null
    ) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'One or both guest profiles were not found.' });
    }

    let relinkedStays = 0;
    for (const r of this.store.reservations.values()) {
      if (r.propertyId === ctx.activeProperty.id && r.guestId === source.id) {
        r.guestId = target.id;
        r.updatedAt = new Date().toISOString();
        relinkedStays += 1;
      }
    }
    source.mergedIntoGuestId = target.id;
    source.updatedAt = new Date().toISOString();

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'guest.merged',
      targetType: 'guest',
      targetId: target.id,
      reason: reason.trim(),
      outcome: 'success',
      metadata: { sourceGuestId: source.id, relinkedStays },
      correlationId: ctx.correlationId,
    });

    return { survivorGuest: target, mergedGuestId: source.id, relinkedStays };
  }

  // ---------------------------------------------------------------------------
  // Helper: Sellable check excluding a specific reservation during modification
  // ---------------------------------------------------------------------------

  private checkCapacityAndRoom(input: {
    propertyId: string;
    roomTypeId: string;
    checkInDate: string;
    checkOutDate: string;
    assignedRoomId?: string | null;
    excludeCommitmentId?: string;
  }) {
    const rt = this.store.roomTypes.get(input.roomTypeId);
    if (!rt || rt.propertyId !== input.propertyId || !rt.isActive) {
      throw validationError('INVALID_ROOM_TYPE', 'Room type not found in active property.', 'roomTypeId');
    }

    const typeRooms = Array.from(this.store.rooms.values()).filter(
      (r) => r.propertyId === input.propertyId && r.isActive && r.roomTypeId === rt.id,
    );
    const activeRoomIds = new Set(typeRooms.map((r) => r.id));

    if (input.assignedRoomId) {
      const room = this.store.rooms.get(input.assignedRoomId);
      if (!room || room.propertyId !== input.propertyId || !room.isActive || room.roomTypeId !== rt.id) {
        throw validationError('INVALID_ROOM', 'Assigned room is incompatible with room type.', 'assignedRoomId');
      }
      const roomConflict = Array.from(this.store.commitments.values()).some(
        (c) =>
          c.propertyId === input.propertyId &&
          c.id !== input.excludeCommitmentId &&
          c.assignedRoomId === room.id &&
          (c.status === 'confirmed' || c.status === 'checked_in') &&
          rangesOverlap(c.checkInDate, c.checkOutDate, input.checkInDate, input.checkOutDate),
      );
      if (roomConflict) {
        throw conflictError('ROOM_CONFLICT', `Room ${room.roomNumber} is already assigned during those dates.`, 'assignedRoomId');
      }
      const blockConflict = Array.from(this.store.roomBlocks.values()).some(
        (b) =>
          b.propertyId === input.propertyId &&
          b.isActive &&
          b.roomId === room.id &&
          rangesOverlap(b.startDate, b.endDate, input.checkInDate, input.checkOutDate),
      );
      if (blockConflict) {
        throw conflictError('ROOM_BLOCKED', `Room ${room.roomNumber} is out of order during those dates.`, 'assignedRoomId');
      }
    }

    const nights = getStayNights(input.checkInDate, input.checkOutDate);
    for (const night of nights) {
      const next = addDays(night, 1);
      const oooCount = Array.from(this.store.roomBlocks.values()).filter(
        (b) =>
          b.propertyId === input.propertyId &&
          b.isActive &&
          activeRoomIds.has(b.roomId) &&
          rangesOverlap(b.startDate, b.endDate, night, next),
      ).length;
      const commitmentCount = Array.from(this.store.commitments.values()).filter(
        (c) =>
          c.propertyId === input.propertyId &&
          c.id !== input.excludeCommitmentId &&
          c.roomTypeId === rt.id &&
          (c.status === 'confirmed' || c.status === 'checked_in') &&
          rangesOverlap(c.checkInDate, c.checkOutDate, night, next),
      ).length;
      const sellable = calculateSellableCapacity({
        activeRooms: typeRooms.length,
        outOfOrderBlocks: oooCount,
        activeCommitments: commitmentCount,
      });
      if (sellable <= 0) {
        throw conflictError(
          'INVENTORY_UNAVAILABLE',
          `No sellable rooms remain for ${rt.name} on ${night}.`,
          'roomTypeId',
        );
      }
    }
    return { rt, nights };
  }

  private enrichReservation(r: ReservationRecord) {
    const guest = this.store.guests.get(r.guestId);
    const roomType = this.store.roomTypes.get(r.roomTypeId);
    const room = r.assignedRoomId ? this.store.rooms.get(r.assignedRoomId) : undefined;
    const prop = this.store.properties.get(r.propertyId);
    const ratePlan = this.store.ratePlans.get(r.ratePlanId);
    const snapshots = this.store.getRateSnapshotsForReservation(r.propertyId, r.id);
    const timeline = this.store.getReservationEvents(r.propertyId, r.id);

    // Live room condition label (matches front-desk Ready / Clean / Dirty / OOO badges)
    let roomCondition = 'Unassigned';
    if (room) {
      if (room.operationalStatus === 'out_of_order') roomCondition = 'OOO';
      else if (room.cleanlinessStatus === 'dirty') roomCondition = 'Dirty';
      else if (room.cleanlinessStatus === 'cleaning_in_progress') roomCondition = 'Cleaning';
      else if (prop?.inspectionRequired && room.cleanlinessStatus !== 'inspected') roomCondition = 'Clean';
      else roomCondition = 'Ready';
    }

    // Live folio balance & payment method
    let folioBalanceMinor = r.quotedTotalMinor;
    let paymentType = 'Unpaid';
    for (const f of this.store.folios.values()) {
      if (f.propertyId === r.propertyId && f.reservationId === r.id) {
        const entries = this.store.getFolioEntries(r.propertyId, f.id);
        if (entries.length > 0) {
          folioBalanceMinor = entries.reduce((acc, e) => acc + e.amountMinor, 0n);
        }
        const latestPay = Array.from(this.store.payments.values())
          .filter((p) => p.propertyId === r.propertyId && p.folioId === f.id && !p.isRefund && p.status === 'completed')
          .at(-1);
        if (latestPay) {
          paymentType = latestPay.method === 'cash' ? 'Cash' : latestPay.method === 'external_card_terminal' ? 'Credit Card' : latestPay.method;
        }
        break;
      }
    }

    const nightsCount = Math.max(
      Math.round((new Date(`${r.checkOutDate}T00:00:00.000Z`).getTime() - new Date(`${r.checkInDate}T00:00:00.000Z`).getTime()) / 86400000),
      1,
    );

    return {
      ...r,
      quotedSubtotalMinor: r.quotedSubtotalMinor.toString(),
      quotedTaxTotalMinor: r.quotedTaxTotalMinor.toString(),
      quotedTotalMinor: r.quotedTotalMinor.toString(),
      depositRequiredMinor: r.depositRequiredMinor.toString(),
      assessedFeeMinor: r.assessedFeeMinor.toString(),
      guestName: guest ? `${guest.firstName} ${guest.lastName}` : 'Unknown Guest',
      guestDisplay: guest ? `${guest.lastName}, ${guest.firstName}` : 'Unknown Guest',
      guestEmail: guest?.email ?? null,
      guestPhone: guest?.phone ?? null,
      guestCity: guest?.city ?? '',
      guestPostalCode: guest?.postalCode ?? '',
      guestStateRegion: guest?.stateRegion ?? '',
      roomTypeName: roomType?.name ?? 'Unknown Type',
      roomTypeCode: roomType?.code ?? '',
      ratePlanCode: ratePlan?.code ?? '',
      assignedRoomNumber: room?.roomNumber ?? null,
      roomCondition,
      nightsCount,
      paymentType,
      folioBalanceMinor: folioBalanceMinor.toString(),
      rateSnapshots: snapshots.map((s) => ({
        ...s,
        originalRateMinor: s.originalRateMinor.toString(),
        effectiveRateMinor: s.effectiveRateMinor.toString(),
      })),
      timeline,
    };
  }

  // ---------------------------------------------------------------------------
  // FR-020, FR-021, FR-025, FR-019: Create Reservation / Walk-In
  // ---------------------------------------------------------------------------

  async createReservation(
    ctx: AuthContext,
    input: {
      guestId?: string;
      guest?: GuestInput;
      roomTypeId: string;
      ratePlanId?: string;
      assignedRoomId?: string;
      checkInDate: string;
      checkOutDate: string;
      adults: number;
      children?: number;
      bookingSource?: BookingSource;
      specialRequests?: string;
      internalNotes?: string;
      sendEmailConfirmation?: boolean;
      rateOverride?: {
        nightlyRateMinor: number;
        reason: string;
      };
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.write');
    const prop = ctx.activeProperty;
    const source: BookingSource = input.bookingSource ?? 'direct';
    const children = input.children ?? 0;

    if (input.rateOverride) {
      assertPermission(ctx.membership, prop.id, 'reservations.rate_override');
      if (!Number.isSafeInteger(input.rateOverride.nightlyRateMinor) || input.rateOverride.nightlyRateMinor < 0) {
        throw validationError('INVALID_RATE_OVERRIDE', 'Custom nightly rate must be a non-negative integer in minor units.', 'rateOverride.nightlyRateMinor');
      }
      if (!input.rateOverride.reason.trim()) {
        throw validationError('REASON_REQUIRED', 'A reason is required when overriding the nightly rate.', 'rateOverride.reason');
      }
    }

    if (input.adults < 1 || children < 0) {
      throw validationError('INVALID_GUEST_COUNT', 'At least 1 adult is required.', 'adults');
    }

    // FR-025: Walk-in must start on active business date & require ready physical room if assigned
    if (source === 'walk_in') {
      if (input.checkInDate !== prop.currentBusinessDate) {
        throw validationError(
          'WALKIN_DATE_MISMATCH',
          `Walk-in bookings must arrive on the current business date (${prop.currentBusinessDate}).`,
          'checkInDate',
        );
      }
      if (input.assignedRoomId) {
        const room = this.store.rooms.get(input.assignedRoomId);
        if (!room || room.propertyId !== prop.id) {
          throw validationError('INVALID_ROOM', 'Assigned room not found.', 'assignedRoomId');
        }
        const readiness = evaluateRoomReadiness({
          occupancyStatus: room.occupancyStatus,
          cleanlinessStatus: room.cleanlinessStatus,
          operationalStatus: room.operationalStatus,
          inspectionRequired: prop.inspectionRequired,
        });
        if (!readiness.ready) {
          throw conflictError(
            'ROOM_NOT_READY',
            `Room ${room.roomNumber} is not ready for walk-in: ${readiness.blockers.join(' ')}`,
            'assignedRoomId',
          );
        }
      }
    }

    // Resolve or create guest
    let guestId = input.guestId;
    let duplicateWarnings: GuestRecord[] = [];
    if (!guestId) {
      if (!input.guest) {
        throw validationError('GUEST_REQUIRED', 'Either guestId or lead guest details are required.', 'guest');
      }
      const created = this.createGuest(ctx, input.guest);
      guestId = created.guest.id;
      duplicateWarnings = created.duplicateWarnings;
    } else {
      const existing = this.store.guests.get(guestId);
      if (!existing || existing.propertyId !== prop.id || existing.mergedIntoGuestId !== null) {
        throw validationError('INVALID_GUEST', 'Guest profile not found in active property.', 'guestId');
      }
    }

    const lockKey = `inv:${prop.id}:${input.roomTypeId}`;
    return this.store.withLock(lockKey, async () => {
      const { rt } = this.checkCapacityAndRoom({
        propertyId: prop.id,
        roomTypeId: input.roomTypeId,
        checkInDate: input.checkInDate,
        checkOutDate: input.checkOutDate,
        ...(input.assignedRoomId ? { assignedRoomId: input.assignedRoomId } : {}),
      });
      if (input.adults > rt.maxAdults || input.adults + children > rt.maxOccupancy) {
        throw validationError(
          'EXCEEDS_OCCUPANCY',
          `${rt.name} accommodates up to ${rt.maxAdults} adults / ${rt.maxOccupancy} total guests.`,
          'adults',
        );
      }

      const baseQuote = this.inventory.quoteStayRate(ctx, {
        roomTypeId: rt.id,
        ...(input.ratePlanId ? { ratePlanId: input.ratePlanId } : {}),
        checkInDate: input.checkInDate,
        checkOutDate: input.checkOutDate,
      });

      const override = input.rateOverride;
      const effectiveNights = baseQuote.nights.map((n) => ({
        stayDate: n.stayDate,
        originalRateMinor: BigInt(n.rateMinor),
        effectiveRateMinor: override ? BigInt(override.nightlyRateMinor) : BigInt(n.rateMinor),
      }));

      let quotedSubtotalMinor = BigInt(baseQuote.subtotalMinor);
      let quotedTaxTotalMinor = BigInt(baseQuote.taxTotalMinor);
      let quotedTotalMinor = BigInt(baseQuote.estimatedTotalMinor);
      let depositRequiredMinor = BigInt(baseQuote.depositRequiredMinor);

      if (override) {
        quotedSubtotalMinor = effectiveNights.reduce((acc, n) => acc + n.effectiveRateMinor, 0n);
        const taxRules = Array.from(this.store.taxRules.values()).filter(
          (t) =>
            t.propertyId === prop.id &&
            t.isActive &&
            t.appliesToRoomNights &&
            t.effectiveFrom <= input.checkInDate &&
            (t.effectiveTo === null || t.effectiveTo >= input.checkInDate),
        );
        let exclusiveTaxSum = 0n;
        let allTaxSum = 0n;
        for (const t of taxRules) {
          const taxAmt = calculateTax(
            money(quotedSubtotalMinor, prop.currencyCode),
            { code: t.code, rateBps: t.rateBps, mode: t.mode },
            prop.roundingMode,
          ).amountMinor;
          allTaxSum += taxAmt;
          if (t.mode === 'exclusive') exclusiveTaxSum += taxAmt;
        }
        quotedTaxTotalMinor = allTaxSum;
        quotedTotalMinor = quotedSubtotalMinor + exclusiveTaxSum;
        depositRequiredMinor = divideRound(quotedTotalMinor * BigInt(prop.depositPolicyBps), 10000n, prop.roundingMode);
      }

      const id = randomUUID();
      const year = input.checkInDate.slice(0, 4);
      const confirmationNumber = this.store.nextConfirmationNumber(prop.id, prop.code, year);
      const now = new Date().toISOString();

      this.store.commitments.set(id, {
        id,
        propertyId: prop.id,
        roomTypeId: rt.id,
        assignedRoomId: input.assignedRoomId ?? null,
        checkInDate: input.checkInDate,
        checkOutDate: input.checkOutDate,
        status: 'confirmed',
        createdAt: now,
      });

      const reservation: ReservationRecord = {
        id,
        propertyId: prop.id,
        confirmationNumber,
        guestId: guestId!,
        roomTypeId: rt.id,
        ratePlanId: baseQuote.ratePlanId,
        assignedRoomId: input.assignedRoomId ?? null,
        status: 'confirmed',
        checkInDate: input.checkInDate,
        checkOutDate: input.checkOutDate,
        adults: input.adults,
        children,
        bookingSource: source,
        currencyCode: baseQuote.currencyCode,
        quotedSubtotalMinor,
        quotedTaxTotalMinor,
        quotedTotalMinor,
        depositRequiredMinor,
        assessedFeeMinor: 0n,
        specialRequests: input.specialRequests?.trim() || null,
        internalNotes: input.internalNotes?.trim() || null,
        actualCheckInAt: null,
        actualCheckOutAt: null,
        cancelledAt: null,
        cancellationReason: null,
        noShowAt: null,
        createdByUserId: ctx.user.id,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      this.store.reservations.set(id, reservation);

      // FR-019 & FR-017: Snapshot booked nightly rates + record audited rate overrides
      for (const n of effectiveNights) {
        this.store.appendRateSnapshot({
          propertyId: prop.id,
          reservationId: id,
          stayDate: n.stayDate,
          originalRateMinor: n.originalRateMinor,
          effectiveRateMinor: n.effectiveRateMinor,
          currencyCode: baseQuote.currencyCode,
          overrideReason: override ? override.reason.trim() : null,
          overrideByUserId: override ? ctx.user.id : null,
          snapshotVersion: 1,
          isCurrent: true,
        });
        if (override && n.originalRateMinor !== n.effectiveRateMinor) {
          this.store.appendRateOverride({
            propertyId: prop.id,
            commitmentId: id,
            stayDate: n.stayDate,
            originalAmountMinor: n.originalRateMinor,
            newAmountMinor: n.effectiveRateMinor,
            currencyCode: baseQuote.currencyCode,
            actorUserId: ctx.user.id,
            reason: override.reason.trim(),
          });
        }
      }

      if (override) {
        this.store.appendAuditEvent({
          propertyId: prop.id,
          actorUserId: ctx.user.id,
          action: 'rate.overridden',
          targetType: 'reservation',
          targetId: id,
          reason: override.reason.trim(),
          outcome: 'success',
          metadata: {
            confirmationNumber,
            source,
            originalSubtotalMinor: baseQuote.subtotalMinor,
            newSubtotalMinor: quotedSubtotalMinor.toString(),
            nightlyOverrideMinor: override.nightlyRateMinor,
          },
          correlationId: ctx.correlationId,
        });
      }

      this.store.appendReservationEvent({
        propertyId: prop.id,
        reservationId: id,
        eventType: source === 'walk_in' ? 'walk_in_created' : 'created',
        fromStatus: null,
        toStatus: 'confirmed',
        reason: override ? `Rate override: ${override.reason.trim()}` : null,
        metadata: { confirmationNumber, roomType: rt.code, totalMinor: quotedTotalMinor.toString(), rateOverridden: Boolean(override) },
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      this.store.appendAuditEvent({
        propertyId: prop.id,
        actorUserId: ctx.user.id,
        action: 'reservation.created',
        targetType: 'reservation',
        targetId: id,
        reason: null,
        outcome: 'success',
        metadata: { confirmationNumber, source, roomTypeId: rt.id },
        correlationId: ctx.correlationId,
      });

      let emailDelivery = null;
      if (input.sendEmailConfirmation) {
        emailDelivery = this.sendConfirmationEmail(ctx, id);
      }

      return { reservation: this.enrichReservation(reservation), duplicateWarnings, emailDelivery };
    });
  }

  // ---------------------------------------------------------------------------
  // FR-027: Search & Read Reservations
  // ---------------------------------------------------------------------------

  searchReservations(
    ctx: AuthContext,
    filters: { query?: string; status?: string; checkInDate?: string } = {},
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.read');
    const q = (filters.query ?? '').trim().toLowerCase();
    const list = [];

    for (const r of this.store.reservations.values()) {
      if (r.propertyId !== ctx.activeProperty.id) continue;
      if (filters.status && r.status !== filters.status) continue;
      if (filters.checkInDate && r.checkInDate !== filters.checkInDate) continue;

      const enriched = this.enrichReservation(r);
      if (q) {
        const hay = [
          enriched.confirmationNumber,
          enriched.guestName,
          enriched.guestEmail ?? '',
          enriched.guestPhone ?? '',
          enriched.assignedRoomNumber ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) continue;
      }
      list.push(enriched);
    }

    return list.sort((a, b) => a.checkInDate.localeCompare(b.checkInDate) || a.confirmationNumber.localeCompare(b.confirmationNumber));
  }

  getReservation(ctx: AuthContext, reservationId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.read');
    const r = this.store.reservations.get(reservationId);
    if (!r || r.propertyId !== ctx.activeProperty.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    return this.enrichReservation(r);
  }

  // ---------------------------------------------------------------------------
  // FR-022: Modify Reservation (atomic + optimistic lock check BR-007)
  // ---------------------------------------------------------------------------

  async modifyReservation(
    ctx: AuthContext,
    reservationId: string,
    input: {
      expectedVersion: number;
      checkInDate?: string;
      checkOutDate?: string;
      roomTypeId?: string;
      adults?: number;
      children?: number;
      assignedRoomId?: string | null;
      specialRequests?: string | null;
      internalNotes?: string | null;
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.write');
    const prop = ctx.activeProperty;
    const existing = this.store.reservations.get(reservationId);
    if (!existing || existing.propertyId !== prop.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    if (existing.status !== 'confirmed') {
      throw conflictError('CANNOT_MODIFY', `Reservations in "${existing.status}" status cannot be modified here.`);
    }
    if (existing.version !== input.expectedVersion) {
      throw conflictError(
        'STALE_VERSION',
        'This reservation was updated by someone else. Please refresh and try again.',
        'expectedVersion',
      );
    }

    const nextRoomTypeId = input.roomTypeId ?? existing.roomTypeId;
    const nextIn = input.checkInDate ?? existing.checkInDate;
    const nextOut = input.checkOutDate ?? existing.checkOutDate;
    const nextAdults = input.adults ?? existing.adults;
    const nextChildren = input.children ?? existing.children;
    const nextAssignedRoomId = input.assignedRoomId !== undefined ? input.assignedRoomId : existing.assignedRoomId;

    const lockKey = `inv:${prop.id}:${nextRoomTypeId}`;
    return this.store.withLock(lockKey, async () => {
      const { rt } = this.checkCapacityAndRoom({
        propertyId: prop.id,
        roomTypeId: nextRoomTypeId,
        checkInDate: nextIn,
        checkOutDate: nextOut,
        assignedRoomId: nextAssignedRoomId,
        excludeCommitmentId: existing.id,
      });
      if (nextAdults > rt.maxAdults || nextAdults + nextChildren > rt.maxOccupancy) {
        throw validationError('EXCEEDS_OCCUPANCY', `Exceeds max occupancy for ${rt.name}.`, 'adults');
      }

      const prevTotal = existing.quotedTotalMinor;
      const datesOrTypeChanged = nextIn !== existing.checkInDate || nextOut !== existing.checkOutDate || nextRoomTypeId !== existing.roomTypeId;

      if (datesOrTypeChanged) {
        const quote = this.inventory.quoteStayRate(ctx, {
          roomTypeId: nextRoomTypeId,
          checkInDate: nextIn,
          checkOutDate: nextOut,
        });
        existing.ratePlanId = quote.ratePlanId;
        existing.quotedSubtotalMinor = BigInt(quote.subtotalMinor);
        existing.quotedTaxTotalMinor = BigInt(quote.taxTotalMinor);
        existing.quotedTotalMinor = BigInt(quote.estimatedTotalMinor);
        existing.depositRequiredMinor = BigInt(quote.depositRequiredMinor);

        const nextSnapshotVersion = existing.version + 1;
        for (const n of quote.nights) {
          this.store.appendRateSnapshot({
            propertyId: prop.id,
            reservationId: existing.id,
            stayDate: n.stayDate,
            originalRateMinor: BigInt(n.rateMinor),
            effectiveRateMinor: BigInt(n.rateMinor),
            currencyCode: quote.currencyCode,
            overrideReason: null,
            overrideByUserId: null,
            snapshotVersion: nextSnapshotVersion,
            isCurrent: true,
          });
        }
      }

      existing.roomTypeId = nextRoomTypeId;
      existing.checkInDate = nextIn;
      existing.checkOutDate = nextOut;
      existing.adults = nextAdults;
      existing.children = nextChildren;
      existing.assignedRoomId = nextAssignedRoomId;
      if (input.specialRequests !== undefined) existing.specialRequests = input.specialRequests;
      if (input.internalNotes !== undefined) existing.internalNotes = input.internalNotes;
      existing.version += 1;
      existing.updatedAt = new Date().toISOString();

      const commitment = this.store.commitments.get(existing.id);
      if (commitment) {
        commitment.roomTypeId = nextRoomTypeId;
        commitment.assignedRoomId = nextAssignedRoomId;
        commitment.checkInDate = nextIn;
        commitment.checkOutDate = nextOut;
      }

      const priceDeltaMinor = existing.quotedTotalMinor - prevTotal;
      this.store.appendReservationEvent({
        propertyId: prop.id,
        reservationId: existing.id,
        eventType: 'modified',
        fromStatus: 'confirmed',
        toStatus: 'confirmed',
        reason: null,
        metadata: {
          checkInDate: nextIn,
          checkOutDate: nextOut,
          priceDeltaMinor: priceDeltaMinor.toString(),
          version: existing.version,
        },
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      return {
        reservation: this.enrichReservation(existing),
        priceDeltaMinor: priceDeltaMinor.toString(),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // FR-023, FR-024, Sec 5.1: Cancellation, No-Show & Reinstatement
  // ---------------------------------------------------------------------------

  cancelReservation(ctx: AuthContext, reservationId: string, reason: string, applyPolicyFee = false) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.write');
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A cancellation reason is required.', 'reason');
    }
    const r = this.store.reservations.get(reservationId);
    if (!r || r.propertyId !== ctx.activeProperty.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    assertReservationTransition(r.status, 'cancelled');

    const firstNightSnapshot = this.store
      .getRateSnapshotsForReservation(r.propertyId, r.id)
      .find((s) => s.stayDate === r.checkInDate);
    const baseNightMinor = firstNightSnapshot?.effectiveRateMinor ?? 0n;
    const feeMinor = applyPolicyFee
      ? divideRound(baseNightMinor * BigInt(ctx.activeProperty.cancellationFeeBps), 10000n, ctx.activeProperty.roundingMode)
      : 0n;

    const now = new Date().toISOString();
    r.status = 'cancelled';
    r.cancelledAt = now;
    r.cancellationReason = reason.trim();
    r.assessedFeeMinor = feeMinor;
    r.version += 1;
    r.updatedAt = now;

    const commitment = this.store.commitments.get(r.id);
    if (commitment) {
      commitment.status = 'cancelled';
      commitment.assignedRoomId = null;
    }
    r.assignedRoomId = null;

    this.store.appendReservationEvent({
      propertyId: r.propertyId,
      reservationId: r.id,
      eventType: 'cancelled',
      fromStatus: 'confirmed',
      toStatus: 'cancelled',
      reason: reason.trim(),
      metadata: { assessedFeeMinor: feeMinor.toString() },
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });

    this.store.appendAuditEvent({
      propertyId: r.propertyId,
      actorUserId: ctx.user.id,
      action: 'reservation.cancelled',
      targetType: 'reservation',
      targetId: r.id,
      reason: reason.trim(),
      outcome: 'success',
      metadata: { confirmationNumber: r.confirmationNumber, assessedFeeMinor: feeMinor.toString() },
      correlationId: ctx.correlationId,
    });

    return this.enrichReservation(r);
  }

  markNoShow(ctx: AuthContext, reservationId: string, reason = 'Guest did not arrive') {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.write');
    const r = this.store.reservations.get(reservationId);
    if (!r || r.propertyId !== ctx.activeProperty.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    assertReservationTransition(r.status, 'no_show');

    const firstNightSnapshot = this.store
      .getRateSnapshotsForReservation(r.propertyId, r.id)
      .find((s) => s.stayDate === r.checkInDate);
    const feeMinor = divideRound(
      (firstNightSnapshot?.effectiveRateMinor ?? 0n) * BigInt(ctx.activeProperty.noShowFeeBps),
      10000n,
      ctx.activeProperty.roundingMode,
    );

    const now = new Date().toISOString();
    r.status = 'no_show';
    r.noShowAt = now;
    r.assessedFeeMinor = feeMinor;
    r.assignedRoomId = null;
    r.version += 1;
    r.updatedAt = now;

    const commitment = this.store.commitments.get(r.id);
    if (commitment) {
      commitment.status = 'no_show';
      commitment.assignedRoomId = null;
    }

    this.store.appendReservationEvent({
      propertyId: r.propertyId,
      reservationId: r.id,
      eventType: 'no_show',
      fromStatus: 'confirmed',
      toStatus: 'no_show',
      reason,
      metadata: { assessedFeeMinor: feeMinor.toString() },
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });

    return this.enrichReservation(r);
  }

  async reinstateReservation(ctx: AuthContext, reservationId: string, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'frontdesk.exception');
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required to reinstate a booking.', 'reason');
    }
    const r = this.store.reservations.get(reservationId);
    if (!r || r.propertyId !== ctx.activeProperty.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    assertReservationTransition(r.status, 'confirmed', { allowReinstate: true });

    const lockKey = `inv:${r.propertyId}:${r.roomTypeId}`;
    return this.store.withLock(lockKey, async () => {
      this.checkCapacityAndRoom({
        propertyId: r.propertyId,
        roomTypeId: r.roomTypeId,
        checkInDate: r.checkInDate,
        checkOutDate: r.checkOutDate,
      });
      const prevStatus = r.status;
      r.status = 'confirmed';
      r.cancelledAt = null;
      r.noShowAt = null;
      r.assessedFeeMinor = 0n;
      r.version += 1;
      r.updatedAt = new Date().toISOString();

      const commitment = this.store.commitments.get(r.id);
      if (commitment) commitment.status = 'confirmed';

      this.store.appendReservationEvent({
        propertyId: r.propertyId,
        reservationId: r.id,
        eventType: 'reinstated',
        fromStatus: prevStatus,
        toStatus: 'confirmed',
        reason: reason.trim(),
        metadata: {},
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });

      return this.enrichReservation(r);
    });
  }

  // ---------------------------------------------------------------------------
  // FR-029: Email Confirmation Delivery Adapter (IF-003)
  // ---------------------------------------------------------------------------

  sendConfirmationEmail(ctx: AuthContext, reservationId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.read');
    const r = this.store.reservations.get(reservationId);
    if (!r || r.propertyId !== ctx.activeProperty.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    const guest = this.store.guests.get(r.guestId);
    const hasEmail = Boolean(guest?.email);
    const configured = (process.env.EMAIL_PROVIDER ?? 'none') !== 'none';
    const status = !hasEmail ? 'failed' : configured ? 'delivered' : 'not_configured';

    return this.store.appendIntegrationEvent({
      propertyId: ctx.activeProperty.id,
      provider: 'email',
      direction: 'outbound',
      eventType: 'reservation.confirmation_email',
      status,
      targetId: r.id,
      payload: {
        confirmationNumber: r.confirmationNumber,
        recipient: guest?.email ?? null,
        note: !hasEmail ? 'Guest has no email address' : configured ? 'Queued for delivery' : 'EMAIL_PROVIDER is not configured in this environment',
      },
    });
  }

  // ---------------------------------------------------------------------------
  // FR-021: Printable Confirmation HTML Sheet
  // ---------------------------------------------------------------------------

  renderPrintableConfirmationHtml(ctx: AuthContext, reservationId: string): string {
    const r = this.getReservation(ctx, reservationId);
    const prop = ctx.activeProperty;
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Confirmation ${escapeHtml(r.confirmationNumber)} — ${escapeHtml(prop.name)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 720px; margin: 32px auto; padding: 0 20px; color: #111827; }
    .hdr { display: flex; justify-content: space-between; border-bottom: 2px solid #0d2137; padding-bottom: 12px; margin-bottom: 20px; }
    .conf { font-size: 20px; font-weight: 700; color: #0f4c81; }
    table { width: 100%; border-collapse: collapse; margin: 16px 0; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #dfe4ec; }
    .tot { font-size: 16px; font-weight: 700; }
    .print-btn { padding: 8px 14px; background: #0f4c81; color: #fff; border: none; border-radius: 6px; cursor: pointer; }
    @media print { .print-btn { display: none; } }
  </style>
</head>
<body>
  <div class="hdr">
    <div>
      <h1 style="margin:0">${escapeHtml(prop.name)}</h1>
      <div>${escapeHtml(prop.addressLine1)}, ${escapeHtml(prop.city)}, ${escapeHtml(prop.stateRegion)}</div>
      <div>${escapeHtml(prop.phone ?? '')} · ${escapeHtml(prop.email ?? '')}</div>
    </div>
    <div style="text-align:right">
      <div class="conf">${escapeHtml(r.confirmationNumber)}</div>
      <div>Status: <strong>${escapeHtml(r.status.toUpperCase())}</strong></div>
      <button class="print-btn" onclick="window.print()" style="margin-top:8px">Print Confirmation</button>
    </div>
  </div>
  <h2>Guest &amp; Stay Details</h2>
  <table>
    <tr><th>Guest</th><td>${escapeHtml(r.guestName)} (${escapeHtml(r.guestEmail ?? 'no email')})</td></tr>
    <tr><th>Check-in</th><td>${escapeHtml(r.checkInDate)} after ${escapeHtml(prop.checkInTime)}</td></tr>
    <tr><th>Check-out</th><td>${escapeHtml(r.checkOutDate)} by ${escapeHtml(prop.checkOutTime)}</td></tr>
    <tr><th>Room Type</th><td>${escapeHtml(r.roomTypeName)}${r.assignedRoomNumber ? ` — Room ${escapeHtml(r.assignedRoomNumber)}` : ''}</td></tr>
    <tr><th>Guests</th><td>${r.adults} adult(s), ${r.children} child(ren)</td></tr>
    <tr><th>Subtotal</th><td>${escapeHtml(formatMoney(money(BigInt(r.quotedSubtotalMinor), r.currencyCode)))}</td></tr>
    <tr><th>Estimated Taxes</th><td>${escapeHtml(formatMoney(money(BigInt(r.quotedTaxTotalMinor), r.currencyCode)))}</td></tr>
    <tr class="tot"><th>Estimated Total</th><td>${escapeHtml(formatMoney(money(BigInt(r.quotedTotalMinor), r.currencyCode)))}</td></tr>
  </table>
  <p style="font-size:12px;color:#5b6472">Issued via EasezPMS by EASEZ TECH. Amounts reflect booked rate snapshots and applicable configured taxes.</p>
</body>
</html>`;
  }

  // ---------------------------------------------------------------------------
  // FR-015, NFR-006: 30-Day Room Availability Tape-Chart Calendar
  // ---------------------------------------------------------------------------

  getRoomCalendar(
    ctx: AuthContext,
    input: { startDate?: string; days?: number; roomTypeId?: string; status?: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.read');
    const prop = ctx.activeProperty;
    const startDate = input.startDate || prop.currentBusinessDate;
    const days = Math.min(Math.max(input.days ?? 30, 1), 62);
    const dates = Array.from({ length: days }, (_, i) => addDays(startDate, i));
    const endDate = addDays(startDate, days);

    const roomTypes = Array.from(this.store.roomTypes.values()).filter(
      (rt) => rt.propertyId === prop.id && rt.isActive && (!input.roomTypeId || rt.id === input.roomTypeId),
    );
    const roomTypeIds = new Set(roomTypes.map((rt) => rt.id));
    const rooms = Array.from(this.store.rooms.values())
      .filter((r) => r.propertyId === prop.id && r.isActive && roomTypeIds.has(r.roomTypeId))
      .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));

    const activeRes = Array.from(this.store.reservations.values()).filter(
      (r) =>
        r.propertyId === prop.id &&
        (r.status === 'confirmed' || r.status === 'checked_in') &&
        rangesOverlap(r.checkInDate, r.checkOutDate, startDate, endDate),
    );
    const activeBlocks = Array.from(this.store.roomBlocks.values()).filter(
      (b) => b.propertyId === prop.id && b.isActive && rangesOverlap(b.startDate, b.endDate, startDate, endDate),
    );

    const availabilityByType = roomTypes.map((rt) => {
      const rtRooms = rooms.filter((r) => r.roomTypeId === rt.id);
      const rtRoomIds = new Set(rtRooms.map((r) => r.id));
      const daily = dates.map((d) => {
        const next = addDays(d, 1);
        const ooo = activeBlocks.filter((b) => rtRoomIds.has(b.roomId) && rangesOverlap(b.startDate, b.endDate, d, next)).length;
        const committed = Array.from(this.store.commitments.values()).filter(
          (c) =>
            c.propertyId === prop.id &&
            c.roomTypeId === rt.id &&
            (c.status === 'confirmed' || c.status === 'checked_in') &&
            rangesOverlap(c.checkInDate, c.checkOutDate, d, next),
        ).length;
        return {
          date: d,
          sellable: calculateSellableCapacity({ activeRooms: rtRooms.length, outOfOrderBlocks: ooo, activeCommitments: committed }),
        };
      });
      return { roomTypeId: rt.id, code: rt.code, name: rt.name, totalRooms: rtRooms.length, daily };
    });

    const filteredRooms = input.status
      ? rooms.filter((r) => r.cleanlinessStatus === input.status || r.operationalStatus === input.status)
      : rooms;

    const roomRows = filteredRooms.map((room) => {
      const rt = roomTypes.find((t) => t.id === room.roomTypeId);
      const stays = activeRes
        .filter((r) => r.assignedRoomId === room.id)
        .map((r) => {
          const g = this.store.guests.get(r.guestId);
          return {
            reservationId: r.id,
            confirmationNumber: r.confirmationNumber,
            guestName: g ? `${g.firstName} ${g.lastName}` : 'Guest',
            status: r.status,
            checkInDate: r.checkInDate,
            checkOutDate: r.checkOutDate,
          };
        });
      const blocks = activeBlocks
        .filter((b) => b.roomId === room.id)
        .map((b) => ({ id: b.id, startDate: b.startDate, endDate: b.endDate, reason: b.reason }));
      return {
        roomId: room.id,
        roomNumber: room.roomNumber,
        roomTypeCode: rt?.code ?? '',
        occupancyStatus: room.occupancyStatus,
        cleanlinessStatus: room.cleanlinessStatus,
        operationalStatus: room.operationalStatus,
        stays,
        blocks,
      };
    });

    return {
      startDate,
      endDate,
      days,
      dates,
      arrivalsCount: activeRes.filter((r) => r.checkInDate === startDate).length,
      departuresCount: activeRes.filter((r) => r.checkOutDate === startDate).length,
      availabilityByType,
      rooms: roomRows,
    };
  }
}
