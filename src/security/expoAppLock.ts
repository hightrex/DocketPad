/**
 * Native Expo LocalAuthentication adapter for Optional Biometric App Lock.
 */

import * as LocalAuthentication from 'expo-local-authentication';

import {
  authenticateForAppUnlock,
  canEnableBiometricAppLock,
  type AppLockAuthAdapter,
  type AppLockAuthenticateOptions,
  type AppLockAuthResult,
} from './appLock';

export const expoAppLockAdapter: AppLockAuthAdapter = {
  hasHardwareAsync(): Promise<boolean> {
    return LocalAuthentication.hasHardwareAsync();
  },
  isEnrolledAsync(): Promise<boolean> {
    return LocalAuthentication.isEnrolledAsync();
  },
  getEnrolledLevelAsync(): Promise<number> {
    return LocalAuthentication.getEnrolledLevelAsync();
  },
  async authenticateAsync(options: AppLockAuthenticateOptions) {
    const res = await LocalAuthentication.authenticateAsync({
      promptMessage: options.promptMessage,
      cancelLabel: options.cancelLabel,
      fallbackLabel: options.fallbackLabel,
      disableDeviceFallback: options.disableDeviceFallback,
    });
    return {
      success: res.success,
      error: res.success ? undefined : res.error,
    };
  },
};

export function checkExpoAppLockAvailability(): Promise<{
  readonly supported: boolean;
  readonly reason?: string;
}> {
  return canEnableBiometricAppLock(expoAppLockAdapter);
}

export function promptExpoAppUnlock(
  promptMessage?: string
): Promise<AppLockAuthResult> {
  return authenticateForAppUnlock(expoAppLockAdapter, promptMessage);
}
