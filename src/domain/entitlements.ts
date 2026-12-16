/**
 * Full-Access Entitlement & Data Sovereignty Helpers for DocketPad.
 * All features (unlimited PDF invoices, custom business logo, Quick Kits,
 * Trade Packs, and 1-Tap Quarterly BAS ZIP Export) are 100% free for every user.
 *
 * Pure TypeScript (zero Expo/RN imports).
 */

import type { DocumentRecord, TradePack } from '../db/types';

export type EntitlementTier = 'pro';
export type EntitlementSource = 'full_access';

export type ProFeatureKey =
  | 'unlimited_invoices'
  | 'custom_logo'
  | 'quick_kits'
  | 'trade_packs'
  | 'bas_zip_export';

export interface EntitlementState {
  readonly tier: EntitlementTier;
  readonly isPro: true;
  readonly source: EntitlementSource;
}

export interface MonthlyInvoiceAllowance {
  readonly allowed: true;
  readonly isPro: true;
  readonly monthKey: string;
  readonly usedCount: number;
  readonly limit: null;
  readonly remainingCount: null;
}

export const FULL_ACCESS_ENTITLEMENT: EntitlementState = {
  tier: 'pro',
  isPro: true,
  source: 'full_access',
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
  const year = d.getFullYear();
  const monthIdx = d.getMonth(); // 0..11
  const monthNum = String(monthIdx + 1).padStart(2, '0');
  const startDate = new Date(year, monthIdx, 1, 0, 0, 0, 0);
  const nextMonthDate = new Date(year, monthIdx + 1, 1, 0, 0, 0, 0);

  return {
    monthKey: `${year}-${monthNum}`,
    startIso: startDate.toISOString(),
    endExclusiveIso: nextMonthDate.toISOString(),
  };
}

/**
 * Counts issued PDF invoices (`doc_type === 'invoice' && status !== 'draft' && status !== 'void'`) in the active calendar month.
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
      doc.status !== 'void' &&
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
 * All users have unlimited PDF invoices every month.
 */
export function evaluateMonthlyInvoiceAllowance(params: {
  readonly issuedInvoicesThisMonth: number;
  readonly nowIso: string;
}): MonthlyInvoiceAllowance {
  const { monthKey } = getCalendarMonthBounds(params.nowIso);
  const safeUsed = Math.max(0, Math.trunc(params.issuedInvoicesThisMonth));

  return {
    allowed: true,
    isPro: true,
    monthKey,
    usedCount: safeUsed,
    limit: null,
    remainingCount: null,
  };
}

export function evaluateMonthlyInvoiceAllowanceFromDocuments(params: {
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
    issuedInvoicesThisMonth: used,
    nowIso: params.nowIso,
  });
}

// ============================================================================
// Feature Access & Data Sovereignty Guarantees (Always TRUE for all users)
// ============================================================================

export function canUseCustomLogo(_entitlement?: EntitlementState): true {
  return true;
}

export function canUseQuickKits(_entitlement?: EntitlementState): true {
  return true;
}

export function canUseTradePack(
  _entitlement?: EntitlementState,
  _tradePack?: TradePack
): true {
  return true;
}

export function canUseBasZipExport(_entitlement?: EntitlementState): true {
  return true;
}

export function canReadExistingRecords(_entitlement?: EntitlementState): true {
  return true;
}

export function canViewOrReexportExistingInvoicePdf(
  _entitlement?: EntitlementState
): true {
  return true;
}

export function canExportEncryptedBackup(_entitlement?: EntitlementState): true {
  return true;
}

export function canRestoreEncryptedBackup(_entitlement?: EntitlementState): true {
  return true;
}
