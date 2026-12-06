/**
 * Pure security utilities safe for Node/Jest imports.
 * For hardware-backed `expo-secure-store` + `expo-crypto` key retrieval, import from `./dbKey`.
 */

export {
  assertValidHexKey,
  buildRawHexKeyPragma,
  bytesToHexKey,
  EXPECTED_KEY_BYTE_LENGTH,
  EXPECTED_KEY_HEX_LENGTH,
  resolveOrCreateHexKey,
  type KeyStoreAdapter,
  type RandomBytesProvider,
} from './keyValidator';
export {
  logger,
  REDACTED_TOKEN,
  sanitizeLogContext,
  scrubPiiString,
  type ForbiddenPiiFields,
  type SafeLogContext,
  type SafeLogPrimitive,
} from './logger';
export {
  syncAppSwitcherPrivacyGuard,
  type ScreenCaptureController,
} from './screenPrivacy';
export {
  assertPathInsideExportCache,
  BACKGROUND_SHARE_GRACE_MS,
  buildExportPdfPath,
  EXPORT_CACHE_SUBDIR,
  getExportCacheDir,
  getLastShareHandoffMs,
  markShareHandoffStarted,
  purgeExportCache,
  resetShareHandoffState,
  type ExportCacheFileEntry,
  type ExportCacheFileSystem,
  type PurgeExportCacheOptions,
  type PurgeExportCacheResult,
} from './cachePurge';
