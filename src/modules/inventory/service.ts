/**
 * Property Setup, Rooms, Rate Plans, Out-of-Order Blocks & Atomic Availability Service.
 * Enforces FR-007 to FR-019, BR-001, BR-002, and UAT-02.
 */

import { randomUUID } from 'node:crypto';
import { conflictError, PmsError, validationError } from '../../core/errors.ts';
import { calculateSellableCapacity, getStayNights, rangesOverlap } from '../../core/inventory.ts';
import { addMoney, calculateTax, divideRound, money, type Money } from '../../core/money.ts';
import { assertPermission } from '../../core/rbac.ts';
import type { MemoryStore } from '../../store/memory-store.ts';
import type {
  InventoryCommitmentRecord,
  RatePlanDateRecord,
  RatePlanRecord,
  RoomBlockRecord,
  RoomRecord,
  RoomTypeRecord,
  TaxRuleRecord,
} from '../../store/types.ts';
import type { AuthContext } from '../identity/service.ts';

export interface NightlyQuote {
  readonly stayDate: string;
  readonly rateMinor: string;
  readonly source: 'override' | 'fallback';
}

export interface RateQuoteResult {
  readonly roomTypeId: string;
  readonly roomTypeName: string;
  readonly ratePlanId: string;
  readonly ratePlanName: string;
  readonly currencyCode: string;
  readonly nights: readonly NightlyQuote[];
  readonly subtotalMinor: string;
  readonly taxes: readonly {
    readonly code: string;
    readonly name: string;
    readonly rateBps: number;
    readonly mode: 'exclusive' | 'inclusive';
    readonly amountMinor: string;
  }[];
  readonly taxTotalMinor: string;
  readonly estimatedTotalMinor: string;
  readonly depositRequiredMinor: string;
  readonly provisional: true;
}

export class InventoryService {
  private readonly store: MemoryStore;

  constructor(store: MemoryStore) {
    this.store = store;
  }

  private propertyRoomTypes(propertyId: string): RoomTypeRecord[] {
    return Array.from(this.store.roomTypes.values()).filter((rt) => rt.propertyId === propertyId && rt.isActive);
  }

  private propertyRooms(propertyId: string): RoomRecord[] {
    return Array.from(this.store.rooms.values()).filter((r) => r.propertyId === propertyId && r.isActive);
  }

  private propertyRatePlans(propertyId: string): RatePlanRecord[] {
    return Array.from(this.store.ratePlans.values()).filter((rp) => rp.propertyId === propertyId && rp.isActive);
  }

  private propertyTaxes(propertyId: string, onDate: string): TaxRuleRecord[] {
    return Array.from(this.store.taxRules.values()).filter(
      (t) =>
        t.propertyId === propertyId &&
        t.isActive &&
        t.effectiveFrom <= onDate &&
        (t.effectiveTo === null || t.effectiveTo >= onDate),
    );
  }

  // ---------------------------------------------------------------------------
  // FR-007, FR-008: Property Profile & Operating Policies
  // ---------------------------------------------------------------------------

  getProperty(ctx: AuthContext) {
    return ctx.activeProperty;
  }

  updateProperty(
    ctx: AuthContext,
    patch: Partial<{
      name: string;
      phone: string | null;
      email: string | null;
      checkInTime: string;
      checkOutTime: string;
      inspectionRequired: boolean;
      cancellationWindowHours: number;
      cancellationFeeBps: number;
      noShowFeeBps: number;
      depositPolicyBps: number;
    }>,
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const prop = this.store.properties.get(ctx.activeProperty.id)!;

    if (patch.cancellationWindowHours !== undefined && patch.cancellationWindowHours < 0) {
      throw validationError('INVALID_POLICY', 'Cancellation window cannot be negative.', 'cancellationWindowHours');
    }
    for (const [key, val] of [
      ['cancellationFeeBps', patch.cancellationFeeBps],
      ['noShowFeeBps', patch.noShowFeeBps],
      ['depositPolicyBps', patch.depositPolicyBps],
    ] as const) {
      if (val !== undefined && (!Number.isInteger(val) || val < 0 || val > 10000)) {
        throw validationError('INVALID_BPS', `${key} must be between 0 and 10000 basis points.`, key);
      }
    }

    Object.assign(prop, { ...patch, updatedAt: new Date().toISOString() });

    this.store.appendAuditEvent({
      propertyId: prop.id,
      actorUserId: ctx.user.id,
      action: 'property.updated',
      targetType: 'property',
      targetId: prop.id,
      reason: null,
      outcome: 'success',
      metadata: { updatedFields: Object.keys(patch) },
      correlationId: ctx.correlationId,
    });

    return prop;
  }

