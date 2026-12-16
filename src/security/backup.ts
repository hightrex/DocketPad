/**
 * Portable Passphrase-Encrypted Backup & Restore Engine for DocketPad (`.dpbak`).
 *
 * Pure TypeScript (zero Expo/RN imports) so Jest unit tests can verify:
 * 1. PBKDF2-HMAC-SHA256 (>= 100,000 iterations) + AES-256-GCM AEAD encryption/decryption
 *    via `@noble/hashes` and `@noble/ciphers` (solves the Smashed Phone Key Paradox without
 *    relying on the device-bound Keychain/Keystore SQLCipher key).
 * 2. Mandatory `PRAGMA wal_checkpoint(TRUNCATE);` before staging the SQLite `.db` file.
 * 3. Staging strictly inside `<cacheDirectory>/exports/backup_staging/` (swept by `cachePurge.ts`).
 * 4. Strict ZIP entry path-traversal validation (`../` rejection) BEFORE archive extraction.
 * 5. Fail-safe restore: wrong passphrase or tampered bytes abort before touching live DB or photos.
 */

import { gcm } from '@noble/ciphers/aes';
import { pbkdf2 } from '@noble/hashes/pbkdf2';
import { sha256 } from '@noble/hashes/sha256';

import {
  assertPathInsideSandbox,
  SandboxViolationError,
} from '../media/photoSandbox';
import {
  assertPathInsideExportCache,
  BACKUP_STAGING_SUBDIR,
  buildBackupExportPath,
  getBackupStagingDir,
  getExportCacheDir,
  purgeExportCache,
  registerActiveExportStagingDir,
  unregisterActiveExportStagingDir,
  type ExportCacheFileSystem,
} from './cachePurge';
import {
  assertValidHexKey,
  bytesToHexKey,
  hexKeyToBytes,
  type RandomBytesProvider,
} from './keyValidator';
import { logger } from './logger';

export const DPBAK_MAGIC = new Uint8Array([0x44, 0x50, 0x42, 0x4b]); // "DPBK"
export const DPBAK_VERSION = 1;
export const DPBAK_SALT_LENGTH = 16;
export const DPBAK_IV_LENGTH = 12;
export const DPBAK_AUTH_TAG_LENGTH = 16;
export const DPBAK_HEADER_LENGTH = 4 + 1 + DPBAK_SALT_LENGTH + DPBAK_IV_LENGTH; // 33 bytes

export const BACKUP_CONTAINER_MAGIC = new Uint8Array([0x44, 0x50, 0x43, 0x31]); // "DPC1"
export const BACKUP_PBKDF2_ITERATIONS = 100_000;
export const MIN_BACKUP_PASSPHRASE_LENGTH = 12;
export const MAX_BACKUP_PASSPHRASE_LENGTH = 256;
export const MAX_BACKUP_ARCHIVE_ENTRIES = 10_000;
export const MAX_BACKUP_UNCOMPRESSED_BYTES = 512 * 1024 * 1024;

const SAFE_MEDIA_FILE_REGEX =
  /^docketpad_media\/(?:jobs|receipts|signatures|logos)\/[A-Za-z0-9._-]+\.(?:jpe?g|png|webp)$/i;
const SAFE_MEDIA_DIR_REGEX =
  /^docketpad_media(?:\/(?:jobs|receipts|signatures|logos))?\/?$/i;

export class BackupPassphraseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupPassphraseError';
  }
}

export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupFormatError';
  }
}

export class BackupAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupAuthenticationError';
  }
}

export class BackupPathTraversalError extends SandboxViolationError {
  constructor(message: string) {
    super(message);
    this.name = 'BackupPathTraversalError';
  }
}

export interface BackupArchiveEntryInfo {
  readonly path: string;
  readonly size?: number;
  readonly isDirectory?: boolean;
}

export interface BackupDirectoryEntry {
  readonly name: string;
  readonly uri: string;
  readonly isDirectory: boolean;
}

