import { Stack, useRouter, useSegments } from 'expo-router';
import * as ScreenCapture from 'expo-screen-capture';
import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  type AppStateStatus,
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { FieldButton } from '../src/components';
import { checkpointEncryptedDatabase } from '../src/db/client';
import {
  logger,
  shouldLockOnAppStateChange,
  shouldPromptBiometricOnResume,
  syncAppSwitcherPrivacyGuard,
} from '../src/security';
import { promptExpoAppUnlock } from '../src/security/expoAppLock';
import { purgeExpoExportCache } from '../src/security/expoCachePurge';
import { DocketPadProvider, useDocketPad } from '../src/state/DocketPadContext';
import { FIELD_COLORS } from '../src/theme/tokens';

function RootNavigator(): React.JSX.Element {
  const { isReady, error, profile, repositories, refreshProfile } = useDocketPad();
  const router = useRouter();
  const segments = useSegments();
  const [appState, setAppState] = useState<AppStateStatus>(AppState.currentState);
  const [isLocked, setIsLocked] = useState(false);
  const [coldStartLockChecked, setColdStartLockChecked] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const prevAppStateRef = useRef<AppStateStatus>(AppState.currentState);
  const wasBackgroundedRef = useRef(false);
  const isLockedRef = useRef(false);
  isLockedRef.current = isLocked;
  const unlockingRef = useRef(false);
  const coldStartLockCheckedRef = useRef(false);

  const privacyEnabled = Boolean(profile?.biometric_lock_enabled);

  const triggerUnlockPrompt = useCallback(async () => {
    if (unlockingRef.current) {
      return;
    }
    unlockingRef.current = true;
    setUnlocking(true);
    setUnlockError(null);
    try {
      const result = await promptExpoAppUnlock('Unlock DocketPad');
      if (result.unlocked) {
        setIsLocked(false);
        setUnlockError(null);
      } else if (result.deviceAuthUnavailable) {
        // Prevent permanent lockout if a backup with biometric_lock_enabled=true is restored
        // onto a device with no OS passcode/biometrics, or if OS passcode was later removed.
        setIsLocked(false);
        setUnlockError(null);
        if (repositories && profile?.biometric_lock_enabled) {
          repositories.businessProfile
            .upsert({ ...profile, biometric_lock_enabled: false })
            .then(() => refreshProfile())
            .catch(() => undefined);
        }
      } else {
        setIsLocked(true);
        setUnlockError(result.errorMessage);
      }
    } finally {
      unlockingRef.current = false;
      setUnlocking(false);
    }
  }, [repositories, profile, refreshProfile]);

  // App-Switcher Privacy Guard: iOS app-switcher protection / screen capture block & Android FLAG_SECURE.
  useEffect(() => {
    if (!isReady) {
      return;
    }
    syncAppSwitcherPrivacyGuard(privacyEnabled, Platform.OS, ScreenCapture).catch(
      () => {
        logger.warn('Failed to update app-switcher privacy guard');
      }
    );
  }, [isReady, privacyEnabled]);

  // Cold launch lock gate when biometric_lock_enabled is ON, and immediate unlock if toggled OFF.
  useEffect(() => {
    if (!isReady || error !== null) {
      return;
    }
    if (!privacyEnabled) {
      setIsLocked(false);
      setUnlockError(null);
      coldStartLockCheckedRef.current = true;
      setColdStartLockChecked(true);
      return;
    }
    if (!coldStartLockCheckedRef.current) {
      coldStartLockCheckedRef.current = true;
      setColdStartLockChecked(true);
      setIsLocked(true);
      triggerUnlockPrompt().catch(() => {
        logger.warn('Cold launch biometric prompt failed');
      });
    }
  }, [isReady, error, privacyEnabled, triggerUnlockPrompt]);

  // Sweep stale temp export PDFs/backups on cold app launch.
  useEffect(() => {
    purgeExpoExportCache('cold_launch').catch(() => {
      logger.warn('Failed to purge temp export cache on cold launch');
    });
  }, []);

  // Flush & truncate encrypted SQLite WAL, sweep export cache, and enforce Biometric App Lock across AppState changes.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      const prevState = prevAppStateRef.current;
      prevAppStateRef.current = nextState;
      setAppState(nextState);

      if (nextState === 'background') {
        wasBackgroundedRef.current = true;
        checkpointEncryptedDatabase().catch(() => {
          logger.warn('Failed to checkpoint encrypted DB on background');
        });
        purgeExpoExportCache('background').catch(() => {
          logger.warn('Failed to purge temp export cache on background');
        });
      }

      const effectivePrevState =
        nextState === 'active' && wasBackgroundedRef.current
          ? 'background'
          : prevState;
      if (nextState === 'active') {
        wasBackgroundedRef.current = false;
      }

      if (shouldLockOnAppStateChange(effectivePrevState, nextState, privacyEnabled)) {
        isLockedRef.current = true;
        setIsLocked(true);
        setUnlockError(null);
      }

      if (
        shouldPromptBiometricOnResume(
          effectivePrevState,
          nextState,
          isLockedRef.current,
          privacyEnabled
        )
      ) {
        triggerUnlockPrompt().catch(() => {
          logger.warn('Resume biometric prompt failed');
        });
      }
    });
    return () => {
      subscription.remove();
    };
  }, [privacyEnabled, triggerUnlockPrompt]);

  // Zero-login onboarding redirect on first launch when no business profile exists yet.
  useEffect(() => {
    if (!isReady || error !== null) {
      return;
    }
    const currentSegment = segments[0];
    if (profile === null && currentSegment !== 'onboarding') {
      router.replace('/onboarding');
    }
  }, [isReady, error, profile, segments, router]);

  const showPrivacyCurtain = privacyEnabled && appState !== 'active';
  const showLockScreen =
    privacyEnabled &&
    (isLocked || !coldStartLockChecked) &&
    appState === 'active';
  const isVaultObscured = showPrivacyCurtain || showLockScreen;

  // Trap Android hardware back button while locked or curtained so underlying <Stack /> routes cannot be navigated.
  useEffect(() => {
    if (!isVaultObscured) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => {
      sub.remove();
    };
  }, [isVaultObscured]);

  if (!isReady) {
    return (
      <View style={styles.centerScreen}>
        <ActivityIndicator size="large" color={FIELD_COLORS.amber} />
        <Text style={styles.loadingText}>Unlocking encrypted pad...</Text>
      </View>
    );
  }

  if (error !== null) {
    return (
      <View style={styles.centerScreen}>
        <Text style={styles.errorHeading}>ENCRYPTED VAULT ERROR</Text>
        <Text style={styles.errorDetail}>{error}</Text>
      </View>
    );
  }

  return (
    <View style={styles.flex}>
      <View
        style={styles.flex}
        importantForAccessibility={
          isVaultObscured ? 'no-hide-descendants' : 'auto'
        }
        accessibilityElementsHidden={isVaultObscured}
      >
        <Stack
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: FIELD_COLORS.bg },
          }}
        />
      </View>
      {showPrivacyCurtain ? (
        <View pointerEvents="none" style={styles.privacyCurtain}>
          <Text style={styles.curtainTitle}>DOCKETPAD</Text>
          <Text style={styles.curtainSubtitle}>PRIVACY GUARD ACTIVE</Text>
        </View>
      ) : null}
      {showLockScreen ? (
        <View style={styles.lockOverlay}>
          <Text style={styles.curtainTitle}>DOCKETPAD LOCKED</Text>
          <Text style={styles.curtainSubtitle}>
            BIOMETRIC / DEVICE PIN REQUIRED
          </Text>
          <Text style={styles.lockHint}>
            Verify with Face ID, Touch ID, or your device passcode to view jobs, invoices, and bank details.
          </Text>
          {unlockError ? (
            <Text style={styles.lockError}>{unlockError}</Text>
          ) : null}
          <FieldButton
            label="UNLOCK WITH FACE ID / PIN"
            variant="primary"
            size="large"
            loading={unlocking}
            onPress={() => {
              triggerUnlockPrompt().catch(() => undefined);
            }}
            style={styles.unlockBtn}
          />
        </View>
      ) : null}
    </View>
  );
}

export default function RootLayout(): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <DocketPadProvider>
        <StatusBar style="light" backgroundColor={FIELD_COLORS.bg} />
        <RootNavigator />
      </DocketPadProvider>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
  },
  centerScreen: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  loadingText: {
    color: FIELD_COLORS.text,
    fontSize: 17,
    fontWeight: '700',
    marginTop: 16,
  },
  errorHeading: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 20,
    fontWeight: '900',
    marginBottom: 10,
    textAlign: 'center',
  },
  errorDetail: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
  privacyCurtain: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9999,
  },
  curtainTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 30,
    fontWeight: '900',
    letterSpacing: 2,
  },
  curtainSubtitle: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 14,
    fontWeight: '800',
    marginTop: 8,
    letterSpacing: 1,
  },
  lockOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: FIELD_COLORS.bg,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    zIndex: 9999,
  },
  lockHint: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 14,
    marginBottom: 22,
    lineHeight: 22,
    maxWidth: 340,
  },
  lockError: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 16,
  },
  unlockBtn: {
    minWidth: 260,
  },
});
