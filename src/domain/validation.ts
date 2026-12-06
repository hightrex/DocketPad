/**
 * Strict Form Validation, Max Lengths & Integer-Cent Currency Parsing for DocketPad.
 * Pure TypeScript (zero Expo/RN imports) so all validators run cleanly in Node/Jest.
 */

import type { BusinessProfile, TradePack } from '../db/types';
import { applyMarkupCents } from './tax';

export const MAX_LENGTHS = {
  BUSINESS_NAME: 100,
  ABN_INPUT: 14,
  LICENCE_NO: 30,
  PAYID: 120,
  BSB_INPUT: 7,
  ACC_INPUT: 12,
  CLIENT_NAME: 100,
  CLIENT_PHONE: 20,
  CLIENT_ADDRESS: 200,
  CLIENT_ABN_INPUT: 14,
  CLIENT_SEARCH: 80,
  JOB_NOTES: 4000,
  PART_DESCRIPTION: 140,
  RECEIPT_COST_INPUT: 10,
  PHOTO_CAPTION: 160,
} as const;

export const ALLOWED_MARKUP_PCTS = [20, 25, 30] as const;
export type QuickMarkupPct = (typeof ALLOWED_MARKUP_PCTS)[number];

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: Record<string, string> };

export interface BusinessProfileFormInput {
  readonly name: string;
  readonly abn: string;
  readonly gst_registered: boolean;
  readonly trade_pack: TradePack;
  readonly licence_no: string;
  readonly payid: string;
  readonly bsb: string;
  readonly acc: string;
  readonly biometric_lock_enabled: boolean;
}

export interface ClientFormInput {
  readonly name: string;
  readonly phone: string;
  readonly address: string;
  readonly abn: string;
}

export interface ValidatedClientFields {
  readonly name: string;
  readonly phone: string | null;
  readonly address: string | null;
  readonly abn: string | null;
}

export interface ReceiptMarkupInput {
  readonly costInput: string;
  readonly descriptionInput: string;
  readonly markupPct: number;
}

export interface ValidatedReceiptMarkup {
  readonly costPriceCents: number;
  readonly unitPriceCents: number;
  readonly markupPct: number;
  readonly description: string;
}

const VALID_TRADE_PACKS: readonly TradePack[] = [
  'mechanic',
  'sparky',
  'rigger',
  'general',
];

const ABN_WEIGHTS: readonly number[] = [
  10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19,
];

const LICENCE_REGEX = /^[A-Za-z0-9\s/._-]+$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const AU_PHONE_REGEX = /^(?:\+?61[\s-]?|0)[2-478](?:[\s-]?\d){8}$/;
const GENERAL_PHONE_REGEX = /^\+?[\d\s()-]{6,20}$/;
const DOLLARS_INPUT_REGEX = /^\d{1,6}(?:\.\d{1,2})?$/;

function normalizeDigits(raw: string): string {
  return raw.replace(/[\s-]/g, '');
}

/**
 * Strips ASCII control characters (newlines, tabs, null bytes) from single-line text fields.
 */
function stripControlChars(raw: string): string {
  return raw.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim();
}

/**
 * Validates an 11-digit Australian Business Number (ABN) using the official ATO Modulus-89 checksum.
 */
export function isValidAustralianAbn(raw: string): boolean {
  const digits = normalizeDigits(raw.trim());
  if (!/^\d{11}$/.test(digits)) {
    return false;
  }

  let weightedSum = 0;
  for (let i = 0; i < 11; i += 1) {
    const ch = digits.charCodeAt(i) - 48;
    const weight = ABN_WEIGHTS[i] ?? 0;
    const adjusted = i === 0 ? ch - 1 : ch;
    weightedSum += adjusted * weight;
  }

  return weightedSum > 0 && weightedSum % 89 === 0;
}

function isValidPayId(trimmed: string): boolean {
  if (EMAIL_REGEX.test(trimmed)) {
    return true;
  }
  if (AU_PHONE_REGEX.test(trimmed)) {
    return true;
  }
  return isValidAustralianAbn(trimmed);
}

/**
 * Default business profile persisted when the tradie skips onboarding (<30s zero-login start).
 */
export function createSkippedBusinessProfile(): BusinessProfile {
  return {
    name: '',
    abn: null,
    gst_registered: false,
    trade_pack: 'general',
    licence_no: null,
    payid: null,
    bsb: null,
    acc: null,
    logo_path: null,
    next_invoice_num: 1,
    default_markup_pct: 20,
    biometric_lock_enabled: false,
  };
}

/**
 * Validates onboarding / business profile fields with strict max lengths and AU formatting rules.
 */
