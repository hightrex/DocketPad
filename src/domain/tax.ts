/**
 * ATO Tax, GST & Integer-Cents Pricing Engine for DocketPad.
 *
 * Strict Rules:
 * - Zero Expo or React Native imports (100% pure TypeScript for Node/Jest execution).
 * - Integer cents ONLY for all monetary inputs and outputs (never floating-point dollars).
 * - Exact BigInt rational arithmetic with commercial half-up rounding to eliminate IEEE-754 drift.
 * - Non-GST-registered businesses (`gst_registered === false`) MUST output `'INVOICE'` (never `'TAX INVOICE'`) and `gst_cents === 0`.
 * - ATO >= $1,000 (`total_cents >= 100_000`) Tax Invoice rule sets `requiresBuyerIdentity = true` when `gst_registered === true`.
 */

import type { DocumentStatus, DocumentType } from '../db/types';

export const ATO_BUYER_IDENTITY_THRESHOLD_CENTS = 100_000; // $1,000.00 AUD inc. GST

export type InvoiceTitle =
  | 'TAX INVOICE'
  | 'INVOICE'
  | 'QUOTE'
  | 'CREDIT NOTE';

export interface TaxableLineInput {
  readonly qty: number;
  readonly unit_price_cents: number;
  readonly is_tax_inclusive: boolean;
  readonly gst_applicable: boolean;
}

export interface CalculatedLineBreakdown {
  readonly gross_line_input_cents: number;
  readonly subtotal_cents: number;
  readonly gst_cents: number;
  readonly total_cents: number;
}

export interface CalculateDocumentOptions {
  readonly lines: readonly TaxableLineInput[];
  readonly gst_registered: boolean;
  readonly doc_type?: DocumentType;
  readonly amount_paid_cents?: number;
  readonly credited_cents?: number;
  readonly current_status?: DocumentStatus;
}

export interface PaymentSummary {
  readonly total_cents: number;
  readonly amount_paid_cents: number;
  readonly balance_due_cents: number;
  readonly overpaid_cents: number;
  readonly derived_status: DocumentStatus;
}

export interface DocumentTaxSummary {
  readonly documentTitle: InvoiceTitle;
  readonly lines: readonly CalculatedLineBreakdown[];
  readonly subtotal_cents: number;
  readonly gst_cents: number;
  readonly total_cents: number;
  readonly amount_paid_cents: number;
  readonly balance_due_cents: number;
  readonly overpaid_cents: number;
  readonly derived_status: DocumentStatus;
  readonly requiresBuyerIdentity: boolean;
}

function assertNonNegativeIntegerCents(value: number, fieldName: string): void {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(
      `Monetary field "${fieldName}" must be integer cents; received non-integer: ${String(value)}`
    );
  }
  if (value < 0) {
    throw new RangeError(
      `Monetary field "${fieldName}" must be >= 0 cents; received: ${String(value)}`
    );
  }
}

/**
 * Commercial half-up division on non-negative BigInts: floor((n / d) + 0.5).
 */
function divRoundHalfUp(numerator: bigint, denominator: bigint): number {
  if (denominator <= 0n) {
    throw new RangeError('Denominator must be positive.');
  }
  if (numerator < 0n) {
    throw new RangeError('Numerator must be non-negative.');
  }
  const rounded = (numerator * 2n + denominator) / (2n * denominator);
  const asNumber = Number(rounded);
  if (!Number.isSafeInteger(asNumber)) {
    throw new RangeError('Monetary calculation overflowed Number.MAX_SAFE_INTEGER.');
  }
  return asNumber;
}

/**
 * Parses a finite non-negative quantity (e.g. `1`, `1.5`, `0.25`) into an exact rational `(scaledInt, scalePowerOf10)`
 * so `qty * unit_price_cents` is computed without IEEE-754 binary floating-point rounding bugs.
 */
