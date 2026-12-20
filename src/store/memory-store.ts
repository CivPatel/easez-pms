/**
 * In-memory transactional store mirroring db/schema.sql & db/seed.sql.
 * Provides per-(propertyId, roomTypeId) async mutex locking so concurrent
 * availability/booking checks behave identically to PostgreSQL SELECT ... FOR UPDATE (FR-013).
 * Append-only collections freeze every record on insert (BR-005, BR-008, NFR-013).
 */

import { randomUUID } from 'node:crypto';
import type {
  AuditEventRecord,
  FolioEntryRecord,
  FolioRecord,
  GuestRecord,
  HousekeepingTaskRecord,
  IntegrationEventRecord,
  InventoryCommitmentRecord,
  InvoiceRecord,
  MaintenanceIssueRecord,
  MembershipRecord,
  NightAuditRunRecord,
  PasswordResetTokenRecord,
  PaymentRecord,
  PropertyRecord,
  RateOverrideRecord,
  RatePlanDateRecord,
  RatePlanRecord,
  ReservationRateSnapshotRecord,
  ReservationRecord,
  ReservationStatusEventRecord,
  RoomBlockRecord,
  RoomRecord,
  RoomStatusEventRecord,
  RoomTypeRecord,
  SessionRecord,
  TaxRuleRecord,
  UserRecord,
} from './types.ts';

export class MemoryStore {
  readonly properties = new Map<string, PropertyRecord>();
  readonly users = new Map<string, UserRecord>();
  readonly memberships = new Map<string, MembershipRecord>();
  readonly sessions = new Map<string, SessionRecord>();
  readonly passwordResetTokens = new Map<string, PasswordResetTokenRecord>();
  readonly taxRules = new Map<string, TaxRuleRecord>();
  readonly roomTypes = new Map<string, RoomTypeRecord>();
  readonly rooms = new Map<string, RoomRecord>();
  readonly ratePlans = new Map<string, RatePlanRecord>();
  readonly ratePlanDates = new Map<string, RatePlanDateRecord>();
  readonly roomBlocks = new Map<string, RoomBlockRecord>();
  readonly commitments = new Map<string, InventoryCommitmentRecord>();
  readonly guests = new Map<string, GuestRecord>();
  readonly reservations = new Map<string, ReservationRecord>();
  readonly housekeepingTasks = new Map<string, HousekeepingTaskRecord>();
  readonly maintenanceIssues = new Map<string, MaintenanceIssueRecord>();
  readonly folios = new Map<string, FolioRecord>();
  readonly payments = new Map<string, PaymentRecord>();

  // Per-property monotonic sequences for unique human-readable numbers (FR-021, FR-055)
  private readonly confirmationSeqs = new Map<string, number>();
  private readonly invoiceSeqs = new Map<string, number>();

  // Strictly append-only collections (immutable entries)
  private readonly _rateOverrides: RateOverrideRecord[] = [];
  private readonly _rateSnapshots: ReservationRateSnapshotRecord[] = [];
  private readonly _reservationEvents: ReservationStatusEventRecord[] = [];
  private readonly _roomStatusEvents: RoomStatusEventRecord[] = [];
  private readonly _folioEntries: FolioEntryRecord[] = [];
  private readonly _invoices: InvoiceRecord[] = [];
  private readonly _nightAuditRuns: NightAuditRunRecord[] = [];
  private readonly _integrationEvents: IntegrationEventRecord[] = [];
  private readonly _auditEvents: AuditEventRecord[] = [];

  // Per-key FIFO async mutex chains for atomic critical sections (ADR-004)
  private readonly locks = new Map<string, Promise<void>>();

  nextConfirmationNumber(propertyId: string, propertyCode: string, year: string): string {
    const current = this.confirmationSeqs.get(propertyId) ?? 1000;
    const next = current + 1;
    this.confirmationSeqs.set(propertyId, next);
    return `${propertyCode.slice(0, 2).toUpperCase()}-${year}-${next}`;
  }

