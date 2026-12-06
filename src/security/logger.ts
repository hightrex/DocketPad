/**
 * Zero-PII Logger for DocketPad.
 * - Completely silent when `__DEV__ === false` (or when `__DEV__` is undefined in production builds).
 * - Forbids logging ABNs, TFNs, client/business names, phone numbers, emails, addresses, bank details (BSB/Acc/PayID), credentials, or cryptographic keys.
 * - Pure TypeScript with zero Expo native imports.
 */

declare const __DEV__: boolean | undefined;

export type ForbiddenPiiFields = {
  abn?: never;
  tfn?: never;
  tax_file_number?: never;
  taxFileNumber?: never;
  name?: never;
  client_name?: never;
  clientName?: never;
  business_name?: never;
  businessName?: never;
  phone?: never;
  mobile?: never;
  email?: never;
  address?: never;
  bsb?: never;
  acc?: never;
  account?: never;
  account_number?: never;
  accountNumber?: never;
  payid?: never;
  payId?: never;
  licence_no?: never;
  licenceNo?: never;
  key?: never;
  dbKey?: never;
  hexKey?: never;
  pin?: never;
  password?: never;
  passphrase?: never;
  secret?: never;
  token?: never;
  notes?: never;
  description?: never;
  caption?: never;
  html?: never;
  sms?: never;
  void_reason?: never;
  voidReason?: never;
  file_path?: never;
  filePath?: never;
};

export type SafeLogPrimitive = string | number | boolean | null | undefined;

export type SafeLogContext = Record<string, SafeLogPrimitive> & ForbiddenPiiFields;

const FORBIDDEN_KEY_PATTERN =
  /^(abn|tfn|tax_?file.*|name|.*_name|.*Name|phone|mobile|tel|email|address|bsb|acc|account.*|payid|pay_id|licence.*|.*key.*|signature.*|pin|password|passphrase|.*secret.*|.*token.*|notes|description|caption|html|sms|void_?reason|file_?path)$/i;

// Matches 64-char hex keys, emails, BSBs (123-456), AU phones (+61 / 04xx...), 11-digit ABNs, and 6-19 digit contiguous or spaced account/TFN/card runs.
const PII_VALUE_PATTERNS: readonly RegExp[] = [
  /\b[0-9a-fA-F]{64}\b/g, // 256-bit hex key
  /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, // Email / email-style PayID
  /\b\d{3}-\d{3}\b/g, // Australian BSB (e.g., 062-000)
  /(?:\+?61[\s-]?|0)[2-478](?:[\s-]?\d){8}\b/g, // Australian mobile/landline phone
  /\b\d{2}[\s-]?\d{3}[\s-]?\d{3}[\s-]?\d{3}\b/g, // 11-digit Australian ABN
  /\b(?:\d[\s-]?){5,18}\d\b/g, // Contiguous or spaced bank account / TFN / card digit sequences (6-19 digits)
];

export const REDACTED_TOKEN = '[REDACTED_PII]';

function isDevEnvironment(): boolean {
  const globalDev = (globalThis as { __DEV__?: boolean }).__DEV__;
  if (typeof globalDev === 'boolean') {
    return globalDev;
  }
  return typeof __DEV__ !== 'undefined' && __DEV__ === true;
}

/**
 * Scrubs any accidental PII patterns (ABN, TFN, phone, BSB, bank account, card, email/PayID, hex key) from a string.
 */
export function scrubPiiString(input: string): string {
  let sanitized = input;
  for (const pattern of PII_VALUE_PATTERNS) {
    sanitized = sanitized.replace(pattern, REDACTED_TOKEN);
  }
  return sanitized;
}

/**
 * Validates and sanitizes structured context, rejecting forbidden PII keys and scrubbing string values.
 */
export function sanitizeLogContext(
  context?: Record<string, unknown>
): Record<string, SafeLogPrimitive> | undefined {
  if (!context) {
    return undefined;
  }

  const sanitized: Record<string, SafeLogPrimitive> = {};
  for (const [rawKey, rawValue] of Object.entries(context)) {
    if (FORBIDDEN_KEY_PATTERN.test(rawKey)) {
      throw new Error(
        `Zero-PII Logger violation: forbidden sensitive field "${rawKey}" cannot be logged.`
      );
    }

    if (typeof rawValue === 'string') {
      sanitized[rawKey] = scrubPiiString(rawValue);
    } else if (
      typeof rawValue === 'number' ||
      typeof rawValue === 'boolean' ||
      typeof rawValue === 'undefined' ||
      rawValue === null
    ) {
      sanitized[rawKey] = rawValue;
    } else {
      throw new Error(
        `Zero-PII Logger violation: nested objects/arrays in field "${rawKey}" are forbidden to prevent uninspected PII leakage.`
      );
    }
  }
  return sanitized;
}

function emit(
  level: 'info' | 'warn' | 'error',
  event: string,
  context?: Record<string, unknown>
): void {
  if (!isDevEnvironment()) {
    return;
  }

  const safeEvent = scrubPiiString(event);
  const safeContext = sanitizeLogContext(context);

  if (safeContext !== undefined) {
    console[level](`[DocketPad] ${safeEvent}`, safeContext);
  } else {
    console[level](`[DocketPad] ${safeEvent}`);
  }
}

export const logger = {
  info(event: string, context?: SafeLogContext): void {
    emit('info', event, context);
  },
  warn(event: string, context?: SafeLogContext): void {
    emit('warn', event, context);
  },
  error(event: string, context?: SafeLogContext): void {
    emit('error', event, context);
  },
};
