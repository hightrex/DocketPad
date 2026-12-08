/**
 * Home Screen 3-Tab Radar Aggregator (Active | Quotes | Unpaid).
 * Pure TypeScript (zero Expo/RN imports) using exact integer-cents totals.
 */

import type { Client, DocumentRecord, Job, LineItem } from '../db/types';
import { calculateDocumentTotals } from './tax';

const MS_PER_DAY = 86_400_000;

export type RadarTabKey = 'active' | 'quotes' | 'unpaid' | 'paid';

export interface RadarJobCard {
  readonly job: Job;
  readonly clientName: string;
  readonly clientPhone: string | null;
  readonly totalCents: number;
  readonly unpaidCents: number;
  readonly overdueDays: number;
  readonly docNumber: string | null;
}

export interface HomeRadarModel {
  readonly totalUnpaidCents: number;
  readonly active: readonly RadarJobCard[];
  readonly quotes: readonly RadarJobCard[];
  readonly unpaid: readonly RadarJobCard[];
  readonly paid: readonly RadarJobCard[];
}

export interface BuildHomeRadarInput {
  readonly jobs: readonly Job[];
  readonly clients: readonly Client[];
  readonly lineItemsByJobId: Readonly<Record<string, readonly LineItem[]>>;
  readonly documentsByJobId: Readonly<Record<string, readonly DocumentRecord[]>>;
  readonly gstRegistered: boolean;
  readonly nowMs?: number;
}

/**
 * Computes whole elapsed days since an invoice was issued (or job fallback timestamp).
 */
export function calculateOverdueDays(
  issuedAtIso: string | null,
  fallbackIso: string,
  nowMs: number = Date.now()
): number {
  const refIso = issuedAtIso ?? fallbackIso;
  const refMs = Date.parse(refIso);
  if (!Number.isFinite(refMs)) {
    return 0;
  }
  const diff = nowMs - refMs;
  if (diff <= 0) {
    return 0;
  }
  return Math.floor(diff / MS_PER_DAY);
}

/**
 * Sums non-void `credit_note` totals linked via `related_document_id` to a specific invoice.
 */
export function sumActiveCreditsForInvoice(
  docs: readonly DocumentRecord[],
  invoiceId: string
): number {
  let totalCreditedCents = 0;
  for (const doc of docs) {
    if (
      doc.doc_type === 'credit_note' &&
      doc.status !== 'void' &&
      doc.related_document_id === invoiceId
    ) {
      totalCreditedCents += doc.total_cents;
    }
  }
  return totalCreditedCents;
}

/**
 * Categorizes jobs into Active, Quotes, and Unpaid radar tabs and computes total `$` Unpaid in integer cents.
 */
export function buildHomeRadarModel(input: BuildHomeRadarInput): HomeRadarModel {
  const nowMs = input.nowMs ?? Date.now();
  const clientById = new Map<string, Client>();
  for (const client of input.clients) {
    clientById.set(client.id, client);
  }

  const active: RadarJobCard[] = [];
  const quotes: RadarJobCard[] = [];
  const unpaid: RadarJobCard[] = [];
  const paid: RadarJobCard[] = [];
  let totalUnpaidCents = 0;

  for (const job of input.jobs) {
    if (job.status === 'void') {
      continue;
    }

    const client = clientById.get(job.client_id);
    const clientName = client?.name ?? 'Unknown Client';
    const clientPhone = client?.phone ?? null;
    const items = input.lineItemsByJobId[job.id] ?? [];
    const docs = input.documentsByJobId[job.id] ?? [];

    const computedTotals = calculateDocumentTotals({
      lines: items,
      gst_registered: input.gstRegistered,
      doc_type: job.status === 'quoted' ? 'quote' : 'invoice',
    });

    const nonVoidInvoices = docs.filter(
      (doc) => doc.doc_type === 'invoice' && doc.status !== 'void'
    );

    const unpaidInvoices = nonVoidInvoices.filter((doc) => {
      if (doc.status !== 'sent' && doc.status !== 'partial') {
        return false;
      }
      const credited = sumActiveCreditsForInvoice(docs, doc.id);
      return doc.total_cents - doc.amount_paid_cents - credited > 0;
    });

    const activeQuote = docs.find(
      (doc) => doc.doc_type === 'quote' && doc.status !== 'void'
    );

    if (unpaidInvoices.length > 0) {
      let unpaidCents = 0;
      let totalCents = 0;
      let maxOverdueDays = 0;
      let docNumber: string | null = null;

      for (const inv of unpaidInvoices) {
        const credited = sumActiveCreditsForInvoice(docs, inv.id);
        const balance = Math.max(
          0,
          inv.total_cents - inv.amount_paid_cents - credited
        );
        unpaidCents += balance;
        totalCents += inv.total_cents;
        const days = calculateOverdueDays(inv.issued_at, job.updated_at, nowMs);
        if (days > maxOverdueDays) {
          maxOverdueDays = days;
        }
        if (docNumber === null) {
          docNumber = inv.doc_number;
        }
      }

      totalUnpaidCents += unpaidCents;
      unpaid.push({
        job,
        clientName,
        clientPhone,
        totalCents,
        unpaidCents,
        overdueDays: maxOverdueDays,
        docNumber,
      });
      continue;
    }

    // Fallback when a job is marked `invoiced` before a formal DocumentRecord row has been issued:
    // If invoice documents already exist and none are unpaid (e.g. all paid), do NOT double-count as unpaid.
    if (job.status === 'invoiced' && nonVoidInvoices.length === 0) {
      const unpaidCents = computedTotals.total_cents;
      const overdueDays = calculateOverdueDays(null, job.updated_at, nowMs);
      totalUnpaidCents += unpaidCents;
      unpaid.push({
        job,
        clientName,
        clientPhone,
        totalCents: computedTotals.total_cents,
        unpaidCents,
        overdueDays,
        docNumber: null,
      });
      continue;
    }

    if (
      job.status === 'paid' ||
      (job.status === 'invoiced' && nonVoidInvoices.length > 0)
    ) {
      const settledTotal =
        nonVoidInvoices.length > 0
          ? nonVoidInvoices.reduce((s, d) => s + d.total_cents, 0)
          : computedTotals.total_cents;
      paid.push({
        job,
        clientName,
        clientPhone,
        totalCents: settledTotal,
        unpaidCents: 0,
        overdueDays: 0,
        docNumber: nonVoidInvoices[0]?.doc_number ?? null,
      });
      continue;
    }

    if (job.status === 'quoted' || activeQuote !== undefined) {
      quotes.push({
        job,
        clientName,
        clientPhone,
        totalCents: activeQuote ? activeQuote.total_cents : computedTotals.total_cents,
        unpaidCents: 0,
        overdueDays: 0,
        docNumber: activeQuote?.doc_number ?? null,
      });
      continue;
    }

    if (job.status === 'active') {
      active.push({
        job,
        clientName,
        clientPhone,
        totalCents: computedTotals.total_cents,
        unpaidCents: 0,
        overdueDays: 0,
        docNumber: null,
      });
    }
  }

  return {
    totalUnpaidCents,
    active,
    quotes,
    unpaid,
    paid,
  };
}
