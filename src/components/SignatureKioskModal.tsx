import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BackHandler,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Line, Path } from 'react-native-svg';
import { captureRef } from 'react-native-view-shot';

import { TRADE_PACK_MAX_LENGTHS } from '../domain/tradePacks';
import {
  expoBiometricUnlockAdapter,
  expoSignatureSandboxRuntime,
} from '../media/expoSignatureSandbox';
import {
  attemptBiometricKioskExit,
  buildSvgPathFromPoints,
  hasMeaningfulSignature,
  isKioskHoldComplete,
  KIOSK_HOLD_EXIT_MS,
  saveSignaturePngToSandbox,
  type SignaturePoint,
  type SignatureKioskPurpose,
  type SignatureStroke,
} from '../media/signatureSandbox';
import { ERGONOMICS, FIELD_COLORS } from '../theme/tokens';
import { FieldButton } from './FieldButton';
import { FieldTextInput } from './FieldTextInput';

export interface SignatureCompletedPayload {
  readonly signaturePath: string;
  readonly signedAtIso: string;
  readonly signerName: string;
}

export interface SignatureKioskModalProps {
  readonly visible: boolean;
  readonly purpose: SignatureKioskPurpose;
  readonly businessName: string;
  readonly clientName: string;
  readonly referenceLabel: string;
  readonly summaryLabel: string;
  readonly initialSignerName?: string;
  readonly biometricLockEnabled: boolean;
  readonly onCompleteSignature: (
    payload: SignatureCompletedPayload
  ) => Promise<void>;
  readonly onExitKiosk: () => void;
}

const HOLD_TICK_MS = 50;

