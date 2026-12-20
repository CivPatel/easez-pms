/**
 * Identity, Authentication, MFA, Account Lifecycle & Property Switching Service.
 * Enforces FR-001 to FR-006, NFR-010, NFR-013, and NFR-014.
 */

import { randomUUID } from 'node:crypto';
import { conflictError, forbiddenError, PmsError, validationError } from '../../core/errors.ts';
import {
  assertPermission,
  DELEGABLE_PERMISSIONS,
  type PermissionKey,
  type PropertyMembership,
  type StaffRole,
} from '../../core/rbac.ts';
import type { MemoryStore } from '../../store/memory-store.ts';
import type { MembershipRecord, PropertyRecord, UserRecord } from '../../store/types.ts';
import { generateOpaqueToken, hashPassword, sha256Hex, verifyPassword, verifyTotpCode } from './crypto.ts';

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const RESET_TTL_MS = 30 * 60 * 1000;

export interface AuthContext {
  readonly sessionId: string;
  readonly user: {
    readonly id: string;
    readonly email: string;
    readonly fullName: string;
    readonly mfaEnabled: boolean;
  };
  readonly activeProperty: PropertyRecord;
  readonly membership: PropertyMembership;
  readonly availableProperties: readonly {
    readonly id: string;
    readonly code: string;
    readonly name: string;
    readonly role: StaffRole;
  }[];
  readonly correlationId: string;
}

export class IdentityService {
  private readonly store: MemoryStore;

  constructor(store: MemoryStore) {
    this.store = store;
  }

  private findUserByEmail(email: string): UserRecord | undefined {
    const normalized = email.trim().toLowerCase();
    for (const user of this.store.users.values()) {
      if (user.email === normalized) return user;
    }
    return undefined;
  }

  private getActiveMembershipsForUser(userId: string): MembershipRecord[] {
    const result: MembershipRecord[] = [];
    for (const m of this.store.memberships.values()) {
      if (m.userId === userId && m.isActive && this.store.properties.get(m.propertyId)?.isActive) {
        result.push(m);
      }
    }
    return result;
  }

  private toPolicyMembership(user: UserRecord, m: MembershipRecord): PropertyMembership {
    return {
      userId: user.id,
      propertyId: m.propertyId,
      role: m.role,
      isActive: m.isActive,
      userIsActive: user.isActive,
      delegatedGrants: m.delegatedGrants,
      ...(m.supportGrantExpiresAt !== undefined ? { supportGrantExpiresAt: m.supportGrantExpiresAt } : {}),
    };
  }

  private revokeAllUserSessions(userId: string, nowIso: string): number {
    let count = 0;
    for (const session of this.store.sessions.values()) {
      if (session.userId === userId && session.revokedAt === null) {
        session.revokedAt = nowIso;
        count++;
      }
    }
    return count;
  }

