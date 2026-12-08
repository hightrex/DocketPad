/**
 * Native Expo FileSystem adapter for `/exports/` temp PDF cache auto-purge.
 */

import * as FileSystem from 'expo-file-system';

import {
  purgeExportCache,
  type ExportCacheFileEntry,
  type ExportCacheFileSystem,
  type PurgeExportCacheResult,
} from './cachePurge';

export type ExportCachePurgeTrigger = 'cold_launch' | 'background' | 'pre_export';

export const expoExportCacheFileSystem: ExportCacheFileSystem = {
  get cacheDirectory(): string | null {
    return FileSystem.cacheDirectory;
  },

  async ensureDirectoryExists(dirUri: string): Promise<void> {
    await FileSystem.makeDirectoryAsync(dirUri, { intermediates: true });
  },

  async directoryExists(dirUri: string): Promise<boolean> {
    const info = await FileSystem.getInfoAsync(dirUri);
    return info.exists && info.isDirectory;
  },

  async listDirectoryFiles(
    dirUri: string
  ): Promise<readonly ExportCacheFileEntry[]> {
    const normalizedDir = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
    const names = await FileSystem.readDirectoryAsync(normalizedDir);
    const entries: ExportCacheFileEntry[] = [];

    for (const name of names) {
      const uri = `${normalizedDir}${name}`;
      const info = await FileSystem.getInfoAsync(uri);
      if (info.exists) {
        const modMs =
          typeof info.modificationTime === 'number' &&
          Number.isFinite(info.modificationTime)
            ? Math.round(info.modificationTime * 1000)
            : null;
        entries.push({
          name,
          uri,
          modificationTimeMs: modMs,
          isDirectory: Boolean(info.isDirectory),
        });
      }
    }
    return entries;
  },

  async deleteFileIdempotent(uri: string): Promise<void> {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  },
};

/**
 * Runs the appropriate `/exports/` cleanup sweep for cold app launch, backgrounding, or pre-export.
 */
export async function purgeExpoExportCache(
  trigger: ExportCachePurgeTrigger
): Promise<PurgeExportCacheResult> {
  if (trigger === 'background') {
    return purgeExportCache(expoExportCacheFileSystem, {
      minAgeMs: 0,
      respectActiveShareGrace: true,
    });
  }
  return purgeExportCache(expoExportCacheFileSystem, {
    minAgeMs: 0,
    respectActiveShareGrace: false,
  });
}
