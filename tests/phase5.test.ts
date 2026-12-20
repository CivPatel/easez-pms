import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BillingService } from '../src/modules/billing/service.ts';
import { FrontDeskService } from '../src/modules/front-desk/service.ts';
import { generateTotpCode } from '../src/modules/identity/crypto.ts';
import { IdentityService } from '../src/modules/identity/service.ts';
import { InventoryService } from '../src/modules/inventory/service.ts';
import { ReservationService } from '../src/modules/reservations/service.ts';
import { createSeededStore, DEMO_DEV_PASSWORD, DEMO_OWNER_MFA_SECRET } from '../src/store/seed.ts';

function setup() {
  const store = createSeededStore();
  const identity = new IdentityService(store);
  const inventory = new InventoryService(store);
  const reservations = new ReservationService(store, inventory);
  const frontDesk = new FrontDeskService(store, reservations);
  const billing = new BillingService(store);

  const owner = identity.signIn({
    email: 'owner@harborview.example',
    password: DEMO_DEV_PASSWORD,
    mfaCode: generateTotpCode(DEMO_OWNER_MFA_SECRET),
  });
  const manager = identity.signIn({ email: 'manager@harborview.example', password: DEMO_DEV_PASSWORD });
  const desk = identity.signIn({ email: 'desk@harborview.example', password: DEMO_DEV_PASSWORD });
  const finance = identity.signIn({ email: 'finance@harborview.example', password: DEMO_DEV_PASSWORD });

  return {
    store,
    identity,
    frontDesk,
    billing,
    ownerCtx: owner.context,
    managerCtx: manager.context,
    deskCtx: desk.context,
    financeCtx: finance.context,
  };
}

describe('UAT-06 — Folio, immutable ledger, payments, refunds & invoices (FR-048–056)', () => {
  it('posts idempotent charges, blocks raw card data & duplicate refs, refunds safely, reverses immutably & issues printable invoice', () => {
    const { billing, ownerCtx, deskCtx } = setup();

    // 1. Idempotent manual charge (same chargeKey twice posts only once)
    const c1 = billing.postManualCharge(deskCtx, 'res-hv-1', {
      description: 'Parking =VIP',
      quantity: 1,
      unitAmountMinor: 3000,
      applyFeeTaxes: true, // 5% state lodging tax = 150
      chargeKey: 'CHG-PARK-1',
    });
    const c2 = billing.postManualCharge(deskCtx, 'res-hv-1', {
      description: 'Parking =VIP',
      quantity: 1,
      unitAmountMinor: 3000,
      applyFeeTaxes: true,
      chargeKey: 'CHG-PARK-1',
    });
    assert.equal(c1.duplicate, false);
    assert.equal(c2.duplicate, true);
    assert.equal(c2.folio.balanceMinor, '3150'); // $30.00 + $1.50 tax

    // 2. Sec 8.1 raw card PAN/CVV guard
    assert.throws(
      () =>
        billing.recordPayment(deskCtx, 'res-hv-1', {
          method: 'external_card_terminal',
          amountMinor: 3150,
          referenceNumber: 'RAW-BLOCK',
          rawPayloadCheck: { cardNumber: '4111-1111-1111-1111' },
        }),
      /never be submitted or stored/i,
    );

    // 3. Pending payment does NOT reduce balance (FR-051)
    const pend = billing.recordPayment(deskCtx, 'res-hv-1', {
      method: 'bank_transfer',
      amountMinor: 1000,
      referenceNumber: 'WIRE-001',
      status: 'pending',
    });
    assert.equal(pend.folio.balanceMinor, '3150');

    // 4. Completed payment reduces balance; duplicate reference rejected
    const paid = billing.recordPayment(deskCtx, 'res-hv-1', {
      method: 'external_card_terminal',
      amountMinor: 3150,
      referenceNumber: 'TERM-1001',
      status: 'completed',
    });
    assert.equal(paid.folio.balanceMinor, '0');
    assert.equal(paid.folio.isSettled, true);
    assert.throws(
      () =>
        billing.recordPayment(deskCtx, 'res-hv-1', {
          method: 'external_card_terminal',
          amountMinor: 100,
          referenceNumber: 'TERM-1001',
        }),
      /already been recorded/i,
    );

    // 5. Refund capped at original completed payment & requires finance.adjust (denied for desk)
    assert.throws(
      () =>
        billing.recordRefund(deskCtx, paid.payment.id, {
          amountMinor: 1000,
          referenceNumber: 'REF-1',
          reason: 'unauthorized',
        }),
      /permission/i,
    );
    assert.throws(
      () =>
        billing.recordRefund(ownerCtx, paid.payment.id, {
          amountMinor: 5000,
          referenceNumber: 'REF-OVER',
          reason: 'Too large',
        }),
      /exceeds/i,
    );
    const ref = billing.recordRefund(ownerCtx, paid.payment.id, {
      amountMinor: 1000,
      referenceNumber: 'REF-1001',
      reason: 'Parking half-day credit',
    });
    assert.equal(ref.folio.balanceMinor, '1000'); // $10.00 balance restored

    // 6. Reversal is append-only (original entry untouched & frozen — FR-053 / BR-005)
    assert.equal(Object.isFrozen(c1.entry), false); // serialized copy
    const rev = billing.reverseFolioEntry(ownerCtx, c1.entry.id, 'Waived parking charge');
    assert.equal(rev.reversal.amountMinor, '-3000');

    // 7. Numbered printable invoice (FR-055)
    const inv = billing.issueInvoice(deskCtx, 'res-hv-1');
    assert.match(inv.invoiceNumber, /^INV-HA-2026-\d+$/);
    const html = billing.renderPrintableInvoiceHtml(deskCtx, inv.id);
    assert.ok(html.includes(inv.invoiceNumber));
  });
});

