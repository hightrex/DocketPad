/**
 * Native Expo runtime adapter for Portable Passphrase-Encrypted `.dpbak` Backups & Restore.
 */

import * as Crypto from 'expo-crypto';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import * as Sharing from 'expo-sharing';
import { listContents, unzip, zip } from 'react-native-zip-archive';

import {
  checkpointEncryptedDatabase,
  closeEncryptedDatabase,
  getEncryptedDatabasePath,
  rekeyAndReopenRestoredDatabase,
} from '../db/client';
import { base64ToBytes, bytesToBase64 } from '../media/jpegExifStripper';
import {
  createEncryptedBackup,
  restoreEncryptedBackup,
  type BackupArchiveEntryInfo,
  type BackupDirectoryEntry,
  type BackupRuntime,
  type CreateBackupResult,
  type RestoreBackupResult,
} from './backup';
import { markShareHandoffStarted } from './cachePurge';
import { getOrCreateDatabaseKey } from './dbKey';
import { expoExportCacheFileSystem } from './expoCachePurge';

const LAST_BACKUP_TIMESTAMP_KEY = 'docketpad.last_backup_at.v1';
const SECURE_STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function toFsFileUri(rawPathOrUri: string): string {
  if (
    rawPathOrUri.startsWith('file://') ||
    rawPathOrUri.startsWith('content://')
  ) {
    return rawPathOrUri;
  }
  return `file://${encodeURI(rawPathOrUri)}`;
}

function toNativePath(fileUri: string): string {
  return fileUri.startsWith('file://')
    ? decodeURIComponent(fileUri.slice(7))
    : fileUri;
}

export const expoBackupRuntime: BackupRuntime = {
  get documentDirectory(): string | null {
    return FileSystem.documentDirectory;
  },

  get databaseFilePath(): string {
    return toFsFileUri(getEncryptedDatabasePath());
  },

  exportCacheFs: expoExportCacheFileSystem,

  generateToken(): string {
    return Crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  },

  getRandomBytes(byteCount: number): Promise<Uint8Array> {
    return Crypto.getRandomBytesAsync(byteCount);
  },

  getSourceDatabaseKeyHex(): Promise<string> {
    return getOrCreateDatabaseKey();
  },

  checkpointDatabase(): Promise<void> {
    return checkpointEncryptedDatabase();
  },

  closeDatabase(): Promise<void> {
    return closeEncryptedDatabase();
  },

  async rekeyAndReopenDatabase(sourceHexKey: string): Promise<void> {
    const targetHexKey = await getOrCreateDatabaseKey();
    await rekeyAndReopenRestoredDatabase(
      sourceHexKey,
      targetHexKey,
      FileSystem.documentDirectory
    );
  },

  async fileExists(uri: string): Promise<boolean> {
    const info = await FileSystem.getInfoAsync(toFsFileUri(uri));
    return info.exists && !info.isDirectory;
  },

  async directoryExists(uri: string): Promise<boolean> {
    const info = await FileSystem.getInfoAsync(toFsFileUri(uri));
    return info.exists && Boolean(info.isDirectory);
  },

  async ensureDirectoryExists(dirUri: string): Promise<void> {
    await FileSystem.makeDirectoryAsync(toFsFileUri(dirUri), {
      intermediates: true,
    });
  },

  async listDirectory(dirUri: string): Promise<readonly BackupDirectoryEntry[]> {
    const normalized = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
    const names = await FileSystem.readDirectoryAsync(toFsFileUri(normalized));
    const entries: BackupDirectoryEntry[] = [];
    for (const name of names) {
      const uri = `${normalized}${name}`;
      const info = await FileSystem.getInfoAsync(toFsFileUri(uri));
      if (info.exists) {
        entries.push({
          name,
          uri,
          isDirectory: Boolean(info.isDirectory),
        });
      }
    }
    return entries;
  },

  async copyFile(fromUri: string, toUri: string): Promise<void> {
    await FileSystem.copyAsync({
      from: toFsFileUri(fromUri),
      to: toFsFileUri(toUri),
    });
  },

  async moveFile(fromUri: string, toUri: string): Promise<void> {
    await FileSystem.moveAsync({
      from: toFsFileUri(fromUri),
      to: toFsFileUri(toUri),
    });
  },

  async writeUtf8File(fileUri: string, content: string): Promise<void> {
    await FileSystem.writeAsStringAsync(toFsFileUri(fileUri), content, {
      encoding: FileSystem.EncodingType.UTF8,
    });
  },

  async readBinaryFile(fileUri: string): Promise<Uint8Array> {
    const base64 = await FileSystem.readAsStringAsync(toFsFileUri(fileUri), {
      encoding: FileSystem.EncodingType.Base64,
    });
    return base64ToBytes(base64);
  },

  async writeBinaryFile(fileUri: string, bytes: Uint8Array): Promise<void> {
    await FileSystem.writeAsStringAsync(
      toFsFileUri(fileUri),
      bytesToBase64(bytes),
      { encoding: FileSystem.EncodingType.Base64 }
    );
  },

  async deleteEntryIdempotent(uri: string): Promise<void> {
    await FileSystem.deleteAsync(toFsFileUri(uri), { idempotent: true });
  },

  async zipDirectory(sourceDirUri: string, targetZipUri: string): Promise<void> {
    await zip(toNativePath(sourceDirUri), toNativePath(targetZipUri));
  },

  async listZipEntries(zipUri: string): Promise<readonly BackupArchiveEntryInfo[]> {
    const entries = await listContents(toNativePath(zipUri));
    return entries.map((e) => ({
      path: e.path,
      size: e.size,
      isDirectory: e.isDirectory,
    }));
  },

  async unzipArchive(zipUri: string, targetDirUri: string): Promise<void> {
    await unzip(toNativePath(zipUri), toNativePath(targetDirUri));
  },
};