  // ---------------------------------------------------------------------------
  // FR-010: Setup Validation Checklist
  // ---------------------------------------------------------------------------

  validatePropertySetup(ctx: AuthContext) {
    const prop = ctx.activeProperty;
    const roomTypes = this.propertyRoomTypes(prop.id);
    const rooms = this.propertyRooms(prop.id);
    const ratePlans = this.propertyRatePlans(prop.id);
    const activeAdmins = Array.from(this.store.memberships.values()).filter(
      (m) => m.propertyId === prop.id && m.isActive && m.role === 'owner_admin',
    );

    const checks = [
      { key: 'profile_configured', label: 'Hotel profile, timezone & currency', ok: Boolean(prop.name && prop.timezone && prop.currencyCode) },
      { key: 'has_room_type', label: 'At least one active room type', ok: roomTypes.length >= 1 },
      { key: 'has_active_room', label: 'At least one active physical room', ok: rooms.length >= 1 },
      { key: 'has_rate_plan', label: 'At least one active rate plan', ok: ratePlans.length >= 1 },
      { key: 'has_admin', label: 'At least one active owner/admin', ok: activeAdmins.length >= 1 },
    ];
    const readyForLiveBookings = checks.every((c) => c.ok);
    return { readyForLiveBookings, checks };
  }

  // ---------------------------------------------------------------------------
  // FR-009: Room Types & Rooms
  // ---------------------------------------------------------------------------