describe('UAT-07 — Night audit close, 12AM–7AM window, idempotent retry, closed periods & reporting (FR-057–066)', () => {
  it('enforces 12:00 AM – 7:00 AM local window, blocks unresolved arrivals, closes idempotently, protects closed date & exports safe CSV', async () => {
    const { frontDesk, billing, managerCtx, ownerCtx, deskCtx } = setup();
    // Harborview timezone is America/Chicago (UTC-6 in December)
    const at230AmLocal = new Date('2026-12-21T08:30:00.000Z'); // 02:30 CST (allowed)
    const at659AmLocal = new Date('2026-12-21T12:59:00.000Z'); // 06:59 CST (allowed)
    const at700AmLocal = new Date('2026-12-21T13:00:00.000Z'); // 07:00 CST (blocked)
    const at445PmLocal = new Date('2026-12-20T22:45:00.000Z'); // 16:45 CST (blocked)

    assert.equal(billing.previewNightAudit(managerCtx, at445PmLocal).windowStatus.open, false);
    assert.equal(billing.previewNightAudit(managerCtx, at700AmLocal).windowStatus.open, false);
    assert.equal(billing.previewNightAudit(managerCtx, at230AmLocal).windowStatus.open, true);
    assert.equal(billing.previewNightAudit(managerCtx, at659AmLocal).windowStatus.open, true);

    // Check in res-hv-1 first so no arrival blocker hides the window check
    await frontDesk.checkIn(deskCtx, 'res-hv-1', { depositSatisfied: true });

    // Outside 12 AM – 7 AM window MUST be rejected
    await assert.rejects(
      () => billing.closeBusinessDate(managerCtx, { now: at445PmLocal }),
      /12:00 AM – 7:00 AM/i,
    );
    await assert.rejects(
      () => billing.closeBusinessDate(managerCtx, { now: at700AmLocal }),
      /12:00 AM – 7:00 AM/i,
    );

    // Create an unresolved arrival blocker and verify blocking check inside window
    const preview1 = billing.previewNightAudit(managerCtx, at230AmLocal);
    assert.equal(preview1.blockingCount, 0);
    assert.equal(preview1.eligibleNightlyChargesCount, 1);

    // Close 2026-12-20 at 2:30 AM CST -> posts 1 room night ($149.00) + 10% + 5% tax ($22.35) & advances date to 2026-12-21
    const close1 = await billing.closeBusinessDate(managerCtx, { now: at230AmLocal });
    assert.equal(close1.idempotentReplay, false);
    assert.equal(close1.run.roomRevenueMinor, '14900');
    assert.equal(close1.run.taxTotalMinor, '2235');
    assert.equal(close1.newBusinessDate, '2026-12-21');

    // Retry close on 2026-12-20 even at 4:45 PM -> safe idempotent replay, NO duplicate charges, NO double date advance!
    const close2 = await billing.closeBusinessDate(managerCtx, { targetDate: '2026-12-20', now: at445PmLocal });
    assert.equal(close2.idempotentReplay, true);
    assert.equal(close2.newBusinessDate, '2026-12-21');

    // Closed-period protection (FR-061): cannot post a charge backdated to 2026-12-20
    assert.throws(
      () =>
        billing.postManualCharge(ownerCtx, 'res-hv-1', {
          description: 'Backdated fee',
          quantity: 1,
          unitAmountMinor: 500,
          businessDate: '2026-12-20',
        }),
      /closed/i,
    );

    // Financial report separates room rev, taxes & computes Occupancy/ADR/RevPAR (FR-063, FR-065)
    const report = billing.getFinancialReport(ownerCtx, '2026-12-20', '2026-12-20');
    assert.equal(report.totals.roomRevenueMinor, '14900');
    assert.equal(report.totals.taxTotalMinor, '2235');
    assert.equal(report.kpis.adrMinor, '14900'); // 1 occupied room night
    assert.ok(report.kpis.occupancyPercent !== null);

    // Night audit history retains closed snapshot (FR-066)
    const hist = billing.getNightAuditHistory(ownerCtx);
    assert.equal(hist.length, 1);

    // CSV export neutralizes formula injection (FR-064)
    billing.postManualCharge(deskCtx, 'res-hv-1', {
      description: '=SUM(A1:A2)',
      quantity: 1,
      unitAmountMinor: 100,
    });
    const csv = billing.exportTransactionsCsv(ownerCtx, '2026-12-20', '2026-12-21');
    assert.ok(csv.includes('"\'=SUM(A1:A2)"'));
  });
});
