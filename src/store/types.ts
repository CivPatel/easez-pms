/**
 * Domain store record types matching db/schema.sql (Phase 0/1 baseline).
 * Services depend strictly on this interface so PostgreSQL can replace
 * MemoryStore in production without modifying domain logic.
 */

import type { CleanlinessStatus, OccupancyStatus, OperationalStatus, ReservationStatus } from '../core/inventory.ts';
import type { RoundingMode, TaxMode } from '../core/money.ts';
import type { PermissionKey, StaffRole } from '../core/rbac.ts';

export type BookingSource = 'direct' | 'phone' | 'walk_in';

export interface GuestRecord {
  id: string;
  propertyId: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  addressLine1: string | null;
  city: string | null;
  stateRegion: string | null;
  postalCode: string | null;
  countryCode: string | null;
  notes: string | null;
  mergedIntoGuestId: string | null; // FR-028 non-destructive merge
  createdAt: string;
  updatedAt: string;
}

export interface ReservationRecord {
  id: string;
  propertyId: string;
  confirmationNumber: string; // FR-021 property-unique
  guestId: string;
  roomTypeId: string;
  ratePlanId: string;
  assignedRoomId: string | null;
  status: ReservationStatus;
  checkInDate: string;  // BR-001 arrival-inclusive
  checkOutDate: string; // BR-001 departure-exclusive
  adults: number;
  children: number;
  bookingSource: BookingSource;
  currencyCode: string;
  quotedSubtotalMinor: bigint;
  quotedTaxTotalMinor: bigint;
  quotedTotalMinor: bigint;
  depositRequiredMinor: bigint;
  assessedFeeMinor: bigint; // cancellation / no-show fee (FR-023, FR-024)
  specialRequests: string | null;
  internalNotes: string | null;
  actualCheckInAt: string | null;  // FR-032
  actualCheckOutAt: string | null; // FR-036
  cancelledAt: string | null;
  cancellationReason: string | null;
  noShowAt: string | null;
  createdByUserId: string | null;
  version: number; // BR-007 optimistic concurrency
  createdAt: string;
  updatedAt: string;
}

export interface ReservationRateSnapshotRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly reservationId: string;
  readonly stayDate: string;
  readonly originalRateMinor: bigint;
  readonly effectiveRateMinor: bigint;
  readonly currencyCode: string;
  readonly overrideReason: string | null;
  readonly overrideByUserId: string | null;
  readonly snapshotVersion: number;
  readonly isCurrent: boolean;
  readonly createdAt: string;
}

export interface ReservationStatusEventRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly reservationId: string;
  readonly eventType: string;
  readonly fromStatus: ReservationStatus | null;
  readonly toStatus: ReservationStatus | null;
  readonly reason: string | null;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly actorUserId: string | null;
  readonly correlationId: string | null;
  readonly createdAt: string;
}

export interface IntegrationEventRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly provider: 'email' | 'payment_processor' | 'ota';
  readonly direction: 'outbound' | 'inbound';
  readonly eventType: string;
  readonly status: 'pending' | 'delivered' | 'simulated' | 'failed' | 'not_configured';
  readonly targetId: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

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
  maintenanceIssueId: string | null;
  startDate: string; // inclusive
  endDate: string;   // exclusive [start, end)
  reason: string;
  isActive: boolean;
  createdByUserId: string | null;
  releasedByUserId: string | null;
  releasedAt: string | null;
  createdAt: string;
}

export type MaintenanceStatus = 'open' | 'in_progress' | 'resolved' | 'closed';