  listRoomTypes(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'inventory.read');
    return this.propertyRoomTypes(ctx.activeProperty.id).map((rt) => ({
      ...rt,
      baseRateMinor: rt.baseRateMinor.toString(),
    }));
  }

  createRoomType(
    ctx: AuthContext,
    input: {
      code: string;
      name: string;
      description?: string;
      maxAdults: number;
      maxChildren: number;
      maxOccupancy: number;
      baseRateMinor: number;
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const dup = this.propertyRoomTypes(ctx.activeProperty.id).find((rt) => rt.code === input.code.trim().toUpperCase());
    if (dup) throw conflictError('DUPLICATE_ROOM_TYPE', 'A room type with that code already exists.', 'code');

    if (input.maxOccupancy < 1 || input.maxAdults < 1 || input.baseRateMinor < 0) {
      throw validationError('INVALID_ROOM_TYPE', 'Occupancy must be >= 1 and base rate cannot be negative.');
    }

    const record: RoomTypeRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      code: input.code.trim().toUpperCase(),
      name: input.name.trim(),
      description: input.description?.trim() ?? null,
      maxAdults: input.maxAdults,
      maxChildren: input.maxChildren,
      maxOccupancy: input.maxOccupancy,
      baseRateMinor: BigInt(input.baseRateMinor),
      isActive: true,
    };
    this.store.roomTypes.set(record.id, record);
    return { ...record, baseRateMinor: record.baseRateMinor.toString() };
  }

  listRooms(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.status.read');
    return this.propertyRooms(ctx.activeProperty.id);
  }

  createRoom(ctx: AuthContext, input: { roomTypeId: string; roomNumber: string; floor?: string; notes?: string }) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const roomType = this.store.roomTypes.get(input.roomTypeId);
    if (!roomType || roomType.propertyId !== ctx.activeProperty.id || !roomType.isActive) {
      throw validationError('INVALID_ROOM_TYPE', 'Room type not found in active property.', 'roomTypeId');
    }
    const number = input.roomNumber.trim();
    const dup = this.propertyRooms(ctx.activeProperty.id).find((r) => r.roomNumber === number);
    if (dup) throw conflictError('DUPLICATE_ROOM_NUMBER', `Room number ${number} already exists.`, 'roomNumber');

    const room: RoomRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      roomTypeId: roomType.id,
      roomNumber: number,
      floor: input.floor?.trim() ?? null,
      notes: input.notes?.trim() ?? null,
      occupancyStatus: 'vacant',
      cleanlinessStatus: 'clean',
      operationalStatus: 'in_service',
      isActive: true,
      version: 1,
    };
    this.store.rooms.set(room.id, room);
    return room;
  }

  /**
   * FR-009: Prevents removing a room that has future active commitments.
   */
  deactivateRoom(ctx: AuthContext, roomId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const room = this.store.rooms.get(roomId);
    if (!room || room.propertyId !== ctx.activeProperty.id || !room.isActive) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Room not found.' });
    }
    const businessDate = ctx.activeProperty.currentBusinessDate;
    const hasCommitment = Array.from(this.store.commitments.values()).some(
      (c) =>
        c.propertyId === ctx.activeProperty.id &&
        c.assignedRoomId === roomId &&
        (c.status === 'confirmed' || c.status === 'checked_in') &&
        c.checkOutDate > businessDate,
    );
    if (hasCommitment) {
      throw conflictError(
        'ROOM_HAS_COMMITMENTS',
        `Room ${room.roomNumber} has active future reservations and cannot be removed.`,
      );
    }
    room.isActive = false;
    room.version += 1;
    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'room.deactivated',
      targetType: 'room',
      targetId: room.id,
      reason: null,
      outcome: 'success',
      metadata: { roomNumber: room.roomNumber },
      correlationId: ctx.correlationId,
    });
    return room;
  }

  // ---------------------------------------------------------------------------
  // FR-011: Rate Plans & Date-Effective Overrides
  // ---------------------------------------------------------------------------

  listRatePlans(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'inventory.read');
    return this.propertyRatePlans(ctx.activeProperty.id).map((rp) => {
      const overrides = Array.from(this.store.ratePlanDates.values())
        .filter((d) => d.propertyId === ctx.activeProperty.id && d.ratePlanId === rp.id)
        .map((d) => ({ ...d, nightlyRateMinor: d.nightlyRateMinor.toString() }));
      return { ...rp, fallbackRateMinor: rp.fallbackRateMinor.toString(), dateOverrides: overrides };
    });
  }

  createRatePlan(
    ctx: AuthContext,
    input: { roomTypeId: string; code: string; name: string; fallbackRateMinor: number; isDefault?: boolean },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const rt = this.store.roomTypes.get(input.roomTypeId);
    if (!rt || rt.propertyId !== ctx.activeProperty.id || !rt.isActive) {
      throw validationError('INVALID_ROOM_TYPE', 'Room type not found in active property.', 'roomTypeId');
    }
    if (input.fallbackRateMinor < 0) {
      throw validationError('INVALID_RATE', 'Fallback nightly rate cannot be negative.', 'fallbackRateMinor');
    }
    const code = input.code.trim().toUpperCase();
    if (this.propertyRatePlans(ctx.activeProperty.id).some((rp) => rp.code === code)) {
      throw conflictError('DUPLICATE_RATE_PLAN', `Rate plan code ${code} already exists.`, 'code');
    }
    const record: RatePlanRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      roomTypeId: rt.id,
      code,
      name: input.name.trim(),
      fallbackRateMinor: BigInt(input.fallbackRateMinor),
      isDefault: input.isDefault ?? false,
      isActive: true,
    };
    this.store.ratePlans.set(record.id, record);
    return { ...record, fallbackRateMinor: record.fallbackRateMinor.toString() };
  }

  setRatePlanDateOverride(
    ctx: AuthContext,
    input: { ratePlanId: string; startDate: string; endDate: string; nightlyRateMinor: number },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const plan = this.store.ratePlans.get(input.ratePlanId);
    if (!plan || plan.propertyId !== ctx.activeProperty.id || !plan.isActive) {
      throw validationError('INVALID_RATE_PLAN', 'Rate plan not found in active property.', 'ratePlanId');
    }
    if (input.endDate < input.startDate) {
      throw validationError('INVALID_DATE_RANGE', 'End date must be on or after start date.', 'endDate');
    }
    if (input.nightlyRateMinor < 0) {
      throw validationError('INVALID_RATE', 'Nightly rate cannot be negative.', 'nightlyRateMinor');
    }
    // Check inclusive overlap matching db/schema.sql daterange(start, end, '[]') exclusion
    const overlap = Array.from(this.store.ratePlanDates.values()).some(
      (d) =>
        d.propertyId === ctx.activeProperty.id &&
        d.ratePlanId === plan.id &&
        d.startDate <= input.endDate &&
        input.startDate <= d.endDate,
    );
    if (overlap) {
      throw conflictError(
        'RATE_DATE_OVERLAP',
        'A date-specific rate override already overlaps this date range.',
        'startDate',
      );
    }

    const record: RatePlanDateRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      ratePlanId: plan.id,
      startDate: input.startDate,
      endDate: input.endDate,
      nightlyRateMinor: BigInt(input.nightlyRateMinor),
    };
    this.store.ratePlanDates.set(record.id, record);
    return { ...record, nightlyRateMinor: record.nightlyRateMinor.toString() };
  }

  updateRatePlan(
    ctx: AuthContext,
    ratePlanId: string,
    patch: { fallbackRateMinor?: number; name?: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const plan = this.store.ratePlans.get(ratePlanId);
    if (!plan || plan.propertyId !== ctx.activeProperty.id || !plan.isActive) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Rate plan not found.' });
    }
    const previousFallback = plan.fallbackRateMinor;
    if (patch.fallbackRateMinor !== undefined) {
      if (!Number.isSafeInteger(patch.fallbackRateMinor) || patch.fallbackRateMinor < 0) {
        throw validationError('INVALID_RATE', 'Fallback nightly rate must be a non-negative integer in minor units.', 'fallbackRateMinor');
      }
      plan.fallbackRateMinor = BigInt(patch.fallbackRateMinor);
      // Keep roomType baseRateMinor in sync for default plan display on Home dashboard
      if (plan.isDefault) {
        const rt = this.store.roomTypes.get(plan.roomTypeId);
        if (rt && rt.propertyId === ctx.activeProperty.id) {
          rt.baseRateMinor = BigInt(patch.fallbackRateMinor);
        }
      }
    }
    if (patch.name !== undefined && patch.name.trim()) {
      plan.name = patch.name.trim();
    }

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'rate_plan.updated',
      targetType: 'rate_plan',
      targetId: plan.id,
      reason: null,
      outcome: 'success',
      metadata: {
        code: plan.code,
        previousFallbackMinor: previousFallback.toString(),
        newFallbackMinor: plan.fallbackRateMinor.toString(),
      },
      correlationId: ctx.correlationId,
    });

    return { ...plan, fallbackRateMinor: plan.fallbackRateMinor.toString() };
  }

  deleteRatePlanDateOverride(ctx: AuthContext, ratePlanId: string, overrideId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'property.settings.manage');
    const override = this.store.ratePlanDates.get(overrideId);
    if (!override || override.propertyId !== ctx.activeProperty.id || override.ratePlanId !== ratePlanId) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Date override not found.' });
    }
    this.store.ratePlanDates.delete(overrideId);

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'rate_plan.date_override_removed',
      targetType: 'rate_plan',
      targetId: ratePlanId,
      reason: null,
      outcome: 'success',
      metadata: { startDate: override.startDate, endDate: override.endDate, nightlyRateMinor: override.nightlyRateMinor.toString() },
      correlationId: ctx.correlationId,
    });

    return { removed: true, id: overrideId };
  }

  // ---------------------------------------------------------------------------
  // FR-018: Out-of-Order Room Blocks
  // ---------------------------------------------------------------------------

  listBlocks(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'inventory.read');
    return Array.from(this.store.roomBlocks.values()).filter(
      (b) => b.propertyId === ctx.activeProperty.id && b.isActive,
    );
  }

  scheduleOutOfOrderBlock(
    ctx: AuthContext,
    input: { roomId: string; startDate: string; endDate: string; reason: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.ooo.manage');
    getStayNights(input.startDate, input.endDate); // validates YYYY-MM-DD and end > start
    const room = this.store.rooms.get(input.roomId);
    if (!room || room.propertyId !== ctx.activeProperty.id || !room.isActive) {
      throw validationError('INVALID_ROOM', 'Room not found in active property.', 'roomId');
    }
    if (!input.reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required for an out-of-order block.', 'reason');
    }

    // FR-018 / BR-002: Reject block if conflicting with an active physical assignment
    const conflict = Array.from(this.store.commitments.values()).find(
      (c) =>
        c.propertyId === ctx.activeProperty.id &&
        c.assignedRoomId === room.id &&
        (c.status === 'confirmed' || c.status === 'checked_in') &&
        rangesOverlap(c.checkInDate, c.checkOutDate, input.startDate, input.endDate),
    );
    if (conflict) {
      throw conflictError(
        'BLOCK_CONFLICTS_BOOKING',
        `Room ${room.roomNumber} has an active booking during ${input.startDate} to ${input.endDate}. Resolve it before blocking.`,
      );
    }

    const block: RoomBlockRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      roomId: room.id,
      maintenanceIssueId: null,
      startDate: input.startDate,
      endDate: input.endDate,
      reason: input.reason.trim(),
      isActive: true,
      createdByUserId: ctx.user.id,
      releasedByUserId: null,
      releasedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.store.roomBlocks.set(block.id, block);
    if (input.startDate <= ctx.activeProperty.currentBusinessDate && input.endDate > ctx.activeProperty.currentBusinessDate) {
      room.operationalStatus = 'out_of_order';
      room.version += 1;
    }

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'room.ooo_blocked',
      targetType: 'room_block',
      targetId: block.id,
      reason: block.reason,
      outcome: 'success',
      metadata: { roomNumber: room.roomNumber, startDate: block.startDate, endDate: block.endDate },
      correlationId: ctx.correlationId,
    });

    return block;
  }

  // ---------------------------------------------------------------------------
  // FR-012, FR-016: Availability Search & Rate Quote
  // ---------------------------------------------------------------------------

  private computeNightlyRate(propertyId: string, ratePlan: RatePlanRecord, stayDate: string): NightlyQuote {
    for (const d of this.store.ratePlanDates.values()) {
      if (
        d.propertyId === propertyId &&
        d.ratePlanId === ratePlan.id &&
        d.startDate <= stayDate &&
        stayDate <= d.endDate
      ) {
        return { stayDate, rateMinor: d.nightlyRateMinor.toString(), source: 'override' };
      }
    }
    return { stayDate, rateMinor: ratePlan.fallbackRateMinor.toString(), source: 'fallback' };
  }

  quoteStayRate(
    ctx: AuthContext,
    input: { roomTypeId: string; ratePlanId?: string; checkInDate: string; checkOutDate: string },
  ): RateQuoteResult {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'inventory.read');
    const nightsList = getStayNights(input.checkInDate, input.checkOutDate);
    const prop = ctx.activeProperty;
    const roomType = this.store.roomTypes.get(input.roomTypeId);
    if (!roomType || roomType.propertyId !== prop.id || !roomType.isActive) {
      throw validationError('INVALID_ROOM_TYPE', 'Room type not found.', 'roomTypeId');
    }

    const plan = input.ratePlanId
      ? this.store.ratePlans.get(input.ratePlanId)
      : this.propertyRatePlans(prop.id).find((rp) => rp.roomTypeId === roomType.id && rp.isDefault) ??
        this.propertyRatePlans(prop.id).find((rp) => rp.roomTypeId === roomType.id);
    if (!plan || plan.propertyId !== prop.id || !plan.isActive) {
      throw validationError('INVALID_RATE_PLAN', 'No active rate plan found for this room type.', 'ratePlanId');
    }

    const nightlyQuotes = nightsList.map((stayDate) => this.computeNightlyRate(prop.id, plan, stayDate));
    let subtotal: Money = money(0n, prop.currencyCode);
    for (const n of nightlyQuotes) {
      subtotal = addMoney(subtotal, money(BigInt(n.rateMinor), prop.currencyCode));
    }

    const taxRules = this.propertyTaxes(prop.id, input.checkInDate).filter((t) => t.appliesToRoomNights);
    const taxes = taxRules.map((t) => {
      const taxMoney = calculateTax(subtotal, { code: t.code, rateBps: t.rateBps, mode: t.mode }, prop.roundingMode);
      return {
        code: t.code,
        name: t.name,
        rateBps: t.rateBps,
        mode: t.mode,
        amountMinor: taxMoney.amountMinor.toString(),
      };
    });

    const exclusiveTaxSum = taxes
      .filter((t) => t.mode === 'exclusive')
      .reduce((acc, t) => acc + BigInt(t.amountMinor), 0n);
    const totalTaxSum = taxes.reduce((acc, t) => acc + BigInt(t.amountMinor), 0n);
    const estimatedTotalMinor = subtotal.amountMinor + exclusiveTaxSum;
    const depositRequiredMinor = divideRound(
      estimatedTotalMinor * BigInt(prop.depositPolicyBps),
      10000n,
      prop.roundingMode,
    );

    return {
      roomTypeId: roomType.id,
      roomTypeName: roomType.name,
      ratePlanId: plan.id,
      ratePlanName: plan.name,
      currencyCode: prop.currencyCode,
      nights: nightlyQuotes,
      subtotalMinor: subtotal.amountMinor.toString(),
      taxes,
      taxTotalMinor: totalTaxSum.toString(),
      estimatedTotalMinor: estimatedTotalMinor.toString(),
      depositRequiredMinor: depositRequiredMinor.toString(),
      provisional: true,
    };
  }

  private getMinSellableForRange(propertyId: string, roomTypeId: string, nights: readonly string[]): number {
    const typeRooms = this.propertyRooms(propertyId).filter((r) => r.roomTypeId === roomTypeId);
    const activeRoomIds = new Set(typeRooms.map((r) => r.id));

    let minSellable = Infinity;
    for (const night of nights) {
      const nextDay = addOneDay(night);
      const oooCount = Array.from(this.store.roomBlocks.values()).filter(
        (b) =>
          b.propertyId === propertyId &&
          b.isActive &&
          activeRoomIds.has(b.roomId) &&
          rangesOverlap(b.startDate, b.endDate, night, nextDay),
      ).length;

      // Active commitments for this room type (assigned OR unassigned counted exactly once — Sec 4.1)
      const commitmentCount = Array.from(this.store.commitments.values()).filter(
        (c) =>
          c.propertyId === propertyId &&
          c.roomTypeId === roomTypeId &&
          (c.status === 'confirmed' || c.status === 'checked_in') &&
          rangesOverlap(c.checkInDate, c.checkOutDate, night, nextDay),
      ).length;

      const sellable = calculateSellableCapacity({
        activeRooms: typeRooms.length,
        outOfOrderBlocks: oooCount,
        activeCommitments: commitmentCount,
      });
      if (sellable < minSellable) minSellable = sellable;
    }
    return minSellable === Infinity ? 0 : minSellable;
  }

  searchAvailability(
    ctx: AuthContext,
    input: { checkInDate: string; checkOutDate: string; adults: number; children?: number; roomTypeId?: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'inventory.read');
    const nights = getStayNights(input.checkInDate, input.checkOutDate);
    const totalGuests = input.adults + (input.children ?? 0);

    const candidates = this.propertyRoomTypes(ctx.activeProperty.id).filter(
      (rt) =>
        (!input.roomTypeId || rt.id === input.roomTypeId) &&
        rt.maxAdults >= input.adults &&
        rt.maxOccupancy >= totalGuests,
    );

    return {
      propertyId: ctx.activeProperty.id,
      checkInDate: input.checkInDate,
      checkOutDate: input.checkOutDate,
      nightsCount: nights.length,
      currencyCode: ctx.activeProperty.currencyCode,
      results: candidates.map((rt) => {
        const availableCount = this.getMinSellableForRange(ctx.activeProperty.id, rt.id, nights);
        const quote = this.quoteStayRate(ctx, {
          roomTypeId: rt.id,
          checkInDate: input.checkInDate,
          checkOutDate: input.checkOutDate,
        });
        return {
          roomTypeId: rt.id,
          code: rt.code,
          name: rt.name,
          maxOccupancy: rt.maxOccupancy,
          availableCount,
          bookable: availableCount > 0,
          quote,
        };
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // FR-013, FR-014, UAT-02: Atomic Capacity Reservation & Conflict Prevention
  // ---------------------------------------------------------------------------

  async reserveCapacityAtomically(
    ctx: AuthContext,
    input: {
      roomTypeId: string;
      checkInDate: string;
      checkOutDate: string;
      assignedRoomId?: string;
    },
  ): Promise<InventoryCommitmentRecord> {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.write');
    const nights = getStayNights(input.checkInDate, input.checkOutDate);
    const propertyId = ctx.activeProperty.id;
    const lockKey = `inv:${propertyId}:${input.roomTypeId}`;

    return this.store.withLock(lockKey, async () => {
      const rt = this.store.roomTypes.get(input.roomTypeId);
      if (!rt || rt.propertyId !== propertyId || !rt.isActive) {
        throw validationError('INVALID_ROOM_TYPE', 'Room type not found in active property.', 'roomTypeId');
      }

      if (input.assignedRoomId) {
        const room = this.store.rooms.get(input.assignedRoomId);
        if (!room || room.propertyId !== propertyId || !room.isActive || room.roomTypeId !== rt.id) {
          throw validationError('INVALID_ROOM', 'Assigned room is incompatible with room type.', 'assignedRoomId');
        }
        const roomConflict = Array.from(this.store.commitments.values()).some(
          (c) =>
            c.propertyId === propertyId &&
            c.assignedRoomId === room.id &&
            (c.status === 'confirmed' || c.status === 'checked_in') &&
            rangesOverlap(c.checkInDate, c.checkOutDate, input.checkInDate, input.checkOutDate),
        );
        if (roomConflict) {
          throw conflictError(
            'ROOM_CONFLICT',
            `Room ${room.roomNumber} is already assigned during the requested stay dates.`,
            'assignedRoomId',
          );
        }
      }

      const sellable = this.getMinSellableForRange(propertyId, rt.id, nights);
      if (sellable <= 0) {
        throw conflictError(
          'INVENTORY_UNAVAILABLE',
          `No sellable rooms remain for ${rt.name} during ${input.checkInDate} to ${input.checkOutDate}.`,
          'roomTypeId',
        );
      }

      const commitment: InventoryCommitmentRecord = {
        id: randomUUID(),
        propertyId,
        roomTypeId: rt.id,
        assignedRoomId: input.assignedRoomId ?? null,
        checkInDate: input.checkInDate,
        checkOutDate: input.checkOutDate,
        status: 'confirmed',
        createdAt: new Date().toISOString(),
      };
      this.store.commitments.set(commitment.id, commitment);

      this.store.appendAuditEvent({
        propertyId,
        actorUserId: ctx.user.id,
        action: 'inventory.reserved',
        targetType: 'commitment',
        targetId: commitment.id,
        reason: null,
        outcome: 'success',
        metadata: {
          roomTypeId: rt.id,
          checkInDate: input.checkInDate,
          checkOutDate: input.checkOutDate,
          assignedRoomId: commitment.assignedRoomId,
        },
        correlationId: ctx.correlationId,
      });

      return commitment;
    });
  }

  /**
   * FR-017: Audited rate override capturing original amount, new amount, actor & reason.
   */
  overrideRate(
    ctx: AuthContext,
    input: { commitmentId: string; stayDate: string; originalAmountMinor: number; newAmountMinor: number; reason: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reservations.rate_override');
    if (!input.reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required to override a rate.', 'reason');
    }
    if (input.newAmountMinor < 0) {
      throw validationError('INVALID_RATE', 'Override amount cannot be negative.', 'newAmountMinor');
    }
    const record = this.store.appendRateOverride({
      propertyId: ctx.activeProperty.id,
      commitmentId: input.commitmentId,
      stayDate: input.stayDate,
      originalAmountMinor: BigInt(input.originalAmountMinor),
      newAmountMinor: BigInt(input.newAmountMinor),
      currencyCode: ctx.activeProperty.currencyCode,
      actorUserId: ctx.user.id,
      reason: input.reason.trim(),
    });
    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'rate.overridden',
      targetType: 'commitment',
      targetId: input.commitmentId,
      reason: input.reason.trim(),
      outcome: 'success',
      metadata: {
        stayDate: input.stayDate,
        originalAmountMinor: record.originalAmountMinor.toString(),
        newAmountMinor: record.newAmountMinor.toString(),
        currencyCode: record.currencyCode,
      },
      correlationId: ctx.correlationId,
    });
    return {
      ...record,
      originalAmountMinor: record.originalAmountMinor.toString(),
      newAmountMinor: record.newAmountMinor.toString(),
    };
  }
}

function addOneDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
