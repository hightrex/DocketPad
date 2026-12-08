import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useState } from 'react';
import {
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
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
import {
  canUseCustomLogo,
  createSkippedBusinessProfile,
  evaluateMonthlyInvoiceAllowance,
  FREE_MONTHLY_ISSUED_INVOICE_LIMIT,
  getCalendarMonthBounds,
  PRO_PRICING_DISPLAY,
  type MonthlyInvoiceAllowance,
} from '../src/domain';
import {
  expoPhotoSandboxRuntime,
  pickOrCaptureImage,
} from '../src/media/expoPhotoSandbox';
import {
  assertSafeMediaFileDeletionPath,
  processAndSaveToSandbox,
} from '../src/media/photoSandbox';
import {
  MAX_BACKUP_PASSPHRASE_LENGTH,
  MIN_BACKUP_PASSPHRASE_LENGTH,
} from '../src/security';
import { checkExpoAppLockAvailability } from '../src/security/expoAppLock';
import {
  exportAndShareEncryptedBackup,
  getLastBackupTimestampAsync,
  pickBackupFileAsync,
  restoreFromEncryptedBackup,
} from '../src/security/expoBackupRuntime';
import { useDocketPad } from '../src/state/DocketPadContext';
import { ERGONOMICS, FIELD_COLORS } from '../src/theme/tokens';

function formatShortDate(iso: string | null): string {
  if (!iso) {
    return 'No backup exported on this device yet';
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return 'Recently backed up';
  }
  const d = new Date(ms);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear());
  const hours = String(d.getHours()).padStart(2, '0');
  const mins = String(d.getMinutes()).padStart(2, '0');
  return `${day}/${month}/${year} ${hours}:${mins}`;
}

