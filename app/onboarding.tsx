import { useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  FieldButton,
  FieldTextInput,
  FieldToggleRow,
} from '../src/components';
import type { TradePack } from '../src/db';
import { canUseTradePack, MAX_LENGTHS } from '../src/domain';
import { useDocketPad } from '../src/state/DocketPadContext';
import { ERGONOMICS, FIELD_COLORS } from '../src/theme/tokens';
import { FormValidationError } from '../src/workflows/jobWorkspaceService';

interface TradePackOption {
  readonly id: TradePack;
  readonly label: string;
  readonly licenceHint: string;
}

const TRADE_PACK_OPTIONS: readonly TradePackOption[] = [
  { id: 'mechanic', label: 'Mechanic', licenceHint: 'MRB #' },
  { id: 'sparky', label: 'Sparky', licenceHint: 'EC #' },
  { id: 'rigger', label: 'Rigger', licenceHint: 'HRW #' },
  { id: 'general', label: 'General', licenceHint: 'Licence #' },
];

export default function OnboardingScreen(): React.JSX.Element {
  const router = useRouter();
  const { profile, entitlement, saveProfile, skipOnboarding } = useDocketPad();
  const [tradePackNotice, setTradePackNotice] = useState<string | null>(null);

  const [name, setName] = useState(profile?.name ?? '');
  const [abn, setAbn] = useState(profile?.abn ?? '');
  const [gstRegistered, setGstRegistered] = useState(
    profile?.gst_registered ?? false
  );
  const [tradePack, setTradePack] = useState<TradePack>(
    profile?.trade_pack ?? 'general'
  );
  const [licenceNo, setLicenceNo] = useState(profile?.licence_no ?? '');
  const [payid, setPayid] = useState(profile?.payid ?? '');
  const [bsb, setBsb] = useState(profile?.bsb ?? '');
  const [acc, setAcc] = useState(profile?.acc ?? '');
  const [biometricLockEnabled, setBiometricLockEnabled] = useState(
    profile?.biometric_lock_enabled ?? false
  );

  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!profile) {
      return;
    }
    setName(profile.name);
    setAbn(profile.abn ?? '');
    setGstRegistered(profile.gst_registered);
    setTradePack(profile.trade_pack);
    setLicenceNo(profile.licence_no ?? '');
    setPayid(profile.payid ?? '');
    setBsb(profile.bsb ?? '');
    setAcc(profile.acc ?? '');
    setBiometricLockEnabled(profile.biometric_lock_enabled);
  }, [profile]);

  const activePackMeta =
    TRADE_PACK_OPTIONS.find((item) => item.id === tradePack) ??
    TRADE_PACK_OPTIONS[3];

  const navigateHomeOrBack = () => {
    if (profile !== null && router.canGoBack()) {
      router.back();
    } else {
      router.replace('/');
    }
  };

  const handleSkipOrClose = async () => {
    if (submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setErrors({});
    try {
      if (profile === null) {
        await skipOnboarding();
        router.replace('/');
        return;
      }
      navigateHomeOrBack();
    } catch (err) {
      setErrors({
        form: err instanceof Error ? err.message : 'Unable to skip setup.',
      });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleSave = async () => {
    if (submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setErrors({});
    try {
      const wasExistingProfile = profile !== null;
      await saveProfile({
        name,
        abn,
        gst_registered: gstRegistered,
        trade_pack: tradePack,
        licence_no: licenceNo,
        payid,
        bsb,
        acc,
        biometric_lock_enabled: biometricLockEnabled,
      });
      if (wasExistingProfile && router.canGoBack()) {
        router.back();
      } else {
        router.replace('/');
      }
    } catch (err) {
      if (err instanceof FormValidationError) {
        setErrors(err.fieldErrors);
      } else {
        setErrors({
          form:
            err instanceof Error
              ? err.message
              : 'Failed to save business details.',
        });
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.topBar}>
          <View style={styles.topTitleWrap}>
            <Text style={styles.brand}>DOCKETPAD</Text>
            <Text style={styles.subtitle}>
              Zero-Login Offline Setup (&lt;30s)
            </Text>
          </View>
          <FieldButton
            label={profile ? 'CLOSE' : 'SKIP FOR NOW'}
            variant="secondary"
            disabled={submitting}
            onPress={handleSkipOrClose}
            style={styles.skipButton}
          />
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          <Text style={styles.sectionHeading}>TRADE PACK</Text>
          <View style={styles.tradeGrid}>
            {TRADE_PACK_OPTIONS.map((option) => {
              const selected = tradePack === option.id;
              const unlocked =
                canUseTradePack(entitlement, option.id) ||
                profile?.trade_pack === option.id;
              return (
                <Pressable
                  key={option.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => {
                    if (!unlocked) {
                      setTradePackNotice(
                        `${option.label} Trade Pack is included in DocketPad Pro (one-time unlock in Settings). General Trade Pack is always free.`
                      );
                      return;
                    }
                    setTradePackNotice(null);
                    setTradePack(option.id);
                  }}
                  style={({ pressed }) => [
                    styles.tradeCard,
                    selected && styles.tradeCardSelected,
                    !unlocked && styles.tradeCardLocked,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text
                    style={[
                      styles.tradeLabel,
                      selected && styles.tradeLabelSelected,
                    ]}
                  >
                    {option.label.toUpperCase()}
                    {!unlocked ? ' • PRO' : ''}
                  </Text>
                  <Text
                    style={[
                      styles.tradeHint,
                      selected && styles.tradeHintSelected,
                    ]}
                  >
                    {option.licenceHint}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          {tradePackNotice ? (
            <View style={styles.proNoticeBox}>
              <Text style={styles.proNoticeText}>{tradePackNotice}</Text>
              <FieldButton
                label="UNLOCK PRO IN SETTINGS"
                variant="outline"
                onPress={() => router.push('/settings')}
                style={styles.proNoticeBtn}
              />
            </View>
          ) : null}

          <FieldTextInput
            label="Business Name"
            value={name}
            onChangeText={setName}
            maxLength={MAX_LENGTHS.BUSINESS_NAME}
            placeholder="e.g. Bruce's Mobile Mechanical"
            autoCapitalize="words"
            error={errors.name}
          />

          <FieldTextInput
            label="ABN (11 Digits)"
            value={abn}
            onChangeText={setAbn}
            maxLength={MAX_LENGTHS.ABN_INPUT}
            placeholder="51 824 753 556"
            keyboardType="number-pad"
            sensitive
            error={errors.abn}
          />

          <FieldToggleRow
            label="GST Registered"
            description={
              gstRegistered
                ? 'Invoices issue as TAX INVOICE (+10% GST)'
                : 'Invoices issue as INVOICE (No GST)'
            }
            value={gstRegistered}
            onValueChange={setGstRegistered}
            yesLabel="YES"
            noLabel="NO"
          />

          <FieldTextInput
            label={`Licence # (${activePackMeta?.licenceHint ?? 'MRB / EC / HRW'})`}
            value={licenceNo}
            onChangeText={setLicenceNo}
            maxLength={MAX_LENGTHS.LICENCE_NO}
            placeholder="e.g. MRB12345 / EC98765 / HRW4411"
            autoCapitalize="characters"
            sensitive
            error={errors.licence_no}
          />

          <FieldTextInput
            label="PayID (Email, Mobile, or ABN)"
            value={payid}
            onChangeText={setPayid}
            maxLength={MAX_LENGTHS.PAYID}
            placeholder="e.g. 0412 345 678 or accounts@example.com.au"
            keyboardType="email-address"
            autoCapitalize="none"
            sensitive
            error={errors.payid}
          />

          <View style={styles.bankRow}>
            <FieldTextInput
              label="BSB"
              value={bsb}
              onChangeText={setBsb}
              maxLength={MAX_LENGTHS.BSB_INPUT}
              placeholder="062-000"
              keyboardType="number-pad"
              sensitive
              error={errors.bsb}
              containerStyle={styles.bsbField}
            />
            <FieldTextInput
              label="Account #"
              value={acc}
              onChangeText={setAcc}
              maxLength={MAX_LENGTHS.ACC_INPUT}
              placeholder="12345678"
              keyboardType="number-pad"
              sensitive
              error={errors.acc}
              containerStyle={styles.accField}
            />
          </View>

          <FieldToggleRow
            label="App-Switcher Privacy Lock"
            description="Blurs or blocks OS task-switcher snapshots & screen capture"
            value={biometricLockEnabled}
            onValueChange={setBiometricLockEnabled}
            yesLabel="ON"
            noLabel="OFF"
          />

          {errors.form ? (
            <Text style={styles.formError}>{errors.form}</Text>
          ) : null}
        </ScrollView>

        <View style={styles.bottomThumbZone}>
          <FieldButton
            label="SAVE & START WORKING"
            variant="primary"
            size="large"
            loading={submitting}
            onPress={handleSave}
          />
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
  },
  flex: {
    flex: 1,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingTop: ERGONOMICS.SPACING_SM,
    paddingBottom: ERGONOMICS.SPACING_SM,
    borderBottomWidth: 1,
    borderBottomColor: FIELD_COLORS.border,
    gap: 10,
  },
  topTitleWrap: {
    flex: 1,
  },
  brand: {
    color: FIELD_COLORS.amber,
    fontSize: 22,
    fontWeight: '900',
    letterSpacing: 1,
  },
  subtitle: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '700',
    marginTop: 2,
  },
  skipButton: {
    minWidth: 132,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: ERGONOMICS.SPACING_MD,
    paddingBottom: 28,
  },
  sectionHeading: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: 0.8,
    marginBottom: ERGONOMICS.SPACING_XS,
  },
  tradeGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: ERGONOMICS.SPACING_SM,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  tradeCard: {
    width: '48%',
    minHeight: 62,
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: 12,
    paddingVertical: 10,
    justifyContent: 'center',
  },
  tradeCardSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  tradeCardLocked: {
    opacity: 0.72,
  },
  proNoticeBox: {
    backgroundColor: '#2A1803',
    borderWidth: 1,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  proNoticeText: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 8,
  },
  proNoticeBtn: {
    minHeight: 44,
  },
  pressed: {
    opacity: 0.85,
  },
  tradeLabel: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '900',
    letterSpacing: 0.4,
  },
  tradeLabelSelected: {
    color: FIELD_COLORS.blackText,
  },
  tradeHint: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '700',
    marginTop: 2,
  },
  tradeHintSelected: {
    color: '#27272A',
  },
  bankRow: {
    flexDirection: 'row',
    gap: ERGONOMICS.SPACING_SM,
  },
  bsbField: {
    flex: 1,
  },
  accField: {
    flex: 1.4,
  },
  formError: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 15,
    fontWeight: '800',
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  bottomThumbZone: {
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingTop: ERGONOMICS.SPACING_SM,
    paddingBottom: ERGONOMICS.SPACING_MD,
    backgroundColor: FIELD_COLORS.bg,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
});
