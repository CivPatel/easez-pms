import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { generateTotpCode } from '../src/modules/identity/crypto.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { InventoryService } from '../src/modules/inventory/service.ts';
import { createApp } from '../src/server/app.ts';
import {
  createSeededStore,
  DEMO_DEV_PASSWORD,
  DEMO_OWNER_MFA_SECRET,
  PROP_CRESTLINE_ID,
  PROP_HARBORVIEW_ID,
} from '../src/store/seed.ts';

function signInOwner(identity: IdentityService) {
  return identity.signIn({
    email: 'owner@harborview.example',
    password: DEMO_DEV_PASSWORD,
    mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
  });
}

describe('UAT-01 — Identity, MFA, RBAC, lifecycle & tenant isolation (FR-001–006, NFR-010)', () => {
  it('enforces MFA for owner accounts and locks out after 5 failed password attempts', () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);

    // Owner without MFA rejected
    assert.throws(
      () => identity.signIn({ email: 'owner@harborview.example', password: DEMO_DEV_PASSWORD }),
      /MFA verification code/,
    );

    // Owner with valid TOTP succeeds
    const { context } = signInOwner(identity);
    assert.equal(context.membership.role, 'owner_admin');
    assert.equal(context.activeProperty.id, PROP_HARBORVIEW_ID);

    // 5 bad passwords trigger lockout
    for (let i = 0; i < 5; i++) {
      assert.throws(() =>
        identity.signIn({ email: 'desk@harborview.example', password: 'WrongPassword!' }),
      );
    }
    assert.throws(
      () => identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD }),
      /temporarily locked/i,
    );
  });

  it('supports single-use password reset and invalidates existing sessions', () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);

    const oldSession = identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD });
    const { resetToken } = identity.requestPasswordReset('desk@harborview.example');
    assert.ok(resetToken);

    identity.confirmPasswordReset(resetToken, 'NewStrongPass!99');

    // Old session revoked
    assert.throws(() => identity.authenticateSession(oldSession.token), /expired or is invalid/i);
    // Token cannot be reused
    assert.throws(() => identity.confirmPasswordReset(resetToken, 'AnotherPass!99'), /already used/i);
    // New password works
    const next = identity.signIn({ email: 'desk@harborview.example', password: 'NewStrongPass!99' });
    assert.equal(next.context.user.email, 'desk@harborview.example');
  });

  it('enforces property switching and immediately ends sessions on deactivation', () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);

    // Owner belongs to both Harborview and Crestline -> switching allowed
    const owner = signInOwner(identity);
    const switched = identity.switchActiveProperty(owner.context, PROP_CRESTLINE_ID);
    assert.equal(switched.activeProperty.id, PROP_CRESTLINE_ID);
    assert.equal(switched.membership.role, 'manager');

    // Front desk belongs only to Harborview -> switching to Crestline denied
    const desk = identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD });
    assert.throws(() => identity.switchActiveProperty(desk.context, PROP_CRESTLINE_ID), /do not have access/i);

    // Delegated permission grant validation (only delegable * keys allowed)
    assert.throws(
      () => identity.grantDelegatedPermission(owner.context, desk.context.user.id, 'users.manage', 'test'),
      /cannot be delegated/i,
    );
    const granted = identity.grantDelegatedPermission(
      owner.context,
      desk.context.user.id,
      'reservations.rate_override',
      'Approved night shift override authority',
    );
    assert.ok(granted.delegatedGrants.includes('reservations.rate_override'));

    // Deactivation revokes active session immediately
    const deactivated = identity.deactivateStaff(owner.context, desk.context.user.id, 'offboarded');
    assert.equal(deactivated.revokedSessions, 1);
    assert.throws(() => identity.authenticateSession(desk.token), /expired or is invalid|no longer active/i);

    // Audit records are immutable (frozen)
    const audit = store.getAuditEventsForProperty(PROP_HARBORVIEW_ID);
    assert.ok(audit.length >= 2);
    assert.equal(Object.isFrozen(audit[0]), true);
  });
});

