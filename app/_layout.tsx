import { Stack, useRouter, useSegments } from 'expo-router';
import * as ScreenCapture from 'expo-screen-capture';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  AppState,
  type AppStateStatus,
  Platform,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { checkpointEncryptedDatabase } from '../src/db/client';
import { logger, syncAppSwitcherPrivacyGuard } from '../src/security';
import { purgeExpoExportCache } from '../src/security/expoCachePurge';
import { DocketPadProvider, useDocketPad } from '../src/state/DocketPadContext';
import { FIELD_COLORS } from '../src/theme/tokens';

function RootNavigator(): React.JSX.Element {
  const { isReady, error, profile } = useDocketPad();
  const router = useRouter();
  const segments = useSegments();
  const [appState, setAppState] = useState<AppStateStatus>(AppState.currentState);

  const privacyEnabled = Boolean(profile?.biometric_lock_enabled);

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

  // Sweep stale temp export PDFs on cold app launch.
  useEffect(() => {
    purgeExpoExportCache('cold_launch').catch(() => {
      logger.warn('Failed to purge temp export cache on cold launch');
    });
  }, []);

  // Flush & truncate encrypted SQLite WAL and sweep stale export PDFs on backgrounding.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      setAppState(nextState);
      if (nextState === 'background') {
        checkpointEncryptedDatabase().catch(() => {
          logger.warn('Failed to checkpoint encrypted DB on background');
        });
        purgeExpoExportCache('background').catch(() => {
          logger.warn('Failed to purge temp export cache on background');
        });
      }
    });
    return () => {
      subscription.remove();
    };
  }, []);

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

  const showPrivacyCurtain = privacyEnabled && appState !== 'active';

  return (
    <View style={styles.flex}>
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: FIELD_COLORS.bg },
        }}
      />
      {showPrivacyCurtain ? (
        <View pointerEvents="none" style={styles.privacyCurtain}>
          <Text style={styles.curtainTitle}>DOCKETPAD</Text>
          <Text style={styles.curtainSubtitle}>PRIVACY GUARD ACTIVE</Text>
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
});
