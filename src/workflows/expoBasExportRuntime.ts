/**
 * Native Expo + `react-native-zip-archive` runtime adapter for Formula-Safe BAS ZIP Export.
 * Uses native OS file copy and native C/Java streaming ZIP compression without loading photo batches into JS memory.
 */

import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { zip } from 'react-native-zip-archive';

import type { DocketPadRepositories } from '../db';
import {
  exportBasZipForRepositories,
  type BasPeriodSelection,
  type BasZipExportResult,
  type BasZipExportRuntime,
} from '../domain/basExport';
import { expoPdfGeneratorRuntime } from '../pdf/expoPdfRuntime';
import { markShareHandoffStarted } from '../security/cachePurge';

export const expoBasZipExportRuntime: BasZipExportRuntime = {
  pdfRuntime: expoPdfGeneratorRuntime,

  async ensureDirectoryExists(dirUri: string): Promise<void> {
    await FileSystem.makeDirectoryAsync(dirUri, { intermediates: true });
  },

  async writeUtf8File(fileUri: string, content: string): Promise<void> {
    await FileSystem.writeAsStringAsync(fileUri, content, {
      encoding: FileSystem.EncodingType.UTF8,
    });
  },

  async copyFile(fromUri: string, toUri: string): Promise<void> {
    await FileSystem.copyAsync({ from: fromUri, to: toUri });
  },

  async moveFile(fromUri: string, toUri: string): Promise<void> {
    await FileSystem.moveAsync({ from: fromUri, to: toUri });
  },

  async deleteEntryIdempotent(uri: string): Promise<void> {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  },

  async zipDirectory(sourceDirUri: string, targetZipUri: string): Promise<void> {
    const decodeUriPath = (uri: string): string =>
      uri.startsWith('file://') ? decodeURIComponent(uri.slice(7)) : uri;
    await zip(decodeUriPath(sourceDirUri), decodeUriPath(targetZipUri));
  },
};

/**
 * Loads all encrypted SQLite records for the selected BAS period and builds `DocketPad_BAS_[Period].zip`.
 */
export async function generateBasZipFromRepositories(
  repos: DocketPadRepositories,
  period: BasPeriodSelection,
  runtime: BasZipExportRuntime = expoBasZipExportRuntime
): Promise<BasZipExportResult> {
  return exportBasZipForRepositories(repos, period, runtime);
}

/**
 * Shares `DocketPad_BAS_[Period].zip` via `expo-sharing` while preserving the file during OS handoff.
 */
export async function shareBasZipArchive(
  zipUri: string,
  dialogTitle: string
): Promise<void> {
  const available = await Sharing.isAvailableAsync();
  if (!available) {
    throw new Error('Native OS file sharing is unavailable on this device.');
  }
  const normalizedUri = zipUri.startsWith('file://') ? zipUri : `file://${zipUri}`;
  markShareHandoffStarted();
  await Sharing.shareAsync(normalizedUri, {
    mimeType: 'application/zip',
    UTI: 'public.zip-archive',
    dialogTitle,
  });
}