export function validateBusinessProfileInput(
  raw: BusinessProfileFormInput,
  existingProfile?: BusinessProfile | null
): ValidationResult<BusinessProfile> {
  const errors: Record<string, string> = {};

  const name = stripControlChars(raw.name);
  if (name.length > MAX_LENGTHS.BUSINESS_NAME) {
    errors.name = `Business name must be ${MAX_LENGTHS.BUSINESS_NAME} characters or fewer.`;
  }

  const abnRaw = stripControlChars(raw.abn);
  let normalizedAbn: string | null = null;
  if (abnRaw.length > MAX_LENGTHS.ABN_INPUT) {
    errors.abn = `ABN must be ${MAX_LENGTHS.ABN_INPUT} characters or fewer.`;
  } else if (abnRaw.length > 0) {
    if (!isValidAustralianAbn(abnRaw)) {
      errors.abn = 'Enter a valid 11-digit Australian ABN (ATO checksum failed).';
    } else {
      normalizedAbn = normalizeDigits(abnRaw);
    }
  }

  if (!VALID_TRADE_PACKS.includes(raw.trade_pack)) {
    errors.trade_pack = 'Select a valid trade pack.';
  }

  const licenceRaw = stripControlChars(raw.licence_no);
  let normalizedLicence: string | null = null;
  if (licenceRaw.length > MAX_LENGTHS.LICENCE_NO) {
    errors.licence_no = `Licence # must be ${MAX_LENGTHS.LICENCE_NO} characters or fewer.`;
  } else if (licenceRaw.length > 0) {
    if (!LICENCE_REGEX.test(licenceRaw)) {
      errors.licence_no =
        'Licence # may only contain letters, numbers, spaces, and / . _ -';
    } else {
      normalizedLicence = licenceRaw;
    }
  }

  const payidRaw = stripControlChars(raw.payid);
  let normalizedPayId: string | null = null;
  if (payidRaw.length > MAX_LENGTHS.PAYID) {
    errors.payid = `PayID must be ${MAX_LENGTHS.PAYID} characters or fewer.`;
  } else if (payidRaw.length > 0) {
    if (!isValidPayId(payidRaw)) {
      errors.payid =
        'PayID must be a valid email, AU phone number, or valid 11-digit ABN.';
    } else {
      normalizedPayId = payidRaw;
    }
  }

  const bsbRaw = stripControlChars(raw.bsb);
  const accRaw = stripControlChars(raw.acc);
  let normalizedBsb: string | null = null;
  let normalizedAcc: string | null = null;

  if (bsbRaw.length > MAX_LENGTHS.BSB_INPUT) {
    errors.bsb = `BSB must be ${MAX_LENGTHS.BSB_INPUT} characters or fewer.`;
  }
  if (accRaw.length > MAX_LENGTHS.ACC_INPUT) {
    errors.acc = `Account # must be ${MAX_LENGTHS.ACC_INPUT} characters or fewer.`;
  }

  if (bsbRaw.length > 0 && accRaw.length === 0) {
    errors.acc = 'Enter an Account # to pair with your BSB.';
  } else if (accRaw.length > 0 && bsbRaw.length === 0) {
    errors.bsb = 'Enter a 6-digit BSB to pair with your Account #.';
  }

  if (bsbRaw.length > 0 && !errors.bsb) {
    const bsbDigits = normalizeDigits(bsbRaw);
    if (!/^\d{6}$/.test(bsbDigits)) {
      errors.bsb = 'BSB must be exactly 6 digits (e.g. 062-000).';
    } else {
      normalizedBsb = `${bsbDigits.slice(0, 3)}-${bsbDigits.slice(3, 6)}`;
    }
  }

  if (accRaw.length > 0 && !errors.acc) {
    const accDigits = normalizeDigits(accRaw);
    if (!/^\d{6,10}$/.test(accDigits)) {
      errors.acc = 'Account # must be 6 to 10 digits.';
    } else {
      normalizedAcc = accDigits;
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      name,
      abn: normalizedAbn,
      gst_registered: raw.gst_registered,
      trade_pack: raw.trade_pack,
      licence_no: normalizedLicence,
      payid: normalizedPayId,
      bsb: normalizedBsb,
      acc: normalizedAcc,
      logo_path: existingProfile?.logo_path ?? null,
      next_invoice_num: existingProfile?.next_invoice_num ?? 1,
      default_markup_pct: existingProfile?.default_markup_pct ?? 20,
      biometric_lock_enabled: raw.biometric_lock_enabled,
    },
  };
}

/**
 * Validates inline client creation fields with strict max lengths and ATO ABN checksum.
 */
