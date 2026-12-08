/**
 * Pure validation, conversion, and provider-agnostic key lifecycle utilities
 * for the 256-bit (32-byte) SQLCipher raw hex key.
 * Zero Expo native imports so key lifecycle invariants run cleanly in Node/Jest.
 */

export const EXPECTED_KEY_BYTE_LENGTH = 32;
export const EXPECTED_KEY_HEX_LENGTH = 64;

const STRICT_HEX_64_REGEX = /^[0-9a-fA-F]{64}$/;

export interface KeyStoreAdapter {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
}

export type RandomBytesProvider = (byteCount: number) => Promise<Uint8Array>;

/**
 * Converts a 32-byte Uint8Array into a lowercase 64-character hex string.
 */
export function bytesToHexKey(bytes: Uint8Array): string {
  if (bytes.byteLength !== EXPECTED_KEY_BYTE_LENGTH) {
    throw new Error(
      `Invalid random key byte length: expected ${EXPECTED_KEY_BYTE_LENGTH}, received ${bytes.byteLength}`
    );
  }
  let allZero = true;
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new Error('Unexpected undefined byte while encoding database key.');
    }
    if (byte !== 0) {
      allZero = false;
    }
    hex += byte.toString(16).padStart(2, '0');
  }
  if (allZero) {
    throw new Error('CSPRNG failure: refusing all-zero 256-bit key.');
  }
  return hex;
}

/**
 * Validates that a candidate key is strictly a 64-character hexadecimal string (256-bit).
 * Prevents malformed keys or SQL pragma injection when constructing raw hex key statements.
 */
export function assertValidHexKey(candidate: unknown): asserts candidate is string {
  if (typeof candidate !== 'string' || !STRICT_HEX_64_REGEX.test(candidate)) {
    throw new Error('Invalid SQLCipher key: expected a 64-character hexadecimal string.');
  }
}

/**
 * Converts a validated 64-character hex key into a 32-byte Uint8Array.
 */
export function hexKeyToBytes(hexKey: string): Uint8Array {
  assertValidHexKey(hexKey);
  const normalized = hexKey.toLowerCase();
  const bytes = new Uint8Array(EXPECTED_KEY_BYTE_LENGTH);
  for (let i = 0; i < EXPECTED_KEY_BYTE_LENGTH; i += 1) {
    const byteVal = Number.parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
    bytes[i] = byteVal;
  }
  return bytes;
}

/**
 * Builds the SQLCipher raw-hex PRAGMA statement after strict hex validation.
 * Using x'<64-char-hex>' bypasses SQLCipher's startup PBKDF2 key derivation lag.
 */
export function buildRawHexKeyPragma(hexKey: string): string {
  assertValidHexKey(hexKey);
  return `PRAGMA key = "x'${hexKey.toLowerCase()}'";`;
}

/**
 * Builds the SQLCipher raw-hex PRAGMA rekey statement after strict hex validation.
 * Used when re-keying a restored backup database onto a new device's hardware SecureStore key.
 */
export function buildRawHexRekeyPragma(hexKey: string): string {
  assertValidHexKey(hexKey);
  return `PRAGMA rekey = "x'${hexKey.toLowerCase()}'";`;
}

/**
 * Retrieves an existing 64-char hex key from secure storage or generates and persists
 * a new 32-byte (256-bit) cryptographically random hex key on first launch.
 */
export async function resolveOrCreateHexKey(
  storageAccount: string,
  store: KeyStoreAdapter,
  getRandomBytesAsync: RandomBytesProvider
): Promise<string> {
  const existingKey = await store.getItemAsync(storageAccount);
  if (existingKey !== null) {
    assertValidHexKey(existingKey);
    return existingKey.toLowerCase();
  }

  const randomBytes = await getRandomBytesAsync(EXPECTED_KEY_BYTE_LENGTH);
  let newHexKey = '';
  try {
    newHexKey = bytesToHexKey(randomBytes);
    assertValidHexKey(newHexKey);
  } finally {
    randomBytes.fill(0);
  }

  await store.setItemAsync(storageAccount, newHexKey);
  return newHexKey;
}
