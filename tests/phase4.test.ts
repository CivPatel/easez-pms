import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HousekeepingService, type LiveStatusEvent } from '../src/modules/housekeeping/service.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { createSeededStore, DEMO_DEV_PASSWORD, PROP_CRESTLINE_ID, PROP_HARBORVIEW_ID } from '../src/store/seed.ts';

function setup() {
  const store = createSeededStore();
  const identity = new IdentityService(store);
  const hk = new HousekeepingService(store);
  const manager = identity.signIn({ email: 'manager@harborview.example', password: DEMO_DEV_PASSWORD });
  const desk = identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD });
  const cleaner = identity.signIn({ email: 'hk@harborview.example', password: DEMO_DEV_PASSWORD });
  return { store, hk, managerCtx: manager.context, deskCtx: desk.context, cleanerCtx: cleaner.context };
}

describe('UAT-05 — Housekeeping, inspection, live visibility, maintenance & return to service (FR-039–047)', () => {
  it('enforces HK task privacy, cleaning -> inspection pass/fail cycle, optimistic lock & live SSE event bus', () => {
    const { store, hk, managerCtx, cleanerCtx } = setup();
    const room104 = `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-104`;

    // Subscribe to Harborview live events and verify Crestline subscriber never receives them
    const hvEvents: LiveStatusEvent[] = [];
    const crestEvents: LiveStatusEvent[] = [];
    const unsubHv = hk.subscribe(PROP_HARBORVIEW_ID, (e) => hvEvents.push(e));
    const unsubCr = hk.subscribe(PROP_CRESTLINE_ID, (e) => crestEvents.push(e));

    try {
      // HK sees only assigned tasks (hk-hv-104 & hk-hv-103) with zero payment/guest PII
      const myTasks = hk.listTasks(cleanerCtx);
      assert.equal(myTasks.length, 2);
      const t104 = myTasks.find((t) => t.id === 'hk-hv-104')!;
      assert.equal('guestEmail' in t104, false);
      assert.equal('quotedTotalMinor' in t104, false);

      // Start cleaning -> room 104 becomes cleaning_in_progress
      const started = hk.updateTaskProgress(cleanerCtx, 'hk-hv-104', {
        action: 'start',
        expectedVersion: 1,
        operationalNotes: 'Replacing linens',
      });
      assert.equal(started.status, 'in_progress');
      assert.equal(store.rooms.get(room104)?.cleanlinessStatus, 'cleaning_in_progress');

      // Stale concurrent update rejected (FR-044 / BR-007)
      assert.throws(
        () => hk.updateTaskProgress(cleanerCtx, 'hk-hv-104', { action: 'complete', expectedVersion: 1 }),
        /updated elsewhere/i,
      );

      // Complete cleaning -> room 104 becomes clean
      const completed = hk.updateTaskProgress(cleanerCtx, 'hk-hv-104', {
        action: 'complete',
        expectedVersion: 2,
      });
      assert.equal(completed.status, 'completed');
      assert.equal(store.rooms.get(room104)?.cleanlinessStatus, 'clean');

      // HK cannot self-inspect without delegated rooms.inspect
      assert.throws(
        () => hk.inspectRoom(cleanerCtx, room104, { passed: true, taskId: 'hk-hv-104' }),
        /permission/i,
      );

      // Manager fails inspection -> mandatory note required, returns room to dirty
      assert.throws(() => hk.inspectRoom(managerCtx, room104, { passed: false }), /explanation is required/i);
      const failed = hk.inspectRoom(managerCtx, room104, {
        passed: false,
        notes: 'Mirror smudge in bathroom',
        taskId: 'hk-hv-104',
      });
      assert.equal(failed.room.cleanlinessStatus, 'dirty');
      assert.equal(failed.readiness.ready, false);

      // Re-clean & pass inspection -> room 104 is finally READY
      hk.updateTaskProgress(cleanerCtx, 'hk-hv-104', {
        action: 'complete',
        expectedVersion: store.housekeepingTasks.get('hk-hv-104')!.version,
      });
      const passed = hk.inspectRoom(managerCtx, room104, { passed: true, taskId: 'hk-hv-104' });
      assert.equal(passed.room.cleanlinessStatus, 'inspected');
      assert.equal(passed.readiness.ready, true);

      // Live events delivered strictly to Harborview only (NFR-010 + FR-044)
      assert.ok(hvEvents.length >= 4);
      assert.equal(crestEvents.length, 0);
    } finally {
      unsubHv();
      unsubCr();
    }
  });

  it('resolves maintenance without auto-marking room clean, then clears readiness after cleaning/inspection (FR-046)', () => {
    const { store, hk, managerCtx, deskCtx } = setup();
    const room305 = `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-305`;

    // Room 305 starts dirty + out_of_order with maint-hv-305 & block-hv-305
    assert.equal(store.rooms.get(room305)?.operationalStatus, 'out_of_order');
    assert.equal(store.rooms.get(room305)?.cleanlinessStatus, 'dirty');

    // Front desk can report maintenance issue (no OOO permission required when removesInventory=false)
    const logged = hk.reportMaintenanceIssue(deskCtx, {
      roomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-202`,
      title: 'Reading lamp bulb out',
      description: 'Bedside lamp bulb needs replacement',
      removesInventory: false,
    });
    assert.equal(logged.issue.status, 'open');
    assert.equal(logged.block, null);

    // Front desk cannot place room OOO directly
    assert.throws(
      () =>
        hk.reportMaintenanceIssue(deskCtx, {
          roomId: `room-${PROP_HARBORVIEW_ID.slice(0, 4)}-202`,
          title: 'Major leak',
          description: 'Pipe burst',
          removesInventory: true,
          blockStartDate: '2026-12-20',
          blockEndDate: '2026-12-22',
        }),
      /permission/i,
    );

    // Manager resolves maint-hv-305 -> operationalStatus becomes in_service,
    // BUT cleanlinessStatus MUST remain 'dirty' (Sec 7.1 invariant!)
    const resolved = hk.resolveMaintenanceAndReturnToService(
      managerCtx,
      'maint-hv-305',
      'New thermostat installed and tested',
    );
    assert.equal(resolved.releasedBlocks, 1);
    assert.equal(resolved.room.operationalStatus, 'in_service');
    assert.equal(resolved.room.cleanlinessStatus, 'dirty');
    assert.equal(resolved.readiness.ready, false);

    // Now create cleaning task -> clean -> inspect -> ready!
    const task = hk.createTask(managerCtx, { roomId: room305, priority: 'high' });
    hk.assignTask(managerCtx, task.id, { assignedToUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-000000000004' });
    const latest = store.housekeepingTasks.get(task.id)!;
    hk.updateTaskProgress(managerCtx, task.id, { action: 'complete', expectedVersion: latest.version });
    const ready = hk.inspectRoom(managerCtx, room305, { passed: true, taskId: task.id });
    assert.equal(ready.readiness.ready, true);

    const summary = hk.getSummary(managerCtx);
    assert.equal(summary.rooms.outOfOrder, 0);
  });
});
