/**
 * Native Expo FileSystem & LocalAuthentication adapters for On-Glass Signature Kiosk Mode.
 */

import * as Crypto from 'expo-crypto';
import * as FileSystem from 'expo-file-system';
import * as LocalAuthentication from 'expo-local-authentication';

import type {
  BiometricUnlockAdapter,
  SignatureSandboxRuntime,
} from './signatureSandbox';

export const expoSignatureSandboxRuntime: SignatureSandboxRuntime = {
  get documentDirectory(): string | null {
    return FileSystem.documentDirectory;
  },

  generateId(): string {
    return Crypto.randomUUID().replace(/-/g, '');
  },

  async ensureDirectoryExists(dirUri: string): Promise<void> {
    await FileSystem.makeDirectoryAsync(dirUri, { intermediates: true });
  },

  async writeBase64File(targetUri: string, base64: string): Promise<void> {
    await FileSystem.writeAsStringAsync(targetUri, base64, {
      encoding: FileSystem.EncodingType.Base64,
    });
  },

  async deleteFileIdempotent(uri: string): Promise<void> {
    await FileSystem.deleteAsync(uri, { idempotent: true });
  },
};

export const expoBiometricUnlockAdapter: BiometricUnlockAdapter = {
  async isAvailableAsync(): Promise<boolean> {
    const [isEnrolled, enrolledLevel] = await Promise.all([
      LocalAuthentication.isEnrolledAsync(),
      LocalAuthentication.getEnrolledLevelAsync(),
    ]);
    return isEnrolled || enrolledLevel > 0;
  },

  async authenticateAsync(promptMessage: string): Promise<boolean> {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage,
      cancelLabel: 'Cancel',
      disableDeviceFallback: false,
    });
    return result.success === true;
  },
};