export interface MaintenanceIssueRecord {
  id: string;
  propertyId: string;
  roomId: string;
  title: string;
  description: string;
  priority: TaskPriority;
  status: MaintenanceStatus;
  removesInventory: boolean;
  reportedByUserId: string | null;
  assignedToUserId: string | null;
  resolvedByUserId: string | null;
  resolvedAt: string | null;
  resolutionNotes: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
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

export type TaskPriority = 'low' | 'normal' | 'high' | 'urgent';
export type HkTaskStatus = 'unassigned' | 'assigned' | 'in_progress' | 'completed' | 'cancelled';

export interface HousekeepingTaskRecord {
  id: string;
  propertyId: string;
  roomId: string;
  taskType: 'turnover' | 'stayover' | 'deep_clean' | 'inspection';
  dueDate: string;
  priority: TaskPriority;
  status: HkTaskStatus;
  assignedToUserId: string | null;
  operationalNotes: string | null;
  startedAt: string | null;
  completedAt: string | null;
  inspectedByUserId: string | null;
  inspectedAt: string | null;
  inspectionNotes: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface RoomStatusEventRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly roomId: string;
  readonly dimension: 'occupancy' | 'cleanliness' | 'operational';
  readonly fromValue: string | null;
  readonly toValue: string;
  readonly reason: string | null;
  readonly actorUserId: string | null;
  readonly createdAt: string;
}

export type FolioEntryType =
  | 'room_night_charge'
  | 'manual_charge'
  | 'tax_charge'
  | 'cancellation_fee'
  | 'payment'
  | 'refund'
  | 'adjustment'
  | 'reversal';

export type PaymentMethod = 'cash' | 'external_card_terminal' | 'bank_transfer' | 'check' | 'other';
export type PaymentStatus = 'pending' | 'completed' | 'failed' | 'reversed';

export interface FolioRecord {
  id: string;
  propertyId: string;
  reservationId: string;
  currencyCode: string;
  createdAt: string;
  updatedAt: string;
}

export interface FolioEntryRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly folioId: string;
  readonly entryType: FolioEntryType;
  readonly businessDate: string;
  readonly description: string;
  readonly quantity: number;
  readonly unitAmountMinor: bigint;
  readonly amountMinor: bigint; // +debit / -credit
  readonly currencyCode: string;
  readonly chargeKey: string | null;
  readonly taxRuleId: string | null;
  readonly reversesEntryId: string | null;
  readonly reason: string | null;
  readonly actorUserId: string | null;
  readonly correlationId: string | null;
  readonly createdAt: string;
}

export interface PaymentRecord {
  id: string;
  propertyId: string;
  folioId: string;
  folioEntryId: string | null;
  originalPaymentId: string | null;
  isRefund: boolean;
  method: PaymentMethod;
  referenceNumber: string;
  amountMinor: bigint; // positive magnitude
  currencyCode: string;
  status: PaymentStatus;
  transactionDate: string;
  reason: string | null;
  recordedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly folioId: string;
  readonly invoiceNumber: string;
  readonly issuedBusinessDate: string;
  readonly currencyCode: string;
  readonly subtotalMinor: bigint;
  readonly taxTotalMinor: bigint;
  readonly totalChargesMinor: bigint;
  readonly totalPaymentsMinor: bigint;
  readonly balanceMinor: bigint;
  readonly lineItems: readonly {
    readonly description: string;
    readonly entryType: FolioEntryType;
    readonly businessDate: string;
    readonly amountMinor: string;
  }[];
  readonly issuedByUserId: string | null;
  readonly issuedAt: string;
}

export interface NightAuditExceptionItem {
  readonly code: string;
  readonly severity: 'blocking' | 'informational';
  readonly message: string;
  readonly entityType: string;
  readonly entityId: string;
}

export interface NightAuditRunRecord {
  readonly id: string;
  readonly propertyId: string;
  readonly businessDate: string;
  readonly status: 'completed';
  readonly sellableRooms: number;
  readonly occupiedRooms: number;
  readonly arrivalsCount: number;
  readonly departuresCount: number;
  readonly noShowsCount: number;
  readonly postedRoomChargesCount: number;
  readonly roomRevenueMinor: bigint;
  readonly ancillaryRevenueMinor: bigint;
  readonly taxTotalMinor: bigint;
  readonly paymentsCollectedMinor: bigint;
  readonly refundsMinor: bigint;
  readonly outstandingBalanceMinor: bigint;
  readonly currencyCode: string;
  readonly exceptions: readonly NightAuditExceptionItem[];
  readonly overrideReason: string | null;
  readonly closedByUserId: string;
  readonly completedAt: string;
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
