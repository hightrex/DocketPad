/**
 * App-Switcher Privacy Guard helper for DocketPad.
 * Pure TypeScript with injectable ScreenCaptureController so unit tests can verify iOS & Android calls without native bindings.
 */

export interface ScreenCaptureController {
  enableAppSwitcherProtectionAsync?(blurIntensity?: number): Promise<void>;
  disableAppSwitcherProtectionAsync?(): Promise<void>;
  preventScreenCaptureAsync(key?: string): Promise<void>;
  allowScreenCaptureAsync(key?: string): Promise<void>;
}

const IOS_APP_SWITCHER_BLUR_INTENSITY = 0.8;

/**
 * Synchronizes OS app-switcher / screen-capture protection with `biometric_lock_enabled`.
 * - iOS: uses `enableAppSwitcherProtectionAsync(0.8)` when available on the installed `expo-screen-capture`
 *   runtime, and calls `preventScreenCaptureAsync()` when unavailable (Expo SDK 52); disables/allows when OFF.
 * - Android: calls `preventScreenCaptureAsync()` (`FLAG_SECURE`) when ON; `allowScreenCaptureAsync()` when OFF.
 */
export async function syncAppSwitcherPrivacyGuard(
  biometricLockEnabled: boolean,
  platformOs: string,
  controller: ScreenCaptureController
): Promise<void> {
  if (platformOs === 'ios') {
    if (biometricLockEnabled) {
      if (typeof controller.enableAppSwitcherProtectionAsync === 'function') {
        await controller.enableAppSwitcherProtectionAsync(
          IOS_APP_SWITCHER_BLUR_INTENSITY
        );
      } else {
        await controller.preventScreenCaptureAsync();
      }
    } else if (typeof controller.disableAppSwitcherProtectionAsync === 'function') {
      await controller.disableAppSwitcherProtectionAsync();
    } else {
      await controller.allowScreenCaptureAsync();
    }
    return;
  }

  if (platformOs === 'android') {
    if (biometricLockEnabled) {
      await controller.preventScreenCaptureAsync();
    } else {
      await controller.allowScreenCaptureAsync();
    }
  }
}
