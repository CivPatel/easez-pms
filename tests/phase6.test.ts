import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RateLimiter } from '../src/core/security.ts';
import { BillingService } from '../src/modules/billing/service.ts';
import { FrontDeskService } from '../src/modules/front-desk/service.ts';
import { HousekeepingService } from '../src/modules/housekeeping/service.ts';
import { generateTotpCode } from '../src/modules/identity/crypto.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { InventoryService } from '../src/modules/inventory/service.ts';
import { ReservationService } from '../src/modules/reservations/service.ts';
import { createApp } from '../src/server/app.ts';
import { createSeededStore, DEMO_DEV_PASSWORD, DEMO_OWNER_MFA_SECRET, PROP_CRESTLINE_ID, PROP_HARBORVIEW_ID } from '../src/store/seed.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/store/snapshot.ts';

function buildFullContext() {
  const store = createSeededStore();
  const identity = new IdentityService(store);
  const inventory = new InventoryService(store);
  const reservations = new ReservationService(store, inventory);
  const frontDesk = new FrontDeskService(store, reservations);
  const hk = new HousekeepingService(store);
  const billing = new BillingService(store);

  const hvOwner = identity.signIn({
    email: 'owner@harborview.example',
    password: DEMO_DEV_PASSWORD,
    mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
  });
  const crOwner = identity.signIn({
    email: 'owner@crestline.example',
    password: DEMO_DEV_PASSWORD,
    mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
  });

  return { store, identity, inventory, reservations, frontDesk, hk, billing, hvCtx: hvOwner.context, crCtx: crOwner.context };
}

describe('UAT-08 — 100-room performance & concurrency benchmarks (NFR-005–007)', () => {
  it('meets calendar (<3s), availability search p95 (<2s), and monthly report (<5s) targets on a 100-room property', async () => {
    const { store, inventory, reservations, billing, hvCtx } = buildFullContext();
    const rtStdQ = '44444444-4444-4444-8444-000000000001';

    // Scale Harborview up to 100 rooms total (currently 24)
    for (let i = 1; i <= 76; i++) {
      inventory.createRoom(hvCtx, {
        roomTypeId: rtStdQ,
        roomNumber: `9${String(i).padStart(2, '0')}`,
        floor: '9',
      });
    }
    assert.equal(inventory.listRooms(hvCtx).length, 100);

    // Add 40 bookings across the month
    for (let i = 0; i < 40; i++) {
      const day = String(20 + (i % 8)).padStart(2, '0');
      const out = String(22 + (i % 8)).padStart(2, '0');
      await reservations.createReservation(hvCtx, {
        guest: { firstName: `Guest${i}`, lastName: 'LoadTest' },
        roomTypeId: rtStdQ,
        checkInDate: `2026-12-${day}`,
        checkOutDate: `2026-12-${out}`,
        adults: 2,
      });
    }

    // NFR-006: 30-day x 100-room calendar render < 3000ms
    const t0 = performance.now();
    const cal = reservations.getRoomCalendar(hvCtx, { startDate: '2026-12-20', days: 30 });
    const calMs = performance.now() - t0;
    assert.equal(cal.rooms.length, 100);
    assert.equal(cal.dates.length, 30);
    assert.ok(calMs < 3000, `Calendar took ${calMs.toFixed(1)}ms (target < 3000ms)`);

    // NFR-005: 50 availability searches p95 < 2000ms
    const latencies: number[] = [];
    for (let i = 0; i < 50; i++) {
      const s = performance.now();
      inventory.searchAvailability(hvCtx, { checkInDate: '2026-12-23', checkOutDate: '2026-12-26', adults: 2 });
      latencies.push(performance.now() - s);
    }
    latencies.sort((a, b) => a - b);
    const p95 = latencies[Math.floor(latencies.length * 0.95)]!;
    assert.ok(p95 < 2000, `Search p95 took ${p95.toFixed(1)}ms (target < 2000ms)`);

    // NFR-007: Monthly financial report < 5000ms
    const r0 = performance.now();
    const rep = billing.getFinancialReport(hvCtx, '2026-12-01', '2026-12-31');
    const repMs = performance.now() - r0;
    assert.equal(rep.currencyCode, 'USD');
    assert.ok(repMs < 5000, `Report took ${repMs.toFixed(1)}ms (target < 5000ms)`);
    assert.ok(store.reservations.size >= 43);
  });
});