function parseNonNegativeQuantityRational(qty: number): {
  numerator: bigint;
  denominator: bigint;
} {
  if (!Number.isFinite(qty) || qty < 0) {
    throw new RangeError(`Quantity "qty" must be a finite number >= 0; received: ${String(qty)}`);
  }

  // Normalize scientific or standard decimal string representation up to 8 decimal places.
  const normalized = Number.isInteger(qty) ? String(qty) : qty.toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
  const parts = normalized.split('.');
  const wholePart = parts[0] ?? '0';
  const fracPart = parts[1] ?? '';

  const denominator = 10n ** BigInt(fracPart.length);
  const numerator = BigInt(wholePart + fracPart);

  return { numerator, denominator };
}

/**
 * Resolves the legally compliant Australian document header title.
 * When `gstRegistered === false`, an invoice MUST be titled `'INVOICE'` and NEVER `'TAX INVOICE'`.
 */
export function resolveDocumentTitle(
  gstRegistered: boolean,
  docType: DocumentType = 'invoice'
): InvoiceTitle {
  if (docType === 'quote') {
    return 'QUOTE';
  }
  if (docType === 'credit_note') {
    return 'CREDIT NOTE';
  }
  return gstRegistered ? 'TAX INVOICE' : 'INVOICE';
}

/**
 * Extracts 1/11th GST from a GST-inclusive integer cent amount using commercial half-up rounding.
 */
export function extractGstFromInclusiveCents(inclusiveCents: number): {
  subtotal_cents: number;
  gst_cents: number;
  total_cents: number;
} {
  assertNonNegativeIntegerCents(inclusiveCents, 'inclusiveCents');
  const gst_cents = divRoundHalfUp(BigInt(inclusiveCents), 11n);
  const subtotal_cents = inclusiveCents - gst_cents;
  return {
    subtotal_cents,
    gst_cents,
    total_cents: inclusiveCents,
  };
}

/**
 * Adds 10% GST to a GST-exclusive integer cent amount using commercial half-up rounding.
 */
export function addGstToExclusiveCents(exclusiveCents: number): {
  subtotal_cents: number;
  gst_cents: number;
  total_cents: number;
} {
  assertNonNegativeIntegerCents(exclusiveCents, 'exclusiveCents');
  const gst_cents = divRoundHalfUp(BigInt(exclusiveCents), 10n);
  const total_cents = exclusiveCents + gst_cents;
  return {
    subtotal_cents: exclusiveCents,
    gst_cents,
    total_cents,
  };
}

/**
 * Applies an integer or decimal markup percentage to an integer-cent cost price using exact half-up rounding.
 */
export function applyMarkupCents(costPriceCents: number, markupPct: number): number {
  assertNonNegativeIntegerCents(costPriceCents, 'costPriceCents');
  if (!Number.isFinite(markupPct) || markupPct < 0) {
    throw new RangeError(
      `markupPct must be a finite number >= 0; received: ${String(markupPct)}`
    );
  }
  const { numerator, denominator } = parseNonNegativeQuantityRational(markupPct);
  const markupDeltaCents = divRoundHalfUp(
    BigInt(costPriceCents) * numerator,
    denominator * 100n
  );
  return costPriceCents + markupDeltaCents;
}

/**
 * Calculates integer-cent subtotal, GST, and total for a single line item.
 */
export function calculateLineItem(
  line: TaxableLineInput,
  gstRegistered: boolean
): CalculatedLineBreakdown {
  assertNonNegativeIntegerCents(line.unit_price_cents, 'unit_price_cents');
  const { numerator: qtyNum, denominator: qtyDen } = parseNonNegativeQuantityRational(
    line.qty
  );

  const lineAmountCents = divRoundHalfUp(
    BigInt(line.unit_price_cents) * qtyNum,
    qtyDen
  );

  // If the tradie is NOT GST-registered, or this specific line is GST-free, GST is strictly 0.
  if (!gstRegistered || !line.gst_applicable) {
    return {
      gross_line_input_cents: lineAmountCents,
      subtotal_cents: lineAmountCents,
      gst_cents: 0,
      total_cents: lineAmountCents,
    };
  }

  if (line.is_tax_inclusive) {
    const extracted = extractGstFromInclusiveCents(lineAmountCents);
    return {
      gross_line_input_cents: lineAmountCents,
      ...extracted,
    };
  }

  const added = addGstToExclusiveCents(lineAmountCents);
  return {
    gross_line_input_cents: lineAmountCents,
    ...added,
  };
}

