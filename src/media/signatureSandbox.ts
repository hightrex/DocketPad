/**
 * Sandboxed On-Glass Signature Storage, SVG Stroke Geometry & Kiosk Exit Guards.
 * Pure TypeScript (zero Expo/RN imports) so Jest unit tests can verify PNG validation,
 * `FileSystem.documentDirectory` sandbox containment, timestamps, and 2-second hold / biometric exit rules.
 */

import { base64ToBytes } from './jpegExifStripper';
import { assertPathInsideSandbox, SandboxViolationError } from './photoSandbox';

export const KIOSK_HOLD_EXIT_MS = 2_000;
export const SIGNATURE_MIN_TOTAL_PATH_PX = 18;

export type SignatureKioskPurpose = 'approve_quote' | 'sign_timesheet';

export interface SignaturePoint {
  readonly x: number;
  readonly y: number;
}

export interface SignatureStroke {
  readonly id: string;
  readonly points: readonly SignaturePoint[];
}

export interface SignatureSandboxRuntime {
  readonly documentDirectory: string | null;
  generateId(): string;
  ensureDirectoryExists(dirUri: string): Promise<void>;
  writeBase64File(targetUri: string, base64: string): Promise<void>;
  deleteFileIdempotent(uri: string): Promise<void>;
}

export interface SavedSignatureRecord {
  readonly signaturePath: string;
  readonly signedAtIso: string;
  readonly byteLength: number;
}

export interface BiometricUnlockAdapter {
  isAvailableAsync(): Promise<boolean>;
  authenticateAsync(promptMessage: string): Promise<boolean>;
}

const PNG_MAGIC_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,80}$/;

function normalizeDocRoot(documentDirectory: string | null): string {
  if (!documentDirectory || documentDirectory.trim().length === 0) {
    throw new SandboxViolationError(
      'App private documentDirectory is unavailable; refusing to save signature outside sandbox.'
    );
  }
  return documentDirectory.endsWith('/')
    ? documentDirectory
    : `${documentDirectory}/`;
}

export function isPngMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC_BYTES.length) {
    return false;
  }
  for (let i = 0; i < PNG_MAGIC_BYTES.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC_BYTES[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Converts a sequence of touch points into an SVG `<Path d="..." />` string.
 */
export function buildSvgPathFromPoints(
  points: readonly SignaturePoint[]
): string {
  if (points.length === 0) {
    return '';
  }
  const fmt = (n: number): string => String(Math.round(n * 10) / 10);
  const first = points[0]!;
  if (points.length === 1) {
    return `M ${fmt(first.x)} ${fmt(first.y)} L ${fmt(first.x + 0.5)} ${fmt(first.y + 0.5)}`;
  }

  const segments: string[] = [`M ${fmt(first.x)} ${fmt(first.y)}`];
  for (let i = 1; i < points.length; i += 1) {
    const pt = points[i]!;
    segments.push(`L ${fmt(pt.x)} ${fmt(pt.y)}`);
  }
  return segments.join(' ');
}

/**
 * Ensures the customer/supervisor drew a real signature rather than an accidental tap.
 */
export function hasMeaningfulSignature(
  strokes: readonly SignatureStroke[],
  minTotalDistancePx: number = SIGNATURE_MIN_TOTAL_PATH_PX
): boolean {
  let totalLength = 0;
  for (const stroke of strokes) {
    for (let i = 1; i < stroke.points.length; i += 1) {
      const prev = stroke.points[i - 1]!;
      const curr = stroke.points[i]!;
      totalLength += Math.hypot(curr.x - prev.x, curr.y - prev.y);
      if (totalLength >= minTotalDistancePx) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates and persists a base64-encoded PNG signature strictly inside
 * `<FileSystem.documentDirectory>/docketpad_media/signatures/` with an ISO timestamp.
 */
export async function saveSignaturePngToSandbox(
  rawBase64Png: string,
  runtime: SignatureSandboxRuntime,
  nowIso: string = new Date().toISOString()
): Promise<SavedSignatureRecord> {
  const safeRoot = normalizeDocRoot(runtime.documentDirectory);
  const targetDir = `${safeRoot}docketpad_media/signatures/`;
  assertPathInsideSandbox(targetDir, safeRoot);

  const strippedPrefix = rawBase64Png
    .trim()
    .replace(/^data:image\/png;base64,/i, '')
    .replace(/\s+/g, '');

  if (strippedPrefix.length === 0) {
    throw new Error('Signature PNG payload is empty.');
  }

  const pngBytes = base64ToBytes(strippedPrefix);
  if (!isPngMagicBytes(pngBytes)) {
    throw new Error('Signature payload is not a valid PNG image.');
  }

  const rawId = runtime.generateId();
  if (!SAFE_ID_REGEX.test(rawId)) {
    throw new SandboxViolationError(
      'Generated signature identifier contains unsafe path characters.'
    );
  }

  const parsedMs = Date.parse(nowIso);
  const safeEpoch = Number.isFinite(parsedMs) ? Math.max(0, Math.trunc(parsedMs)) : 0;
  const signaturePath = `${targetDir}sig_${rawId}_${safeEpoch}.png`;
  assertPathInsideSandbox(signaturePath, safeRoot);

  await runtime.ensureDirectoryExists(targetDir);
  await runtime.writeBase64File(signaturePath, strippedPrefix);

  return {
    signaturePath,
    signedAtIso: nowIso,
    byteLength: pngBytes.length,
  };
}

/**
 * Evaluates whether a deliberate press-and-hold gesture has met the mandatory 2-second threshold.
 */
export function isKioskHoldComplete(
  pressStartedAtMs: number | null,
  nowMs: number,
  requiredHoldMs: number = KIOSK_HOLD_EXIT_MS
): boolean {
  if (pressStartedAtMs === null || !Number.isFinite(pressStartedAtMs)) {
    return false;
  }
  return nowMs - pressStartedAtMs >= requiredHoldMs;
}

/**
 * Attempts biometric unlock when `biometric_lock_enabled` is ON.
 * - If `biometricLockEnabled === true` and device biometrics/passcode are enrolled, authentication MUST pass (`fallbackToHoldAllowed: false`).
 * - If `biometricLockEnabled === false` or the device has no enrolled biometrics, falls back to the deliberate 2-second hold-to-exit.
 */
export async function attemptBiometricKioskExit(
  biometricLockEnabled: boolean,
  adapter: BiometricUnlockAdapter
): Promise<{
  readonly unlocked: boolean;
  readonly fallbackToHoldAllowed: boolean;
}> {
  if (!biometricLockEnabled) {
    return { unlocked: false, fallbackToHoldAllowed: true };
  }
  const available = await adapter.isAvailableAsync();
  if (!available) {
    return { unlocked: false, fallbackToHoldAllowed: true };
  }
  const passed = await adapter.authenticateAsync(
    'Unlock DocketPad Signature Kiosk'
  );
  return {
    unlocked: passed,
    fallbackToHoldAllowed: false,
  };
}
