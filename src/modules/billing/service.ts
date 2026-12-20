/**
 * Billing, Immutable Folio Ledger, External Payments, Invoices, Night Audit & Reporting (Phase 5).
 * Enforces FR-048 to FR-066, Sec 8.1, Sec 9.1, BR-005, BR-006, BR-008, UAT-06, and UAT-07.
 */

import { randomUUID } from 'node:crypto';
import { conflictError, PmsError, validationError } from '../../core/errors.ts';
import { calculateKpis, calculateTax, formatMoney, money } from '../../core/money.ts';
import { assertPermission } from '../../core/rbac.ts';
import type { MemoryStore } from '../../store/memory-store.ts';
import type {
  FolioEntryRecord,
  FolioRecord,
  NightAuditExceptionItem,
  PaymentMethod,
  PaymentRecord,
  PaymentStatus,
} from '../../store/types.ts';
import type { AuthContext } from '../identity/service.ts';

function addOneDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

function escapeHtml(value: string | null | undefined): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Neutralizes spreadsheet formula injection (CWE-1236) in exported CSV cells.
 */
function csvCell(value: string | number | null | undefined): string {
  const raw = String(value ?? '');
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

function getNightAuditWindowStatus(timezone: string, now: Date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(now);
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const open = hour >= 0 && hour < 7;
  const localTime24 = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const localTimeLabel = `${h12}:${String(minute).padStart(2, '0')} ${ampm}`;
  return {
    open,
    timezone,
    localTime24,
    localTimeLabel,
    allowedWindow: '12:00 AM – 7:00 AM',
  };
}

export class BillingService {
  private readonly store: MemoryStore;

  constructor(store: MemoryStore) {
    this.store = store;
  }

  private assertPeriodOpen(propertyId: string, businessDate: string): void {
    const closed = this.store.getNightAuditRunByDate(propertyId, businessDate);
    if (closed) {
      throw conflictError(
        'PERIOD_CLOSED',
        `Business date ${businessDate} is closed. Post an auditable adjustment on the active business date instead (FR-061).`,
        'businessDate',
      );
    }
  }

  /**
   * FR-048: Gets or creates a folio for a reservation inside the active property.
   */
  getOrCreateFolio(propertyId: string, reservationId: string): FolioRecord {
    const res = this.store.reservations.get(reservationId);
    if (!res || res.propertyId !== propertyId) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Reservation not found.' });
    }
    for (const f of this.store.folios.values()) {
      if (f.propertyId === propertyId && f.reservationId === reservationId) return f;
    }
    const now = new Date().toISOString();
    const folio: FolioRecord = {
      id: randomUUID(),
      propertyId,
      reservationId,
      currencyCode: res.currencyCode,
      createdAt: now,
      updatedAt: now,
    };
    this.store.folios.set(folio.id, folio);
    return folio;
  }

  private serializeEntry(e: FolioEntryRecord) {
    return {
      ...e,
      unitAmountMinor: e.unitAmountMinor.toString(),
      amountMinor: e.amountMinor.toString(),
    };
  }

  private computeFolioTotals(propertyId: string, folioId: string) {
    const entries = this.store.getFolioEntries(propertyId, folioId);
    let chargesMinor = 0n;
    let taxesMinor = 0n;
    let paymentsMinor = 0n;
    let refundsMinor = 0n;
    let balanceMinor = 0n;

    for (const e of entries) {
      balanceMinor += e.amountMinor;
      if (e.entryType === 'tax_charge') taxesMinor += e.amountMinor;
      else if (e.entryType === 'payment') paymentsMinor += -e.amountMinor;
      else if (e.entryType === 'refund') refundsMinor += e.amountMinor;
      else if (e.amountMinor > 0n) chargesMinor += e.amountMinor;
      else if (e.entryType === 'reversal' || e.entryType === 'adjustment') chargesMinor += e.amountMinor;
    }

    return {
      entries,
      chargesMinor,
      taxesMinor,
      paymentsMinor,
      refundsMinor,
      balanceMinor,
      isSettled: balanceMinor <= 0n,
    };
  }

  getFolioSummary(ctx: AuthContext, reservationId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'folios.read');
    const folio = this.getOrCreateFolio(ctx.activeProperty.id, reservationId);
    const res = this.store.reservations.get(reservationId)!;
    const guest = this.store.guests.get(res.guestId);
    const totals = this.computeFolioTotals(ctx.activeProperty.id, folio.id);
    const payments = Array.from(this.store.payments.values())
      .filter((p) => p.propertyId === ctx.activeProperty.id && p.folioId === folio.id)
      .map((p) => ({ ...p, amountMinor: p.amountMinor.toString() }));
    const invoices = this.store.getInvoicesForFolio(ctx.activeProperty.id, folio.id).map((inv) => ({
      ...inv,
      subtotalMinor: inv.subtotalMinor.toString(),
      taxTotalMinor: inv.taxTotalMinor.toString(),
      totalChargesMinor: inv.totalChargesMinor.toString(),
      totalPaymentsMinor: inv.totalPaymentsMinor.toString(),
      balanceMinor: inv.balanceMinor.toString(),
    }));

    return {
      folio,
      confirmationNumber: res.confirmationNumber,
      guestName: guest ? `${guest.firstName} ${guest.lastName}` : 'Guest',
      status: res.status,
      chargesMinor: totals.chargesMinor.toString(),
      taxesMinor: totals.taxesMinor.toString(),
      paymentsMinor: totals.paymentsMinor.toString(),
      refundsMinor: totals.refundsMinor.toString(),
      balanceMinor: totals.balanceMinor.toString(),
      isSettled: totals.isSettled,
      entries: totals.entries.map((e) => this.serializeEntry(e)),
      payments,
      invoices,
    };
  }

  // ---------------------------------------------------------------------------
  // FR-049: Idempotent Nightly Room & Tax Charge Posting
  // ---------------------------------------------------------------------------

  postNightlyChargeForReservation(ctx: AuthContext, reservationId: string, businessDate: string) {
    const prop = ctx.activeProperty;
    const res = this.store.reservations.get(reservationId);
    if (!res || res.propertyId !== prop.id) return { postedCount: 0, skippedCount: 0 };
    if (res.status !== 'checked_in' && res.status !== 'checked_out') return { postedCount: 0, skippedCount: 0 };
    if (!(res.checkInDate <= businessDate && businessDate < res.checkOutDate)) return { postedCount: 0, skippedCount: 0 };

    const folio = this.getOrCreateFolio(prop.id, res.id);
    const snap = this.store
      .getRateSnapshotsForReservation(prop.id, res.id)
      .filter((s) => s.stayDate === businessDate && s.isCurrent)
      .at(-1);
    const plan = this.store.ratePlans.get(res.ratePlanId);
    const rateMinor = snap ? snap.effectiveRateMinor : (plan?.fallbackRateMinor ?? 0n);

    let postedCount = 0;
    let skippedCount = 0;

    const roomCharge = this.store.appendFolioEntry({
      propertyId: prop.id,
      folioId: folio.id,
      entryType: 'room_night_charge',
      businessDate,
      description: `Room Night (${res.confirmationNumber}) — ${businessDate}`,
      quantity: 1,
      unitAmountMinor: rateMinor,
      amountMinor: rateMinor,
      currencyCode: prop.currencyCode,
      chargeKey: `${res.id}:${businessDate}:ROOM_NIGHT`,
      taxRuleId: null,
      reversesEntryId: null,
      reason: null,
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });
    if (roomCharge.duplicate) skippedCount += 1;
    else postedCount += 1;

    const activeTaxes = Array.from(this.store.taxRules.values()).filter(
      (t) =>
        t.propertyId === prop.id &&
        t.isActive &&
        t.appliesToRoomNights &&
        t.effectiveFrom <= businessDate &&
        (t.effectiveTo === null || t.effectiveTo >= businessDate),
    );
    for (const tax of activeTaxes) {
      const taxAmount = calculateTax(
        money(rateMinor, prop.currencyCode),
        { code: tax.code, rateBps: tax.rateBps, mode: tax.mode },
        prop.roundingMode,
      );
      if (tax.mode === 'exclusive' && taxAmount.amountMinor > 0n) {
        const postedTax = this.store.appendFolioEntry({
          propertyId: prop.id,
          folioId: folio.id,
          entryType: 'tax_charge',
          businessDate,
          description: `${tax.name} (${businessDate})`,
          quantity: 1,
          unitAmountMinor: taxAmount.amountMinor,
          amountMinor: taxAmount.amountMinor,
          currencyCode: prop.currencyCode,
          chargeKey: `${res.id}:${businessDate}:TAX:${tax.code}`,
          taxRuleId: tax.id,
          reversesEntryId: null,
          reason: null,
          actorUserId: ctx.user.id,
          correlationId: ctx.correlationId,
        });
        if (postedTax.duplicate) skippedCount += 1;
        else postedCount += 1;
      }
    }

    return { postedCount, skippedCount };
  }

  // ---------------------------------------------------------------------------
  // FR-050: Manual Charge Posting
  // ---------------------------------------------------------------------------

  postManualCharge(
    ctx: AuthContext,
    reservationId: string,
    input: {
      description: string;
      quantity: number;
      unitAmountMinor: number;
      businessDate?: string;
      applyFeeTaxes?: boolean;
      chargeKey?: string;
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'charges.post');
    const prop = ctx.activeProperty;
    const bDate = input.businessDate ?? prop.currentBusinessDate;
    this.assertPeriodOpen(prop.id, bDate);

    if (!input.description.trim()) {
      throw validationError('DESCRIPTION_REQUIRED', 'Charge description is required.', 'description');
    }
    if (!Number.isSafeInteger(input.quantity) || input.quantity < 1) {
      throw validationError('INVALID_QUANTITY', 'Quantity must be a positive integer.', 'quantity');
    }
    if (!Number.isSafeInteger(input.unitAmountMinor) || input.unitAmountMinor <= 0) {
      throw validationError('INVALID_AMOUNT', 'Unit amount must be a positive integer in minor units.', 'unitAmountMinor');
    }

    const folio = this.getOrCreateFolio(prop.id, reservationId);
    const totalMinor = BigInt(input.unitAmountMinor) * BigInt(input.quantity);

    const { entry, duplicate } = this.store.appendFolioEntry({
      propertyId: prop.id,
      folioId: folio.id,
      entryType: 'manual_charge',
      businessDate: bDate,
      description: input.description.trim(),
      quantity: input.quantity,
      unitAmountMinor: BigInt(input.unitAmountMinor),
      amountMinor: totalMinor,
      currencyCode: prop.currencyCode,
      chargeKey: input.chargeKey ?? null,
      taxRuleId: null,
      reversesEntryId: null,
      reason: null,
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });

    if (!duplicate && input.applyFeeTaxes) {
      const feeTaxes = Array.from(this.store.taxRules.values()).filter(
        (t) =>
          t.propertyId === prop.id &&
          t.isActive &&
          t.appliesToFees &&
          t.mode === 'exclusive' &&
          t.effectiveFrom <= bDate &&
          (t.effectiveTo === null || t.effectiveTo >= bDate),
      );
      for (const tax of feeTaxes) {
        const taxAmt = calculateTax(
          money(totalMinor, prop.currencyCode),
          { code: tax.code, rateBps: tax.rateBps, mode: tax.mode },
          prop.roundingMode,
        );
        if (taxAmt.amountMinor > 0n) {
          this.store.appendFolioEntry({
            propertyId: prop.id,
            folioId: folio.id,
            entryType: 'tax_charge',
            businessDate: bDate,
            description: `${tax.name} — ${input.description.trim()}`,
            quantity: 1,
            unitAmountMinor: taxAmt.amountMinor,
            amountMinor: taxAmt.amountMinor,
            currencyCode: prop.currencyCode,
            chargeKey: input.chargeKey ? `${input.chargeKey}:TAX:${tax.code}` : null,
            taxRuleId: tax.id,
            reversesEntryId: null,
            reason: null,
            actorUserId: ctx.user.id,
            correlationId: ctx.correlationId,
          });
        }
      }
    }

    return { entry: this.serializeEntry(entry), duplicate, folio: this.getFolioSummary(ctx, reservationId) };
  }

  // ---------------------------------------------------------------------------
  // FR-051: Record External Payment (never stores raw card PAN/CVV — Sec 8.1)
  // ---------------------------------------------------------------------------

  recordPayment(
    ctx: AuthContext,
    reservationId: string,
    input: {
      method: PaymentMethod;
      amountMinor: number;
      referenceNumber: string;
      status?: PaymentStatus;
      transactionDate?: string;
      rawPayloadCheck?: Record<string, unknown>;
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'charges.post');
    // Sec 8.1 safety guard: explicitly reject raw card data fields if accidentally passed
    const forbiddenKeys = ['cardNumber', 'pan', 'cvv', 'cvc', 'trackData', 'securityCode'];
    if (input.rawPayloadCheck) {
      for (const k of Object.keys(input.rawPayloadCheck)) {
        if (forbiddenKeys.includes(k)) {
          throw validationError('RAW_CARD_DATA_FORBIDDEN', 'Raw card numbers, CVVs, or track data must never be submitted or stored.');
        }
      }
    }

    const prop = ctx.activeProperty;
    const txDate = input.transactionDate ?? prop.currentBusinessDate;
    this.assertPeriodOpen(prop.id, txDate);

    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw validationError('INVALID_AMOUNT', 'Payment amount must be a positive integer in minor units.', 'amountMinor');
    }
    const ref = input.referenceNumber.trim();
    if (!ref) {
      throw validationError('REFERENCE_REQUIRED', 'External payment reference number is required.', 'referenceNumber');
    }
    // FR-051: Reject duplicate reference within property
    const dup = Array.from(this.store.payments.values()).find(
      (p) => p.propertyId === prop.id && p.referenceNumber === ref,
    );
    if (dup) {
      throw conflictError('DUPLICATE_PAYMENT_REFERENCE', `Payment reference "${ref}" has already been recorded.`, 'referenceNumber');
    }

    const folio = this.getOrCreateFolio(prop.id, reservationId);
    const status: PaymentStatus = input.status ?? 'completed';
    const now = new Date().toISOString();

    let folioEntryId: string | null = null;
    if (status === 'completed') {
      const posted = this.store.appendFolioEntry({
        propertyId: prop.id,
        folioId: folio.id,
        entryType: 'payment',
        businessDate: txDate,
        description: `Payment (${input.method}) — Ref ${ref}`,
        quantity: 1,
        unitAmountMinor: -BigInt(input.amountMinor),
        amountMinor: -BigInt(input.amountMinor), // credit reduces balance
        currencyCode: prop.currencyCode,
        chargeKey: `PAY:${ref}`,
        taxRuleId: null,
        reversesEntryId: null,
        reason: null,
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });
      folioEntryId = posted.entry.id;
    }

    const payment: PaymentRecord = {
      id: randomUUID(),
      propertyId: prop.id,
      folioId: folio.id,
      folioEntryId,
      originalPaymentId: null,
      isRefund: false,
      method: input.method,
      referenceNumber: ref,
      amountMinor: BigInt(input.amountMinor),
      currencyCode: prop.currencyCode,
      status,
      transactionDate: txDate,
      reason: null,
      recordedByUserId: ctx.user.id,
      createdAt: now,
      updatedAt: now,
    };
    this.store.payments.set(payment.id, payment);

    this.store.appendAuditEvent({
      propertyId: prop.id,
      actorUserId: ctx.user.id,
      action: 'billing.payment_recorded',
      targetType: 'payment',
      targetId: payment.id,
      reason: null,
      outcome: 'success',
      metadata: { method: input.method, amountMinor: payment.amountMinor.toString(), status, referenceNumber: ref },
      correlationId: ctx.correlationId,
    });

    return { payment: { ...payment, amountMinor: payment.amountMinor.toString() }, folio: this.getFolioSummary(ctx, reservationId) };
  }

  // ---------------------------------------------------------------------------
  // FR-052: Refund Against Original Completed Payment
  // ---------------------------------------------------------------------------

  recordRefund(
    ctx: AuthContext,
    originalPaymentId: string,
    input: { amountMinor: number; referenceNumber: string; reason: string; status?: PaymentStatus },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'finance.adjust');
    const prop = ctx.activeProperty;
    if (!input.reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required to record a refund.', 'reason');
    }
    const orig = this.store.payments.get(originalPaymentId);
    if (!orig || orig.propertyId !== prop.id || orig.isRefund || orig.status !== 'completed') {
      throw validationError('INVALID_ORIGINAL_PAYMENT', 'Refunds require a completed original payment in this property.');
    }
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw validationError('INVALID_AMOUNT', 'Refund amount must be a positive integer in minor units.', 'amountMinor');
    }

    const alreadyRefunded = Array.from(this.store.payments.values())
      .filter((p) => p.propertyId === prop.id && p.originalPaymentId === orig.id && p.isRefund && p.status === 'completed')
      .reduce((acc, p) => acc + p.amountMinor, 0n);

    if (alreadyRefunded + BigInt(input.amountMinor) > orig.amountMinor) {
      throw conflictError('REFUND_EXCEEDS_PAYMENT', 'Refund amount exceeds the remaining refundable balance of the original payment.');
    }

    const ref = input.referenceNumber.trim();
    if (Array.from(this.store.payments.values()).some((p) => p.propertyId === prop.id && p.referenceNumber === ref)) {
      throw conflictError('DUPLICATE_REFERENCE', `Refund reference "${ref}" already exists.`, 'referenceNumber');
    }

    const status: PaymentStatus = input.status ?? 'completed';
    const bDate = prop.currentBusinessDate;
    const now = new Date().toISOString();

    let folioEntryId: string | null = null;
    if (status === 'completed') {
      const posted = this.store.appendFolioEntry({
        propertyId: prop.id,
        folioId: orig.folioId,
        entryType: 'refund',
        businessDate: bDate,
        description: `Refund of ${orig.referenceNumber} — ${input.reason.trim()}`,
        quantity: 1,
        unitAmountMinor: BigInt(input.amountMinor),
        amountMinor: BigInt(input.amountMinor), // debit increases guest balance back
        currencyCode: prop.currencyCode,
        chargeKey: `REF:${ref}`,
        taxRuleId: null,
        reversesEntryId: orig.folioEntryId,
        reason: input.reason.trim(),
        actorUserId: ctx.user.id,
        correlationId: ctx.correlationId,
      });
      folioEntryId = posted.entry.id;
    }

    const refund: PaymentRecord = {
      id: randomUUID(),
      propertyId: prop.id,
      folioId: orig.folioId,
      folioEntryId,
      originalPaymentId: orig.id,
      isRefund: true,
      method: orig.method,
      referenceNumber: ref,
      amountMinor: BigInt(input.amountMinor),
      currencyCode: prop.currencyCode,
      status,
      transactionDate: bDate,
      reason: input.reason.trim(),
      recordedByUserId: ctx.user.id,
      createdAt: now,
      updatedAt: now,
    };
    this.store.payments.set(refund.id, refund);

    this.store.appendAuditEvent({
      propertyId: prop.id,
      actorUserId: ctx.user.id,
      action: 'billing.refund_recorded',
      targetType: 'payment',
      targetId: refund.id,
      reason: input.reason.trim(),
      outcome: 'success',
      metadata: { originalPaymentId: orig.id, amountMinor: refund.amountMinor.toString(), status },
      correlationId: ctx.correlationId,
    });

    const folio = this.store.folios.get(orig.folioId)!;
    return { refund: { ...refund, amountMinor: refund.amountMinor.toString() }, folio: this.getFolioSummary(ctx, folio.reservationId) };
  }

  // ---------------------------------------------------------------------------
  // FR-053: Immutable Compensating Reversal Entry (never edits/deletes original!)
  // ---------------------------------------------------------------------------

  reverseFolioEntry(ctx: AuthContext, entryId: string, reason: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'finance.adjust');
    if (!reason.trim()) {
      throw validationError('REASON_REQUIRED', 'A reason is required to reverse a posted folio entry.', 'reason');
    }
    const prop = ctx.activeProperty;
    const orig = this.store.getAllFolioEntriesForProperty(prop.id).find((e) => e.id === entryId);
    if (!orig) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Folio entry not found.' });
    }
    const alreadyReversed = this.store.getFolioEntries(prop.id, orig.folioId).some((e) => e.reversesEntryId === orig.id && e.entryType === 'reversal');
    if (alreadyReversed) {
      throw conflictError('ALREADY_REVERSED', 'This folio entry has already been reversed.');
    }

    // Always post reversal on active business date (protects closed periods — FR-061!)
    const { entry } = this.store.appendFolioEntry({
      propertyId: prop.id,
      folioId: orig.folioId,
      entryType: 'reversal',
      businessDate: prop.currentBusinessDate,
      description: `Reversal: ${orig.description}`,
      quantity: orig.quantity,
      unitAmountMinor: -orig.unitAmountMinor,
      amountMinor: -orig.amountMinor,
      currencyCode: orig.currencyCode,
      chargeKey: `REV:${orig.id}`,
      taxRuleId: orig.taxRuleId,
      reversesEntryId: orig.id,
      reason: reason.trim(),
      actorUserId: ctx.user.id,
      correlationId: ctx.correlationId,
    });

    this.store.appendAuditEvent({
      propertyId: prop.id,
      actorUserId: ctx.user.id,
      action: 'billing.entry_reversed',
      targetType: 'folio_entry',
      targetId: entry.id,
      reason: reason.trim(),
      outcome: 'success',
      metadata: { reversesEntryId: orig.id, amountMinor: entry.amountMinor.toString() },
      correlationId: ctx.correlationId,
    });

    const folio = this.store.folios.get(orig.folioId)!;
    return { reversal: this.serializeEntry(entry), folio: this.getFolioSummary(ctx, folio.reservationId) };
  }

  // ---------------------------------------------------------------------------
  // FR-055: Issue Numbered Immutable Invoice & Printable HTML
  // ---------------------------------------------------------------------------

  issueInvoice(ctx: AuthContext, reservationId: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'folios.read');
    const prop = ctx.activeProperty;
    const folio = this.getOrCreateFolio(prop.id, reservationId);
    const totals = this.computeFolioTotals(prop.id, folio.id);
    const invoiceNumber = this.store.nextInvoiceNumber(prop.id, prop.code, prop.currentBusinessDate.slice(0, 4));

    const invoice = this.store.appendInvoice({
      propertyId: prop.id,
      folioId: folio.id,
      invoiceNumber,
      issuedBusinessDate: prop.currentBusinessDate,
      currencyCode: prop.currencyCode,
      subtotalMinor: totals.chargesMinor,
      taxTotalMinor: totals.taxesMinor,
      totalChargesMinor: totals.chargesMinor + totals.taxesMinor,
      totalPaymentsMinor: totals.paymentsMinor - totals.refundsMinor,
      balanceMinor: totals.balanceMinor,
      lineItems: totals.entries.map((e) => ({
        description: e.description,
        entryType: e.entryType,
        businessDate: e.businessDate,
        amountMinor: e.amountMinor.toString(),
      })),
      issuedByUserId: ctx.user.id,
    });

    return {
      ...invoice,
      subtotalMinor: invoice.subtotalMinor.toString(),
      taxTotalMinor: invoice.taxTotalMinor.toString(),
      totalChargesMinor: invoice.totalChargesMinor.toString(),
      totalPaymentsMinor: invoice.totalPaymentsMinor.toString(),
      balanceMinor: invoice.balanceMinor.toString(),
    };
  }

  renderPrintableInvoiceHtml(ctx: AuthContext, invoiceId: string): string {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'folios.read');
    const inv = this.store.getInvoice(ctx.activeProperty.id, invoiceId);
    if (!inv) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Invoice not found.' });
    }
    const prop = ctx.activeProperty;
    const rows = inv.lineItems
      .map(
        (li) =>
          `<tr><td>${escapeHtml(li.businessDate)}</td><td>${escapeHtml(li.description)}</td><td>${escapeHtml(li.entryType)}</td><td style="text-align:right">${escapeHtml(formatMoney(money(BigInt(li.amountMinor), inv.currencyCode)))}</td></tr>`,
      )
      .join('');
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Invoice ${escapeHtml(inv.invoiceNumber)} — ${escapeHtml(prop.name)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; max-width: 760px; margin: 32px auto; padding: 0 20px; color: #111827; }
    .hdr { display: flex; justify-content: space-between; border-bottom: 2px solid #0d2137; padding-bottom: 12px; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13.5px; }
    th, td { text-align: left; padding: 8px; border-bottom: 1px solid #dfe4ec; }
    .totals { max-width: 300px; margin-left: auto; }
    .print-btn { padding: 8px 14px; background: #0f4c81; color: #fff; border: none; border-radius: 6px; cursor: pointer; }
    @media print { .print-btn { display: none; } }
  </style>
</head>
<body>
  <div class="hdr">
    <div><h1 style="margin:0">${escapeHtml(prop.name)}</h1><div>${escapeHtml(prop.addressLine1)}, ${escapeHtml(prop.city)}, ${escapeHtml(prop.stateRegion)}</div></div>
    <div style="text-align:right"><div style="font-size:20px;font-weight:700">${escapeHtml(inv.invoiceNumber)}</div><div>Issued: ${escapeHtml(inv.issuedBusinessDate)}</div><button class="print-btn" onclick="window.print()" style="margin-top:8px">Print Invoice</button></div>
  </div>
  <table><thead><tr><th>Date</th><th>Description</th><th>Type</th><th style="text-align:right">Amount</th></tr></thead><tbody>${rows}</tbody></table>
  <table class="totals">
    <tr><th>Subtotal</th><td style="text-align:right">${escapeHtml(formatMoney(money(inv.subtotalMinor, inv.currencyCode)))}</td></tr>
    <tr><th>Taxes</th><td style="text-align:right">${escapeHtml(formatMoney(money(inv.taxTotalMinor, inv.currencyCode)))}</td></tr>
    <tr><th>Net Payments</th><td style="text-align:right">${escapeHtml(formatMoney(money(inv.totalPaymentsMinor, inv.currencyCode)))}</td></tr>
    <tr><th>Balance Due</th><td style="text-align:right"><strong>${escapeHtml(formatMoney(money(inv.balanceMinor, inv.currencyCode)))}</strong></td></tr>
  </table>
</body></html>`;
  }

  // ---------------------------------------------------------------------------
  // FR-058 to FR-060, FR-066: Night Audit Preview, Idempotent Close & History
  // ---------------------------------------------------------------------------

  previewNightAudit(ctx: AuthContext, now: Date = new Date()) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'night_audit.preview');
    const prop = ctx.activeProperty;
    const bDate = prop.currentBusinessDate;
    const windowStatus = getNightAuditWindowStatus(prop.timezone, now);
    const propertyRes = Array.from(this.store.reservations.values()).filter((r) => r.propertyId === prop.id);

    const exceptions: NightAuditExceptionItem[] = [];
    const pendingArrivals = propertyRes.filter((r) => r.status === 'confirmed' && r.checkInDate <= bDate);
    const overdueDepartures = propertyRes.filter((r) => r.status === 'checked_in' && r.checkOutDate <= bDate);
    const inHouseForCharges = propertyRes.filter(
      (r) => r.status === 'checked_in' && r.checkInDate <= bDate && bDate < r.checkOutDate,
    );

    for (const r of pendingArrivals) {
      exceptions.push({
        code: 'UNPROCESSED_ARRIVAL',
        severity: 'blocking',
        message: `Arrival ${r.confirmationNumber} (${r.checkInDate}) is still confirmed (check in, cancel, or mark no-show).`,
        entityType: 'reservation',
        entityId: r.id,
      });
    }
    for (const r of overdueDepartures) {
      exceptions.push({
        code: 'UNPROCESSED_DEPARTURE',
        severity: 'blocking',
        message: `In-house stay ${r.confirmationNumber} was due to depart on ${r.checkOutDate}.`,
        entityType: 'reservation',
        entityId: r.id,
      });
    }

    const unsettledFolios = [];
    for (const r of propertyRes.filter((x) => x.status === 'checked_in' || x.status === 'checked_out')) {
      const f = this.getOrCreateFolio(prop.id, r.id);
      const totals = this.computeFolioTotals(prop.id, f.id);
      if (totals.balanceMinor > 0n) {
        unsettledFolios.push({ reservationId: r.id, confirmationNumber: r.confirmationNumber, balanceMinor: totals.balanceMinor.toString() });
        exceptions.push({
          code: 'UNSETTLED_FOLIO',
          severity: 'informational',
          message: `Folio for ${r.confirmationNumber} has an open balance of ${formatMoney(money(totals.balanceMinor, prop.currencyCode))}.`,
          entityType: 'folio',
          entityId: f.id,
        });
      }
    }

    return {
      businessDate: bDate,
      windowStatus,
      alreadyClosed: Boolean(this.store.getNightAuditRunByDate(prop.id, bDate)),
      arrivalsCount: pendingArrivals.length,
      departuresCount: overdueDepartures.length,
      inHouseCount: propertyRes.filter((r) => r.status === 'checked_in').length,
      noShowsCount: propertyRes.filter((r) => r.status === 'no_show' && (r.noShowAt ?? '').startsWith(bDate)).length,
      eligibleNightlyChargesCount: inHouseForCharges.length,
      unsettledFolios,
      blockingCount: exceptions.filter((e) => e.severity === 'blocking').length,
      informationalCount: exceptions.filter((e) => e.severity === 'informational').length,
      exceptions,
    };
  }

  /**
   * FR-059: Idempotent business-date close. Retries NEVER double-post or double-advance.
   */
  async closeBusinessDate(ctx: AuthContext, input: { overrideReason?: string; targetDate?: string; now?: Date } = {}) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'night_audit.close');
    const prop = this.store.properties.get(ctx.activeProperty.id)!;

    return this.store.withLock(`night-audit:${prop.id}`, () => {
      const targetDate = input.targetDate ?? prop.currentBusinessDate;
      // Idempotent retry: if already closed, return the original immutable run without re-posting or re-advancing!
      const existing = this.store.getNightAuditRunByDate(prop.id, targetDate);
      if (existing) {
        return { run: this.serializeAuditRun(existing), newBusinessDate: prop.currentBusinessDate, idempotentReplay: true };
      }

      if (targetDate !== prop.currentBusinessDate) {
        throw conflictError('DATE_MISMATCH', `Active business date is ${prop.currentBusinessDate}, not ${targetDate}.`);
      }

      const windowStatus = getNightAuditWindowStatus(prop.timezone, input.now ?? new Date());
      if (!windowStatus.open) {
        throw conflictError(
          'NIGHT_AUDIT_WINDOW_CLOSED',
          `Night audit can only run between ${windowStatus.allowedWindow} (${windowStatus.timezone}). Current local time is ${windowStatus.localTimeLabel}.`,
        );
      }

      const preview = this.previewNightAudit(ctx, input.now ?? new Date());
      if (preview.blockingCount > 0 && !input.overrideReason?.trim()) {
        throw conflictError(
          'BLOCKING_EXCEPTIONS',
          `${preview.blockingCount} blocking exception(s) remain. Resolve them or supply an authorized overrideReason.`,
        );
      }

      // 1. Post nightly room + tax charges idempotently
      let postedRoomChargesCount = 0;
      const propertyRes = Array.from(this.store.reservations.values()).filter((r) => r.propertyId === prop.id);
      for (const r of propertyRes) {
        const resPost = this.postNightlyChargeForReservation(ctx, r.id, targetDate);
        postedRoomChargesCount += resPost.postedCount > 0 ? 1 : 0;
      }

      // 2. Capture immutable daily revenue totals
      const dayEntries = this.store.getFolioEntriesByDateRange(prop.id, targetDate, targetDate);
      let roomRevenueMinor = 0n;
      let ancillaryRevenueMinor = 0n;
      let taxTotalMinor = 0n;
      let paymentsCollectedMinor = 0n;
      let refundsMinor = 0n;
      for (const e of dayEntries) {
        if (e.entryType === 'room_night_charge') roomRevenueMinor += e.amountMinor;
        else if (e.entryType === 'manual_charge' || e.entryType === 'cancellation_fee' || e.entryType === 'adjustment') {
          ancillaryRevenueMinor += e.amountMinor;
        } else if (e.entryType === 'tax_charge') taxTotalMinor += e.amountMinor;
        else if (e.entryType === 'payment') paymentsCollectedMinor += -e.amountMinor;
        else if (e.entryType === 'refund') refundsMinor += e.amountMinor;
      }

      const outstandingBalanceMinor = this.store
        .getAllFolioEntriesForProperty(prop.id)
        .reduce((acc, e) => acc + e.amountMinor, 0n);

      const rooms = Array.from(this.store.rooms.values()).filter((r) => r.propertyId === prop.id && r.isActive);
      const oooToday = Array.from(this.store.roomBlocks.values()).filter(
        (b) => b.propertyId === prop.id && b.isActive && b.startDate <= targetDate && b.endDate > targetDate,
      ).length;
      const sellableRooms = Math.max(rooms.length - oooToday, 0);
      const occupiedRooms = propertyRes.filter(
        (r) => (r.status === 'checked_in' || r.status === 'checked_out') && r.checkInDate <= targetDate && targetDate < r.checkOutDate,
      ).length;

      const { run } = this.store.appendNightAuditRun({
        propertyId: prop.id,
        businessDate: targetDate,
        status: 'completed',
        sellableRooms,
        occupiedRooms,
        arrivalsCount: preview.arrivalsCount,
        departuresCount: preview.departuresCount,
        noShowsCount: preview.noShowsCount,
        postedRoomChargesCount,
        roomRevenueMinor,
        ancillaryRevenueMinor,
        taxTotalMinor,
        paymentsCollectedMinor,
        refundsMinor,
        outstandingBalanceMinor,
        currencyCode: prop.currencyCode,
        exceptions: preview.exceptions,
        overrideReason: input.overrideReason?.trim() || null,
        closedByUserId: ctx.user.id,
      });

      // 3. Advance property business date by EXACTLY 1 accounting day
      prop.currentBusinessDate = addOneDay(targetDate);
      prop.updatedAt = new Date().toISOString();

      this.store.appendAuditEvent({
        propertyId: prop.id,
        actorUserId: ctx.user.id,
        action: 'night_audit.closed',
        targetType: 'night_audit_run',
        targetId: run.id,
        reason: input.overrideReason?.trim() || null,
        outcome: 'success',
        metadata: { closedDate: targetDate, newBusinessDate: prop.currentBusinessDate, postedRoomChargesCount },
        correlationId: ctx.correlationId,
      });

      return { run: this.serializeAuditRun(run), newBusinessDate: prop.currentBusinessDate, idempotentReplay: false };
    });
  }

  private serializeAuditRun(run: ReturnType<MemoryStore['getNightAuditRuns']>[number]) {
    return {
      ...run,
      roomRevenueMinor: run.roomRevenueMinor.toString(),
      ancillaryRevenueMinor: run.ancillaryRevenueMinor.toString(),
      taxTotalMinor: run.taxTotalMinor.toString(),
      paymentsCollectedMinor: run.paymentsCollectedMinor.toString(),
      refundsMinor: run.refundsMinor.toString(),
      outstandingBalanceMinor: run.outstandingBalanceMinor.toString(),
    };
  }

  getNightAuditHistory(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reports.view.finance');
    return this.store.getNightAuditRuns(ctx.activeProperty.id).map((r) => this.serializeAuditRun(r));
  }

  // ---------------------------------------------------------------------------
  // FR-062 to FR-065: Operational Dashboard, Reports, KPIs & CSV Export
  // ---------------------------------------------------------------------------

  getDashboard(ctx: AuthContext) {
    const prop = ctx.activeProperty;
    const bDate = prop.currentBusinessDate;
    const rooms = Array.from(this.store.rooms.values()).filter((r) => r.propertyId === prop.id && r.isActive);
    const oooToday = Array.from(this.store.roomBlocks.values()).filter(
      (b) => b.propertyId === prop.id && b.isActive && b.startDate <= bDate && b.endDate > bDate,
    ).length;
    const resList = Array.from(this.store.reservations.values()).filter((r) => r.propertyId === prop.id);
    const occupiedToday = resList.filter((r) => r.status === 'checked_in').length;
    const dayEntries = this.store.getFolioEntriesByDateRange(prop.id, bDate, bDate);
    const roomRevenueMinor = dayEntries
      .filter((e) => e.entryType === 'room_night_charge')
      .reduce((acc, e) => acc + e.amountMinor, 0n);

    const kpis = calculateKpis({
      occupiedRoomNights: occupiedToday,
      sellableRoomNights: Math.max(rooms.length - oooToday, 0),
      eligibleRoomRevenueMinor: roomRevenueMinor,
      roundingMode: prop.roundingMode,
    });

    return {
      propertyName: prop.name,
      businessDate: bDate,
      currencyCode: prop.currencyCode,
      arrivalsToday: resList.filter((r) => r.status === 'confirmed' && r.checkInDate === bDate).length,
      departuresToday: resList.filter((r) => r.status === 'checked_in' && r.checkOutDate <= bDate).length,
      inHouseGuests: occupiedToday,
      sellableRooms: Math.max(rooms.length - oooToday, 0),
      hkDirtyRooms: rooms.filter((r) => r.cleanlinessStatus === 'dirty').length,
      hkOutOfOrder: rooms.filter((r) => r.operationalStatus === 'out_of_order').length,
      recordedRoomRevenueMinor: roomRevenueMinor.toString(),
      occupancyPercent: kpis.occupancyPercent,
      adrMinor: kpis.adrMinor !== null ? kpis.adrMinor.toString() : null,
      revParMinor: kpis.revParMinor !== null ? kpis.revParMinor.toString() : null,
    };
  }

  getFinancialReport(ctx: AuthContext, startDate: string, endDate: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'reports.view.finance');
    if (endDate < startDate) {
      throw validationError('INVALID_DATE_RANGE', 'End date must be on or after start date.', 'endDate');
    }
    const prop = ctx.activeProperty;
    const entries = this.store.getFolioEntriesByDateRange(prop.id, startDate, endDate);
    const runs = this.store.getNightAuditRuns(prop.id).filter((r) => r.businessDate >= startDate && r.businessDate <= endDate);

    let roomRevenueMinor = 0n;
    let ancillaryRevenueMinor = 0n;
    let taxTotalMinor = 0n;
    let paymentsCollectedMinor = 0n;
    let refundsMinor = 0n;
    for (const e of entries) {
      if (e.entryType === 'room_night_charge') roomRevenueMinor += e.amountMinor;
      else if (e.entryType === 'manual_charge' || e.entryType === 'cancellation_fee' || e.entryType === 'adjustment' || e.entryType === 'reversal') {
        ancillaryRevenueMinor += e.amountMinor;
      } else if (e.entryType === 'tax_charge') taxTotalMinor += e.amountMinor;
      else if (e.entryType === 'payment') paymentsCollectedMinor += -e.amountMinor;
      else if (e.entryType === 'refund') refundsMinor += e.amountMinor;
    }

    const totalSellable = runs.reduce((acc, r) => acc + r.sellableRooms, 0);
    const totalOccupied = runs.reduce((acc, r) => acc + r.occupiedRooms, 0);
    const kpis = calculateKpis({
      occupiedRoomNights: totalOccupied,
      sellableRoomNights: totalSellable,
      eligibleRoomRevenueMinor: roomRevenueMinor,
      roundingMode: prop.roundingMode,
    });
    const outstandingBalanceMinor = this.store
      .getAllFolioEntriesForProperty(prop.id)
      .reduce((acc, e) => acc + e.amountMinor, 0n);

    return {
      propertyName: prop.name,
      startDate,
      endDate,
      currencyCode: prop.currencyCode,
      generatedAt: new Date().toISOString(),
      totals: {
        roomRevenueMinor: roomRevenueMinor.toString(),
        ancillaryRevenueMinor: ancillaryRevenueMinor.toString(),
        taxTotalMinor: taxTotalMinor.toString(),
        paymentsCollectedMinor: paymentsCollectedMinor.toString(),
        refundsMinor: refundsMinor.toString(),
        outstandingBalanceMinor: outstandingBalanceMinor.toString(),
      },
      kpis: {
        occupancyPercent: kpis.occupancyPercent,
        adrMinor: kpis.adrMinor !== null ? kpis.adrMinor.toString() : null,
        revParMinor: kpis.revParMinor !== null ? kpis.revParMinor.toString() : null,
      },
      transactionsCount: entries.length,
    };
  }

  exportTransactionsCsv(ctx: AuthContext, startDate: string, endDate: string): string {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'exports.download');
    const prop = ctx.activeProperty;
    const entries = this.store.getFolioEntriesByDateRange(prop.id, startDate, endDate);
    const headerLines = [
      `${csvCell('Property')},${csvCell(prop.name)}`,
      `${csvCell('Date Range')},${csvCell(`${startDate} to ${endDate}`)}`,
      `${csvCell('Currency')},${csvCell(prop.currencyCode)}`,
      `${csvCell('Generated At (UTC)')},${csvCell(new Date().toISOString())}`,
      '',
      ['Business Date', 'Entry Type', 'Description', 'Amount', 'Currency', 'Charge Key', 'Reason'].map(csvCell).join(','),
    ];
    const rows = entries.map((e) =>
      [
        e.businessDate,
        e.entryType,
        e.description,
        formatMoney(money(e.amountMinor, e.currencyCode)).replace(` ${e.currencyCode}`, ''),
        e.currencyCode,
        e.chargeKey ?? '',
        e.reason ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
    return [...headerLines, ...rows].join('\n');
  }
}