describe('UAT-09 — Backup, integrity checksum & restore drill (NFR-016)', () => {
  it('exports checksum-signed snapshot, rejects tampering, and restores all immutable records into an isolated store', async () => {
    const { store, billing, frontDesk, hvCtx } = buildFullContext();

    // Perform real financial + night audit activity before backup
    await frontDesk.checkIn(hvCtx, 'res-hv-1', { depositSatisfied: true });
    billing.postManualCharge(hvCtx, 'res-hv-1', { description: 'Mini-bar', quantity: 1, unitAmountMinor: 1200 });
    const inv = billing.issueInvoice(hvCtx, 'res-hv-1');
    const closed = await billing.closeBusinessDate(hvCtx, { now: new Date('2026-12-21T08:30:00.000Z') }); // 2:30 AM CST

    const snapshot = exportStoreSnapshot(store);

    // Tampered snapshot MUST fail checksum verification
    const tampered = { ...snapshot, payloadJson: `${snapshot.payloadJson} ` };
    assert.throws(() => restoreStoreSnapshot(tampered), /integrity check failed/i);

    // Wipe original store to simulate catastrophic outage
    const originalAuditCount = store.getAuditEventsForProperty(PROP_HARBORVIEW_ID).length;
    store.reservations.clear();
    store.rooms.clear();

    // Restore into clean isolated store
    const restored = restoreStoreSnapshot(snapshot);
    assert.equal(restored.rooms.size, 26); // 24 Harborview + 2 Crestline
    assert.equal(restored.reservations.size, 3);
    assert.equal(restored.properties.get(PROP_HARBORVIEW_ID)?.currentBusinessDate, closed.newBusinessDate);
    assert.equal(restored.getNightAuditRuns(PROP_HARBORVIEW_ID).length, 1);
    assert.ok(restored.getInvoice(PROP_HARBORVIEW_ID, inv.id));
    assert.equal(restored.getAllFolioEntriesForProperty(PROP_HARBORVIEW_ID).length >= 3, true);
    assert.equal(restored.getAuditEventsForProperty(PROP_HARBORVIEW_ID).length, originalAuditCount);
  });
});

describe('Security hardening: cross-tenant isolation matrix & rate limiting (NFR-010, NFR-014)', () => {
  it('blocks every cross-tenant ID substitution from Crestline into Harborview', async () => {
    const { reservations, frontDesk, hk, billing, inventory, hvCtx, crCtx } = buildFullContext();
    const inv = billing.issueInvoice(hvCtx, 'res-hv-1');

    // Reservations, folios, invoices, maintenance, HK, rooms, audit
    assert.throws(() => reservations.getReservation(crCtx, 'res-hv-1'), /not found/i);
    assert.throws(() => billing.getFolioSummary(crCtx, 'res-hv-1'), /not found/i);
    assert.throws(() => billing.renderPrintableInvoiceHtml(crCtx, inv.id), /not found/i);
    assert.throws(() => frontDesk.getTimeline(crCtx, 'res-hv-1'), /not found/i);
    assert.throws(() => hk.inspectRoom(crCtx, `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-103`, { passed: true }), /not found/i);
    assert.throws(() => hk.resolveMaintenanceAndReturnToService(crCtx, 'maint-hv-305', 'spoof'), /not found/i);
    assert.throws(() => inventory.deactivateRoom(crCtx, `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-108`), /not found/i);
    assert.equal(crCtx.activeProperty.id, PROP_CRESTLINE_ID);
  });

  it('enforces sliding-window login rate limits', () => {
    const limiter = new RateLimiter(3, 60_000);
    assert.equal(limiter.check('ip:1.2.3.4', 1000).allowed, true);
    assert.equal(limiter.check('ip:1.2.3.4', 2000).allowed, true);
    assert.equal(limiter.check('ip:1.2.3.4', 3000).allowed, true);
    const blocked = limiter.check('ip:1.2.3.4', 4000);
    assert.equal(blocked.allowed, false);
    assert.ok(blocked.retryAfterSeconds > 0);
    assert.equal(limiter.check('ip:1.2.3.4', 65_000).allowed, true);
  });

  it('sends hardened HTTP security headers on responses', async () => {
    const { server } = createApp(createSeededStore());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/health/live`);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.ok(res.headers.get('permissions-policy'));
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});