export function validateClientInput(
  raw: ClientFormInput
): ValidationResult<ValidatedClientFields> {
  const errors: Record<string, string> = {};

  const name = stripControlChars(raw.name);
  if (name.length === 0) {
    errors.name = 'Client name is required.';
  } else if (name.length > MAX_LENGTHS.CLIENT_NAME) {
    errors.name = `Client name must be ${MAX_LENGTHS.CLIENT_NAME} characters or fewer.`;
  }

  const phoneRaw = stripControlChars(raw.phone);
  let phone: string | null = null;
  if (phoneRaw.length > MAX_LENGTHS.CLIENT_PHONE) {
    errors.phone = `Phone must be ${MAX_LENGTHS.CLIENT_PHONE} characters or fewer.`;
  } else if (phoneRaw.length > 0) {
    if (!GENERAL_PHONE_REGEX.test(phoneRaw)) {
      errors.phone = 'Enter a valid phone number (6–20 digits/characters).';
    } else {
      phone = phoneRaw;
    }
  }

  const addressRaw = stripControlChars(raw.address);
  let address: string | null = null;
  if (addressRaw.length > MAX_LENGTHS.CLIENT_ADDRESS) {
    errors.address = `Address must be ${MAX_LENGTHS.CLIENT_ADDRESS} characters or fewer.`;
  } else if (addressRaw.length > 0) {
    address = addressRaw;
  }

  const abnRaw = stripControlChars(raw.abn);
  let abn: string | null = null;
  if (abnRaw.length > MAX_LENGTHS.CLIENT_ABN_INPUT) {
    errors.abn = `Client ABN must be ${MAX_LENGTHS.CLIENT_ABN_INPUT} characters or fewer.`;
  } else if (abnRaw.length > 0) {
    if (!isValidAustralianAbn(abnRaw)) {
      errors.abn = 'Enter a valid 11-digit Client ABN (ATO checksum failed).';
    } else {
      abn = normalizeDigits(abnRaw);
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: { name, phone, address, abn },
  };
}

/**
 * Validates job notes length (supports offline keyboard voice dictation; preserves newlines).
 */
export function validateJobNotes(notes: string): ValidationResult<string> {
  const sanitized = notes.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (sanitized.length > MAX_LENGTHS.JOB_NOTES) {
    return {
      ok: false,
      errors: {
        notes: `Notes must be ${MAX_LENGTHS.JOB_NOTES} characters or fewer.`,
      },
    };
  }
  return { ok: true, value: sanitized };
}

/**
 * Exact string-split dollar parser to integer cents (eliminates IEEE-754 float drift).
 * Rejects commas so locale comma-decimal typos like `"12,50"` never silently become `$1,250.00`.
 * Accepts up to 6 whole digits and 2 decimal digits (max 99,999,999 cents).
 */
export function parseDollarsToCents(raw: string): number | null {
  const cleaned = raw.trim().replace(/^\$/, '').trim();
  if (cleaned.length === 0 || cleaned.length > MAX_LENGTHS.RECEIPT_COST_INPUT) {
    return null;
  }
  if (!DOLLARS_INPUT_REGEX.test(cleaned)) {
    return null;
  }
  const parts = cleaned.split('.');
  const wholeStr = parts[0] ?? '0';
  const fracStr = (parts[1] ?? '').padEnd(2, '0');
  const cents = Number(wholeStr) * 100 + Number(fracStr);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 99_999_999) {
    return null;
  }
  return cents;
}

/**
 * Formats integer cents as Australian currency string (e.g., `$1,234.56`).
 */
export function formatCentsToDollars(cents: number): string {
  const safeCents = Number.isSafeInteger(cents) ? cents : 0;
  const sign = safeCents < 0 ? '-' : '';
  const abs = Math.abs(safeCents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}$${wholeFormatted}.${frac}`;
}

/**
 * Validates supplier receipt cost, description, and quick-markup percentage, returning exact integer cents.
 */
export function validateReceiptMarkupInput(
  input: ReceiptMarkupInput
): ValidationResult<ValidatedReceiptMarkup> {
  const errors: Record<string, string> = {};

  if (input.costInput.trim().length > MAX_LENGTHS.RECEIPT_COST_INPUT) {
    errors.cost = `Cost must be ${MAX_LENGTHS.RECEIPT_COST_INPUT} characters or fewer.`;
  }

  const costPriceCents = parseDollarsToCents(input.costInput);
  if (costPriceCents === null || costPriceCents <= 0) {
    errors.cost = 'Enter a valid supplier cost greater than $0.00 (use a dot for cents, e.g. 12.50).';
  }

  const trimmedDesc = stripControlChars(input.descriptionInput);
  if (trimmedDesc.length > MAX_LENGTHS.PART_DESCRIPTION) {
    errors.description = `Part description must be ${MAX_LENGTHS.PART_DESCRIPTION} characters or fewer.`;
  }

  if (
    !Number.isFinite(input.markupPct) ||
    !ALLOWED_MARKUP_PCTS.includes(input.markupPct as QuickMarkupPct)
  ) {
    errors.markupPct = 'Markup must be +20%, +25%, or +30%.';
  }

  if (Object.keys(errors).length > 0 || costPriceCents === null) {
    return { ok: false, errors };
  }

  const unitPriceCents = applyMarkupCents(costPriceCents, input.markupPct);
  const description =
    trimmedDesc.length > 0 ? trimmedDesc : 'Supplier Parts (Receipt)';

  return {
    ok: true,
    value: {
      costPriceCents,
      unitPriceCents,
      markupPct: input.markupPct,
      description,
    },
  };
}