export function SignatureKioskModal({
  visible,
  purpose,
  businessName,
  clientName,
  referenceLabel,
  summaryLabel,
  initialSignerName = '',
  biometricLockEnabled,
  onCompleteSignature,
  onExitKiosk,
}: SignatureKioskModalProps): React.JSX.Element {
  const [signerName, setSignerName] = useState(initialSignerName);
  const [strokes, setStrokes] = useState<SignatureStroke[]>([]);
  const [activePoints, setActivePoints] = useState<SignaturePoint[]>([]);
  const [saving, setSaving] = useState(false);
  const [signedResult, setSignedResult] =
    useState<SignatureCompletedPayload | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  // Hold-to-exit state (0..1)
  const [holdProgress, setHoldProgress] = useState(0);
  const [unlockNotice, setUnlockNotice] = useState<string | null>(null);

  const canvasRef = useRef<View | null>(null);
  const activePointsRef = useRef<SignaturePoint[]>([]);
  const strokeCounterRef = useRef(0);
  const holdStartMsRef = useRef<number | null>(null);
  const holdIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const signedLockRef = useRef(false);

  // Reset kiosk session whenever modal opens
  useEffect(() => {
    if (visible) {
      setSignerName(initialSignerName);
      setStrokes([]);
      setActivePoints([]);
      activePointsRef.current = [];
      setSignedResult(null);
      signedLockRef.current = false;
      setErrorText(null);
      setUnlockNotice(null);
      setHoldProgress(0);
    }
  }, [visible, initialSignerName]);

  // Intercept Android hardware back button strictly while in Kiosk Mode
  useEffect(() => {
    if (!visible) {
      return;
    }
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      setUnlockNotice(
        biometricLockEnabled
          ? 'Back button disabled in Kiosk Mode. Tradie biometric unlock required.'
          : 'Back button disabled in Kiosk Mode. Hold EXIT for 2 seconds.'
      );
      return true;
    });
    return () => {
      sub.remove();
    };
  }, [visible, biometricLockEnabled]);

  const clearHoldTimer = useCallback(() => {
    if (holdIntervalRef.current) {
      clearInterval(holdIntervalRef.current);
      holdIntervalRef.current = null;
    }
    holdStartMsRef.current = null;
    setHoldProgress(0);
  }, []);

  useEffect(() => {
    return () => {
      clearHoldTimer();
    };
  }, [clearHoldTimer]);

  const executeAuthorizedExit = useCallback(() => {
    clearHoldTimer();
    setUnlockNotice(null);
    onExitKiosk();
  }, [clearHoldTimer, onExitKiosk]);

  const handleBiometricOrHoldExit = useCallback(async () => {
    setUnlockNotice(null);
    const bioRes = await attemptBiometricKioskExit(
      biometricLockEnabled,
      expoBiometricUnlockAdapter
    );
    if (bioRes.unlocked) {
      executeAuthorizedExit();
      return;
    }
    if (!bioRes.fallbackToHoldAllowed) {
      setUnlockNotice('Biometric verification is required to exit Signature Kiosk.');
      return;
    }
    // Biometrics disabled or not enrolled on device -> complete exit after 2s hold
    executeAuthorizedExit();
  }, [biometricLockEnabled, executeAuthorizedExit]);

  const handleHoldPressIn = () => {
    setUnlockNotice(null);
    const startMs = Date.now();
    holdStartMsRef.current = startMs;
    setHoldProgress(0.02);

    if (holdIntervalRef.current) {
      clearInterval(holdIntervalRef.current);
    }

    holdIntervalRef.current = setInterval(() => {
      const started = holdStartMsRef.current;
      if (started === null) {
        return;
      }
      const now = Date.now();
      const ratio = Math.min(1, (now - started) / KIOSK_HOLD_EXIT_MS);
      setHoldProgress(ratio);

      if (isKioskHoldComplete(started, now, KIOSK_HOLD_EXIT_MS)) {
        clearHoldTimer();
        handleBiometricOrHoldExit().catch(() => {
          setUnlockNotice('Unable to verify Kiosk unlock.');
        });
      }
    }, HOLD_TICK_MS);
  };

  const handleHoldPressOut = () => {
    if (holdStartMsRef.current !== null) {
      clearHoldTimer();
    }
  };

  const handleDirectBiometricPress = async () => {
    setUnlockNotice(null);
    try {
      const bioRes = await attemptBiometricKioskExit(
        true,
        expoBiometricUnlockAdapter
      );
      if (bioRes.unlocked) {
        executeAuthorizedExit();
      } else if (bioRes.fallbackToHoldAllowed) {
        setUnlockNotice(
          'No biometric sensor enrolled on device — hold the EXIT bar for 2 seconds.'
        );
      } else {
        setUnlockNotice('Biometric verification cancelled or failed.');
      }
    } catch {
      setUnlockNotice('Biometric prompt unavailable — hold EXIT for 2 seconds.');
    }
  };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => !signedLockRef.current,
        onMoveShouldSetPanResponder: () => !signedLockRef.current,
        onPanResponderGrant: (evt) => {
          if (signedLockRef.current) {
            return;
          }
          const { locationX, locationY } = evt.nativeEvent;
          const pt: SignaturePoint = { x: locationX, y: locationY };
          activePointsRef.current = [pt];
          setActivePoints([pt]);
        },
        onPanResponderMove: (evt) => {
          if (signedLockRef.current) {
            return;
          }
          const { locationX, locationY } = evt.nativeEvent;
          const nextPts = [
            ...activePointsRef.current,
            { x: locationX, y: locationY },
          ];
          activePointsRef.current = nextPts;
          setActivePoints(nextPts);
        },
        onPanResponderRelease: () => {
          const pts = activePointsRef.current;
          activePointsRef.current = [];
          setActivePoints([]);
          if (pts.length > 0) {
            strokeCounterRef.current += 1;
            const stroke: SignatureStroke = {
              id: `sig-stroke-${strokeCounterRef.current}`,
              points: pts,
            };
            setStrokes((prev) => [...prev, stroke]);
          }
        },
        onPanResponderTerminate: () => {
          activePointsRef.current = [];
          setActivePoints([]);
        },
      }),
    []
  );

  const allStrokesForCheck = useMemo<readonly SignatureStroke[]>(
    () =>
      activePoints.length > 0
        ? [...strokes, { id: 'draft', points: activePoints }]
        : strokes,
    [strokes, activePoints]
  );

  const hasValidSigner =
    purpose !== 'sign_timesheet' || signerName.trim().length > 0;
  const canSubmitSignature =
    hasMeaningfulSignature(allStrokesForCheck) && hasValidSigner;

  const handleClearPad = () => {
    setStrokes([]);
    setActivePoints([]);
    activePointsRef.current = [];
    setErrorText(null);
  };

  const handleConfirmSignature = async () => {
    if (!canvasRef.current || saving) {
      return;
    }
    if (purpose === 'sign_timesheet' && signerName.trim().length === 0) {
      setErrorText('Site Supervisor Name is required before signing.');
      return;
    }
    if (!canSubmitSignature) {
      return;
    }
    setSaving(true);
    setErrorText(null);
    try {
      const nowIso = new Date().toISOString();
      const base64Png = await captureRef(canvasRef, {
        format: 'png',
        quality: 1,
        result: 'base64',
      });

      const saved = await saveSignaturePngToSandbox(
        base64Png,
        expoSignatureSandboxRuntime,
        nowIso
      );

      const cleanSigner = signerName.trim();
      const payload: SignatureCompletedPayload = {
        signaturePath: saved.signaturePath,
        signedAtIso: saved.signedAtIso,
        signerName: cleanSigner,
      };

      try {
        await onCompleteSignature(payload);
      } catch (persistErr) {
        await expoSignatureSandboxRuntime
          .deleteFileIdempotent(saved.signaturePath)
          .catch(() => undefined);
        throw persistErr;
      }
      signedLockRef.current = true;
      setSignedResult(payload);
    } catch (err) {
      setErrorText(
        err instanceof Error ? err.message : 'Unable to save signature PNG.'
      );
    } finally {
      setSaving(false);
    }
  };

  const titleLabel =
    purpose === 'approve_quote'
      ? 'APPROVE QUOTE (KIOSK)'
      : 'SIGN SUPERVISOR TIMESHEET';

  const signerFieldLabel =
    purpose === 'approve_quote'
      ? 'Customer Name (Optional)'
      : 'Site Supervisor Name *';

  const submitLabel =
    purpose === 'approve_quote'
      ? 'APPROVE QUOTE & SAVE SIGNATURE'
      : 'SIGN SUPERVISOR TIMESHEET';

  return (
    <Modal
      visible={visible}
      animationType="fade"
      presentationStyle="fullScreen"
      hardwareAccelerated
      onRequestClose={() => {
        // Blocked intentionally: customer cannot dismiss kiosk with hardware back.
        setUnlockNotice(
          biometricLockEnabled
            ? 'Locked Kiosk Mode — Tradie biometric unlock required.'
            : 'Locked Kiosk Mode — Hold EXIT bar for 2 seconds.'
        );
      }}
    >
      <SafeAreaView style={styles.root}>
        {/* Locked Kiosk Header */}
        <View style={styles.kioskBanner}>
          <View style={styles.flex}>
            <Text style={styles.kioskBadge}>🔒 LOCKED CUSTOMER KIOSK MODE</Text>
            <Text style={styles.kioskTitle}>{titleLabel}</Text>
          </View>
          {biometricLockEnabled ? (
            <FieldButton
              label="🔓 BIOMETRIC EXIT"
              variant="secondary"
              onPress={handleDirectBiometricPress}
              style={styles.bioBtn}
            />
          ) : null}
        </View>

        {/* Customer-Safe Summary Box (Zero internal costs or other clients exposed) */}
        <View style={styles.summaryCard}>
          <View style={styles.summaryRow}>
            <Text style={styles.summaryBiz} numberOfLines={1}>
              {businessName || 'DocketPad Trade'}
            </Text>
            <Text style={styles.summaryRef}>{referenceLabel}</Text>
          </View>
          <Text style={styles.summaryClient} numberOfLines={1}>
            Client: {clientName || 'Walk-In Customer'}
          </Text>
          <Text style={styles.summaryAmount}>{summaryLabel}</Text>
        </View>

        {signedResult ? (
          <View style={styles.lockedCompleteCard}>
            <Text style={styles.completeIcon}>✓</Text>
            <Text style={styles.completeHeading}>
              SIGNATURE RECORDED &amp; SEALED
            </Text>
            <Text style={styles.completeSub}>
              Timestamp: {signedResult.signedAtIso.replace('T', ' ').slice(0, 19)} UTC
            </Text>
            {signedResult.signerName ? (
              <Text style={styles.completeSub}>
                Signed by: {signedResult.signerName}
              </Text>
            ) : null}
            <Text style={styles.handBackPrompt}>
              Please hand the phone back to your tradie.
            </Text>
          </View>
        ) : (
          <KeyboardAvoidingView
            style={styles.padSection}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <FieldTextInput
              label={signerFieldLabel}
              value={signerName}
              onChangeText={setSignerName}
              maxLength={TRADE_PACK_MAX_LENGTHS.SIGNER_NAME}
              placeholder={
                purpose === 'approve_quote'
                  ? 'e.g. Sarah Henderson'
                  : 'e.g. Mick Taylor (Site Supervisor)'
              }
              autoCapitalize="words"
              sensitive
              containerStyle={styles.signerInputWrap}
            />

            <Text style={styles.padInstruction}>
              SIGN WITH YOUR FINGER INSIDE THE WHITE BOX BELOW:
            </Text>

            {/* Crisp White Signature Canvas for A4 PDF Legibility */}
            <View
              ref={canvasRef}
              collapsable={false}
              style={styles.signatureCanvas}
              {...panResponder.panHandlers}
            >
              <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
                <Line
                  x1="24"
                  y1="175"
                  x2="92%"
                  y2="175"
                  stroke="#CBD5E1"
                  strokeWidth="2"
                  strokeDasharray="6,6"
                />
                {strokes.map((s) => (
                  <Path
                    key={s.id}
                    d={buildSvgPathFromPoints(s.points)}
                    stroke="#09090B"
                    strokeWidth={3.6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    fill="none"
                  />
                ))}
                {activePoints.length > 0 ? (
                  <Path
                    d={buildSvgPathFromPoints(activePoints)}
                    stroke="#09090B"
                    strokeWidth={3.6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    fill="none"
                  />
                ) : null}
              </Svg>
              {strokes.length === 0 && activePoints.length === 0 ? (
                <View pointerEvents="none" style={styles.watermarkWrap}>
                  <Text style={styles.watermarkText}>SIGN HERE ×</Text>
                </View>
              ) : null}
            </View>

            {errorText ? <Text style={styles.errorText}>{errorText}</Text> : null}

            <View style={styles.actionRow}>
              <FieldButton
                label="CLEAR"
                variant="secondary"
                disabled={strokes.length === 0 || saving}
                onPress={handleClearPad}
                style={styles.clearBtn}
              />
              <FieldButton
                label={submitLabel}
                variant="primary"
                size="large"
                loading={saving}
                disabled={!canSubmitSignature}
                onPress={handleConfirmSignature}
                style={styles.confirmBtn}
              />
            </View>
          </KeyboardAvoidingView>
        )}

        {unlockNotice ? (
          <Text style={styles.unlockNoticeText}>{unlockNotice}</Text>
        ) : null}

        {/* Deliberate 2-Second Hold-to-Exit Guard */}
        <View style={styles.exitBarWrap}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Hold for 2 seconds to exit Signature Kiosk"
            onPressIn={handleHoldPressIn}
            onPressOut={handleHoldPressOut}
            style={styles.holdExitButton}
          >
            <View
              style={[
                styles.holdProgressFill,
                { width: `${Math.round(holdProgress * 100)}%` },
              ]}
            />
            <Text style={styles.holdExitLabel}>
              {holdProgress > 0
                ? `KEEP HOLDING TO UNLOCK... (${((1 - holdProgress) * 2).toFixed(1)}s)`
                : biometricLockEnabled
                  ? '🔒 TRADIE EXIT: HOLD 2s + BIOMETRIC UNLOCK'
                  : '🔒 TRADIE EXIT: HOLD FOR 2 SECONDS TO UNLOCK'}
            </Text>
          </Pressable>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingBottom: ERGONOMICS.SPACING_MD,
  },
  flex: {
    flex: 1,
  },
  kioskBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: ERGONOMICS.SPACING_XS,
    paddingBottom: ERGONOMICS.SPACING_SM,
    borderBottomWidth: 1,
    borderBottomColor: FIELD_COLORS.border,
    gap: 10,
  },
  kioskBadge: {
    color: FIELD_COLORS.amber,
    fontSize: 11,
    fontWeight: '900',
    letterSpacing: 0.8,
  },
  kioskTitle: {
    color: FIELD_COLORS.text,
    fontSize: 19,
    fontWeight: '900',
    marginTop: 2,
  },
  bioBtn: {
    minHeight: 46,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  summaryCard: {
    marginTop: ERGONOMICS.SPACING_SM,
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
  },
  summaryRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  summaryBiz: {
    flex: 1,
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '900',
  },
  summaryRef: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '900',
  },
  summaryClient: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 14,
    fontWeight: '700',
    marginTop: 4,
  },
  summaryAmount: {
    color: FIELD_COLORS.amber,
    fontSize: 17,
    fontWeight: '900',
    marginTop: 4,
  },
  padSection: {
    flex: 1,
    marginTop: ERGONOMICS.SPACING_SM,
  },
  signerInputWrap: {
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  padInstruction: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: 0.4,
    marginBottom: 6,
  },
  signatureCanvas: {
    flex: 1,
    minHeight: 200,
    maxHeight: 260,
    backgroundColor: '#FFFFFF',
    borderWidth: 3,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    overflow: 'hidden',
    position: 'relative',
  },
  watermarkWrap: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'flex-end',
    paddingHorizontal: 24,
    paddingBottom: 22,
  },
  watermarkText: {
    color: '#94A3B8',
    fontSize: 16,
    fontWeight: '900',
    letterSpacing: 1,
  },
  errorText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    fontWeight: '800',
    marginTop: 6,
  },
  actionRow: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_SM,
    marginTop: ERGONOMICS.SPACING_SM,
  },
  clearBtn: {
    flex: 0.8,
  },
  confirmBtn: {
    flex: 1.8,
  },
  lockedCompleteCard: {
    flex: 1,
    marginVertical: ERGONOMICS.SPACING_MD,
    backgroundColor: '#052E16',
    borderWidth: 2,
    borderColor: FIELD_COLORS.successGreen,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  completeIcon: {
    color: FIELD_COLORS.successGreen,
    fontSize: 48,
    fontWeight: '900',
    marginBottom: 10,
  },
  completeHeading: {
    color: FIELD_COLORS.text,
    fontSize: 21,
    fontWeight: '900',
    textAlign: 'center',
    marginBottom: 8,
  },
  completeSub: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 14,
    fontWeight: '700',
    textAlign: 'center',
    marginTop: 2,
  },
  handBackPrompt: {
    color: FIELD_COLORS.amber,
    fontSize: 17,
    fontWeight: '900',
    textAlign: 'center',
    marginTop: 18,
  },
  unlockNoticeText: {
    color: FIELD_COLORS.amber,
    fontSize: 13,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 6,
  },
  exitBarWrap: {
    paddingTop: 6,
  },
  holdExitButton: {
    minHeight: 54,
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 2,
    borderColor: FIELD_COLORS.borderHighContrast,
    borderRadius: ERGONOMICS.RADIUS,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  holdProgressFill: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    backgroundColor: FIELD_COLORS.amber,
  },
  holdExitLabel: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.5,
    paddingHorizontal: 12,
    textAlign: 'center',
  },
});
