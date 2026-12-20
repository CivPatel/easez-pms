/**
 * In-memory transactional store mirroring db/schema.sql & db/seed.sql.
 * Provides per-(propertyId, roomTypeId) async mutex locking so concurrent
 * availability/booking checks behave identically to PostgreSQL SELECT ... FOR UPDATE (FR-013).
 * Append-only collections freeze every record on insert (BR-005, BR-008, NFR-013).
 */

import { randomUUID } from 'node:crypto';
import type {
  AuditEventRecord,
  InventoryCommitmentRecord,
  MembershipRecord,
  PasswordResetTokenRecord,
  PropertyRecord,
  RateOverrideRecord,
  RatePlanDateRecord,
  RatePlanRecord,
  RoomBlockRecord,
  RoomRecord,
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

  // Strictly append-only collections (immutable entries)
  private readonly _rateOverrides: RateOverrideRecord[] = [];
  private readonly _auditEvents: AuditEventRecord[] = [];

  // Per-key FIFO async mutex chains for atomic critical sections (ADR-004)
  private readonly locks = new Map<string, Promise<void>>();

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