  appendRateSnapshot(record: Omit<ReservationRateSnapshotRecord, 'id' | 'createdAt'>): ReservationRateSnapshotRecord {
    const entry: ReservationRateSnapshotRecord = Object.freeze({
      ...record,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._rateSnapshots.push(entry);
    return entry;
  }

  getRateSnapshotsForReservation(propertyId: string, reservationId: string): readonly ReservationRateSnapshotRecord[] {
    return this._rateSnapshots.filter(
      (s) => s.propertyId === propertyId && s.reservationId === reservationId,
    );
  }

  appendReservationEvent(
    event: Omit<ReservationStatusEventRecord, 'id' | 'createdAt'>,
  ): ReservationStatusEventRecord {
    const entry: ReservationStatusEventRecord = Object.freeze({
      ...event,
      metadata: Object.freeze({ ...event.metadata }),
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._reservationEvents.push(entry);
    return entry;
  }

  getReservationEvents(propertyId: string, reservationId: string): readonly ReservationStatusEventRecord[] {
    return this._reservationEvents.filter(
      (e) => e.propertyId === propertyId && e.reservationId === reservationId,
    );
  }

  appendIntegrationEvent(event: Omit<IntegrationEventRecord, 'id' | 'createdAt'>): IntegrationEventRecord {
    const entry: IntegrationEventRecord = Object.freeze({
      ...event,
      payload: Object.freeze({ ...event.payload }),
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._integrationEvents.push(entry);
    return entry;
  }

  getIntegrationEventsForProperty(propertyId: string): readonly IntegrationEventRecord[] {
    return this._integrationEvents.filter((e) => e.propertyId === propertyId).slice().reverse();
  }

  appendRoomStatusEvent(event: Omit<RoomStatusEventRecord, 'id' | 'createdAt'>): RoomStatusEventRecord {
    const entry: RoomStatusEventRecord = Object.freeze({
      ...event,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._roomStatusEvents.push(entry);
    return entry;
  }

  nextInvoiceNumber(propertyId: string, propertyCode: string, year: string): string {
    const current = this.invoiceSeqs.get(propertyId) ?? 1000;
    const next = current + 1;
    this.invoiceSeqs.set(propertyId, next);
    return `INV-${propertyCode.slice(0, 2).toUpperCase()}-${year}-${next}`;
  }

  /**
   * Append-only financial ledger insert (FR-049, FR-053, BR-005).
   * Enforces unique (propertyId, chargeKey) idempotency when chargeKey is provided.
   */
  appendFolioEntry(entry: Omit<FolioEntryRecord, 'id' | 'createdAt'>): { entry: FolioEntryRecord; duplicate: boolean } {
    if (entry.chargeKey !== null) {
      const existing = this._folioEntries.find(
        (e) => e.propertyId === entry.propertyId && e.chargeKey === entry.chargeKey,
      );
      if (existing) return { entry: existing, duplicate: true };
    }
    const frozen: FolioEntryRecord = Object.freeze({
      ...entry,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._folioEntries.push(frozen);
    return { entry: frozen, duplicate: false };
  }

  getFolioEntries(propertyId: string, folioId: string): readonly FolioEntryRecord[] {
    return this._folioEntries.filter((e) => e.propertyId === propertyId && e.folioId === folioId);
  }

  getFolioEntriesByDateRange(propertyId: string, startDate: string, endDate: string): readonly FolioEntryRecord[] {
    return this._folioEntries.filter(
      (e) => e.propertyId === propertyId && e.businessDate >= startDate && e.businessDate <= endDate,
    );
  }

  getAllFolioEntriesForProperty(propertyId: string): readonly FolioEntryRecord[] {
    return this._folioEntries.filter((e) => e.propertyId === propertyId);
  }

  appendInvoice(invoice: Omit<InvoiceRecord, 'id' | 'issuedAt'>): InvoiceRecord {
    const frozen: InvoiceRecord = Object.freeze({
      ...invoice,
      lineItems: Object.freeze(invoice.lineItems.map((li) => Object.freeze({ ...li }))),
      id: randomUUID(),
      issuedAt: new Date().toISOString(),
    });
    this._invoices.push(frozen);
    return frozen;
  }

  getInvoice(propertyId: string, invoiceId: string): InvoiceRecord | undefined {
    return this._invoices.find((i) => i.propertyId === propertyId && i.id === invoiceId);
  }

  getInvoicesForFolio(propertyId: string, folioId: string): readonly InvoiceRecord[] {
    return this._invoices.filter((i) => i.propertyId === propertyId && i.folioId === folioId);
  }

  appendNightAuditRun(run: Omit<NightAuditRunRecord, 'id' | 'completedAt'>): { run: NightAuditRunRecord; alreadyClosed: boolean } {
    const existing = this._nightAuditRuns.find(
      (r) => r.propertyId === run.propertyId && r.businessDate === run.businessDate,
    );
    if (existing) return { run: existing, alreadyClosed: true };
    const frozen: NightAuditRunRecord = Object.freeze({
      ...run,
      exceptions: Object.freeze(run.exceptions.map((e) => Object.freeze({ ...e }))),
      id: randomUUID(),
      completedAt: new Date().toISOString(),
    });
    this._nightAuditRuns.push(frozen);
    return { run: frozen, alreadyClosed: false };
  }

  getNightAuditRuns(propertyId: string): readonly NightAuditRunRecord[] {
    return this._nightAuditRuns.filter((r) => r.propertyId === propertyId).slice().reverse();
  }

  getNightAuditRunByDate(propertyId: string, businessDate: string): NightAuditRunRecord | undefined {
    return this._nightAuditRuns.find((r) => r.propertyId === propertyId && r.businessDate === businessDate);
  }

  getRoomStatusEvents(propertyId: string, roomId: string): readonly RoomStatusEventRecord[] {
    return this._roomStatusEvents.filter((e) => e.propertyId === propertyId && e.roomId === roomId);
  }

  appendRateOverride(record: Omit<RateOverrideRecord, 'id' | 'createdAt'>): RateOverrideRecord {
    const entry: RateOverrideRecord = Object.freeze({
      ...record,
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._rateOverrides.push(entry);
    return entry;
  }

  getRateOverridesForProperty(propertyId: string): readonly RateOverrideRecord[] {
    return this._rateOverrides.filter((r) => r.propertyId === propertyId);
  }

  appendAuditEvent(event: Omit<AuditEventRecord, 'id' | 'createdAt'>): AuditEventRecord {
    const entry: AuditEventRecord = Object.freeze({
      ...event,
      metadata: Object.freeze({ ...event.metadata }),
      id: randomUUID(),
      createdAt: new Date().toISOString(),
    });
    this._auditEvents.push(entry);
    return entry;
  }

  getAuditEventsForProperty(propertyId: string, limit = 100): readonly AuditEventRecord[] {
    return this._auditEvents
      .filter((e) => e.propertyId === propertyId)
      .slice(-limit)
      .reverse();
  }

  getAllAuditEvents(): readonly AuditEventRecord[] {
    return this._auditEvents.slice();
  }

  getAllImmutableCollections() {
    return {
      rateOverrides: this._rateOverrides.slice(),
      rateSnapshots: this._rateSnapshots.slice(),
      reservationEvents: this._reservationEvents.slice(),
      roomStatusEvents: this._roomStatusEvents.slice(),
      folioEntries: this._folioEntries.slice(),
      invoices: this._invoices.slice(),
      nightAuditRuns: this._nightAuditRuns.slice(),
      integrationEvents: this._integrationEvents.slice(),
      auditEvents: this._auditEvents.slice(),
    };
  }

  restoreImmutableCollections(data: {
    rateOverrides?: RateOverrideRecord[];
    rateSnapshots?: ReservationRateSnapshotRecord[];
    reservationEvents?: ReservationStatusEventRecord[];
    roomStatusEvents?: RoomStatusEventRecord[];
    folioEntries?: FolioEntryRecord[];
    invoices?: InvoiceRecord[];
    nightAuditRuns?: NightAuditRunRecord[];
    integrationEvents?: IntegrationEventRecord[];
    auditEvents?: AuditEventRecord[];
  }): void {
    const freezeCopy = <T extends object>(arr: T[] | undefined, target: T[]) => {
      if (!arr) return;
      for (const item of arr) target.push(Object.freeze({ ...item }));
    };
    freezeCopy(data.rateOverrides, this._rateOverrides);
    freezeCopy(data.rateSnapshots, this._rateSnapshots);
    freezeCopy(data.reservationEvents, this._reservationEvents);
    freezeCopy(data.roomStatusEvents, this._roomStatusEvents);
    freezeCopy(data.folioEntries, this._folioEntries);
    freezeCopy(data.invoices, this._invoices);
    freezeCopy(data.nightAuditRuns, this._nightAuditRuns);
    freezeCopy(data.integrationEvents, this._integrationEvents);
    freezeCopy(data.auditEvents, this._auditEvents);
  }

  /**
   * Serializes async work sharing the same lock key — models PostgreSQL row/advisory locks
   * used to enforce zero-overbooking atomic inventory reservations (FR-013, FR-014).
   */
  async withLock<T>(key: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = prev.then(() => next);
    this.locks.set(key, chain);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chain) {
        this.locks.delete(key);
      }
    }
  }
}