describe('UAT-02 — Setup, quotes, OOO blocks & atomic zero-overbooking inventory (FR-007–019)', () => {
  it('validates property setup and quotes mixed fallback + holiday peak nights with taxes', () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);
    const inventory = new InventoryService(store);
    const { context } = signInOwner(identity);

    const check = inventory.validatePropertySetup(context);
    assert.equal(check.readyForLiveBookings, true);

    // Quote Standard Queen: 2026-12-23 ($149 fallback) + 2026-12-24 ($199 peak) = $348.00
    // Taxes: 10% ($34.80) + 5% ($17.40) = $52.20 => Total $400.20, 25% deposit $100.05
    const quote = inventory.quoteStayRate(context, {
      roomTypeId: '44444444-4444-4444-8444-000000000001',
      checkInDate: '2026-12-23',
      checkOutDate: '2026-12-25',
    });
    assert.equal(quote.subtotalMinor, '34800');
    assert.equal(quote.taxTotalMinor, '5220');
    assert.equal(quote.estimatedTotalMinor, '40020');
    assert.equal(quote.depositRequiredMinor, '10005');
    assert.equal(quote.nights[0]?.source, 'fallback');
    assert.equal(quote.nights[1]?.source, 'override');

    // Overlapping rate-plan override rejected
    assert.throws(
      () =>
        inventory.setRatePlanDateOverride(context, {
          ratePlanId: '55555555-5555-4555-8555-000000000001',
          startDate: '2026-12-30',
          endDate: '2027-01-05',
          nightlyRateMinor: 21900,
        }),
      /overlaps/i,
    );
  });

  it('prevents overbooking under 10 concurrent requests competing for the last room (FR-013)', async () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);
    const inventory = new InventoryService(store);

    // Switch to Crestline Inn (2 rooms total of STD_K)
    const owner = signInOwner(identity);
    const crestline = identity.switchActiveProperty(owner.context, PROP_CRESTLINE_ID);
    const rtId = '44444444-4444-4444-8444-000000000004';

    // Book first room legitimately
    await inventory.reserveCapacityAtomically(crestline, {
      roomTypeId: rtId,
      checkInDate: '2026-12-22',
      checkOutDate: '2026-12-24',
      assignedRoomId: `room-${PROP_CRESTLINE_ID.slice(0, 4)}-101`,
    });

    // Fire 10 concurrent requests competing for the 1 remaining room
    const attempts = await Promise.allSettled(
      Array.from({ length: 10 }, () =>
        inventory.reserveCapacityAtomically(crestline, {
          roomTypeId: rtId,
          checkInDate: '2026-12-22',
          checkOutDate: '2026-12-24',
        }),
      ),
    );
    const successes = attempts.filter((a) => a.status === 'fulfilled');
    const failures = attempts.filter((a) => a.status === 'rejected');
    assert.equal(successes.length, 1);
    assert.equal(failures.length, 9);

    // Room 101 cannot be double-assigned during overlapping dates (FR-014)
    await assert.rejects(
      () =>
        inventory.reserveCapacityAtomically(crestline, {
          roomTypeId: rtId,
          checkInDate: '2026-12-23',
          checkOutDate: '2026-12-25',
          assignedRoomId: `room-${PROP_CRESTLINE_ID.slice(0, 4)}-101`,
        }),
      /already assigned/i,
    );

    // OOO block conflicting with Room 101's booking rejected (FR-018)
    assert.throws(
      () =>
        inventory.scheduleOutOfOrderBlock(crestline, {
          roomId: `room-${PROP_CRESTLINE_ID.slice(0, 4)}-101`,
          startDate: '2026-12-23',
          endDate: '2026-12-25',
          reason: 'Plumbing leak',
        }),
      /active booking/i,
    );

    // Manager at Crestline lacks property.settings.manage -> denied by RBAC
    assert.throws(
      () => inventory.deactivateRoom(crestline, `room-${PROP_CRESTLINE_ID.slice(0, 4)}-101`),
      /do not have permission/i,
    );

    // Owner at Crestline has permission, so FR-009 commitment guard triggers
    const crestlineOwner = identity.signIn({
      email: 'owner@crestline.example',
      password: DEMO_DEV_PASSWORD,
      mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
    });
    assert.throws(
      () => inventory.deactivateRoom(crestlineOwner.context, `room-${PROP_CRESTLINE_ID.slice(0, 4)}-101`),
      /active future reservations/i,
    );

    // Same-day check-out / check-in on Dec 24 is cleanly allowed (Sec 4.1)
    const availAfter = inventory.searchAvailability(crestline, {
      checkInDate: '2026-12-24',
      checkOutDate: '2026-12-26',
      adults: 2,
    });
    assert.equal(availAfter.results[0]?.availableCount, 2);
  });

  it('records audited rate overrides (FR-017)', () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);
    const inventory = new InventoryService(store);
    const { context } = signInOwner(identity);

    const ov = inventory.overrideRate(context, {
      commitmentId: 'com-demo-1',
      stayDate: '2026-12-24',
      originalAmountMinor: 19900,
      newAmountMinor: 17500,
      reason: 'Returning guest courtesy discount',
    });
    assert.equal(ov.originalAmountMinor, '19900');
    assert.equal(ov.newAmountMinor, '17500');
    assert.equal(store.getRateOverridesForProperty(PROP_HARBORVIEW_ID).length, 1);
  });

  it('allows owner to edit base rate plans and remove date overrides while keeping RBAC enforced (FR-011)', () => {
    const store = createSeededStore();
    const identity = new IdentityService(store);
    const inventory = new InventoryService(store);
    const { context: ownerCtx } = signInOwner(identity);
    const { context: deskCtx } = identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD });

    const rpId = '55555555-5555-4555-8555-000000000001';
    assert.throws(() => inventory.updateRatePlan(deskCtx, rpId, { fallbackRateMinor: 16500 }), /permission/i);

    const updated = inventory.updateRatePlan(ownerCtx, rpId, { fallbackRateMinor: 16500 });
    assert.equal(updated.fallbackRateMinor, '16500');
    assert.equal(store.roomTypes.get('44444444-4444-4444-8444-000000000001')?.baseRateMinor, 16500n);

    const removed = inventory.deleteRatePlanDateOverride(ownerCtx, rpId, 'rpd-1');
    assert.equal(removed.removed, true);
    assert.equal(store.ratePlanDates.get('rpd-1'), undefined);
  });
});

