/**
 * One-Time Pro Unlock Entitlement & Tier Gate Service for DocketPad (No Subscriptions).
 *
 * Pure TypeScript (zero Expo/RN imports) so Jest unit tests can verify:
 * - Free Tier: Unlimited jobs, notes, photos, quotes, and up to 5 issued PDF invoices per calendar month
 *   (NO ugly watermark—subtle footer line only).
 * - Pro Tier: Unlimited PDF invoices, custom business logo on PDFs, Quick Kits, Trade Packs,
 *   and 1-Tap Quarterly BAS ZIP Export.
 * - Data Sovereignty Rule: Never lock Free-tier users out of reading, viewing, or exporting their
 *   existing jobs, invoices, or encrypted `.dpbak` backups.
 * - StoreKit / Google Play Billing (`react-native-iap` / `expo-iap`) adapter contract + `__DEV__` toggle.
 */

import type { DocumentRecord, TradePack } from '../db/types';

export const DOCKETPAD_PRO_PRODUCT_ID = 'au.com.docketpad.pro.lifetime';
export const FREE_MONTHLY_ISSUED_INVOICE_LIMIT = 5;
export const PRO_PRICING_DISPLAY = '$49.99 AUD (One-Time — No Subscriptions)';

export type EntitlementTier = 'free' | 'pro';
export type EntitlementSource =
  | 'default_free'
  | 'store_purchase'
  | 'dev_override';

export type ProFeatureKey =
  | 'unlimited_invoices'
  | 'custom_logo'
  | 'quick_kits'
  | 'trade_packs'
  | 'bas_zip_export';

export interface StoredEntitlementRecord {
  readonly tier: EntitlementTier;
  readonly productId: string;
  readonly purchasedAtIso: string | null;
  readonly transactionId: string | null;
}

export interface EntitlementState {
  readonly tier: EntitlementTier;
  readonly isPro: boolean;
  readonly source: EntitlementSource;
  readonly productId: string;
  readonly purchasedAtIso: string | null;
  readonly devOverride: EntitlementTier | null;
}

export interface EntitlementStorageAdapter {
  readStoredEntitlement(): Promise<StoredEntitlementRecord | null>;
  writeStoredEntitlement(record: StoredEntitlementRecord): Promise<void>;
  readDevOverride(): Promise<EntitlementTier | null>;
  writeDevOverride(tier: EntitlementTier | null): Promise<void>;
}

export interface BillingPurchaseResult {
  readonly purchased: boolean;
  readonly productId: string;
  readonly transactionId: string | null;
  readonly purchasedAtIso: string | null;
}

/**
 * Clean StoreKit / Google Play Billing adapter interface ready for `react-native-iap` or `expo-iap`.
 */
export interface BillingStoreAdapter {
  readonly providerName: string;
  purchaseOneTimePro(productId: string): Promise<BillingPurchaseResult>;
  restoreOneTimePro(productId: string): Promise<BillingPurchaseResult>;
}

export interface MonthlyInvoiceAllowance {
  readonly allowed: boolean;
  readonly isPro: boolean;
  readonly monthKey: string;
  readonly usedCount: number;
  readonly limit: number | null;
  readonly remainingCount: number | null;
}

export class ProFeatureRequiredError extends Error {
  constructor(
    public readonly feature: ProFeatureKey,
    message: string
  ) {
    super(message);
    this.name = 'ProFeatureRequiredError';
  }
}

export const DEFAULT_FREE_ENTITLEMENT: EntitlementState = {
  tier: 'free',
  isPro: false,
  source: 'default_free',
  productId: DOCKETPAD_PRO_PRODUCT_ID,
  purchasedAtIso: null,
  devOverride: null,
};

/**
 * Computes `[startIso, endExclusiveIso)` for the UTC calendar month of `nowIso`.
 */
