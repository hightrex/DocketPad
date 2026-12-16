/**
 * Temp Export Cache Auto-Purge (`/exports/` inside `FileSystem.cacheDirectory`).
 * Pure TypeScript with injectable `ExportCacheFileSystem` (zero Expo native imports)
 * so unit tests can verify cold-launch, background, and pre-export cache sweeping against real files.
 *
 * Lifecycle Rules:
 * - All shareable PDFs are written strictly to `<cacheDirectory>/exports/`.
 * - Stale `.pdf` and temp export files are swept on:
 *   1. Cold app launch (`respectActiveShareGrace: false`)
 *   2. `AppState` transitioning to `background` (`respectActiveShareGrace: true`)
 *   3. Right before generating a new export (`respectActiveShareGrace: false`)
 * - NEVER delete the PDF immediately when `Sharing.shareAsync()` resolves, because Android
 *   share targets (WhatsApp, Gmail) may still be reading the attachment URI asynchronously.
 */

import { SandboxViolationError } from '../media/photoSandbox';
import { logger } from './logger';

export const EXPORT_CACHE_SUBDIR = 'exports';
export const BACKUP_STAGING_SUBDIR = 'backup_staging';
export const BAS_STAGING_DIR_PREFIX = 'docketpad_bas_stage_';
export const BACKGROUND_SHARE_GRACE_MS = 60_000;

export interface ExportCacheFileEntry {
  readonly name: string;
  readonly uri: string;
  readonly modificationTimeMs?: number | null;
  readonly isDirectory?: boolean;
}

export interface ExportCacheFileSystem {
  readonly cacheDirectory: string | null;
  ensureDirectoryExists(dirUri: string): Promise<void>;
  directoryExists(dirUri: string): Promise<boolean>;
  listDirectoryFiles(dirUri: string): Promise<readonly ExportCacheFileEntry[]>;
  deleteFileIdempotent(uri: string): Promise<void>;
}

export interface PurgeExportCacheOptions {
  readonly minAgeMs?: number;
  readonly nowMs?: number;
  readonly respectActiveShareGrace?: boolean;
}

export interface PurgeExportCacheResult {
  readonly sweptCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
}

let lastShareHandoffStartedAtMs: number | null = null;
const activeExportStagingDirs = new Set<string>();

function normalizeStagingDirName(name: string): string {
  return name.replace(/\/+$/, '').trim().toLowerCase();
}

/**
 * Marks a staging directory inside `/exports/` (e.g. `docketpad_bas_stage_<token>`, `backup_staging`)
 * as actively in-flight so concurrent background sweeps never delete it mid-export, while orphaned
 * staging directories from crashed runs are swept cleanly once unregistered or on cold launch.
 */
export function registerActiveExportStagingDir(dirName: string): void {
  const normalized = normalizeStagingDirName(dirName);
  if (normalized.length > 0) {
    activeExportStagingDirs.add(normalized);
  }
}

export function unregisterActiveExportStagingDir(dirName: string): void {
  const normalized = normalizeStagingDirName(dirName);
  if (normalized.length > 0) {
    activeExportStagingDirs.delete(normalized);
  }
}

/**
 * Records that an OS share sheet handoff just began so an immediate `AppState -> background`
 * transition (e.g. switching to WhatsApp/Gmail) does not yank the attachment out from under the target app.
 */
export function markShareHandoffStarted(nowMs: number = Date.now()): void {
  lastShareHandoffStartedAtMs = nowMs;
}

export function getLastShareHandoffMs(): number | null {
  return lastShareHandoffStartedAtMs;
}

export function resetShareHandoffState(): void {
  lastShareHandoffStartedAtMs = null;
  activeExportStagingDirs.clear();
}

function normalizeCacheDir(cacheDirectory: string | null): string {
  if (!cacheDirectory || cacheDirectory.trim().length === 0) {
    throw new SandboxViolationError(
      'App cacheDirectory is unavailable; refusing to touch temp export cache.'
    );
  }
  return cacheDirectory.endsWith('/') ? cacheDirectory : `${cacheDirectory}/`;
}

function hasUnsafeBaseTokens(uri: string): boolean {
  return (
    /[\u0000-\u001F\u007F]/.test(uri) ||
    uri.includes('\\') ||
    uri.includes('..') ||
    uri.includes('?') ||
    uri.includes('#')
  );
}

function hasUnsafeRelativeTokens(rel: string): boolean {
  return hasUnsafeBaseTokens(rel) || rel.includes('%');
}

/**
 * Resolves the dedicated `/exports/` directory inside `cacheDirectory`.
 */
export function getExportCacheDir(cacheDirectory: string | null): string {
  const base = normalizeCacheDir(cacheDirectory);
  if (hasUnsafeBaseTokens(base)) {
    throw new SandboxViolationError(
      'Invalid cacheDirectory path for temp export cache.'
    );
  }
  return `${base}${EXPORT_CACHE_SUBDIR}/`;
}

/**
 * Verifies a target file URI sits strictly inside `<cacheDirectory>/exports/` with no traversal.
 */
export function assertPathInsideExportCache(
  targetUri: string,
  cacheDirectory: string | null
): void {
  const exportsDir = getExportCacheDir(cacheDirectory);
  if (
    hasUnsafeBaseTokens(targetUri) ||
    !targetUri.startsWith(exportsDir) ||
    hasUnsafeRelativeTokens(targetUri.slice(exportsDir.length))
  ) {
    throw new SandboxViolationError(
      `Refusing temp export path outside /exports/ cache: ${targetUri}`
    );
  }
}

