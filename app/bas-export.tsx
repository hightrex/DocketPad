import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { FieldButton, FieldTextInput } from '../src/components';
import type {
  Client,
  DocumentRecord,
  Job,
  LineItem,
  Photo,
} from '../src/db';
import {
  buildBasSummaryCsv,
  canUseBasZipExport,
  createSkippedBusinessProfile,
  formatCentsToDollars,
  getCurrentAustralianQuarter,
  listAustralianQuarterPresets,
  parseBasDateRangeBounds,
  type BasPeriodSelection,
  type BasQuarterOption,
} from '../src/domain';
import { useDocketPad } from '../src/state/DocketPadContext';
import { ERGONOMICS, FIELD_COLORS } from '../src/theme/tokens';
import {
  generateBasZipFromRepositories,
  shareBasZipArchive,
} from '../src/workflows/expoBasExportRuntime';

export default function BasExportScreen(): React.JSX.Element {
  const router = useRouter();
  const { isReady, repositories, profile, entitlement } = useDocketPad();
  const basZipAllowed = canUseBasZipExport(entitlement);

  const quarterPresets = useMemo(() => listAustralianQuarterPresets(), []);
  const initialQuarter: BasQuarterOption = useMemo(
    () => quarterPresets[1] ?? quarterPresets[0] ?? getCurrentAustralianQuarter(),
    [quarterPresets]
  );

  const [mode, setMode] = useState<'quarter' | 'custom'>('quarter');
  const [selectedQuarterId, setSelectedQuarterId] = useState(initialQuarter.id);
  const [customStart, setCustomStart] = useState(initialQuarter.startDate);
  const [customEnd, setCustomEnd] = useState(initialQuarter.endDate);

  const [clients, setClients] = useState<Client[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [lineItemsByJobId, setLineItemsByJobId] = useState<
    Record<string, readonly LineItem[]>
  >({});
  const [documentsByJobId, setDocumentsByJobId] = useState<
    Record<string, readonly DocumentRecord[]>
  >({});
  const [photosByJobId, setPhotosByJobId] = useState<
    Record<string, readonly Photo[]>
  >({});

  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  const loadVaultData = useCallback(async () => {
    if (!repositories) {
      return;
    }
    setLoading(true);
    setErrorBanner(null);
    try {
      const [
        allClients,
        activeJobs,
        quotedJobs,
        invoicedJobs,
        paidJobs,
        voidJobs,
      ] = await Promise.all([
        repositories.clients.listAll(),
        repositories.jobs.listByStatus('active'),
        repositories.jobs.listByStatus('quoted'),
        repositories.jobs.listByStatus('invoiced'),
        repositories.jobs.listByStatus('paid'),
        repositories.jobs.listByStatus('void'),
      ]);

      const mergedJobs = [
        ...activeJobs,
        ...quotedJobs,
        ...invoicedJobs,
        ...paidJobs,
        ...voidJobs,
      ];

      const itemsMap: Record<string, readonly LineItem[]> = {};
      const docsMap: Record<string, readonly DocumentRecord[]> = {};
      const photosMap: Record<string, readonly Photo[]> = {};

      const BATCH = 10;
      for (let i = 0; i < mergedJobs.length; i += BATCH) {
        const slice = mergedJobs.slice(i, i + BATCH);
        await Promise.all(
          slice.map(async (j) => {
            const [li, dc, ph] = await Promise.all([
              repositories.lineItems.listByJobId(j.id),
              repositories.documents.listByJobId(j.id),
              repositories.photos.listByJobId(j.id),
            ]);
            itemsMap[j.id] = li;
            docsMap[j.id] = dc;
            photosMap[j.id] = ph;
          })
        );
      }

      setClients(allClients);
      setJobs(mergedJobs);
      setLineItemsByJobId(itemsMap);
      setDocumentsByJobId(docsMap);
      setPhotosByJobId(photosMap);
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to load BAS summary data.'
      );
    } finally {
      setLoading(false);
    }
  }, [repositories]);

  useFocusEffect(
    useCallback(() => {
      if (isReady && repositories) {
        loadVaultData();
      }
    }, [isReady, repositories, loadVaultData])
  );

  const selectedQuarter = useMemo(
    () =>
      quarterPresets.find((q) => q.id === selectedQuarterId) ?? initialQuarter,
    [quarterPresets, selectedQuarterId, initialQuarter]
  );

  const activePeriod = useMemo<{
    readonly selection: BasPeriodSelection | null;
    readonly error: string | null;
  }>(() => {
    if (mode === 'quarter') {
      return {
        selection: {
          periodLabel: selectedQuarter.label,
          startDate: selectedQuarter.startDate,
          endDate: selectedQuarter.endDate,
        },
        error: null,
      };
    }
    try {
      const bounds = parseBasDateRangeBounds(customStart, customEnd);
      return {
        selection: {
          periodLabel: `${bounds.startDate}_to_${bounds.endDate}`,
          startDate: bounds.startDate,
          endDate: bounds.endDate,
        },
        error: null,
      };
    } catch (err) {
      return {
        selection: null,
        error: err instanceof Error ? err.message : 'Invalid custom date range.',
      };
    }
  }, [mode, selectedQuarter, customStart, customEnd]);

  const preview = useMemo(() => {
    if (!activePeriod.selection) {
      return null;
    }
    try {
      const effectiveProfile = profile ?? createSkippedBusinessProfile();
      const summary = buildBasSummaryCsv({
        period: activePeriod.selection,
        profile: effectiveProfile,
        clients,
        jobs,
        lineItemsByJobId,
        documentsByJobId,
        photosByJobId,
      });

      const bounds = parseBasDateRangeBounds(
        activePeriod.selection.startDate,
        activePeriod.selection.endDate
      );

      let invoiceCount = 0;
      const invoicedJobIds = new Set<string>();
      for (const job of jobs) {
        const docs = documentsByJobId[job.id] ?? [];
        for (const doc of docs) {
          const ms = doc.issued_at ? Date.parse(doc.issued_at) : NaN;
          if (
            (doc.doc_type === 'invoice' || doc.doc_type === 'credit_note') &&
            doc.status !== 'draft' &&
            doc.status !== 'void' &&
            Number.isFinite(ms) &&
            ms >= bounds.startMs &&
            ms <= bounds.endMs
          ) {
            invoiceCount += 1;
            if (doc.doc_type === 'invoice') {
              invoicedJobIds.add(job.id);
            }
          }
        }
      }

      let receiptCount = 0;
      for (const job of jobs) {
        const photos = photosByJobId[job.id] ?? [];
        for (const p of photos) {
          if (p.type !== 'receipt') {
            continue;
          }
          const ms = Date.parse(p.created_at);
          if (
            (Number.isFinite(ms) && ms >= bounds.startMs && ms <= bounds.endMs) ||
            invoicedJobIds.has(job.id)
          ) {
            receiptCount += 1;
          }
        }
      }

      return {
        summary,
        invoiceCount,
        receiptCount,
      };
    } catch {
      return null;
    }
  }, [
    activePeriod.selection,
    profile,
    clients,
    jobs,
    lineItemsByJobId,
    documentsByJobId,
    photosByJobId,
  ]);

  const handleExportAndShareBasZip = async () => {
    if (!basZipAllowed) {
      router.push('/settings');
      return;
    }
    if (!repositories || !activePeriod.selection || exporting) {
      return;
    }
    setExporting(true);
    setErrorBanner(null);
    setSuccessBanner(null);
    try {
      const exported = await generateBasZipFromRepositories(
        repositories,
        activePeriod.selection
      );
      setSuccessBanner(
        `Built ${exported.zipFilename} (${exported.invoicePdfCount} PDFs, ${exported.receiptPhotoCount} receipts).`
      );
      await shareBasZipArchive(
        exported.zipUri,
        `Share ${exported.zipFilename}`
      );
    } catch (err) {
      setErrorBanner(
        err instanceof Error ? err.message : 'Unable to export BAS ZIP.'
      );
    } finally {
      setExporting(false);
    }
  };

  return (
    <SafeAreaView style={styles.root}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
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
            <Text style={styles.title}>ACCOUNTANT BAS ZIP</Text>
            <Text style={styles.subtitle}>
              Formula-Safe CSV + Invoice PDFs + Private Receipts
            </Text>
          </View>
        </View>

        {errorBanner ? (
          <View style={styles.errorBanner}>
            <Text style={styles.errorText}>{errorBanner}</Text>
          </View>
        ) : null}
        {successBanner ? (
          <View style={styles.successBanner}>
            <Text style={styles.successText}>{successBanner}</Text>
          </View>
        ) : null}

        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={FIELD_COLORS.amber} />
            <Text style={styles.loadingText}>Calculating BAS totals...</Text>
          </View>
        ) : (
          <ScrollView
            style={styles.flex}
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            {/* Period Mode Selector */}
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>1. SELECT BAS PERIOD</Text>
              <View style={styles.modeRow}>
                <FieldButton
                  label="AU FY QUARTER"
                  variant={mode === 'quarter' ? 'primary' : 'secondary'}
                  onPress={() => setMode('quarter')}
                  style={styles.flex}
                />
                <FieldButton
                  label="CUSTOM DATES"
                  variant={mode === 'custom' ? 'primary' : 'secondary'}
                  onPress={() => setMode('custom')}
                  style={styles.flex}
                />
              </View>

              {mode === 'quarter' ? (
                <View style={styles.quarterGrid}>
                  {quarterPresets.map((q) => {
                    const selected = q.id === selectedQuarter.id;
                    return (
                      <Pressable
                        key={q.id}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => setSelectedQuarterId(q.id)}
                        style={[
                          styles.quarterCard,
                          selected && styles.quarterCardSelected,
                        ]}
                      >
                        <Text
                          style={[
                            styles.quarterLabel,
                            selected && styles.quarterLabelSelected,
                          ]}
                        >
                          {q.label}
                        </Text>
                        <Text
                          style={[
                            styles.quarterSub,
                            selected && styles.quarterSubSelected,
                          ]}
                        >
                          {q.subtitle}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : (
                <View style={styles.customDatesWrap}>
                  <FieldTextInput
                    label="Start Date (YYYY-MM-DD)"
                    value={customStart}
                    onChangeText={setCustomStart}
                    maxLength={10}
                    placeholder="2026-10-01"
                    autoCapitalize="none"
                  />
                  <FieldTextInput
                    label="End Date (YYYY-MM-DD)"
                    value={customEnd}
                    onChangeText={setCustomEnd}
                    maxLength={10}
                    placeholder="2026-12-31"
                    autoCapitalize="none"
                    error={activePeriod.error ?? undefined}
                  />
                </View>
              )}
            </View>

            {/* Live BAS Summary Preview */}
            {preview ? (
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>
                  2. BAS SUMMARY PREVIEW ({activePeriod.selection?.periodLabel})
                </Text>

                <View style={styles.metricRow}>
                  <Text style={styles.metricLabel}>Gross Sales (Inc GST)</Text>
                  <Text style={styles.metricValue}>
                    {formatCentsToDollars(preview.summary.totalGrossCents)}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.metricLabel}>1A • GST Collected</Text>
                  <Text style={styles.metricValue}>
                    {formatCentsToDollars(
                      preview.summary.totalGstCollectedCents
                    )}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.metricLabel}>Supplier Expenses</Text>
                  <Text style={styles.metricValue}>
                    {formatCentsToDollars(preview.summary.totalExpensesCents)}
                  </Text>
                </View>
                <View style={styles.metricRow}>
                  <Text style={styles.metricLabel}>1B • GST Paid (Credits)</Text>
                  <Text style={styles.metricValue}>
                    {formatCentsToDollars(preview.summary.totalGstPaidCents)}
                  </Text>
                </View>

                <View style={[styles.metricRow, styles.netRow]}>
                  <Text style={styles.netLabel}>NET GST PAYABLE</Text>
                  <Text style={styles.netValue}>
                    {formatCentsToDollars(
                      preview.summary.totalGstCollectedCents -
                        preview.summary.totalGstPaidCents
                    )}
                  </Text>
                </View>

                <View style={styles.contentsBox}>
                  <Text style={styles.contentsHeading}>
                    INCLUDED IN ZIP ARCHIVE:
                  </Text>
                  <Text style={styles.contentsItem}>
                    • BAS_Summary.csv ({preview.summary.rows.length} row
                    {preview.summary.rows.length === 1 ? '' : 's'}, formula-safe)
                  </Text>
                  <Text style={styles.contentsItem}>
                    • /Invoices/ ({preview.invoiceCount} issued A4 PDF
                    {preview.invoiceCount === 1 ? '' : 's'})
                  </Text>
                  <Text style={styles.contentsItem}>
                    • /Receipts/ ({preview.receiptCount} private supplier receipt photo
                    {preview.receiptCount === 1 ? '' : 's'})
                  </Text>
                </View>
              </View>
            ) : null}
          </ScrollView>
        )}

        <View style={styles.bottomCta}>
          {!basZipAllowed ? (
            <View style={styles.proGateNote}>
              <Text style={styles.proGateText}>
                You can preview your live BAS GST totals free anytime. 1-Tap Quarterly BAS ZIP Export requires DocketPad Pro (one-time unlock, no subscriptions).
              </Text>
            </View>
          ) : null}
          <FieldButton
            label={
              basZipAllowed
                ? '📦 1-TAP EXPORT & SHARE BAS ZIP'
                : '🔒 UNLOCK PRO FOR 1-TAP BAS ZIP'
            }
            variant="primary"
            size="radar"
            loading={exporting}
            disabled={basZipAllowed && (!activePeriod.selection || loading)}
            onPress={handleExportAndShareBasZip}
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
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  loadingText: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '700',
    marginTop: 12,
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
    paddingBottom: 24,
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
    marginBottom: 12,
  },
  modeRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 14,
  },
  quarterGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  quarterCard: {
    width: '48%',
    minHeight: 66,
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    padding: 10,
    justifyContent: 'center',
  },
  quarterCardSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  quarterLabel: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '900',
  },
  quarterLabelSelected: {
    color: FIELD_COLORS.blackText,
  },
  quarterSub: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 11.5,
    fontWeight: '700',
    marginTop: 2,
  },
  quarterSubSelected: {
    color: '#27272A',
  },
  customDatesWrap: {
    marginTop: 4,
  },
  metricRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 6,
  },
  metricLabel: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 15,
    fontWeight: '700',
  },
  metricValue: {
    color: FIELD_COLORS.text,
    fontSize: 16,
    fontWeight: '900',
  },
  netRow: {
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    marginTop: 6,
    paddingTop: 10,
  },
  netLabel: {
    color: FIELD_COLORS.amber,
    fontSize: 16,
    fontWeight: '900',
  },
  netValue: {
    color: FIELD_COLORS.amber,
    fontSize: 21,
    fontWeight: '900',
  },
  contentsBox: {
    marginTop: 14,
    backgroundColor: FIELD_COLORS.bg,
    borderWidth: 1,
    borderColor: FIELD_COLORS.border,
    borderRadius: 8,
    padding: 12,
  },
  contentsHeading: {
    color: FIELD_COLORS.amber,
    fontSize: 11.5,
    fontWeight: '900',
    marginBottom: 6,
    letterSpacing: 0.5,
  },
  contentsItem: {
    color: FIELD_COLORS.text,
    fontSize: 13.5,
    fontWeight: '700',
    marginBottom: 4,
  },
  bottomCta: {
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingTop: ERGONOMICS.SPACING_SM,
    paddingBottom: ERGONOMICS.SPACING_MD,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
    backgroundColor: FIELD_COLORS.bg,
  },
  proGateNote: {
    backgroundColor: '#2A1803',
    borderWidth: 1,
    borderColor: FIELD_COLORS.amber,
    borderRadius: 8,
    padding: 10,
    marginBottom: 10,
  },
  proGateText: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '700',
    lineHeight: 18,
  },
});
