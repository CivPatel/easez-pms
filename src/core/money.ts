/**
 * Fixed-precision minor-unit currency math, tax calculations, and KPI formulas.
 * Enforces SRS Sec 8.1, FR-048 to FR-055, FR-065, and BR-005/BR-006.
 */

import { validationError } from './errors.ts';

export type RoundingMode = 'half_up' | 'half_even';
export type TaxMode = 'exclusive' | 'inclusive';

export interface Money {
  readonly amountMinor: bigint;
  readonly currencyCode: string;
}

export interface TaxRule {
  readonly code: string;
  readonly rateBps: number; // Integer basis points: 1000 = 10.00%
  readonly mode: TaxMode;
}

export function money(amountMinor: bigint | number, currencyCode: string): Money {
  if (!/^[A-Z]{3}$/.test(currencyCode)) {
    throw validationError('INVALID_CURRENCY', 'Currency code must be a 3-letter ISO-4217 code.', 'currencyCode');
  }
  if (typeof amountMinor === 'number' && !Number.isSafeInteger(amountMinor)) {
    throw validationError('INVALID_AMOUNT', 'Monetary amount must be an exact integer in minor units.', 'amountMinor');
  }
  return { amountMinor: BigInt(amountMinor), currencyCode };
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currencyCode !== b.currencyCode) {
    throw validationError('CURRENCY_MISMATCH', `Cannot combine ${a.currencyCode} and ${b.currencyCode}.`);
  }
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { amountMinor: a.amountMinor + b.amountMinor, currencyCode: a.currencyCode };
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { amountMinor: a.amountMinor - b.amountMinor, currencyCode: a.currencyCode };
}

export function multiplyMoney(m: Money, quantity: number): Money {
  if (!Number.isSafeInteger(quantity)) {
    throw validationError('INVALID_QUANTITY', 'Quantity must be a safe integer.', 'quantity');
  }
  return { amountMinor: m.amountMinor * BigInt(quantity), currencyCode: m.currencyCode };
}

/**
 * Exact integer division numerator / denominator using configurable rounding mode.
 * Avoids IEEE-754 floating-point precision loss completely.
 */
export function divideRound(numerator: bigint, denominator: bigint, mode: RoundingMode = 'half_up'): bigint {
  if (denominator === 0n) {
    throw validationError('DIVISION_BY_ZERO', 'Denominator cannot be zero.');
  }
  const negative = (numerator < 0n) !== (denominator < 0n);
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;

  const quotient = absNum / absDen;
  const remainder = absNum % absDen;
  const twiceRemainder = remainder * 2n;

  let roundUp = false;
  if (twiceRemainder > absDen) {
    roundUp = true;
  } else if (twiceRemainder === absDen) {
    roundUp = mode === 'half_up' ? true : quotient % 2n === 1n;
  }

  const rounded = roundUp ? quotient + 1n : quotient;
  return negative ? -rounded : rounded;
}

/**
 * Calculates tax amount in minor units for a line item under a TaxRule.
 * - Exclusive: tax = base * rateBps / 10000
 * - Inclusive: tax = total - total * 10000 / (10000 + rateBps)
 */
export function calculateTax(amount: Money, rule: TaxRule, mode: RoundingMode = 'half_up'): Money {
  if (!Number.isInteger(rule.rateBps) || rule.rateBps < 0 || rule.rateBps > 10000) {
    throw validationError('INVALID_TAX_RATE', 'Tax rate must be an integer between 0 and 10000 bps.', 'rateBps');
  }
  const rate = BigInt(rule.rateBps);
  if (rule.mode === 'exclusive') {
    const taxMinor = divideRound(amount.amountMinor * rate, 10000n, mode);
    return { amountMinor: taxMinor, currencyCode: amount.currencyCode };
  }
  const netMinor = divideRound(amount.amountMinor * 10000n, 10000n + rate, mode);
  return { amountMinor: amount.amountMinor - netMinor, currencyCode: amount.currencyCode };
}

export function formatMoney(m: Money, decimals = 2): string {
  const negative = m.amountMinor < 0n;
  const abs = negative ? -m.amountMinor : m.amountMinor;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = (abs % scale).toString().padStart(decimals, '0');
  const formatted = decimals > 0 ? `${whole}.${frac}` : `${whole}`;
  return `${negative ? '-' : ''}${formatted} ${m.currencyCode}`;
}

export interface KpiMetrics {
  readonly occupancyPercent: number | null; // null when sellableRoomNights === 0 (FR-065)
  readonly adrMinor: bigint | null;         // null when occupiedRoomNights === 0
  readonly revParMinor: bigint | null;      // null when sellableRoomNights === 0
}

/**
 * FR-065 documented KPI formulas with explicit zero-denominator handling (N/A = null):
 *   Occupancy = occupied_room_nights / sellable_room_nights
 *   ADR       = eligible_room_revenue / occupied_room_nights
 *   RevPAR    = eligible_room_revenue / sellable_room_nights
 */
export function calculateKpis(input: {
  occupiedRoomNights: number;
  sellableRoomNights: number;
  eligibleRoomRevenueMinor: bigint;
  roundingMode?: RoundingMode;
}): KpiMetrics {
  const mode = input.roundingMode ?? 'half_up';
  const occ =
    input.sellableRoomNights === 0
      ? null
      : Number(divideRound(BigInt(input.occupiedRoomNights) * 10000n, BigInt(input.sellableRoomNights), mode)) / 100;
  const adr =
    input.occupiedRoomNights === 0
      ? null
      : divideRound(input.eligibleRoomRevenueMinor, BigInt(input.occupiedRoomNights), mode);
  const revPar =
    input.sellableRoomNights === 0
      ? null
      : divideRound(input.eligibleRoomRevenueMinor, BigInt(input.sellableRoomNights), mode);

  return { occupancyPercent: occ, adrMinor: adr, revParMinor: revPar };
}