/**
 * Builds a sanitized, collision-resistant PDF export path strictly inside `<cacheDirectory>/exports/`.
 */
export function buildExportPdfPath(
  cacheDirectory: string | null,
  docNumber: string,
  uniqueToken: string
): string {
  const exportsDir = getExportCacheDir(cacheDirectory);
  const safeDoc =
    docNumber
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'Document';
  const safeToken =
    uniqueToken.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'export';
  const targetUri = `${exportsDir}DocketPad_${safeDoc}_${safeToken}.pdf`;
  assertPathInsideExportCache(targetUri, cacheDirectory);
  return targetUri;
}

/**
 * Resolves the dedicated `/exports/backup_staging/` staging directory inside `cacheDirectory`.
 */
export function getBackupStagingDir(cacheDirectory: string | null): string {
  const exportsDir = getExportCacheDir(cacheDirectory);
  const stagingDir = `${exportsDir}${BACKUP_STAGING_SUBDIR}/`;
  assertPathInsideExportCache(stagingDir, cacheDirectory);
  return stagingDir;
}

/**
 * Builds the sanitized `.dpbak` export path strictly inside `<cacheDirectory>/exports/`.
 */
export function buildBackupExportPath(
  cacheDirectory: string | null,
  dateYmd: string
): string {
  const exportsDir = getExportCacheDir(cacheDirectory);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateYmd)
    ? dateYmd
    : dateYmd.replace(/[^0-9-]/g, '').slice(0, 10) || 'backup';
  const targetUri = `${exportsDir}DocketPad_Backup_${safeDate}.dpbak`;
  assertPathInsideExportCache(targetUri, cacheDirectory);
  return targetUri;
}

function isExportArtifactFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.pdf') ||
    lower.endsWith('.zip') ||
    lower.endsWith('.dpbak') ||
    lower.endsWith('.csv') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.html') ||
    lower.startsWith('docketpad_')
  );
}

function isExportStagingDirectory(name: string): boolean {
  const lower = normalizeStagingDirName(name);
  return (
    lower === BACKUP_STAGING_SUBDIR ||
    lower.startsWith('backup_restore_') ||
    lower.startsWith('backup_rollback_') ||
    lower.startsWith(BAS_STAGING_DIR_PREFIX)
  );
}

/**
 * Sweeps stale `.pdf`, `.zip`, `.dpbak`, and temp staging artifacts from `<cacheDirectory>/exports/`
 * as well as orphaned `<cacheDirectory>/Print/` render files left behind by `expo-print`.
 */
export async function purgeExportCache(
  fs: ExportCacheFileSystem,
  options: PurgeExportCacheOptions = {}
): Promise<PurgeExportCacheResult> {
  if (!fs.cacheDirectory || fs.cacheDirectory.trim().length === 0) {
    return { sweptCount: 0, skippedCount: 0, failedCount: 0 };
  }

  const baseCache = normalizeCacheDir(fs.cacheDirectory);
  if (hasUnsafeBaseTokens(baseCache)) {
    throw new SandboxViolationError(
      'Invalid cacheDirectory path for temp export cache.'
    );
  }

  const candidateDirs = [
    `${baseCache}${EXPORT_CACHE_SUBDIR}/`,
    `${baseCache}Print/`,
  ];

  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = Math.max(0, options.minAgeMs ?? 0);
  const shareGraceActive =
    options.respectActiveShareGrace === true &&
    lastShareHandoffStartedAtMs !== null &&
    nowMs - lastShareHandoffStartedAtMs < BACKGROUND_SHARE_GRACE_MS;

  let sweptCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const dirUri of candidateDirs) {
    const exists = await fs.directoryExists(dirUri);
    if (!exists) {
      continue;
    }

    const entries = await fs.listDirectoryFiles(dirUri);
    for (const entry of entries) {
      if (
        hasUnsafeBaseTokens(entry.uri) ||
        !entry.uri.startsWith(dirUri) ||
        hasUnsafeRelativeTokens(entry.uri.slice(dirUri.length))
      ) {
        skippedCount += 1;
        continue;
      }

      if (entry.isDirectory) {
        if (
          !isExportStagingDirectory(entry.name) ||
          activeExportStagingDirs.has(normalizeStagingDirName(entry.name))
        ) {
          skippedCount += 1;
          continue;
        }
        // Orphaned staging folders are never shared externally; always sweep them immediately.
        try {
          await fs.deleteFileIdempotent(entry.uri);
          sweptCount += 1;
        } catch {
          failedCount += 1;
        }
        continue;
      }

      if (!isExportArtifactFile(entry.name)) {
        skippedCount += 1;
        continue;
      }

      const modTime = entry.modificationTimeMs;
      const fileAgeMs =
        typeof modTime === 'number' && Number.isFinite(modTime)
          ? Math.max(0, nowMs - modTime)
          : null;

      if (shareGraceActive) {
        // During active share handoff, preserve just-created attachments (< 60s old) so Android Gmail/WhatsApp
        // can finish reading them, while sweeping older stale PDFs immediately.
        if (fileAgeMs === null || fileAgeMs < BACKGROUND_SHARE_GRACE_MS) {
          skippedCount += 1;
          continue;
        }
      } else if (minAgeMs > 0 && fileAgeMs !== null && fileAgeMs < minAgeMs) {
        skippedCount += 1;
        continue;
      }

      try {
        await fs.deleteFileIdempotent(entry.uri);
        sweptCount += 1;
      } catch {
        failedCount += 1;
      }
    }
  }

  logger.info('Temp export cache purge completed', {
    sweptCount,
    skippedCount,
    failedCount,
  });

  return { sweptCount, skippedCount, failedCount };
}