export async function getLastBackupTimestampAsync(): Promise<string | null> {
  return SecureStore.getItemAsync(
    LAST_BACKUP_TIMESTAMP_KEY,
    SECURE_STORE_OPTIONS
  );
}

export async function setLastBackupTimestampAsync(iso: string): Promise<void> {
  await SecureStore.setItemAsync(
    LAST_BACKUP_TIMESTAMP_KEY,
    iso,
    SECURE_STORE_OPTIONS
  );
}

/**
 * Builds `DocketPad_Backup_[YYYY-MM-DD].dpbak` inside `/exports/` and opens `expo-sharing`.
 */
export async function exportAndShareEncryptedBackup(
  passphrase: string,
  confirmation: string
): Promise<CreateBackupResult> {
  const result = await createEncryptedBackup(
    { passphrase, confirmation },
    expoBackupRuntime
  );

  const available = await Sharing.isAvailableAsync();
  if (!available) {
    throw new Error('Native OS file sharing is unavailable on this device.');
  }

  markShareHandoffStarted();
  await Sharing.shareAsync(result.fileUri, {
    mimeType: 'application/octet-stream',
    UTI: 'public.data',
    dialogTitle: `Save ${result.filename} to iCloud / Google Drive`,
  });

  await setLastBackupTimestampAsync(result.createdAtIso);

  return result;
}

/**
 * Opens the OS document picker so the user can choose a `.dpbak` backup file.
 */
export async function pickBackupFileAsync(): Promise<{
  readonly uri: string;
  readonly name: string;
} | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: '*/*',
    copyToCacheDirectory: true,
    multiple: false,
  });

  if (result.canceled || !result.assets || result.assets.length === 0) {
    return null;
  }

  const asset = result.assets[0];
  if (!asset) {
    return null;
  }

  return {
    uri: asset.uri,
    name: asset.name ?? 'DocketPad_Backup.dpbak',
  };
}

/**
 * Restores a selected `.dpbak` file using the user's recovery passphrase.
 */
export async function restoreFromEncryptedBackup(
  backupFileUri: string,
  passphrase: string
): Promise<RestoreBackupResult> {
  return restoreEncryptedBackup({ backupFileUri, passphrase }, expoBackupRuntime);
}