export interface BackupRuntime {
  readonly documentDirectory: string | null;
  readonly databaseFilePath: string;
  readonly exportCacheFs: ExportCacheFileSystem;
  generateToken(): string;
  getRandomBytes(byteCount: number): Promise<Uint8Array>;
  getSourceDatabaseKeyHex(): Promise<string>;
  checkpointDatabase(): Promise<void>;
  closeDatabase(): Promise<void>;
  rekeyAndReopenDatabase(sourceHexKey: string): Promise<void>;
  fileExists(uri: string): Promise<boolean>;
  directoryExists(uri: string): Promise<boolean>;
  ensureDirectoryExists(dirUri: string): Promise<void>;
  listDirectory(dirUri: string): Promise<readonly BackupDirectoryEntry[]>;
  copyFile(fromUri: string, toUri: string): Promise<void>;
  moveFile(fromUri: string, toUri: string): Promise<void>;
  writeUtf8File(fileUri: string, content: string): Promise<void>;
  readBinaryFile(fileUri: string): Promise<Uint8Array>;
  writeBinaryFile(fileUri: string, bytes: Uint8Array): Promise<void>;
  deleteEntryIdempotent(uri: string): Promise<void>;
  zipDirectory(sourceDirUri: string, targetZipUri: string): Promise<void>;
  listZipEntries(zipUri: string): Promise<readonly BackupArchiveEntryInfo[]>;
  unzipArchive(zipUri: string, targetDirUri: string): Promise<void>;
}

export interface CreateBackupResult {
  readonly fileUri: string;
  readonly filename: string;
  readonly byteLength: number;
  readonly photoCount: number;
  readonly createdAtIso: string;
}

export interface RestoreBackupResult {
  readonly restoredPhotoCount: number;
  readonly rekeyed: boolean;
  readonly restoredAtIso: string;
}

function encodeUtf8(input: string): Uint8Array {
  return new TextEncoder().encode(input);
}

function normalizeDir(dirUri: string): string {
  return dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
}

function bytesEqualPrefix(
  buf: Uint8Array,
  magic: Uint8Array
): boolean {
  if (buf.length < magic.length) {
    return false;
  }
  for (let i = 0; i < magic.length; i += 1) {
    if (buf[i] !== magic[i]) {
      return false;
    }
  }
  return true;
}

export function formatBackupDateYmd(date: Date = new Date()): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Enforces strong recovery passphrase rules (minimum 12 characters, optional confirmation match).
 */
