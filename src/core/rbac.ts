/**
 * Least-privilege, property-scoped RBAC evaluator matching SRS Section 2 & FR-003–FR-006.
 * Mirrors docs/rbac-matrix.md exactly.
 */

import { forbiddenError } from './errors.ts';

export type StaffRole =
  | 'owner_admin'
  | 'manager'
  | 'front_desk'
  | 'housekeeping'
  | 'finance'
  | 'platform_support';

export type PermissionKey =
  | 'dashboard.view.full'
  | 'dashboard.view.ops'
  | 'dashboard.view.tasks'
  | 'dashboard.view.finance'
  | 'reports.view.ops'
  | 'reports.view.finance'
  | 'users.manage'
  | 'property.settings.manage'
  | 'inventory.read'
  | 'rooms.status.read'
  | 'rooms.cleanliness.update'
  | 'rooms.inspect'
  | 'rooms.ooo.manage'
  | 'maintenance.issue.create'
  | 'reservations.read'
  | 'reservations.write'
  | 'reservations.rate_override'
  | 'frontdesk.operate'
  | 'frontdesk.exception'
  | 'stays.reopen'
  | 'guests.read.full'
  | 'guests.read.limited'
  | 'guests.write'
  | 'guests.merge'
  | 'folios.read'
  | 'charges.post'
  | 'finance.adjust'
  | 'night_audit.preview'
  | 'night_audit.close'
  | 'exports.download'
  | 'audit.read';

const ALL_PERMISSIONS: readonly PermissionKey[] = [
  'dashboard.view.full',
  'dashboard.view.ops',
  'dashboard.view.tasks',
  'dashboard.view.finance',
  'reports.view.ops',
  'reports.view.finance',
  'users.manage',
  'property.settings.manage',
  'inventory.read',
  'rooms.status.read',
  'rooms.cleanliness.update',
  'rooms.inspect',
  'rooms.ooo.manage',
  'maintenance.issue.create',
  'reservations.read',
  'reservations.write',
  'reservations.rate_override',
  'frontdesk.operate',
  'frontdesk.exception',
  'stays.reopen',
  'guests.read.full',
  'guests.read.limited',
  'guests.write',
  'guests.merge',
  'folios.read',
  'charges.post',
  'finance.adjust',
  'night_audit.preview',
  'night_audit.close',
  'exports.download',
  'audit.read',
];

export const DEFAULT_ROLE_PERMISSIONS: Readonly<Record<StaffRole, ReadonlySet<PermissionKey>>> = {
  owner_admin: new Set<PermissionKey>(ALL_PERMISSIONS),
  manager: new Set<PermissionKey>([
    'dashboard.view.full',
    'dashboard.view.ops',
    'dashboard.view.tasks',
    'dashboard.view.finance',
    'reports.view.ops',
    'reports.view.finance',
    'inventory.read',
    'rooms.status.read',
    'rooms.cleanliness.update',
    'rooms.inspect',
    'rooms.ooo.manage',
    'maintenance.issue.create',
    'reservations.read',
    'reservations.write',
    'reservations.rate_override',
    'frontdesk.operate',
    'frontdesk.exception',
    'stays.reopen',
    'guests.read.full',
    'guests.read.limited',
    'guests.write',
    'guests.merge',
    'folios.read',
    'charges.post',
    'night_audit.preview',
    'night_audit.close',
    'exports.download',
    'audit.read',
  ]),
  front_desk: new Set<PermissionKey>([
    'dashboard.view.ops',
    'reports.view.ops',
    'inventory.read',
    'rooms.status.read',
    'maintenance.issue.create',
    'reservations.read',
    'reservations.write',
    'frontdesk.operate',
    'guests.read.full',
    'guests.read.limited',
    'guests.write',
    'folios.read',
  ]),
  housekeeping: new Set<PermissionKey>([
    'dashboard.view.tasks',
    'rooms.status.read',
    'rooms.cleanliness.update',
    'maintenance.issue.create',
    'guests.read.limited',
  ]),
  finance: new Set<PermissionKey>([
    'dashboard.view.finance',
    'reports.view.finance',
    'inventory.read',
    'rooms.status.read',
    'guests.read.limited',
    'folios.read',
    'charges.post',
    'audit.read',
  ]),
  // Platform support has zero ambient permissions; requires an explicit support access grant.
  platform_support: new Set<PermissionKey>(),
};

/**
 * Delegable (*) permissions from SRS Sec 2. Only these keys may be explicitly granted
 * on top of a role's baseline permissions.
 */
export const DELEGABLE_PERMISSIONS: Readonly<Record<StaffRole, ReadonlySet<PermissionKey>>> = {
  owner_admin: new Set(),
  manager: new Set<PermissionKey>(['users.manage', 'property.settings.manage', 'finance.adjust']),
  front_desk: new Set<PermissionKey>([
    'reservations.rate_override',
    'frontdesk.exception',
    'charges.post',
    'finance.adjust',
    'night_audit.close',
    'exports.download',
  ]),
  housekeeping: new Set<PermissionKey>(['rooms.inspect']),
  finance: new Set<PermissionKey>(['finance.adjust', 'night_audit.preview', 'night_audit.close', 'exports.download']),
  platform_support: new Set<PermissionKey>(),
};

export interface PropertyMembership {
  readonly userId: string;
  readonly propertyId: string;
  readonly role: StaffRole;
  readonly isActive: boolean;
  readonly userIsActive: boolean;
  readonly delegatedGrants: readonly PermissionKey[];
  readonly supportGrantExpiresAt?: string; // ISO-8601 UTC timestamp for platform_support
}

export interface AuthDecision {
  readonly allowed: boolean;
  readonly reason: string;
}

/**
 * Evaluates permission strictly within the target property boundary (FR-003, NFR-010).
 */
export function evaluatePermission(
  membership: PropertyMembership | null,
  targetPropertyId: string,
  permission: PermissionKey,
  now: Date = new Date(),
): AuthDecision {
  if (!membership) {
    return { allowed: false, reason: 'No active membership for the requested property.' };
  }
  if (!membership.userIsActive) {
    return { allowed: false, reason: 'User account is deactivated.' };
  }
  if (!membership.isActive) {
    return { allowed: false, reason: 'Property membership is inactive.' };
  }
  if (membership.propertyId !== targetPropertyId) {
    return { allowed: false, reason: 'Cross-property access is denied.' };
  }

  if (membership.role === 'platform_support') {
    if (!membership.supportGrantExpiresAt || new Date(membership.supportGrantExpiresAt) <= now) {
      return { allowed: false, reason: 'No active, non-expired support access grant.' };
    }
    return { allowed: true, reason: 'Authorized under active time-bounded support access grant.' };
  }

  if (DEFAULT_ROLE_PERMISSIONS[membership.role].has(permission)) {
    return { allowed: true, reason: `Granted by role ${membership.role}.` };
  }

  if (
    DELEGABLE_PERMISSIONS[membership.role].has(permission) &&
    membership.delegatedGrants.includes(permission)
  ) {
    return { allowed: true, reason: `Granted by explicit delegation for role ${membership.role}.` };
  }

  return { allowed: false, reason: `Permission ${permission} is not granted for role ${membership.role}.` };
}

export function assertPermission(
  membership: PropertyMembership | null,
  targetPropertyId: string,
  permission: PermissionKey,
  now: Date = new Date(),
): void {
  const decision = evaluatePermission(membership, targetPropertyId, permission, now);
  if (!decision.allowed) {
    throw forbiddenError('You do not have permission to perform this action.');
  }
}
