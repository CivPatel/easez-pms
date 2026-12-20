/**
 * Domain store record types matching db/schema.sql (Phase 0/1 baseline).
 * Services depend strictly on this interface so PostgreSQL can replace
 * MemoryStore in production without modifying domain logic.
 */

import type { CleanlinessStatus, OccupancyStatus, OperationalStatus } from '../core/inventory.ts';
import type { RoundingMode, TaxMode } from '../core/money.ts';
import type { PermissionKey, StaffRole } from '../core/rbac.ts';

export interface PropertyRecord {
  id: string;
  code: string;
  name: string;
  legalName: string | null;
  addressLine1: string;
  city: string;
  stateRegion: string;
  postalCode: string;
  countryCode: string;
  phone: string | null;
  email: string | null;
  timezone: string;
  currencyCode: string;
  checkInTime: string;
  checkOutTime: string;
  currentBusinessDate: string;
  inspectionRequired: boolean;
  cancellationWindowHours: number;
  cancellationFeeBps: number;
  noShowFeeBps: number;
  depositPolicyBps: number;
  roundingMode: RoundingMode;
  isSetupComplete: boolean;
  isActive: boolean;
  updatedAt: string;
}

export interface UserRecord {
  id: string;
  email: string;
  fullName: string;
  passwordHash: string;
  mfaEnabled: boolean;
  mfaSecret: string | null;
  isActive: boolean;
  failedLoginAttempts: number;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  createdAt: string;
}

export interface MembershipRecord {
  id: string;
  propertyId: string;
  userId: string;
  role: StaffRole;
  isActive: boolean;
  delegatedGrants: PermissionKey[];
  supportGrantExpiresAt?: string;
  createdAt: string;
}

export interface SessionRecord {
  id: string;
  userId: string;
  activePropertyId: string | null;
  tokenHash: string;
  expiresAt: string;
  lastSeenAt: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface PasswordResetTokenRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: string;
  usedAt: string | null;
  createdAt: string;
}

export interface TaxRuleRecord {
  id: string;
  propertyId: string;
  code: string;
  name: string;
  rateBps: number;
  mode: TaxMode;
  appliesToRoomNights: boolean;
  appliesToFees: boolean;
  effectiveFrom: string;
  effectiveTo: string | null;
  isActive: boolean;
}

export interface RoomTypeRecord {
  id: string;
  propertyId: string;
  code: string;
  name: string;
  description: string | null;
  maxAdults: number;
  maxChildren: number;
  maxOccupancy: number;
  baseRateMinor: bigint;
  isActive: boolean;
}

export interface RoomRecord {
  id: string;
  propertyId: string;
  roomTypeId: string;
  roomNumber: string;
  floor: string | null;
  notes: string | null;
  occupancyStatus: OccupancyStatus;
  cleanlinessStatus: CleanlinessStatus;
  operationalStatus: OperationalStatus;
  isActive: boolean;
  version: number;
}

export interface RatePlanRecord {
  id: string;
  propertyId: string;
  roomTypeId: string;
  code: string;
  name: string;
  fallbackRateMinor: bigint;
  isDefault: boolean;
  isActive: boolean;
}

export interface RatePlanDateRecord {
  id: string;
  propertyId: string;
  ratePlanId: string;
  startDate: string; // inclusive
  endDate: string;   // inclusive
  nightlyRateMinor: bigint;
}

export interface RoomBlockRecord {
  id: string;
  propertyId: string;
  roomId: string;
  startDate: string; // inclusive
  endDate: string;   // exclusive [start, end)
  reason: string;
  isActive: boolean;
  createdByUserId: string | null;
  releasedByUserId: string | null;
  releasedAt: string | null;
  createdAt: string;
}

/**
 * Lightweight commitment record used in Phase 1 atomic inventory enforcement (FR-013, FR-014).
 * Expanded to full guest reservations & folios in Phases 2–5.
 */
export interface InventoryCommitmentRecord {
  id: string;
  propertyId: string;
  roomTypeId: string;
  assignedRoomId: string | null;
  checkInDate: string;
  checkOutDate: string;
  status: 'confirmed' | 'checked_in' | 'cancelled' | 'no_show' | 'checked_out';
  createdAt: string;
}

export interface RateOverrideRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly commitmentId: string;
  readonly stayDate: string;
  readonly originalAmountMinor: bigint;
  readonly newAmountMinor: bigint;
  readonly currencyCode: string;
  readonly actorUserId: string;
  readonly reason: string;
  readonly createdAt: string;
}

export interface AuditEventRecord {
  readonly id: string;
  readonly propertyId: string | null;
  readonly actorUserId: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly reason: string | null;
  readonly outcome: 'success' | 'denied' | 'failed';
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly correlationId: string | null;
  readonly createdAt: string;
}