/**
 * Computes partial/full payment balance (accounting for linked non-void credit notes)
 * and derived document status in integer cents.
 */
export function calculatePaymentSummary(
  totalCents: number,
  amountPaidCents: number,
  currentStatus: DocumentStatus = 'sent',
  creditedCents: number = 0
): PaymentSummary {
  assertNonNegativeIntegerCents(totalCents, 'totalCents');
  assertNonNegativeIntegerCents(amountPaidCents, 'amountPaidCents');
  assertNonNegativeIntegerCents(creditedCents, 'creditedCents');

  const settledCents = amountPaidCents + creditedCents;
  const balance_due_cents = Math.max(0, totalCents - settledCents);
  const overpaid_cents = Math.max(0, settledCents - totalCents);

  let derived_status: DocumentStatus;
  if (currentStatus === 'void') {
    derived_status = 'void';
  } else if (totalCents > 0 && settledCents >= totalCents) {
    derived_status = 'paid';
  } else if (amountPaidCents > 0 && settledCents < totalCents) {
    derived_status = 'partial';
  } else if (currentStatus === 'draft') {
    derived_status = 'draft';
  } else {
    derived_status = currentStatus === 'paid' && totalCents === 0 ? 'paid' : 'sent';
  }

  return {
    total_cents: totalCents,
    amount_paid_cents: amountPaidCents,
    balance_due_cents,
    overpaid_cents,
    derived_status,
  };
}

/**
 * Calculates full document totals, GST breakdown, partial-payment balance, document title,
 * and the ATO >= $1,000 (`total_cents >= 100000`) buyer-identity requirement flag.
 */
export function calculateDocumentTotals(
  options: CalculateDocumentOptions
): DocumentTaxSummary {
  const docType = options.doc_type ?? 'invoice';
  const amountPaidCents = options.amount_paid_cents ?? 0;
  const creditedCents = options.credited_cents ?? 0;
  const currentStatus = options.current_status ?? 'draft';

  assertNonNegativeIntegerCents(amountPaidCents, 'amount_paid_cents');
  assertNonNegativeIntegerCents(creditedCents, 'credited_cents');

  const calculatedLines = options.lines.map((line) =>
    calculateLineItem(line, options.gst_registered)
  );

  let subtotal_cents = 0;
  let gst_cents = 0;
  let total_cents = 0;

  for (const item of calculatedLines) {
    subtotal_cents += item.subtotal_cents;
    gst_cents += item.gst_cents;
    total_cents += item.total_cents;
  }

  // Enforce strict invariant: non-GST-registered businesses NEVER report non-zero GST.
  if (!options.gst_registered) {
    gst_cents = 0;
    total_cents = subtotal_cents;
  }

  const documentTitle = resolveDocumentTitle(options.gst_registered, docType);

  const requiresBuyerIdentity =
    options.gst_registered === true &&
    total_cents >= ATO_BUYER_IDENTITY_THRESHOLD_CENTS;

  const payment = calculatePaymentSummary(
    total_cents,
    amountPaidCents,
    currentStatus,
    creditedCents
  );

  return {
    documentTitle,
    lines: calculatedLines,
    subtotal_cents,
    gst_cents,
    total_cents,
    amount_paid_cents: payment.amount_paid_cents,
    balance_due_cents: payment.balance_due_cents,
    overpaid_cents: payment.overpaid_cents,
    derived_status: payment.derived_status,
    requiresBuyerIdentity,
  };
}