export default function SettingsScreen(): React.JSX.Element {
  const router = useRouter();
  const {
    isReady,
    repositories,
    profile,
    entitlement,
    refreshProfile,
    purchasePro,
    restorePro,
    setDevProOverride,
    reloadDatabase,
  } = useDocketPad();

  const [lastBackupAt, setLastBackupAt] = useState<string | null>(null);
  const [allowance, setAllowance] = useState<MonthlyInvoiceAllowance | null>(
    null
  );
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  // Backup Export Modal
  const [exportModalVisible, setExportModalVisible] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportConfirm, setExportConfirm] = useState('');
  const [exportModalError, setExportModalError] = useState<string | null>(null);

  // Backup Restore Modal
  const [restoreModalVisible, setRestoreModalVisible] = useState(false);
  const [selectedBackupUri, setSelectedBackupUri] = useState<string | null>(
    null
  );
  const [selectedBackupName, setSelectedBackupName] = useState<string>('');
  const [restorePassphrase, setRestorePassphrase] = useState('');
  const [restoreModalError, setRestoreModalError] = useState<string | null>(
    null
  );

  const loadSettingsState = useCallback(async () => {
    if (!repositories) {
      return;
    }
    const nowIso = new Date().toISOString();
    const bounds = getCalendarMonthBounds(nowIso);
    const [backupIso, usedCount] = await Promise.all([
      getLastBackupTimestampAsync().catch(() => null),
      repositories.documents.countIssuedInvoicesInRange(
        bounds.startIso,
        bounds.endExclusiveIso
      ),
    ]);
    setLastBackupAt(backupIso);
    setAllowance(
      evaluateMonthlyInvoiceAllowance({
        entitlement,
        issuedInvoicesThisMonth: usedCount,
        nowIso,
      })
    );
  }, [repositories, entitlement]);

  useFocusEffect(
    useCallback(() => {
      if (isReady && repositories) {
        loadSettingsState().catch(() => undefined);
      }
    }, [isReady, repositories, loadSettingsState])
  );

  const biometricEnabled = Boolean(profile?.biometric_lock_enabled);
  const logoAllowed = canUseCustomLogo(entitlement);

  const handleToggleBiometricLock = async (nextEnabled: boolean) => {
    if (!repositories || busyAction) {
      return;
    }
    setBannerError(null);
    setBannerSuccess(null);
    setBusyAction('biometric');
    try {
      if (nextEnabled) {
        const avail = await checkExpoAppLockAvailability();
        if (!avail.supported) {
          setBannerError(
            avail.reason ??
              'Enable Face ID, Touch ID, or a device PIN in OS Settings first.'
          );
          return;
        }
      }
      const base = profile ?? createSkippedBusinessProfile();
      await repositories.businessProfile.upsert({
        ...base,
        biometric_lock_enabled: nextEnabled,
      });
      await refreshProfile();
      setBannerSuccess(
        nextEnabled
          ? 'Biometric App Lock & Privacy Guard enabled.'
          : 'Biometric App Lock turned OFF.'
      );
    } catch (err) {
      setBannerError(
        err instanceof Error
          ? err.message
          : 'Unable to update Biometric App Lock.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmBackupExport = async () => {
    if (busyAction) {
      return;
    }
    setExportModalError(null);
    if (exportPassphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
      setExportModalError(
        `Recovery passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.`
      );
      return;
    }
    if (exportPassphrase !== exportConfirm) {
      setExportModalError('Passphrase confirmation does not match.');
      return;
    }

    setBusyAction('backup-export');
    try {
      const res = await exportAndShareEncryptedBackup(
        exportPassphrase,
        exportConfirm
      );
      setExportPassphrase('');
      setExportConfirm('');
      setExportModalVisible(false);
      setLastBackupAt(res.createdAtIso);
      setBannerError(null);
      setBannerSuccess(
        `Encrypted backup ${res.filename} created (${res.photoCount} sandboxed photo${res.photoCount === 1 ? '' : 's'}).`
      );
    } catch (err) {
      setExportModalError(
        err instanceof Error
          ? err.message
          : 'Failed to create encrypted backup.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickBackupForRestore = async () => {
    if (busyAction) {
      return;
    }
    setBannerError(null);
    setBannerSuccess(null);
    setRestoreModalError(null);
    try {
      const picked = await pickBackupFileAsync();
      if (!picked) {
        return;
      }
      setSelectedBackupUri(picked.uri);
      setSelectedBackupName(picked.name);
      setRestorePassphrase('');
      setRestoreModalVisible(true);
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to open backup file picker.'
      );
    }
  };

  const handleConfirmBackupRestore = async () => {
    if (!selectedBackupUri || busyAction) {
      return;
    }
    setRestoreModalError(null);
    if (restorePassphrase.length === 0) {
      setRestoreModalError('Enter the recovery passphrase for this backup.');
      return;
    }
    setBusyAction('backup-restore');
    try {
      const res = await restoreFromEncryptedBackup(
        selectedBackupUri,
        restorePassphrase
      );
      await reloadDatabase();
      await loadSettingsState();
      setRestorePassphrase('');
      setSelectedBackupUri(null);
      setRestoreModalVisible(false);
      setBannerError(null);
      setBannerSuccess(
        `Backup restored and re-keyed to this device (${res.restoredPhotoCount} photo${res.restoredPhotoCount === 1 ? '' : 's'} restored).`
      );
    } catch (err) {
      setRestoreModalError(
        err instanceof Error
          ? err.message
          : 'Failed to decrypt or restore backup.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handlePickCustomLogo = async () => {
    if (!repositories || busyAction) {
      return;
    }
    if (!logoAllowed) {
      setBannerError(
        'Custom business logo on A4 PDFs requires DocketPad Pro (one-time unlock below).'
      );
      return;
    }
    setBannerError(null);
    setBannerSuccess(null);
    setBusyAction('logo');
    try {
      const picked = await pickOrCaptureImage('gallery');
      if (!picked) {
        return;
      }
      const saved = await processAndSaveToSandbox(
        picked,
        { type: 'job_proof', subFolderOverride: 'logos' },
        expoPhotoSandboxRuntime
      );
      const oldLogo = profile?.logo_path ?? null;
      const base = profile ?? createSkippedBusinessProfile();
      await repositories.businessProfile.upsert({
        ...base,
        logo_path: saved.filePath,
      });
      if (oldLogo && oldLogo !== saved.filePath) {
        try {
          assertSafeMediaFileDeletionPath(
            oldLogo,
            expoPhotoSandboxRuntime.documentDirectory
          );
          await expoPhotoSandboxRuntime.deleteFileIdempotent(oldLogo);
        } catch {
          // Ignore non-sandbox legacy logo path.
        }
      }
      await refreshProfile();
      setBannerSuccess('Business logo updated (EXIF stripped, sandboxed).');
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to save business logo.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveLogo = async () => {
    if (!repositories || !profile?.logo_path || busyAction) {
      return;
    }
    setBusyAction('logo-remove');
    setBannerError(null);
    try {
      const oldLogo = profile.logo_path;
      await repositories.businessProfile.upsert({
        ...profile,
        logo_path: null,
      });
      try {
        assertSafeMediaFileDeletionPath(
          oldLogo,
          expoPhotoSandboxRuntime.documentDirectory
        );
        await expoPhotoSandboxRuntime.deleteFileIdempotent(oldLogo);
      } catch {
        // Ignore cleanup failure for non-sandbox paths.
      }
      await refreshProfile();
      setBannerSuccess('Custom business logo removed.');
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to remove logo.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handlePurchasePro = async () => {
    if (busyAction) {
      return;
    }
    setBusyAction('pro-buy');
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const next = await purchasePro();
      if (next.isPro) {
        setBannerSuccess(
          'DocketPad Pro unlocked! Unlimited invoices, Quick Kits, Trade Packs, Logo, & BAS ZIP are active.'
        );
      }
    } catch (err) {
      setBannerError(
        err instanceof Error
          ? err.message
          : 'Unable to complete Pro unlock.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleRestorePro = async () => {
    if (busyAction) {
      return;
    }
    setBusyAction('pro-restore');
    setBannerError(null);
    setBannerSuccess(null);
    try {
      const next = await restorePro();
      if (next.isPro) {
        setBannerSuccess('Previous DocketPad Pro purchase restored.');
      } else {
        setBannerError('No previous DocketPad Pro purchase found.');
      }
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to restore purchase.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleDevTierToggle = async () => {
    if (!__DEV__ || busyAction) {
      return;
    }
    setBusyAction('dev-tier');
    setBannerError(null);
    try {
      const nextTier = entitlement.isPro ? 'free' : 'pro';
      await setDevProOverride(nextTier);
      setBannerSuccess(
        `[DEV] Switched entitlement mode to ${nextTier.toUpperCase()}.`
      );
    } catch (err) {
      setBannerError(
        err instanceof Error ? err.message : 'Unable to toggle dev Pro state.'
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.topHeader}>
        <FieldButton
          label="← RADAR"
          variant="secondary"
          onPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace('/');
            }
          }}
          style={styles.backBtn}
        />
        <View style={styles.flex}>
          <Text style={styles.title}>SETTINGS &amp; VAULT</Text>
          <Text style={styles.subtitle}>
            Offline Security • Portable Backup • Pro
          </Text>
        </View>
      </View>

      {bannerError ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorText}>{bannerError}</Text>
        </View>
      ) : null}
      {bannerSuccess ? (
        <View style={styles.successBanner}>
          <Text style={styles.successText}>{bannerSuccess}</Text>
        </View>
      ) : null}

      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.scrollContent}
      >
        {/* 1. PORTABLE ENCRYPTED BACKUP REMINDER CARD */}
        <View style={styles.reminderCard}>
          <Text style={styles.reminderBadge}>
            ⚠️ PROTECT YOUR 5-YEAR ATO RECORDS
          </Text>
          <Text style={styles.reminderTitle}>
            Portable Encrypted Backup (.dpbak)
          </Text>
          <Text style={styles.reminderBody}>
            DocketPad stores everything offline on your phone only—no cloud server holds a copy. Export an encrypted <Text style={styles.boldText}>.dpbak</Text> file to iCloud Drive, Google Drive, or local Files regularly so a lost or smashed phone never destroys your invoices, receipts, or BAS records.
          </Text>
          <Text style={styles.backupMeta}>
            Last backup: {formatShortDate(lastBackupAt)}
          </Text>

          <View style={styles.buttonStack}>
            <FieldButton
              label="🔒 EXPORT ENCRYPTED BACKUP (.dpbak)"
              variant="primary"
              size="large"
              onPress={() => {
                setExportModalError(null);
                setExportPassphrase('');
                setExportConfirm('');
                setExportModalVisible(true);
              }}
            />
            <FieldButton
              label="📥 RESTORE FROM .dpbak BACKUP"
              variant="outline"
              onPress={handlePickBackupForRestore}
            />
          </View>
        </View>

        {/* 2. BIOMETRIC APP LOCK & PRIVACY GUARD */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>SECURITY &amp; PRIVACY GUARD</Text>
          <FieldToggleRow
            label="Biometric App Lock"
            description="Require Face ID, Touch ID, or device PIN whenever returning from background + hide app-switcher snapshots"
            value={biometricEnabled}
            onValueChange={handleToggleBiometricLock}
            yesLabel="ON"
            noLabel="OFF"
          />
          <Text style={styles.helperText}>
            OFF by default for fast one-handed site entry. When ON, sensitive ABN, client, and BSB/Account screens are hidden in the OS app switcher.
          </Text>
        </View>

        {/* 3. MONETIZATION: ONE-TIME PRO UNLOCK */}
        <View style={styles.card}>
          <View style={styles.proHeaderRow}>
            <Text style={styles.sectionTitle}>
              DOCKETPAD PRO (NO SUBSCRIPTIONS)
            </Text>
            <View
              style={[
                styles.tierPill,
                entitlement.isPro ? styles.tierPillPro : styles.tierPillFree,
              ]}
            >
              <Text
                style={[
                  styles.tierPillText,
                  entitlement.isPro
                    ? styles.tierPillTextDark
                    : styles.tierPillTextLight,
                ]}
              >
                {entitlement.isPro ? 'PRO ACTIVE' : 'FREE TIER'}
              </Text>
            </View>
          </View>

          {!entitlement.isPro && allowance ? (
            <Text style={styles.proUsageText}>
              Monthly Invoice Allowance: {allowance.usedCount} /{' '}
              {FREE_MONTHLY_ISSUED_INVOICE_LIMIT} issued PDF invoices used in{' '}
              {allowance.monthKey}.
            </Text>
          ) : (
            <Text style={styles.proUsageText}>
              Unlimited PDF invoices, custom logo, Quick Kits, Trade Packs &amp; 1-Tap BAS ZIP active.
            </Text>
          )}

          <Text style={styles.helperText}>
            Free includes unlimited jobs, notes, photos, quotes, and up to 5 issued PDF invoices/month. One-time upgrade ({PRO_PRICING_DISPLAY}) unlocks unlimited invoices, Custom Logo, Quick Kits, Trade Packs, and 1-Tap Quarterly BAS ZIP Export.
          </Text>
          <Text style={styles.sovereigntyNote}>
            Data Sovereignty Guarantee: Free users are NEVER locked out of reading, viewing, or exporting existing jobs, invoices, or encrypted .dpbak backups.
          </Text>

          {!entitlement.isPro ? (
            <View style={styles.buttonStack}>
              <FieldButton
                label="UNLOCK DOCKETPAD PRO (ONE-TIME)"
                variant="primary"
                loading={busyAction === 'pro-buy'}
                onPress={handlePurchasePro}
              />
              <FieldButton
                label="RESTORE PREVIOUS PURCHASE"
                variant="secondary"
                loading={busyAction === 'pro-restore'}
                onPress={handleRestorePro}
              />
            </View>
          ) : null}

          {__DEV__ ? (
            <View style={styles.devBox}>
              <Text style={styles.devTitle}>
                DEV MODE TEST TOGGLE (ONLY IN __DEV__)
              </Text>
              <FieldButton
                label={
                  entitlement.isPro
                    ? '[DEV] SWITCH TO FREE TIER'
                    : '[DEV] SWITCH TO PRO TIER'
                }
                variant="outline"
                loading={busyAction === 'dev-tier'}
                onPress={handleDevTierToggle}
              />
            </View>
          ) : null}
        </View>

        {/* 4. BUSINESS PROFILE & CUSTOM LOGO */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>BUSINESS PROFILE &amp; LOGO</Text>
          <Text style={styles.profileSummary}>
            {profile?.name ? profile.name : 'Business profile not set yet'} •{' '}
            {(profile?.trade_pack ?? 'general').toUpperCase()} PACK
          </Text>

          {profile?.logo_path ? (
            <View style={styles.logoPreviewRow}>
              <Image
                source={{ uri: profile.logo_path }}
                style={styles.logoPreview}
                resizeMode="contain"
              />
              <FieldButton
                label="REMOVE LOGO"
                variant="danger"
                loading={busyAction === 'logo-remove'}
                onPress={handleRemoveLogo}
                style={styles.flex}
              />
            </View>
          ) : null}

          <View style={styles.buttonStack}>
            <FieldButton
              label="EDIT BUSINESS PROFILE & TRADE PACK"
              variant="secondary"
              onPress={() => router.push('/onboarding')}
            />
            <FieldButton
              label={
                logoAllowed
                  ? profile?.logo_path
                    ? 'CHANGE BUSINESS LOGO'
                    : 'UPLOAD BUSINESS LOGO'
                  : '🔒 CUSTOM BUSINESS LOGO (PRO)'
              }
              variant="outline"
              loading={busyAction === 'logo'}
              onPress={handlePickCustomLogo}
            />
          </View>
        </View>

        {/* 5. TERMS & ATO RESPONSIBILITY */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>LEGAL &amp; COMPLIANCE</Text>
          <Text style={styles.helperText}>
            Review plain-English terms regarding ATO / GST verification, 5-year record keeping, and zero-knowledge backup passphrase responsibility.
          </Text>
          <FieldButton
            label="TERMS & ATO RESPONSIBILITY"
            variant="secondary"
            onPress={() => router.push('/terms')}
          />
        </View>
      </ScrollView>

      {/* EXPORT BACKUP PASSPHRASE MODAL */}
      <Modal
        visible={exportModalVisible}
        animationType="slide"
        transparent={false}
        onRequestClose={() => setExportModalVisible(false)}
      >
        <SafeAreaView style={styles.root}>
          <KeyboardAvoidingView
            style={styles.flex}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <View style={styles.topHeader}>
              <FieldButton
                label="CANCEL"
                variant="secondary"
                disabled={busyAction === 'backup-export'}
                onPress={() => setExportModalVisible(false)}
                style={styles.backBtn}
              />
              <View style={styles.flex}>
                <Text style={styles.title}>ENCRYPT BACKUP</Text>
                <Text style={styles.subtitle}>
                  AES-256-GCM • PBKDF2-SHA256
                </Text>
              </View>
            </View>

            <ScrollView
              style={styles.flex}
              contentContainerStyle={styles.scrollContent}
              keyboardShouldPersistTaps="handled"
            >
              <View style={styles.reminderCard}>
                <Text style={styles.reminderTitle}>
                  Choose a Strong Recovery Passphrase
                </Text>
                <Text style={styles.reminderBody}>
                  Minimum 12 characters. This passphrase encrypts your SQLite vault and job/receipt photos independently of this phone&apos;s hardware Keychain—so you can restore onto a brand-new phone if this one is smashed or lost.
                </Text>
                <Text style={styles.warningNote}>
                  Important: DocketPad has no servers and cannot reset or recover a forgotten passphrase. Write it down somewhere safe.
                </Text>
              </View>

              <FieldTextInput
                label="Recovery Passphrase (min 12 chars)"
                value={exportPassphrase}
                onChangeText={setExportPassphrase}
                maxLength={MAX_BACKUP_PASSPHRASE_LENGTH}
                placeholder="Enter at least 12 characters"
                autoCapitalize="none"
                sensitive
                secureTextEntry
              />

              <FieldTextInput
                label="Confirm Recovery Passphrase"
                value={exportConfirm}
                onChangeText={setExportConfirm}
                maxLength={MAX_BACKUP_PASSPHRASE_LENGTH}
                placeholder="Re-enter recovery passphrase"
                autoCapitalize="none"
                sensitive
                secureTextEntry
                error={exportModalError ?? undefined}
              />

              <FieldButton
                label="CREATE & SHARE .dpbak BACKUP"
                variant="primary"
                size="large"
                loading={busyAction === 'backup-export'}
                onPress={handleConfirmBackupExport}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>

      {/* RESTORE BACKUP PASSPHRASE MODAL */}
      <Modal
        visible={restoreModalVisible}
        animationType="slide"
        transparent={false}
        onRequestClose={() => setRestoreModalVisible(false)}
      >
        <SafeAreaView style={styles.root}>
          <KeyboardAvoidingView
            style={styles.flex}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          >
            <View style={styles.topHeader}>
              <FieldButton
                label="CANCEL"
                variant="secondary"
                disabled={busyAction === 'backup-restore'}
                onPress={() => setRestoreModalVisible(false)}
                style={styles.backBtn}
              />
              <View style={styles.flex}>
                <Text style={styles.title}>RESTORE BACKUP</Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                  {selectedBackupName}
                </Text>
              </View>
            </View>

            <ScrollView
              style={styles.flex}
              contentContainerStyle={styles.scrollContent}
              keyboardShouldPersistTaps="handled"
            >
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>VERIFY &amp; RESTORE</Text>
                <Text style={styles.helperText}>
                  DocketPad verifies the AES-256-GCM authentication tag and scans all ZIP entries before touching your live data. A wrong passphrase or tampered file aborts safely.
                </Text>
              </View>

              <FieldTextInput
                label="Backup Recovery Passphrase"
                value={restorePassphrase}
                onChangeText={setRestorePassphrase}
                maxLength={MAX_BACKUP_PASSPHRASE_LENGTH}
                placeholder="Enter backup passphrase"
                autoCapitalize="none"
                sensitive
                secureTextEntry
                error={restoreModalError ?? undefined}
              />

              <FieldButton
                label="DECRYPT & RESTORE VAULT"
                variant="primary"
                size="large"
                loading={busyAction === 'backup-restore'}
                onPress={handleConfirmBackupRestore}
              />
            </ScrollView>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </Modal>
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
  topHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: ERGONOMICS.SPACING_SM,
    borderBottomWidth: 1,
    borderBottomColor: FIELD_COLORS.border,
    gap: 12,
  },
  backBtn: {
    minWidth: 108,
  },
  title: {
    color: FIELD_COLORS.amber,
    fontSize: 19,
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  subtitle: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '700',
    marginTop: 2,
  },
  errorBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginTop: ERGONOMICS.SPACING_SM,
    backgroundColor: '#2B0B0E',
    borderWidth: 2,
    borderColor: FIELD_COLORS.dangerRed,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
  },
  errorText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 14,
    fontWeight: '800',
  },
  successBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginTop: ERGONOMICS.SPACING_SM,
    backgroundColor: '#052E16',
    borderWidth: 2,
    borderColor: FIELD_COLORS.successGreen,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 12,
  },
  successText: {
    color: FIELD_COLORS.successGreen,
    fontSize: 14,
    fontWeight: '800',
  },
  scrollContent: {
    padding: ERGONOMICS.SPACING_MD,
    paddingBottom: 32,
  },
  reminderCard: {
    backgroundColor: '#2A1803',
    borderWidth: 2,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  reminderBadge: {
    color: FIELD_COLORS.amber,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.7,
    marginBottom: 4,
  },
  reminderTitle: {
    color: FIELD_COLORS.text,
    fontSize: 18,
    fontWeight: '900',
    marginBottom: 6,
  },
  reminderBody: {
    color: FIELD_COLORS.text,
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 20,
    marginBottom: 10,
  },
  boldText: {
    fontWeight: '900',
    color: FIELD_COLORS.amber,
  },
  backupMeta: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 12,
  },
  warningNote: {
    color: FIELD_COLORS.amber,
    fontSize: 13,
    fontWeight: '800',
    lineHeight: 19,
  },
  card: {
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  sectionTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: 0.7,
    marginBottom: 10,
  },
  helperText: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13.5,
    fontWeight: '600',
    lineHeight: 20,
    marginBottom: 10,
  },
  buttonStack: {
    gap: 10,
  },
  proHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 8,
  },
  tierPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  tierPillPro: {
    backgroundColor: FIELD_COLORS.amber,
  },
  tierPillFree: {
    backgroundColor: FIELD_COLORS.surfaceElevated,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
  },
  tierPillText: {
    fontSize: 11.5,
    fontWeight: '900',
    letterSpacing: 0.5,
  },
  tierPillTextDark: {
    color: FIELD_COLORS.blackText,
  },
  tierPillTextLight: {
    color: FIELD_COLORS.text,
  },
  proUsageText: {
    color: FIELD_COLORS.text,
    fontSize: 14.5,
    fontWeight: '800',
    marginBottom: 8,
  },
  sovereigntyNote: {
    color: FIELD_COLORS.successGreen,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 19,
    marginBottom: 12,
  },
  devBox: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
  devTitle: {
    color: FIELD_COLORS.amber,
    fontSize: 12,
    fontWeight: '900',
    marginBottom: 8,
  },
  profileSummary: {
    color: FIELD_COLORS.text,
    fontSize: 15,
    fontWeight: '800',
    marginBottom: 12,
  },
  logoPreviewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginBottom: 12,
  },
  logoPreview: {
    width: 64,
    height: 64,
    borderRadius: 8,
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
  },
});