  /**
   * FR-001, FR-006, NFR-014: Authenticates an employee, verifies MFA when enabled,
   * locks out after repeated failures, and returns an opaque session token (only SHA-256 stored).
   */
  signIn(input: {
    email: string;
    password: string;
    mfaCode?: string;
    correlationId?: string;
    now?: Date;
  }): { token: string; context: AuthContext } {
    const now = input.now ?? new Date();
    const correlationId = input.correlationId ?? randomUUID();
    const user = this.findUserByEmail(input.email);

    const invalidAuth = () =>
      new PmsError({
        code: 'INVALID_CREDENTIALS',
        category: 'authentication',
        httpStatus: 401,
        message: 'Invalid email, password, or verification code.',
      });

    if (!user || !user.isActive) {
      this.store.appendAuditEvent({
        propertyId: null,
        actorUserId: user?.id ?? null,
        action: 'auth.sign_in',
        targetType: 'user',
        targetId: user?.id ?? null,
        reason: user ? 'account_deactivated' : 'unknown_email',
        outcome: 'denied',
        metadata: { email: input.email.trim().toLowerCase() },
        correlationId,
      });
      throw invalidAuth();
    }

    if (user.lockedUntil && new Date(user.lockedUntil) > now) {
      throw new PmsError({
        code: 'ACCOUNT_LOCKED',
        category: 'authentication',
        httpStatus: 423,
        message: 'Account temporarily locked due to repeated failed sign-in attempts.',
      });
    }

    if (!verifyPassword(input.password, user.passwordHash)) {
      user.failedLoginAttempts += 1;
      if (user.failedLoginAttempts >= MAX_FAILED_ATTEMPTS) {
        user.lockedUntil = new Date(now.getTime() + LOCKOUT_MS).toISOString();
      }
      this.store.appendAuditEvent({
        propertyId: null,
        actorUserId: user.id,
        action: 'auth.sign_in',
        targetType: 'user',
        targetId: user.id,
        reason: 'bad_password',
        outcome: 'failed',
        metadata: { attempts: user.failedLoginAttempts },
        correlationId,
      });
      throw invalidAuth();
    }

    if (user.mfaEnabled) {
      if (!input.mfaCode || !user.mfaSecret || !verifyTotpCode(user.mfaSecret, input.mfaCode, now.getTime())) {
        this.store.appendAuditEvent({
          propertyId: null,
          actorUserId: user.id,
          action: 'auth.sign_in',
          targetType: 'user',
          targetId: user.id,
          reason: 'mfa_failed_or_missing',
          outcome: 'denied',
          metadata: {},
          correlationId,
        });
        throw new PmsError({
          code: 'MFA_REQUIRED',
          category: 'authentication',
          httpStatus: 401,
          message: 'A valid 6-digit MFA verification code is required for this account.',
          field: 'mfaCode',
        });
      }
    }

    const memberships = this.getActiveMembershipsForUser(user.id);
    const defaultMembership = memberships[0];
    if (!defaultMembership) {
      throw forbiddenError('Your account is not assigned to any active property.');
    }

    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    user.lastLoginAt = now.toISOString();

    const token = generateOpaqueToken(32);
    const sessionId = randomUUID();
    this.store.sessions.set(sessionId, {
      id: sessionId,
      userId: user.id,
      activePropertyId: defaultMembership.propertyId,
      tokenHash: sha256Hex(token),
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
      lastSeenAt: now.toISOString(),
      revokedAt: null,
      createdAt: now.toISOString(),
    });

    this.store.appendAuditEvent({
      propertyId: defaultMembership.propertyId,
      actorUserId: user.id,
      action: 'auth.sign_in',
      targetType: 'session',
      targetId: sessionId,
      reason: null,
      outcome: 'success',
      metadata: { role: defaultMembership.role },
      correlationId,
    });

    return {
      token,
      context: this.authenticateSession(token, correlationId, now),
    };
  }