export function getCalendarMonthBounds(nowIso: string): {
  readonly monthKey: string;
  readonly startIso: string;
  readonly endExclusiveIso: string;
} {
  const parsedMs = Date.parse(nowIso);
  const d = new Date(Number.isFinite(parsedMs) ? parsedMs : Date.now());
  const year = d.getUTCFullYear();
  const monthIdx = d.getUTCMonth(); // 0..11
  const monthNum = String(monthIdx + 1).padStart(2, '0');
  const startDate = new Date(Date.UTC(year, monthIdx, 1, 0, 0, 0, 0));
  const nextMonthDate = new Date(Date.UTC(year, monthIdx + 1, 1, 0, 0, 0, 0));

  return {
    monthKey: `${year}-${monthNum}`,
    startIso: startDate.toISOString(),
    endExclusiveIso: nextMonthDate.toISOString(),
  };
}

/**
 * Counts issued PDF invoices (`doc_type === 'invoice' && status !== 'draft'`) in the active calendar month.
 * Quotes and credit notes never consume the monthly invoice allowance.
 */
export function countIssuedInvoicesInCalendarMonth(
  documents: readonly Pick<
    DocumentRecord,
    'doc_type' | 'status' | 'issued_at'
  >[],
  nowIso: string
): number {
  const { startIso, endExclusiveIso } = getCalendarMonthBounds(nowIso);
  let count = 0;
  for (const doc of documents) {
    if (
      doc.doc_type === 'invoice' &&
      doc.status !== 'draft' &&
      typeof doc.issued_at === 'string' &&
      doc.issued_at >= startIso &&
      doc.issued_at < endExclusiveIso
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Evaluates whether the user may issue another PDF invoice in the current calendar month.
 */
export function evaluateMonthlyInvoiceAllowance(params: {
  readonly entitlement: EntitlementState;
  readonly issuedInvoicesThisMonth: number;
  readonly nowIso: string;
}): MonthlyInvoiceAllowance {
  const { monthKey } = getCalendarMonthBounds(params.nowIso);
  const safeUsed = Math.max(0, Math.trunc(params.issuedInvoicesThisMonth));

  if (params.entitlement.isPro) {
    return {
      allowed: true,
      isPro: true,
      monthKey,
      usedCount: safeUsed,
      limit: null,
      remainingCount: null,
    };
  }

  const remaining = Math.max(0, FREE_MONTHLY_ISSUED_INVOICE_LIMIT - safeUsed);
  return {
    allowed: safeUsed < FREE_MONTHLY_ISSUED_INVOICE_LIMIT,
    isPro: false,
    monthKey,
    usedCount: safeUsed,
    limit: FREE_MONTHLY_ISSUED_INVOICE_LIMIT,
    remainingCount: remaining,
  };
}

export function evaluateMonthlyInvoiceAllowanceFromDocuments(params: {
  readonly entitlement: EntitlementState;
  readonly documents: readonly Pick<
    DocumentRecord,
    'doc_type' | 'status' | 'issued_at'
  >[];
  readonly nowIso: string;
}): MonthlyInvoiceAllowance {
  const used = countIssuedInvoicesInCalendarMonth(
    params.documents,
    params.nowIso
  );
  return evaluateMonthlyInvoiceAllowance({
    entitlement: params.entitlement,
    issuedInvoicesThisMonth: used,
    nowIso: params.nowIso,
  });
}

// ============================================================================
// Pro Feature Gates
// ============================================================================

export function canUseCustomLogo(entitlement: EntitlementState): boolean {
  return entitlement.isPro;
}

export function canUseQuickKits(entitlement: EntitlementState): boolean {
  return entitlement.isPro;
}

export function canUseTradePack(
  entitlement: EntitlementState,
  tradePack: TradePack
): boolean {
  if (tradePack === 'general') {
    return true;
  }
  return entitlement.isPro;
}

export function canUseBasZipExport(entitlement: EntitlementState): boolean {
  return entitlement.isPro;
}

// ============================================================================
// Data Sovereignty Guarantees (Always TRUE for Free and Pro Users)
// ============================================================================

export function canReadExistingRecords(_entitlement: EntitlementState): true {
  return true;
}

export function canViewOrReexportExistingInvoicePdf(
  _entitlement: EntitlementState
): true {
  return true;
}

export function canExportEncryptedBackup(_entitlement: EntitlementState): true {
  return true;
}

export function canRestoreEncryptedBackup(_entitlement: EntitlementState): true {
  return true;
}

/**
 * Resolves effective entitlement state.
 * Production builds (`isDev === false`) strictly ignore any `devOverride`.
 */
export function resolveEntitlementState(
  stored: StoredEntitlementRecord | null,
  devOverride: EntitlementTier | null,
  isDev: boolean
): EntitlementState {
  if (isDev && (devOverride === 'free' || devOverride === 'pro')) {
    return {
      tier: devOverride,
      isPro: devOverride === 'pro',
      source: 'dev_override',
      productId: DOCKETPAD_PRO_PRODUCT_ID,
      purchasedAtIso: stored?.purchasedAtIso ?? null,
      devOverride,
    };
  }

  if (stored?.tier === 'pro') {
    return {
      tier: 'pro',
      isPro: true,
      source: 'store_purchase',
      productId: stored.productId || DOCKETPAD_PRO_PRODUCT_ID,
      purchasedAtIso: stored.purchasedAtIso,
      devOverride: null,
    };
  }

  return {
    ...DEFAULT_FREE_ENTITLEMENT,
    devOverride: null,
  };
}

export interface EntitlementService {
  getState(): Promise<EntitlementState>;
  purchasePro(): Promise<EntitlementState>;
  restorePurchases(): Promise<EntitlementState>;
  setDevOverride(tier: EntitlementTier | null): Promise<EntitlementState>;
}

/**
 * Creates a clean local entitlement service backed by secure storage + StoreKit / Play Billing adapter.
 */
export function createEntitlementService(
  storage: EntitlementStorageAdapter,
  billingAdapter: BillingStoreAdapter,
  isDev: boolean
): EntitlementService {
  return {
    async getState(): Promise<EntitlementState> {
      const [stored, devOverride] = await Promise.all([
        storage.readStoredEntitlement(),
        isDev ? storage.readDevOverride() : Promise.resolve(null),
      ]);
      return resolveEntitlementState(stored, devOverride, isDev);
    },

    async purchasePro(): Promise<EntitlementState> {
      const purchase = await billingAdapter.purchaseOneTimePro(
        DOCKETPAD_PRO_PRODUCT_ID
      );
      if (purchase.purchased) {
        const record: StoredEntitlementRecord = {
          tier: 'pro',
          productId: purchase.productId,
          purchasedAtIso: purchase.purchasedAtIso ?? new Date().toISOString(),
          transactionId: purchase.transactionId,
        };
        await storage.writeStoredEntitlement(record);
        if (isDev) {
          await storage.writeDevOverride(null);
        }
      }
      return this.getState();
    },

    async restorePurchases(): Promise<EntitlementState> {
      const restored = await billingAdapter.restoreOneTimePro(
        DOCKETPAD_PRO_PRODUCT_ID
      );
      if (restored.purchased) {
        const record: StoredEntitlementRecord = {
          tier: 'pro',
          productId: restored.productId,
          purchasedAtIso: restored.purchasedAtIso ?? new Date().toISOString(),
          transactionId: restored.transactionId,
        };
        await storage.writeStoredEntitlement(record);
      }
      return this.getState();
    },

    async setDevOverride(
      tier: EntitlementTier | null
    ): Promise<EntitlementState> {
      if (!isDev) {
        throw new Error('Dev Pro toggle is only available in __DEV__ builds.');
      }
      await storage.writeDevOverride(tier);
      return this.getState();
    },
  };
}
