/**
 * Native Expo runtime adapter for on-device A4 PDF rendering (`expo-print`)
 * and OS Share Handoff (`expo-sharing`).
 *
 * Security rule: NEVER delete the PDF right after `Sharing.shareAsync()` resolves,
 * as Android share targets (WhatsApp, Gmail) may still be reading the attachment asynchronously.
 */

import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';

import { markShareHandoffStarted } from '../security/cachePurge';
import { expoExportCacheFileSystem } from '../security/expoCachePurge';
import type { PdfGeneratorRuntime } from './generator';

export const expoPdfGeneratorRuntime: PdfGeneratorRuntime = {
  get documentDirectory(): string | null {
    return FileSystem.documentDirectory;
  },

  exportCacheFs: expoExportCacheFileSystem,

  generateToken(): string {
    return Crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  },

  async readFileAsBase64(uri: string): Promise<string> {
    return FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
  },

  async printHtmlToPdfFile(
    html: string,
    options: { readonly width: number; readonly height: number }
  ): Promise<{ readonly uri: string }> {
    const result = await Print.printToFileAsync({
      html,
      width: options.width,
      height: options.height,
      base64: false,
    });
    return { uri: result.uri };
  },

  async moveFile(fromUri: string, toUri: string): Promise<void> {
    await FileSystem.moveAsync({ from: fromUri, to: toUri });
  },

  async deleteFileIdempotent(uri: string): Promise<void> {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  },
};

/**
 * Hands off a generated PDF inside `/exports/` to the native OS share sheet (`expo-sharing`).
 * Records share-handoff timestamp so immediate backgrounding preserves the attachment
 * while Android WhatsApp/Gmail reads it. Does NOT delete the PDF upon resolve.
 */
export async function shareGeneratedPdf(
  fileUri: string,
  dialogTitle: string
): Promise<void> {
  const available = await Sharing.isAvailableAsync();
  if (!available) {
    throw new Error('Native OS file sharing is unavailable on this device.');
  }
  markShareHandoffStarted();
  await Sharing.shareAsync(fileUri, {
    mimeType: 'application/pdf',
    UTI: 'com.adobe.pdf',
    dialogTitle,
  });
}
