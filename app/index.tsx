import * as Linking from 'expo-linking';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { FieldButton } from '../src/components';
import type { DocumentRecord, Job, LineItem } from '../src/db';
import {
  buildHomeRadarModel,
  buildOverdueReminderMessage,
  buildSmsUrl,
  formatCentsToDollars,
  type HomeRadarModel,
  type RadarJobCard,
  type RadarTabKey,
} from '../src/domain';
import { useDocketPad } from '../src/state/DocketPadContext';
import { ERGONOMICS, FIELD_COLORS } from '../src/theme/tokens';

const EMPTY_RADAR: HomeRadarModel = {
  totalUnpaidCents: 0,
  active: [],
  quotes: [],
  unpaid: [],
  paid: [],
};

export default function HomeRadarScreen(): React.JSX.Element {
  const router = useRouter();
  const { isReady, repositories, profile } = useDocketPad();

  const [activeTab, setActiveTab] = useState<RadarTabKey>('active');
  const [radar, setRadar] = useState<HomeRadarModel>(EMPTY_RADAR);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const hasLoadedOnceRef = useRef(false);

  const loadRadar = useCallback(async () => {
    if (!repositories) {
      return;
    }
    if (!hasLoadedOnceRef.current) {
      setLoading(true);
    }
    setLoadError(null);
    try {
      const [clients, activeJobs, quotedJobs, invoicedJobs, paidJobs] =
        await Promise.all([
          repositories.clients.listAll(),
          repositories.jobs.listByStatus('active'),
          repositories.jobs.listByStatus('quoted'),
          repositories.jobs.listByStatus('invoiced'),
          repositories.jobs.listByStatus('paid'),
        ]);

      const allJobs: Job[] = [
        ...activeJobs,
        ...quotedJobs,
        ...invoicedJobs,
        ...paidJobs,
      ].sort((a, b) => b.updated_at.localeCompare(a.updated_at));

      const lineItemsByJobId: Record<string, readonly LineItem[]> = {};
      const documentsByJobId: Record<string, readonly DocumentRecord[]> = {};

      const BATCH_SIZE = 10;
      for (let idx = 0; idx < allJobs.length; idx += BATCH_SIZE) {
        const chunk = allJobs.slice(idx, idx + BATCH_SIZE);
        await Promise.all(
          chunk.map(async (job) => {
            const [items, docs] = await Promise.all([
              repositories.lineItems.listByJobId(job.id),
              repositories.documents.listByJobId(job.id),
            ]);
            lineItemsByJobId[job.id] = items;
            documentsByJobId[job.id] = docs;
          })
        );
      }

      const model = buildHomeRadarModel({
        jobs: allJobs,
        clients,
        lineItemsByJobId,
        documentsByJobId,
        gstRegistered: Boolean(profile?.gst_registered),
      });

      setRadar(model);
      hasLoadedOnceRef.current = true;
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Unable to load job radar.'
      );
    } finally {
      setLoading(false);
    }
  }, [repositories, profile?.gst_registered]);

  useFocusEffect(
    useCallback(() => {
      if (isReady && repositories) {
        loadRadar();
      }
    }, [isReady, repositories, loadRadar])
  );

  const tabItems = useMemo<readonly RadarJobCard[]>(() => {
    if (activeTab === 'quotes') {
      return radar.quotes;
    }
    if (activeTab === 'unpaid') {
      return radar.unpaid;
    }
    if (activeTab === 'paid') {
      return radar.paid;
    }
    return radar.active;
  }, [activeTab, radar]);

  const businessTitle =
    profile && profile.name.trim().length > 0 ? profile.name : 'DOCKETPAD';

  const handleSendOverdueReminder = useCallback(
    async (card: RadarJobCard) => {
      try {
        const message = buildOverdueReminderMessage({
          clientName: card.clientName,
          docNumber: card.docNumber,
          balanceDueCents: card.unpaidCents,
          overdueDays: card.overdueDays,
          payId: profile?.payid ?? null,
          bsb: profile?.bsb ?? null,
          acc: profile?.acc ?? null,
        });
        const smsUrl = buildSmsUrl(card.clientPhone, message, Platform.OS);
        await Linking.openURL(smsUrl);
      } catch (err) {
        setLoadError(
          err instanceof Error
            ? err.message
            : 'Unable to open SMS app for overdue reminder.'
        );
      }
    },
    [profile]
  );

  return (
    <SafeAreaView style={styles.root}>
      {/* Top Bar */}
      <View style={styles.topHeader}>
        <View style={styles.headerTextWrap}>
          <Text style={styles.businessName} numberOfLines={1}>
            {businessTitle}
          </Text>
          <Text style={styles.tradeBadge}>
            {(profile?.trade_pack ?? 'general').toUpperCase()} • OFFLINE VAULT
          </Text>
        </View>
        <View style={styles.headerActions}>
          <FieldButton
            label="BAS ZIP"
            variant="outline"
            onPress={() => router.push('/bas-export')}
            style={styles.basButton}
          />
          <FieldButton
            label="PROFILE"
            variant="secondary"
            onPress={() => router.push('/onboarding')}
            style={styles.profileButton}
          />
        </View>
      </View>

      {/* Total $ Unpaid Summary Banner */}
      <View style={styles.unpaidBanner}>
        <Text style={styles.unpaidLabel}>TOTAL UNPAID</Text>
        <Text style={styles.unpaidAmount}>
          {formatCentsToDollars(radar.totalUnpaidCents)}
        </Text>
        <Text style={styles.unpaidSub}>
          {radar.unpaid.length === 0
            ? 'All invoices settled'
            : `${radar.unpaid.length} unpaid invoice${radar.unpaid.length === 1 ? '' : 's'}`}
        </Text>
      </View>

      {/* 4-Tab Radar Bar */}
      <View style={styles.tabBar}>
        {(
          [
            { key: 'active', label: `ACTIVE (${radar.active.length})` },
            { key: 'quotes', label: `QUOTES (${radar.quotes.length})` },
            { key: 'unpaid', label: `UNPAID (${radar.unpaid.length})` },
            { key: 'paid', label: `PAID (${radar.paid.length})` },
          ] as const
        ).map((tab) => {
          const selected = activeTab === tab.key;
          return (
            <Pressable
              key={tab.key}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => setActiveTab(tab.key)}
              style={({ pressed }) => [
                styles.tabButton,
                selected && styles.tabButtonSelected,
                pressed && styles.pressed,
              ]}
            >
              <Text
                numberOfLines={1}
                style={[
                  styles.tabText,
                  selected && styles.tabTextSelected,
                ]}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Job List */}
      <View style={styles.listContainer}>
        {loading ? (
          <View style={styles.emptyState}>
            <ActivityIndicator size="large" color={FIELD_COLORS.amber} />
            <Text style={styles.emptyText}>Loading jobs...</Text>
          </View>
        ) : loadError ? (
          <View style={styles.emptyState}>
            <Text style={styles.errorText}>{loadError}</Text>
            <FieldButton
              label="RETRY"
              variant="secondary"
              onPress={loadRadar}
              style={styles.retryBtn}
            />
          </View>
        ) : (
          <FlatList
            data={tabItems}
            keyExtractor={(item) => item.job.id}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <View style={styles.emptyState}>
                <Text style={styles.emptyTitle}>
                  No {activeTab.toUpperCase()} jobs
                </Text>
                <Text style={styles.emptyText}>
                  Tap + NEW JOB below to start a job on site.
                </Text>
              </View>
            }
            renderItem={({ item }) => {
              const displayAmount =
                activeTab === 'unpaid' ? item.unpaidCents : item.totalCents;
              const notesPreview = item.job.notes?.trim() ?? '';
              return (
                <View style={styles.jobCard}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      router.push({
                        pathname: '/job/[id]',
                        params: { id: item.job.id },
                      })
                    }
                    style={({ pressed }) => [pressed && styles.pressed]}
                  >
                    <View style={styles.jobCardTop}>
                      <Text style={styles.clientName} numberOfLines={1}>
                        {item.clientName}
                      </Text>
                      <Text style={styles.jobAmount}>
                        {formatCentsToDollars(displayAmount)}
                      </Text>
                    </View>

                    <View style={styles.jobCardBottom}>
                      <Text style={styles.jobMeta} numberOfLines={1}>
                        {item.docNumber
                          ? `${item.docNumber} • `
                          : ''}
                        {notesPreview.length > 0
                          ? notesPreview
                          : 'Tap to open workspace, photos & parts'}
                      </Text>

                      {activeTab === 'unpaid' ? (
                        <View
                          style={[
                            styles.overdueBadge,
                            item.overdueDays >= 1
                              ? styles.overdueBadgeDanger
                              : styles.overdueBadgeToday,
                          ]}
                        >
                          <Text
                            style={[
                              styles.overdueBadgeText,
                              item.overdueDays === 0 && styles.overdueTextDark,
                            ]}
                          >
                            {item.overdueDays >= 1
                              ? `${item.overdueDays}d OVERDUE`
                              : 'DUE TODAY'}
                          </Text>
                        </View>
                      ) : activeTab === 'paid' ? (
                        <View style={[styles.overdueBadge, styles.paidBadge]}>
                          <Text
                            style={[
                              styles.overdueBadgeText,
                              styles.overdueTextDark,
                            ]}
                          >
                            PAID
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </Pressable>

                  {activeTab === 'unpaid' ? (
                    <FieldButton
                      label="SEND OVERDUE REMINDER"
                      variant="outline"
                      onPress={() => handleSendOverdueReminder(item)}
                      style={styles.reminderBtn}
                    />
                  ) : null}
                </View>
              );
            }}
          />
        )}
      </View>

      {/* Oversized Bottom Thumb-Zone CTA */}
      <View style={styles.bottomCtaBar}>
        <FieldButton
          label="+ NEW JOB"
          variant="primary"
          size="radar"
          onPress={() =>
            router.push({
              pathname: '/job/[id]',
              params: { id: 'new' },
            })
          }
        />
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: FIELD_COLORS.bg,
  },
  topHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingTop: ERGONOMICS.SPACING_XS,
    paddingBottom: ERGONOMICS.SPACING_SM,
    gap: 10,
  },
  headerTextWrap: {
    flex: 1,
  },
  businessName: {
    color: FIELD_COLORS.text,
    fontSize: 20,
    fontWeight: '900',
    letterSpacing: 0.4,
  },
  tradeBadge: {
    color: FIELD_COLORS.amber,
    fontSize: 12,
    fontWeight: '800',
    marginTop: 2,
    letterSpacing: 0.6,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  basButton: {
    minWidth: 96,
    paddingHorizontal: 10,
  },
  profileButton: {
    minWidth: 96,
    paddingHorizontal: 10,
  },
  unpaidBanner: {
    marginHorizontal: ERGONOMICS.SPACING_MD,
    marginBottom: ERGONOMICS.SPACING_SM,
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.amber,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingVertical: 14,
  },
  unpaidLabel: {
    color: FIELD_COLORS.amber,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 1,
  },
  unpaidAmount: {
    color: FIELD_COLORS.text,
    fontSize: 34,
    fontWeight: '900',
    marginTop: 2,
  },
  unpaidSub: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 13,
    fontWeight: '700',
    marginTop: 2,
  },
  tabBar: {
    flexDirection: 'row',
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    gap: ERGONOMICS.SPACING_XS,
    marginBottom: ERGONOMICS.SPACING_SM,
  },
  tabButton: {
    flex: 1,
    minHeight: ERGONOMICS.MIN_TAP_HEIGHT,
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  tabButtonSelected: {
    backgroundColor: FIELD_COLORS.amber,
    borderColor: FIELD_COLORS.amber,
  },
  tabText: {
    color: FIELD_COLORS.text,
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.3,
  },
  tabTextSelected: {
    color: FIELD_COLORS.blackText,
  },
  pressed: {
    opacity: 0.85,
  },
  listContainer: {
    flex: 1,
  },
  listContent: {
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingBottom: 16,
  },
  jobCard: {
    minHeight: 76,
    backgroundColor: FIELD_COLORS.surface,
    borderWidth: ERGONOMICS.BORDER_WIDTH,
    borderColor: FIELD_COLORS.border,
    borderRadius: ERGONOMICS.RADIUS,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: ERGONOMICS.SPACING_SM,
    justifyContent: 'center',
  },
  jobCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  clientName: {
    flex: 1,
    color: FIELD_COLORS.text,
    fontSize: 18,
    fontWeight: '900',
  },
  jobAmount: {
    color: FIELD_COLORS.amber,
    fontSize: 19,
    fontWeight: '900',
  },
  jobCardBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 6,
    gap: 8,
  },
  jobMeta: {
    flex: 1,
    color: FIELD_COLORS.textSecondary,
    fontSize: 14,
    fontWeight: '600',
  },
  overdueBadge: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  overdueBadgeDanger: {
    backgroundColor: FIELD_COLORS.dangerRed,
  },
  overdueBadgeToday: {
    backgroundColor: FIELD_COLORS.amber,
  },
  paidBadge: {
    backgroundColor: FIELD_COLORS.successGreen,
  },
  overdueBadgeText: {
    color: FIELD_COLORS.text,
    fontSize: 12,
    fontWeight: '900',
    letterSpacing: 0.4,
  },
  overdueTextDark: {
    color: FIELD_COLORS.blackText,
  },
  reminderBtn: {
    marginTop: 10,
    minHeight: 46,
    paddingVertical: 8,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
    paddingTop: 48,
  },
  emptyTitle: {
    color: FIELD_COLORS.text,
    fontSize: 19,
    fontWeight: '900',
    marginBottom: 6,
  },
  emptyText: {
    color: FIELD_COLORS.textSecondary,
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 6,
  },
  errorText: {
    color: FIELD_COLORS.dangerRed,
    fontSize: 15,
    fontWeight: '800',
    textAlign: 'center',
    marginBottom: 14,
  },
  retryBtn: {
    minWidth: 160,
  },
  bottomCtaBar: {
    paddingHorizontal: ERGONOMICS.SPACING_MD,
    paddingTop: ERGONOMICS.SPACING_SM,
    paddingBottom: ERGONOMICS.SPACING_MD,
    backgroundColor: FIELD_COLORS.bg,
    borderTopWidth: 1,
    borderTopColor: FIELD_COLORS.border,
  },
});
