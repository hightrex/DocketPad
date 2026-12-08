import { useRouter } from 'expo-router';
import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { FieldButton } from '../src/components';
import { ERGONOMICS, FIELD_COLORS } from '../src/theme/tokens';

export default function TermsAndAtoScreen(): React.JSX.Element {
  const router = useRouter();

  return (
    <SafeAreaView style={styles.root}>
      <View style={styles.topHeader}>
        <FieldButton
          label="← SETTINGS"
          variant="secondary"
          onPress={() => {
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace('/settings');
            }
          }}
          style={styles.backBtn}
        />
        <View style={styles.flex}>
          <Text style={styles.title}>TERMS &amp; ATO RESPONSIBILITY</Text>
          <Text style={styles.subtitle}>Plain-English Offline Terms</Text>
        </View>
      </View>

      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.scrollContent}
      >
        <View style={styles.card}>
          <Text style={styles.heading}>1. Your GST &amp; ATO Compliance</Text>
          <Text style={styles.body}>
            DocketPad helps you calculate GST, issue quotes/invoices, and export BAS summaries, but it is not a registered tax agent or accountant. You are responsible for verifying your ABN, GST registration status, $1,000+ Tax Invoice buyer ABN requirements, BAS lodgement figures, and keeping business records for the ATO&apos;s 5-year retention period.
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.heading}>
            2. Passphrase Responsibility &amp; Offline Backups
          </Text>
          <Text style={styles.body}>
            Your data stays strictly encrypted on your phone—DocketPad operates with zero servers and zero accounts. When you export a portable <Text style={styles.bold}>.dpbak</Text> backup, it is encrypted with your chosen passphrase using AES-256-GCM and PBKDF2-SHA256.
          </Text>
          <Text style={styles.warningBody}>
            Lost passphrases CANNOT be reset or recovered by anyone. Store your passphrase in a secure password manager or safe place, and export backups to iCloud Drive or Google Drive regularly.
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.heading}>
            3. Data Sovereignty &amp; One-Time Pro Unlock
          </Text>
          <Text style={styles.body}>
            You always own your records. Free-tier users are never locked out of reading, viewing, or exporting their existing jobs, issued invoices, or encrypted <Text style={styles.bold}>.dpbak</Text> backups. DocketPad Pro is a single one-time unlock with zero recurring subscriptions.
          </Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.heading}>4. Local Device Security</Text>
          <Text style={styles.body}>
            Database encryption relies on your device&apos;s hardware Keychain/Keystore and your OS lock screen. Enabling Biometric App Lock in Settings adds an extra prompt when returning to the app and hides sensitive bank/ABN details from app-switcher previews.
          </Text>
        </View>
      </ScrollView>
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
    minWidth: 120,
  },
  title: {
    color: FIELD_COLORS.amber,
    fontSize: 18,
    fontWeight: '900',
    letterSpacing: 0.4,
  },
  subtitle: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 12,
    fontWeight: '700',
    marginTop: 2,
  },
  scrollContent: {
    padding: ERGONOMICS.SPACING_MD,
    paddingBottom: 32,
  },
  card: {
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_MD,
  },
  heading: {
    color: FIELD_COLORS.amber,
    fontSize: 16,
    fontWeight: '900',
    marginBottom: 8,
  },
  body: {
    color: FIELD_COLORS.text,
    fontSize: 14.5,
    fontWeight: '600',
    lineHeight: 22,
  },
  warningBody: {
    color: FIELD_COLORS.amber,
    fontSize: 14,
    fontWeight: '800',
    lineHeight: 21,
    marginTop: 10,
  },
  bold: {
    color: FIELD_COLORS.amber,
    fontWeight: '900',
  },
});