export function validateBackupPassphrase(
  passphrase: string,
  confirmation?: string
): void {
  if (typeof passphrase !== 'string' || passphrase.trim().length === 0) {
    throw new BackupPassphraseError(
      'Enter a recovery passphrase (minimum 12 characters).'
    );
  }
  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupPassphraseError(
      `Recovery passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
    );
  }
  if (passphrase.length > MAX_BACKUP_PASSPHRASE_LENGTH) {
    throw new BackupPassphraseError(
      `Recovery passphrase must be ${MAX_BACKUP_PASSPHRASE_LENGTH} characters or fewer.`
    );
  }
  if (confirmation !== undefined && confirmation !== passphrase) {
    throw new BackupPassphraseError(
      'Passphrase confirmation does not match.'
    );
  }
}

/**
 * Encrypts binary backup data with PBKDF2-HMAC-SHA256 (>= 100,000 iterations) + AES-256-GCM.
 * Layout: `[DPBK (4B) | version=1 (1B) | salt (16B) | iv (12B) | ciphertext || authTag (16B)]`.
 */
export async function encryptBackupBytes(
  plaintext: Uint8Array,
  passphrase: string,
  getRandomBytes: RandomBytesProvider,
  options?: { readonly iterations?: number }
): Promise<Uint8Array> {
  validateBackupPassphrase(passphrase);

  const iterations = options?.iterations ?? BACKUP_PBKDF2_ITERATIONS;
  if (!Number.isSafeInteger(iterations) || iterations < BACKUP_PBKDF2_ITERATIONS) {
    throw new RangeError(
      `PBKDF2 iteration count must be >= ${BACKUP_PBKDF2_ITERATIONS}.`
    );
  }

  const salt = await getRandomBytes(DPBAK_SALT_LENGTH);
  const iv = await getRandomBytes(DPBAK_IV_LENGTH);
  if (salt.byteLength !== DPBAK_SALT_LENGTH) {
    throw new Error(`Expected ${DPBAK_SALT_LENGTH}-byte random salt.`);
  }
  if (iv.byteLength !== DPBAK_IV_LENGTH) {
    throw new Error(`Expected ${DPBAK_IV_LENGTH}-byte random IV.`);
  }

  const passphraseBytes = encodeUtf8(passphrase);
  let derivedKey: Uint8Array | null = null;

  try {
    derivedKey = pbkdf2(sha256, passphraseBytes, salt, {
      c: iterations,
      dkLen: 32,
    });

    const header = new Uint8Array(DPBAK_HEADER_LENGTH);
    header.set(DPBAK_MAGIC, 0);
    header[4] = DPBAK_VERSION;
    header.set(salt, 5);
    header.set(iv, 5 + DPBAK_SALT_LENGTH);

    const ciphertextWithTag = gcm(derivedKey, iv, header).encrypt(plaintext);
    const out = new Uint8Array(header.length + ciphertextWithTag.length);
    out.set(header, 0);
    out.set(ciphertextWithTag, header.length);
    return out;
  } finally {
    passphraseBytes.fill(0);
    if (derivedKey) {
      derivedKey.fill(0);
    }
    salt.fill(0);
    iv.fill(0);
  }
}

/**
 * Verifies header, derives AES-256-GCM key via PBKDF2-HMAC-SHA256, authenticates the GCM tag
 * (and header AAD), and returns exact decrypted plaintext bytes.
 */
export function decryptBackupBytes(
  encrypted: Uint8Array,
  passphrase: string,
  options?: { readonly iterations?: number }
): Uint8Array {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new BackupPassphraseError('Enter your backup recovery passphrase.');
  }

  const iterations = options?.iterations ?? BACKUP_PBKDF2_ITERATIONS;
  if (!Number.isSafeInteger(iterations) || iterations < BACKUP_PBKDF2_ITERATIONS) {
    throw new RangeError(
      `PBKDF2 iteration count must be >= ${BACKUP_PBKDF2_ITERATIONS}.`
    );
  }

  if (encrypted.byteLength < DPBAK_HEADER_LENGTH + DPBAK_AUTH_TAG_LENGTH) {
    throw new BackupFormatError(
      'Backup file is truncated or not a valid DocketPad .dpbak archive.'
    );
  }

  if (!bytesEqualPrefix(encrypted, DPBAK_MAGIC)) {
    throw new BackupFormatError(
      'Unrecognized backup file header. Select a valid .dpbak file.'
    );
  }

  const version = encrypted[4];
  if (version !== DPBAK_VERSION) {
    throw new BackupFormatError(
      `Unsupported backup format version (${String(version)}). Update DocketPad to restore.`
    );
  }

  const header = encrypted.subarray(0, DPBAK_HEADER_LENGTH);
  const salt = encrypted.subarray(5, 5 + DPBAK_SALT_LENGTH);
  const iv = encrypted.subarray(5 + DPBAK_SALT_LENGTH, DPBAK_HEADER_LENGTH);
  const ciphertextWithTag = encrypted.subarray(DPBAK_HEADER_LENGTH);

  const passphraseBytes = encodeUtf8(passphrase);
  let derivedKey: Uint8Array | null = null;

  try {
    derivedKey = pbkdf2(sha256, passphraseBytes, salt, {
      c: iterations,
      dkLen: 32,
    });

    try {
      return gcm(derivedKey, iv, header).decrypt(ciphertextWithTag);
    } catch {
      throw new BackupAuthenticationError(
        'Backup decryption failed: wrong recovery passphrase or tampered/corrupted backup file.'
      );
    }
  } finally {
    passphraseBytes.fill(0);
    if (derivedKey) {
      derivedKey.fill(0);
    }
  }
}

/**
 * Bundles the 32-byte source SQLCipher key + compressed ZIP bytes inside the AEAD payload
 * so the source device's database key never touches unencrypted staging disk.
 */
export function wrapBackupContainer(
  zipBytes: Uint8Array,
  sourceDbKeyHex: string
): Uint8Array {
  assertValidHexKey(sourceDbKeyHex);
  const keyBytes = hexKeyToBytes(sourceDbKeyHex);
  try {
    const out = new Uint8Array(
      BACKUP_CONTAINER_MAGIC.length + keyBytes.length + zipBytes.length
    );
    out.set(BACKUP_CONTAINER_MAGIC, 0);
    out.set(keyBytes, BACKUP_CONTAINER_MAGIC.length);
    out.set(zipBytes, BACKUP_CONTAINER_MAGIC.length + keyBytes.length);
    return out;
  } finally {
    keyBytes.fill(0);
  }
}

/**
 * Unwraps the inner AEAD container into the source SQLCipher key hex + ZIP payload bytes.
 */
export function unwrapBackupContainer(container: Uint8Array): {
  readonly sourceDbKeyHex: string;
  readonly zipBytes: Uint8Array;
} {
  const minBytes = BACKUP_CONTAINER_MAGIC.length + 32 + 4;
  if (
    container.byteLength < minBytes ||
    !bytesEqualPrefix(container, BACKUP_CONTAINER_MAGIC)
  ) {
    throw new BackupFormatError('Decrypted backup payload container is malformed.');
  }

  const keyStart = BACKUP_CONTAINER_MAGIC.length;
  const keyEnd = keyStart + 32;
  const keyBytes = container.subarray(keyStart, keyEnd);
  const sourceDbKeyHex = bytesToHexKey(keyBytes);
  const zipBytes = container.slice(keyEnd);

  return { sourceDbKeyHex, zipBytes };
}

/**
 * Validates a single ZIP entry path against Zip-Slip / `..` traversal, unexpected filenames,
 * control characters, Windows drive letters, and symlink/encoded-path tricks.
 * Returns the resolved destination URI strictly inside `extractRootDir`.
 */
export function validateBackupArchiveEntryPath(
  rawEntryPath: string,
  extractRootDir: string
): string {
  const root = normalizeDir(extractRootDir);
  if (
    /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/.test(root) ||
    root.includes('\\') ||
    root.includes('..') ||
    root.includes('?') ||
    root.includes('#')
  ) {
    throw new BackupPathTraversalError('Unsafe backup extraction root directory.');
  }

  if (typeof rawEntryPath !== 'string' || rawEntryPath.trim().length === 0) {
    throw new BackupPathTraversalError('Backup archive contains an empty entry path.');
  }

  if (
    /[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/.test(rawEntryPath) ||
    rawEntryPath.includes('\\') ||
    rawEntryPath.includes('%') ||
    rawEntryPath.includes('?') ||
    rawEntryPath.includes('#') ||
    rawEntryPath.includes(':') ||
    rawEntryPath.startsWith('/') ||
    /^[A-Za-z]:/.test(rawEntryPath)
  ) {
    throw new BackupPathTraversalError(
      `Rejected unsafe archive entry path: ${rawEntryPath}`
    );
  }

  const trimmedTrailingSlash = rawEntryPath.replace(/\/+$/, '');
  if (trimmedTrailingSlash.length === 0) {
    throw new BackupPathTraversalError(
      `Rejected root archive entry path: ${rawEntryPath}`
    );
  }

  const segments = trimmedTrailingSlash.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('..')
    ) {
      throw new BackupPathTraversalError(
        `Rejected path-traversal archive entry: ${rawEntryPath}`
      );
    }
  }

  const normalizedRel = segments.join('/');
  const isAllowed =
    normalizedRel === 'docketpad.db' ||
    normalizedRel === 'backup_manifest.json' ||
    SAFE_MEDIA_FILE_REGEX.test(normalizedRel) ||
    SAFE_MEDIA_DIR_REGEX.test(normalizedRel);

  if (!isAllowed) {
    throw new BackupPathTraversalError(
      `Rejected unexpected archive entry outside backup allowlist: ${normalizedRel}`
    );
  }

  const resolvedUri = `${root}${normalizedRel}`;
  if (!resolvedUri.startsWith(root) || resolvedUri.includes('..')) {
    throw new BackupPathTraversalError(
      `Archive entry escapes extraction sandbox: ${rawEntryPath}`
    );
  }

  return resolvedUri;
}

/**
 * Validates the full entry list of a decrypted backup ZIP BEFORE extraction begins.
 */
export function validateBackupArchiveEntries(
  entries: readonly BackupArchiveEntryInfo[],
  extractRootDir: string
): readonly string[] {
  if (entries.length === 0) {
    throw new BackupFormatError('Backup archive is empty.');
  }
  if (entries.length > MAX_BACKUP_ARCHIVE_ENTRIES) {
    throw new BackupFormatError('Backup archive exceeds maximum safe entry count.');
  }

  let totalUncompressedBytes = 0;
  let hasDatabase = false;
  const resolvedPaths: string[] = [];

  for (const entry of entries) {
    const resolved = validateBackupArchiveEntryPath(entry.path, extractRootDir);
    if (typeof entry.size === 'number' && Number.isFinite(entry.size)) {
      if (entry.size < 0) {
        throw new BackupFormatError('Backup archive contains invalid negative entry size.');
      }
      totalUncompressedBytes += entry.size;
      if (totalUncompressedBytes > MAX_BACKUP_UNCOMPRESSED_BYTES) {
        throw new BackupFormatError(
          'Backup archive exceeds maximum safe uncompressed size.'
        );
      }
    }
    const clean = entry.path.replace(/\/+$/, '');
    if (clean === 'docketpad.db' && entry.isDirectory !== true) {
      hasDatabase = true;
    }
    resolvedPaths.push(resolved);
  }

  if (!hasDatabase) {
    throw new BackupFormatError(
      'Backup archive is missing the encrypted docketpad.db database.'
    );
  }

  return resolvedPaths;
}

async function copyDirectoryRecursive(
  srcDirUri: string,
  destDirUri: string,
  runtime: BackupRuntime,
  verifySourceSandboxRoot: string | null
): Promise<number> {
  const srcNormalized = normalizeDir(srcDirUri);
  const destNormalized = normalizeDir(destDirUri);
  const exists = await runtime.directoryExists(srcNormalized);
  if (!exists) {
    return 0;
  }

  await runtime.ensureDirectoryExists(destNormalized);
  const entries = await runtime.listDirectory(srcNormalized);
  let copiedFiles = 0;

  for (const entry of entries) {
    if (
      entry.name === '.' ||
      entry.name === '..' ||
      entry.name.includes('..') ||
      entry.name.includes('/') ||
      entry.name.includes('\\')
    ) {
      throw new BackupPathTraversalError(
        `Refusing unsafe directory entry during copy: ${entry.name}`
      );
    }

    if (verifySourceSandboxRoot !== null) {
      assertPathInsideSandbox(entry.uri, verifySourceSandboxRoot);
    }

    const destUri = `${destNormalized}${entry.name}`;
    if (entry.isDirectory) {
      copiedFiles += await copyDirectoryRecursive(
        entry.uri,
        destUri,
        runtime,
        verifySourceSandboxRoot
      );
    } else {
      await runtime.copyFile(entry.uri, destUri);
      copiedFiles += 1;
    }
  }

  return copiedFiles;
}

async function verifyExtractedDirectoryTree(
  dirUri: string,
  extractRootDir: string,
  runtime: BackupRuntime
): Promise<void> {
  const root = normalizeDir(extractRootDir);
  const normalized = normalizeDir(dirUri);
  const entries = await runtime.listDirectory(normalized);
  for (const entry of entries) {
    if (!entry.uri.startsWith(root)) {
      throw new BackupPathTraversalError(
        `Extracted file escaped sandbox root: ${entry.uri}`
      );
    }
    const relPath = entry.uri.slice(root.length);
    validateBackupArchiveEntryPath(relPath, root);
    if (entry.isDirectory) {
      await verifyExtractedDirectoryTree(entry.uri, root, runtime);
    }
  }
}

/**
 * Creates a portable, passphrase-encrypted `.dpbak` backup:
 * 1. Validates passphrase (>= 12 chars) and confirmation.
 * 2. Sweeps `/exports/` cache.
 * 3. Runs mandatory WAL checkpoint (`PRAGMA wal_checkpoint(TRUNCATE);`).
 * 4. Stages `docketpad.db` + sandboxed `docketpad_media/` inside `/exports/backup_staging/`.
 * 5. Zips staging directory, embeds the source SQLCipher key inside the AEAD payload,
 *    encrypts with PBKDF2-SHA256 (>= 100k) + AES-256-GCM, writes `DocketPad_Backup_[YYYY-MM-DD].dpbak`,
 *    and deletes staging/temp files immediately.
 */
export async function createEncryptedBackup(
  input: {
    readonly passphrase: string;
    readonly confirmation: string;
    readonly nowDate?: Date;
  },
  runtime: BackupRuntime
): Promise<CreateBackupResult> {
  validateBackupPassphrase(input.passphrase, input.confirmation);

  const cacheDir = runtime.exportCacheFs.cacheDirectory;
  const exportsDir = getExportCacheDir(cacheDir);
  const stagingDir = getBackupStagingDir(cacheDir);

  await purgeExportCache(runtime.exportCacheFs, {
    minAgeMs: 0,
    respectActiveShareGrace: false,
  });

  const token =
    runtime
      .generateToken()
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 16) || 'bak';
  const tempZipUri = `${exportsDir}DocketPad_Backup_stage_${token}.zip`;
  assertPathInsideExportCache(tempZipUri, cacheDir);

  const nowDate = input.nowDate ?? new Date();
  const dateYmd = formatBackupDateYmd(nowDate);
  const dpbakUri = buildBackupExportPath(cacheDir, dateYmd);
  const dpbakFilename = `DocketPad_Backup_${dateYmd}.dpbak`;

  let sourceKeyHex = '';
  let zipBytes: Uint8Array | null = null;
  let containerBytes: Uint8Array | null = null;

  registerActiveExportStagingDir(BACKUP_STAGING_SUBDIR);
  try {
    // Mandatory WAL checkpoint before reading SQLite .db file
    await runtime.checkpointDatabase();

    const dbExists = await runtime.fileExists(runtime.databaseFilePath);
    if (!dbExists) {
      throw new Error('Encrypted database file could not be located for backup.');
    }

    await runtime.ensureDirectoryExists(exportsDir);
    await runtime.deleteEntryIdempotent(stagingDir);
    await runtime.ensureDirectoryExists(stagingDir);

    const stagedDbUri = `${stagingDir}docketpad.db`;
    assertPathInsideExportCache(stagedDbUri, cacheDir);
    await runtime.copyFile(runtime.databaseFilePath, stagedDbUri);

    let photoCount = 0;
    if (runtime.documentDirectory) {
      const docRoot = normalizeDir(runtime.documentDirectory);
      const mediaSrcDir = `${docRoot}docketpad_media/`;
      const mediaDestDir = `${stagingDir}docketpad_media/`;
      assertPathInsideSandbox(mediaSrcDir, docRoot);
      assertPathInsideExportCache(mediaDestDir, cacheDir);
      photoCount = await copyDirectoryRecursive(
        mediaSrcDir,
        mediaDestDir,
        runtime,
        docRoot
      );
    }

    const createdAtIso = nowDate.toISOString();
    const manifestUri = `${stagingDir}backup_manifest.json`;
    assertPathInsideExportCache(manifestUri, cacheDir);
    await runtime.writeUtf8File(
      manifestUri,
      JSON.stringify({
        format: 'docketpad-backup',
        version: DPBAK_VERSION,
        createdAtIso,
        photoCount,
      })
    );

    await runtime.deleteEntryIdempotent(tempZipUri);
    await runtime.zipDirectory(stagingDir, tempZipUri);

    zipBytes = await runtime.readBinaryFile(tempZipUri);
    sourceKeyHex = await runtime.getSourceDatabaseKeyHex();
    containerBytes = wrapBackupContainer(zipBytes, sourceKeyHex);
    sourceKeyHex = '';
    zipBytes.fill(0);
    zipBytes = null;

    const encryptedBytes = await encryptBackupBytes(
      containerBytes,
      input.passphrase,
      (byteCount) => runtime.getRandomBytes(byteCount)
    );
    containerBytes.fill(0);
    containerBytes = null;

    await runtime.deleteEntryIdempotent(dpbakUri);
    await runtime.writeBinaryFile(dpbakUri, encryptedBytes);

    logger.info('Encrypted portable backup created', {
      photoCount,
      byteLength: encryptedBytes.byteLength,
    });

    return {
      fileUri: dpbakUri,
      filename: dpbakFilename,
      byteLength: encryptedBytes.byteLength,
      photoCount,
      createdAtIso,
    };
  } finally {
    unregisterActiveExportStagingDir(BACKUP_STAGING_SUBDIR);
    sourceKeyHex = '';
    if (zipBytes) {
      zipBytes.fill(0);
    }
    if (containerBytes) {
      containerBytes.fill(0);
    }
    await runtime.deleteEntryIdempotent(stagingDir).catch(() => undefined);
    await runtime.deleteEntryIdempotent(tempZipUri).catch(() => undefined);
  }
}

/**
 * Restores a `.dpbak` portable backup safely:
 * 1. Decrypts & verifies AES-256-GCM tag first (aborts safely on wrong passphrase or tamper).
 * 2. Validates ZIP entry paths against `../` traversal BEFORE extraction.
 * 3. Extracts inside `/exports/backup_restore_<token>/` and verifies extracted tree.
 * 4. Snapshots live DB + media for rollback, swaps in restored DB (deleting stale `-wal`/`-shm`)
 *    and media, and re-keys & re-opens the SQLCipher database onto this device's hardware key.
 */
export async function restoreEncryptedBackup(
  input: {
    readonly backupFileUri: string;
    readonly passphrase: string;
  },
  runtime: BackupRuntime
): Promise<RestoreBackupResult> {
  if (typeof input.passphrase !== 'string' || input.passphrase.length === 0) {
    throw new BackupPassphraseError('Enter your backup recovery passphrase.');
  }

  let encryptedBytes: Uint8Array | null = await runtime.readBinaryFile(
    input.backupFileUri
  );
  let containerBytes: Uint8Array | null = null;
  let zipBytes: Uint8Array | null = null;
  let sourceDbKeyHex = '';

  try {
    containerBytes = decryptBackupBytes(encryptedBytes, input.passphrase);
  } finally {
    encryptedBytes.fill(0);
    encryptedBytes = null;
  }
  try {
    const unwrapped = unwrapBackupContainer(containerBytes);
    sourceDbKeyHex = unwrapped.sourceDbKeyHex;
    zipBytes = unwrapped.zipBytes;
  } finally {
    containerBytes.fill(0);
    containerBytes = null;
  }

  const cacheDir = runtime.exportCacheFs.cacheDirectory;
  const exportsDir = getExportCacheDir(cacheDir);
  const token =
    runtime
      .generateToken()
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 16) || 'restore';
  const extractDirName = `backup_restore_${token}`;
  const rollbackDirName = `backup_rollback_${token}`;
  const tempZipUri = `${exportsDir}${extractDirName}.zip`;
  const extractDir = `${exportsDir}${extractDirName}/`;
  const rollbackDir = `${exportsDir}${rollbackDirName}/`;

  assertPathInsideExportCache(tempZipUri, cacheDir);
  assertPathInsideExportCache(extractDir, cacheDir);
  assertPathInsideExportCache(rollbackDir, cacheDir);

  let dbClosed = false;
  let rollbackPrepared = false;
  let restoredSuccessfully = false;

  registerActiveExportStagingDir(extractDirName);
  registerActiveExportStagingDir(rollbackDirName);
  try {
    await runtime.ensureDirectoryExists(exportsDir);
    await runtime.writeBinaryFile(tempZipUri, zipBytes);
    zipBytes.fill(0);
    zipBytes = null;

    // Mandatory pre-extraction Zip-Slip / traversal inspection
    const entries = await runtime.listZipEntries(tempZipUri);
    validateBackupArchiveEntries(entries, extractDir);

    await runtime.ensureDirectoryExists(extractDir);
    await runtime.unzipArchive(tempZipUri, extractDir);

    // Post-extraction verification on extracted tree
    await verifyExtractedDirectoryTree(extractDir, extractDir, runtime);

    const extractedDbUri = `${extractDir}docketpad.db`;
    if (!(await runtime.fileExists(extractedDbUri))) {
      throw new BackupFormatError(
        'Restored archive did not contain a valid docketpad.db file.'
      );
    }

    // Close active SQLCipher connection cleanly before touching live DB file
    await runtime.closeDatabase();
    dbClosed = true;

    const liveDbUri = runtime.databaseFilePath;
    const liveWalUri = `${liveDbUri}-wal`;
    const liveShmUri = `${liveDbUri}-shm`;

    // Stage rollback snapshot of existing live data so failure never leaves half-restored state
    await runtime.ensureDirectoryExists(rollbackDir);
    if (await runtime.fileExists(liveDbUri)) {
      await runtime.copyFile(liveDbUri, `${rollbackDir}docketpad.db`);
    }
    if (runtime.documentDirectory) {
      const docRoot = normalizeDir(runtime.documentDirectory);
      const liveMediaDir = `${docRoot}docketpad_media/`;
      assertPathInsideSandbox(liveMediaDir, docRoot);
      if (await runtime.directoryExists(liveMediaDir)) {
        await copyDirectoryRecursive(
          liveMediaDir,
          `${rollbackDir}docketpad_media/`,
          runtime,
          docRoot
        );
      }
    }
    rollbackPrepared = true;

    // Swap in restored database and remove stale WAL/SHM sidecar files
    await runtime.deleteEntryIdempotent(liveWalUri);
    await runtime.deleteEntryIdempotent(liveShmUri);
    await runtime.deleteEntryIdempotent(liveDbUri);
    await runtime.copyFile(extractedDbUri, liveDbUri);

    // Replace sandboxed media folder
    let restoredPhotoCount = 0;
    if (runtime.documentDirectory) {
      const docRoot = normalizeDir(runtime.documentDirectory);
      const liveMediaDir = `${docRoot}docketpad_media/`;
      const extractedMediaDir = `${extractDir}docketpad_media/`;
      assertPathInsideSandbox(liveMediaDir, docRoot);
      await runtime.deleteEntryIdempotent(liveMediaDir);
      if (await runtime.directoryExists(extractedMediaDir)) {
        restoredPhotoCount = await copyDirectoryRecursive(
          extractedMediaDir,
          liveMediaDir,
          runtime,
          null
        );
      }
    }

    // Re-key restored DB onto this device's SecureStore key and reopen cleanly
    await runtime.rekeyAndReopenDatabase(sourceDbKeyHex);
    restoredSuccessfully = true;

    logger.info('Encrypted portable backup restored', {
      restoredPhotoCount,
    });

    return {
      restoredPhotoCount,
      rekeyed: true,
      restoredAtIso: new Date().toISOString(),
    };
  } catch (err) {
    if (rollbackPrepared && !restoredSuccessfully) {
      try {
        const liveDbUri = runtime.databaseFilePath;
        await runtime.deleteEntryIdempotent(`${liveDbUri}-wal`);
        await runtime.deleteEntryIdempotent(`${liveDbUri}-shm`);
        if (await runtime.fileExists(`${rollbackDir}docketpad.db`)) {
          await runtime.deleteEntryIdempotent(liveDbUri);
          await runtime.copyFile(`${rollbackDir}docketpad.db`, liveDbUri);
        }
        if (runtime.documentDirectory) {
          const docRoot = normalizeDir(runtime.documentDirectory);
          const liveMediaDir = `${docRoot}docketpad_media/`;
          assertPathInsideSandbox(liveMediaDir, docRoot);
          await runtime.deleteEntryIdempotent(liveMediaDir);
          if (await runtime.directoryExists(`${rollbackDir}docketpad_media/`)) {
            await copyDirectoryRecursive(
              `${rollbackDir}docketpad_media/`,
              liveMediaDir,
              runtime,
              null
            );
          }
        }
        const currentKey = await runtime.getSourceDatabaseKeyHex();
        await runtime.rekeyAndReopenDatabase(currentKey);
      } catch {
        // Primary restore error still surfaces to user.
      }
    } else if (dbClosed && !restoredSuccessfully) {
      try {
        const currentKey = await runtime.getSourceDatabaseKeyHex();
        await runtime.rekeyAndReopenDatabase(currentKey);
      } catch {
        // Ignore secondary reopen error.
      }
    }
    throw err;
  } finally {
    unregisterActiveExportStagingDir(extractDirName);
    unregisterActiveExportStagingDir(rollbackDirName);
    sourceDbKeyHex = '';
    if (zipBytes) {
      zipBytes.fill(0);
    }
    await runtime.deleteEntryIdempotent(tempZipUri).catch(() => undefined);
    await runtime.deleteEntryIdempotent(extractDir).catch(() => undefined);
    await runtime.deleteEntryIdempotent(rollbackDir).catch(() => undefined);
  }
}
