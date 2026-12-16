/**
 * Optional Biometric App Lock Logic (Pure TypeScript, Zero Expo Imports).
 * Supports FaceID / TouchID / device PIN / passcode fallback via injectable `AppLockAuthAdapter`.
 */

export interface AppLockAuthenticateOptions {
  readonly promptMessage: string;
  readonly cancelLabel: string;
  readonly fallbackLabel?: string;
  readonly disableDeviceFallback: boolean;
}

export interface AppLockAuthenticateResponse {
  readonly success: boolean;
  readonly error?: string;
}

export interface AppLockAuthAdapter {
  hasHardwareAsync(): Promise<boolean>;
  isEnrolledAsync(): Promise<boolean>;
  getEnrolledLevelAsync(): Promise<number>;
  authenticateAsync(
    options: AppLockAuthenticateOptions
  ): Promise<AppLockAuthenticateResponse>;
}

export interface AppLockAuthResult {
  readonly unlocked: boolean;
  readonly errorMessage: string | null;
  readonly deviceAuthUnavailable?: boolean;
}

export const DEFAULT_APP_LOCK_PROMPT = 'Unlock DocketPad Vault';

/**
 * Determines whether the app should enter the locked state during an `AppState` transition.
 * - Locks when transitioning to `background` so returning from background always starts locked.
 * - Also locks on `background -> active` resume if not already locked.
 * - Does NOT re-lock on `active <-> inactive` transitions so native FaceID / Share sheets do not loop.
 */
export function shouldLockOnAppStateChange(
  prevState: string,
  nextState: string,
  biometricLockEnabled: boolean
): boolean {
  if (!biometricLockEnabled) {
    return false;
  }
  if (nextState === 'background') {
    return true;
  }
  return prevState === 'background' && nextState === 'active';
}

/**
 * Determines whether to immediately prompt OS biometric/PIN unlock on resume to `active`.
 */
export function shouldPromptBiometricOnResume(
  prevState: string,
  nextState: string,
  isLocked: boolean,
  biometricLockEnabled: boolean
): boolean {
  return (
    biometricLockEnabled &&
    isLocked &&
    prevState === 'background' &&
    nextState === 'active'
  );
}

/**
 * Checks whether the device supports biometric unlock or device PIN/passcode fallback (`enrolledLevel > 0`).
 */
export async function canEnableBiometricAppLock(
  adapter: AppLockAuthAdapter
): Promise<{ readonly supported: boolean; readonly reason?: string }> {
  try {
    const [hasHardware, isEnrolled, enrolledLevel] = await Promise.all([
      adapter.hasHardwareAsync(),
      adapter.isEnrolledAsync(),
      adapter.getEnrolledLevelAsync(),
    ]);
    if (isEnrolled || enrolledLevel > 0) {
      return { supported: true };
    }
    if (!hasHardware) {
      return {
        supported: false,
        reason:
          'Set a device PIN, pattern, or biometric lock in OS Settings before enabling App Lock.',
      };
    }
    return {
      supported: false,
      reason:
        'No biometrics or device passcode enrolled. Set one up in OS Settings first.',
    };
  } catch {
    return {
      supported: false,
      reason: 'Unable to query device biometric / PIN lock availability.',
    };
  }
}

/**
 * Prompts FaceID / TouchID / device PIN fallback (`disableDeviceFallback: false`).
 */
export async function authenticateForAppUnlock(
  adapter: AppLockAuthAdapter,
  promptMessage: string = DEFAULT_APP_LOCK_PROMPT
): Promise<AppLockAuthResult> {
  try {
    const availability = await canEnableBiometricAppLock(adapter);
    if (!availability.supported) {
      return {
        unlocked: false,
        deviceAuthUnavailable: true,
        errorMessage:
          availability.reason ??
          'Device authentication is not configured on this phone.',
      };
    }

    const res = await adapter.authenticateAsync({
      promptMessage,
      cancelLabel: 'Cancel',
      fallbackLabel: 'Use Device Passcode',
      disableDeviceFallback: false,
    });

    if (res.success) {
      return { unlocked: true, errorMessage: null };
    }

    return {
      unlocked: false,
      errorMessage: 'Authentication cancelled or failed. Tap Unlock to try again.',
    };
  } catch {
    return {
      unlocked: false,
      errorMessage: 'Unable to verify biometrics or device PIN.',
    };
  }
}