  /**
   * Validates opaque token, checks expiry/revocation and user/membership active flags (FR-003, FR-004).
   */
  authenticateSession(token: string, correlationId = randomUUID(), now: Date = new Date()): AuthContext {
    const tokenHash = sha256Hex(token);
    let foundSession = undefined;
    for (const s of this.store.sessions.values()) {
      if (s.tokenHash === tokenHash) {
        foundSession = s;
        break;
      }
    }

    if (!foundSession || foundSession.revokedAt !== null || new Date(foundSession.expiresAt) <= now) {
      throw new PmsError({
        code: 'UNAUTHENTICATED',
        category: 'authentication',
        httpStatus: 401,
        message: 'Your session has expired or is invalid. Please sign in again.',
      });
    }

    const user = this.store.users.get(foundSession.userId);
    if (!user || !user.isActive) {
      foundSession.revokedAt = now.toISOString();
      throw new PmsError({
        code: 'UNAUTHENTICATED',
        category: 'authentication',
        httpStatus: 401,
        message: 'This account is no longer active.',
      });
    }

    const activeMemberships = this.getActiveMembershipsForUser(user.id);
    const activeMembership = activeMemberships.find((m) => m.propertyId === foundSession.activePropertyId);
    const activeProperty = activeMembership ? this.store.properties.get(activeMembership.propertyId) : undefined;
    if (!activeMembership || !activeProperty) {
      throw forbiddenError('Active property membership is no longer available.');
    }

    foundSession.lastSeenAt = now.toISOString();

    return {
      sessionId: foundSession.id,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        mfaEnabled: user.mfaEnabled,
      },
      activeProperty,
      membership: this.toPolicyMembership(user, activeMembership),
      availableProperties: activeMemberships.map((m) => {
        const prop = this.store.properties.get(m.propertyId)!;
        return { id: prop.id, code: prop.code, name: prop.name, role: m.role };
      }),
      correlationId,
    };
  }

  signOut(token: string, correlationId = randomUUID()): void {
    const tokenHash = sha256Hex(token);
    for (const s of this.store.sessions.values()) {
      if (s.tokenHash === tokenHash && s.revokedAt === null) {
        s.revokedAt = new Date().toISOString();
        this.store.appendAuditEvent({
          propertyId: s.activePropertyId,
          actorUserId: s.userId,
          action: 'auth.sign_out',
          targetType: 'session',
          targetId: s.id,
          reason: null,
          outcome: 'success',
          metadata: {},
          correlationId,
        });
        return;
      }
    }
  }

  /**
   * FR-005: Switches the session's active property after verifying active membership.
   */
  switchActiveProperty(ctx: AuthContext, targetPropertyId: string): AuthContext {
    const session = this.store.sessions.get(ctx.sessionId);
    const targetProperty = this.store.properties.get(targetPropertyId);
    const membership = this.getActiveMembershipsForUser(ctx.user.id).find(
      (m) => m.propertyId === targetPropertyId,
    );

    if (!session || !targetProperty || !targetProperty.isActive || !membership) {
      this.store.appendAuditEvent({
        propertyId: ctx.activeProperty.id,
        actorUserId: ctx.user.id,
        action: 'auth.switch_property',
        targetType: 'property',
        targetId: targetPropertyId,
        reason: 'not_a_member',
        outcome: 'denied',
        metadata: {},
        correlationId: ctx.correlationId,
      });
      throw forbiddenError('You do not have access to the requested property.');
    }

    session.activePropertyId = targetPropertyId;
    this.store.appendAuditEvent({
      propertyId: targetPropertyId,
      actorUserId: ctx.user.id,
      action: 'auth.switch_property',
      targetType: 'property',
      targetId: targetPropertyId,
      reason: null,
      outcome: 'success',
      metadata: { fromPropertyId: ctx.activeProperty.id, role: membership.role },
      correlationId: ctx.correlationId,
    });

    const user = this.store.users.get(ctx.user.id)!;
    return {
      ...ctx,
      activeProperty: targetProperty,
      membership: this.toPolicyMembership(user, membership),
    };
  }

  /**
   * FR-002: Generates a time-limited, single-use password reset token.
   */
  requestPasswordReset(email: string, now: Date = new Date()): { resetToken: string | null } {
    const user = this.findUserByEmail(email);
    if (!user || !user.isActive) {
      // Never disclose account existence
      return { resetToken: null };
    }
    const token = generateOpaqueToken(32);
    const id = randomUUID();
    this.store.passwordResetTokens.set(id, {
      id,
      userId: user.id,
      tokenHash: sha256Hex(token),
      expiresAt: new Date(now.getTime() + RESET_TTL_MS).toISOString(),
      usedAt: null,
      createdAt: now.toISOString(),
    });
    return { resetToken: token };
  }

  confirmPasswordReset(token: string, newPassword: string, now: Date = new Date()): void {
    if (newPassword.length < 10) {
      throw validationError('WEAK_PASSWORD', 'Password must be at least 10 characters long.', 'newPassword');
    }
    const tokenHash = sha256Hex(token);
    let found = undefined;
    for (const r of this.store.passwordResetTokens.values()) {
      if (r.tokenHash === tokenHash) {
        found = r;
        break;
      }
    }
    if (!found || found.usedAt !== null || new Date(found.expiresAt) <= now) {
      throw validationError('INVALID_RESET_TOKEN', 'Reset token is invalid, expired, or already used.', 'token');
    }

    const user = this.store.users.get(found.userId);
    if (!user || !user.isActive) {
      throw validationError('INVALID_RESET_TOKEN', 'Account is not eligible for password reset.');
    }

    found.usedAt = now.toISOString();
    user.passwordHash = hashPassword(newPassword);
    user.failedLoginAttempts = 0;
    user.lockedUntil = null;
    const revokedSessions = this.revokeAllUserSessions(user.id, now.toISOString());

    this.store.appendAuditEvent({
      propertyId: null,
      actorUserId: user.id,
      action: 'auth.password_reset',
      targetType: 'user',
      targetId: user.id,
      reason: 'single_use_token_consumed',
      outcome: 'success',
      metadata: { revokedSessions },
      correlationId: randomUUID(),
    });
  }

  listStaff(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'users.manage');
    const members: Array<{
      userId: string;
      email: string;
      fullName: string;
      role: StaffRole;
      userIsActive: boolean;
      membershipIsActive: boolean;
      mfaEnabled: boolean;
      delegatedGrants: PermissionKey[];
    }> = [];
    for (const m of this.store.memberships.values()) {
      if (m.propertyId !== ctx.activeProperty.id) continue;
      const u = this.store.users.get(m.userId);
      if (!u) continue;
      members.push({
        userId: u.id,
        email: u.email,
        fullName: u.fullName,
        role: m.role,
        userIsActive: u.isActive,
        membershipIsActive: m.isActive,
        mfaEnabled: u.mfaEnabled,
        delegatedGrants: [...m.delegatedGrants],
      });
    }
    return members;
  }

  /**
   * FR-004: Invites a new employee into the active property with a chosen role.
   */
  inviteStaff(
    ctx: AuthContext,
    input: { email: string; fullName: string; role: StaffRole; tempPassword: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'users.manage');
    if (input.tempPassword.length < 10) {
      throw validationError('WEAK_PASSWORD', 'Temporary password must be at least 10 characters.', 'tempPassword');
    }
    const email = input.email.trim().toLowerCase();
    let user = this.findUserByEmail(email);
    const now = new Date().toISOString();

    if (!user) {
      user = {
        id: randomUUID(),
        email,
        fullName: input.fullName.trim(),
        passwordHash: hashPassword(input.tempPassword),
        mfaEnabled: input.role === 'owner_admin' || input.role === 'platform_support',
        mfaSecret: null,
        isActive: true,
        failedLoginAttempts: 0,
        lockedUntil: null,
        lastLoginAt: null,
        createdAt: now,
      };
      this.store.users.set(user.id, user);
    }

    for (const m of this.store.memberships.values()) {
      if (m.propertyId === ctx.activeProperty.id && m.userId === user.id && m.isActive) {
        throw conflictError('ALREADY_MEMBER', 'This user already belongs to the active property.', 'email');
      }
    }

    const membership: MembershipRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      userId: user.id,
      role: input.role,
      isActive: true,
      delegatedGrants: [],
      createdAt: now,
    };
    this.store.memberships.set(membership.id, membership);

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'staff.invited',
      targetType: 'user',
      targetId: user.id,
      reason: `role=${input.role}`,
      outcome: 'success',
      metadata: { email, role: input.role },
      correlationId: ctx.correlationId,
    });

    return { userId: user.id, email: user.email, fullName: user.fullName, role: membership.role };
  }

  /**
   * FR-004 & UAT-01: Deactivates an employee and immediately revokes ALL active sessions.
   */
  deactivateStaff(ctx: AuthContext, targetUserId: string, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'users.manage');
    const targetMembership = Array.from(this.store.memberships.values()).find(
      (m) => m.propertyId === ctx.activeProperty.id && m.userId === targetUserId,
    );
    const targetUser = this.store.users.get(targetUserId);
    if (!targetMembership || !targetUser) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Staff member not found.' });
    }
    if (targetUserId === ctx.user.id) {
      throw validationError('CANNOT_DEACTIVATE_SELF', 'You cannot deactivate your own active account.');
    }

    const nowIso = new Date().toISOString();
    targetMembership.isActive = false;
    // Also mark global user inactive when no active memberships remain
    const otherActive = Array.from(this.store.memberships.values()).some(
      (m) => m.userId === targetUserId && m.isActive,
    );
    if (!otherActive) targetUser.isActive = false;
    const revokedSessions = this.revokeAllUserSessions(targetUserId, nowIso);

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'staff.deactivated',
      targetType: 'user',
      targetId: targetUserId,
      reason: reason || 'deactivated_by_admin',
      outcome: 'success',
      metadata: { revokedSessions },
      correlationId: ctx.correlationId,
    });

    return { userId: targetUserId, revokedSessions };
  }

  /**
   * Sec 2: Explicitly grants a delegable (*) permission with mandatory reason and audit record.
   */
  grantDelegatedPermission(ctx: AuthContext, targetUserId: string, permission: PermissionKey, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'users.manage');
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required when delegating permissions.', 'reason');
    }
    const targetMembership = Array.from(this.store.memberships.values()).find(
      (m) => m.propertyId === ctx.activeProperty.id && m.userId === targetUserId && m.isActive,
    );
    if (!targetMembership) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Active staff membership not found.' });
    }
    if (!DELEGABLE_PERMISSIONS[targetMembership.role].has(permission)) {
      throw validationError(
        'PERMISSION_NOT_DELEGABLE',
        `Permission "${permission}" cannot be delegated to role "${targetMembership.role}".`,
        'permission',
      );
    }
    if (!targetMembership.delegatedGrants.includes(permission)) {
      targetMembership.delegatedGrants.push(permission);
    }

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'staff.permission_granted',
      targetType: 'membership',
      targetId: targetMembership.id,
      reason,
      outcome: 'success',
      metadata: { targetUserId, permission },
      correlationId: ctx.correlationId,
    });

    return { userId: targetUserId, delegatedGrants: [...targetMembership.delegatedGrants] };
  }
}