describe('HTTP /api/v1 integration smoke test (IF-002)', () => {
  it('serves health, enforces RBAC, returns availability & correlation IDs', async () => {
    const store = createSeededStore();
    const { server } = createApp(store);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // Health
      const live = await fetch(`${base}/api/health/live`);
      assert.equal(live.status, 200);
      assert.ok(live.headers.get('x-correlation-id'));

      // Unauthenticated protected route => 401
      const unauth = await fetch(`${base}/api/v1/rooms`);
      assert.equal(unauth.status, 401);

      // Sign in as front desk
      const signInRes = await fetch(`${base}/api/v1/auth/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD }),
      });
      assert.equal(signInRes.status, 200);
      const { token } = (await signInRes.json()) as { token: string };
      const authHeaders = { Authorization: `Bearer ${token}` };

      // Front desk cannot manage staff => 403
      const staffRes = await fetch(`${base}/api/v1/staff`, { headers: authHeaders });
      assert.equal(staffRes.status, 403);

      // Front desk can search availability => 200 with 3 room types
      const avRes = await fetch(`${base}/api/v1/availability?checkIn=2026-12-23&checkOut=2026-12-25&adults=2`, {
        headers: authHeaders,
      });
      assert.equal(avRes.status, 200);
      const av = (await avRes.json()) as { results: unknown[] };
      assert.equal(av.results.length, 3);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
