/**
 * Pure TypeScript Quote/Invoice Builder, Payment, & ATO Audit-Safe Lifecycle Service.
 * Zero Expo/React Native imports so all business logic and SQLite triggers run in Node/Jest.
 */

import {
  createRepositories,
  type BusinessProfile,
  type DatabaseExecutor,
  type DocketPadRepositories,
  type DocumentRecord,
  type DocumentType,
  type LineItem,
  type QuickKit,
} from '../db';
import {
  calculateDocumentTotals,
  calculatePaymentSummary,
  createSkippedBusinessProfile,
  MAX_LENGTHS,
  parseQuickKitItems,
  serializeQuickKitItems,
  sumActiveCreditsForInvoice,
  validateLineItemInput,
  validateVoidReason,
  type EntitlementState,
  type LineItemFormInput,
  type QuickKitLineTemplate,
} from '../domain';
import { FormValidationError } from './jobWorkspaceService';

export class AuditTrailViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuditTrailViolationError';
  }
}

export function formatDocumentNumber(
  docType: DocumentType,
  seqNum: number
): string {
  if (!Number.isSafeInteger(seqNum) || seqNum < 1) {
    throw new RangeError(
      `Document sequence number must be an integer >= 1; received: ${String(seqNum)}`
    );
  }
  const padded = String(seqNum).padStart(4, '0');
  if (docType === 'quote') {
    return `QT-${padded}`;
  }
  if (docType === 'credit_note') {
    return `CN-${padded}`;
  }
  return `INV-${padded}`;
}

async function ensureProfileInTx(
  txRepos: DocketPadRepositories
): Promise<BusinessProfile> {
  const existing = await txRepos.businessProfile.get();
  if (existing) {
    return existing;
  }
  const fallback = createSkippedBusinessProfile();
  await txRepos.businessProfile.upsert(fallback);
  return fallback;
}

/**
 * Parses frozen billed line items from `doc.lines_snapshot_json`, falling back to live job lines
 * for quotes or legacy records without a snapshot.
 */
export function parseDocumentLinesSnapshot(
  doc: Pick<DocumentRecord, 'lines_snapshot_json'> | null | undefined,
  fallbackLines: readonly LineItem[]
): readonly LineItem[] {
  if (!doc || !doc.lines_snapshot_json) {
    return fallbackLines;
  }
  try {
    const parsed: unknown = JSON.parse(doc.lines_snapshot_json);
    if (!Array.isArray(parsed)) {
      return fallbackLines;
    }
    const items: LineItem[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) {
        continue;
      }
      const row = entry as Record<string, unknown>;
      if (
        typeof row.id === 'string' &&
        typeof row.job_id === 'string' &&
        (row.type === 'labour' ||
          row.type === 'part' ||
          row.type === 'callout' ||
          row.type === 'allowance') &&
        typeof row.description === 'string' &&
        typeof row.qty === 'number' &&
        Number.isFinite(row.qty) &&
        typeof row.unit_price_cents === 'number' &&
        Number.isSafeInteger(row.unit_price_cents) &&
        typeof row.is_tax_inclusive === 'boolean' &&
        typeof row.gst_applicable === 'boolean'
      ) {
        items.push({
          id: row.id,
          job_id: row.job_id,
          type: row.type,
          description: row.description,
          qty: row.qty,
          unit_price_cents: row.unit_price_cents,
          is_tax_inclusive: row.is_tax_inclusive,
          gst_applicable: row.gst_applicable,
          cost_price_cents:
            typeof row.cost_price_cents === 'number' &&
            Number.isSafeInteger(row.cost_price_cents)
              ? row.cost_price_cents
              : null,
        });
      }
    }
    return items.length > 0 ? items : fallbackLines;
  } catch {
    return fallbackLines;
  }
}

export async function addLineItemToJob(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly jobId: string;
    readonly input: LineItemFormInput;
    readonly costPriceCents?: number | null;
    readonly nowIso: string;
    readonly generateId: () => string;
  }
): Promise<LineItem> {
  const validation = validateLineItemInput(params.input);
  if (!validation.ok) {
    const firstMsg =
      Object.values(validation.errors)[0] ?? 'Invalid line item input.';
    throw new FormValidationError(firstMsg, validation.errors);
  }

  const lineItem: LineItem = {
    id: params.generateId(),
    job_id: params.jobId,
    type: validation.value.type,
    description: validation.value.description,
    qty: validation.value.qty,
    unit_price_cents: validation.value.unit_price_cents,
    is_tax_inclusive: validation.value.is_tax_inclusive,
    gst_applicable: validation.value.gst_applicable,
    cost_price_cents: params.costPriceCents ?? null,
  };

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const job = await txRepos.jobs.getById(params.jobId);
    if (!job) {
      throw new Error(`Job not found: ${params.jobId}`);
    }
    await txRepos.lineItems.create(lineItem);
    await txRepos.jobs.update(params.jobId, { updated_at: params.nowIso });
  });

  return lineItem;
}

export async function updateJobLineItem(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly lineItemId: string;
    readonly jobId: string;
    readonly input: LineItemFormInput;
    readonly nowIso: string;
  }
): Promise<LineItem> {
  const validation = validateLineItemInput(params.input);
  if (!validation.ok) {
    const firstMsg =
      Object.values(validation.errors)[0] ?? 'Invalid line item input.';
    throw new FormValidationError(firstMsg, validation.errors);
  }

  let updatedItem: LineItem | null = null;

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const existing = await txRepos.lineItems.getById(params.lineItemId);
    if (!existing) {
      throw new Error(`Line item not found: ${params.lineItemId}`);
    }
    await txRepos.lineItems.update(params.lineItemId, {
      type: validation.value.type,
      description: validation.value.description,
      qty: validation.value.qty,
      unit_price_cents: validation.value.unit_price_cents,
      is_tax_inclusive: validation.value.is_tax_inclusive,
      gst_applicable: validation.value.gst_applicable,
    });
    await txRepos.jobs.update(params.jobId, { updated_at: params.nowIso });
    updatedItem = await txRepos.lineItems.getById(params.lineItemId);
  });

  if (!updatedItem) {
    throw new Error(`Failed to reload updated line item: ${params.lineItemId}`);
  }
  return updatedItem;
}

export async function deleteJobLineItem(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly lineItemId: string;
    readonly jobId: string;
    readonly nowIso: string;
  }
): Promise<void> {
  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    await txRepos.lineItems.deleteById(params.lineItemId);
    await txRepos.jobs.update(params.jobId, { updated_at: params.nowIso });
  });
}

/**
 * Expands a Quick Kit template into billable `LineItem` rows inside a single transaction.
 */
export async function applyQuickKitToJob(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly jobId: string;
    readonly kit: QuickKit;
    readonly isTaxInclusive: boolean;
    readonly gstRegistered: boolean;
    readonly nowIso: string;
    readonly generateId: () => string;
  }
): Promise<LineItem[]> {
  const templates = parseQuickKitItems(params.kit.items_json);
  if (templates.length === 0) {
    throw new FormValidationError('Selected Quick Kit has no line items.', {
      kit: 'Quick Kit is empty.',
    });
  }

  const created: LineItem[] = templates.map((tmpl) => ({
    id: params.generateId(),
    job_id: params.jobId,
    type: tmpl.type,
    description: tmpl.description,
    qty: tmpl.qty,
    unit_price_cents: tmpl.unit_price_cents,
    is_tax_inclusive: params.isTaxInclusive,
    gst_applicable: params.gstRegistered ? tmpl.gst_applicable : false,
    cost_price_cents: null,
  }));

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const job = await txRepos.jobs.getById(params.jobId);
    if (!job) {
      throw new Error(`Job not found: ${params.jobId}`);
    }
    for (const item of created) {
      await txRepos.lineItems.create(item);
    }
    await txRepos.jobs.update(params.jobId, { updated_at: params.nowIso });
  });

  return created;
}

/**
 * Saves the current job's line items as a reusable custom Quick Kit in encrypted SQLite.
 */
export async function saveQuickKitFromLineItems(
  repos: DocketPadRepositories,
  params: {
    readonly name: string;
    readonly items: readonly LineItem[];
    readonly generateId: () => string;
  }
): Promise<QuickKit> {
  const cleanName = params.name.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim();
  if (cleanName.length === 0) {
    throw new FormValidationError('Enter a Quick Kit name.', {
      kitName: 'Quick Kit name is required.',
    });
  }
  if (cleanName.length > MAX_LENGTHS.QUICK_KIT_NAME) {
    throw new FormValidationError(
      `Quick Kit name must be ${MAX_LENGTHS.QUICK_KIT_NAME} characters or fewer.`,
      {
        kitName: `Max ${MAX_LENGTHS.QUICK_KIT_NAME} characters.`,
      }
    );
  }
  if (params.items.length === 0) {
    throw new FormValidationError(
      'Add at least one line item before saving a Quick Kit.',
      { kitItems: 'No line items to save.' }
    );
  }

  const templates: QuickKitLineTemplate[] = params.items.map((item) => ({
    type: item.type,
    description: item.description,
    qty: item.qty,
    unit_price_cents: item.unit_price_cents,
    gst_applicable: item.gst_applicable,
  }));

  const kit: QuickKit = {
    id: params.generateId(),
    name: cleanName,
    items_json: serializeQuickKitItems(templates),
  };

  await repos.quickKits.create(kit);
  return kit;
}

/**
 * Live Ex-GST <-> Inc-GST toggle: updates `is_tax_inclusive` across all job line items atomically.
 */
export async function setJobLineItemsTaxMode(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly jobId: string;
    readonly isTaxInclusive: boolean;
    readonly nowIso: string;
  }
): Promise<LineItem[]> {
  let reloaded: LineItem[] = [];
  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const items = await txRepos.lineItems.listByJobId(params.jobId);
    for (const item of items) {
      if (item.is_tax_inclusive !== params.isTaxInclusive) {
        await txRepos.lineItems.update(item.id, {
          is_tax_inclusive: params.isTaxInclusive,
        });
      }
    }
    await txRepos.jobs.update(params.jobId, { updated_at: params.nowIso });
    reloaded = await txRepos.lineItems.listByJobId(params.jobId);
  });
  return reloaded;
}

/**
 * Issues a sequential Quote (`QT-XXXX`) or Invoice (`INV-XXXX`) from the job's current line items,
 * freezing a JSON line-item snapshot for ATO audit integrity.
 */
export async function issueDocumentForJob(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly jobId: string;
    readonly docType: 'quote' | 'invoice';
    readonly relatedDocumentId?: string | null;
    readonly signaturePath?: string | null;
    readonly nowIso: string;
    readonly generateId: () => string;
    readonly entitlement?: EntitlementState;
  }
): Promise<{ readonly document: DocumentRecord; readonly profile: BusinessProfile }> {
  let issuedDoc: DocumentRecord | null = null;
  let updatedProfile: BusinessProfile | null = null;

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const profile = await ensureProfileInTx(txRepos);
    const job = await txRepos.jobs.getById(params.jobId);
    if (!job) {
      throw new Error(`Job not found: ${params.jobId}`);
    }

    const items = await txRepos.lineItems.listByJobId(params.jobId);
    if (items.length === 0) {
      throw new FormValidationError(
        'Add at least one line item before issuing a document.',
        { lineItems: 'Add at least one line item.' }
      );
    }

    const totals = calculateDocumentTotals({
      lines: items,
      gst_registered: profile.gst_registered,
      doc_type: params.docType,
      amount_paid_cents: 0,
      current_status: 'sent',
    });

    const docNumber = formatDocumentNumber(
      params.docType,
      profile.next_invoice_num
    );
    await txRepos.businessProfile.incrementNextInvoiceNum();

    const doc: DocumentRecord = {
      id: params.generateId(),
      job_id: params.jobId,
      doc_type: params.docType,
      doc_number: docNumber,
      status: 'sent',
      subtotal_cents: totals.subtotal_cents,
      gst_cents: totals.gst_cents,
      total_cents: totals.total_cents,
      amount_paid_cents: 0,
      signature_path: params.signaturePath ?? null,
      issued_at: params.nowIso,
      paid_at: null,
      related_document_id: params.relatedDocumentId ?? null,
      lines_snapshot_json: JSON.stringify(items),
      void_reason: null,
      voided_at: null,
      gst_registered: profile.gst_registered,
    };

    await txRepos.documents.create(doc);
    await txRepos.jobs.update(params.jobId, {
      status: params.docType === 'quote' ? 'quoted' : 'invoiced',
      updated_at: params.nowIso,
    });

    issuedDoc = doc;
    updatedProfile = await txRepos.businessProfile.get();
  });

  if (!issuedDoc || !updatedProfile) {
    throw new Error('Failed to persist issued document.');
  }

  return { document: issuedDoc, profile: updatedProfile };
}

/**
 * 1-tap Quote -> Invoice conversion inside an exclusive transaction.
 * Links `related_document_id = quote.id`, allocates sequential `INV-XXXX`, and freezes lines.
 */
export async function convertQuoteToInvoice(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly quoteId: string;
    readonly signaturePath?: string | null;
    readonly nowIso: string;
    readonly generateId: () => string;
    readonly entitlement?: EntitlementState;
  }
): Promise<{ readonly invoice: DocumentRecord; readonly profile: BusinessProfile }> {
  let createdInvoice: DocumentRecord | null = null;
  let updatedProfile: BusinessProfile | null = null;

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const quote = await txRepos.documents.getById(params.quoteId);
    if (!quote) {
      throw new Error(`Quote not found: ${params.quoteId}`);
    }
    if (quote.doc_type !== 'quote') {
      throw new AuditTrailViolationError(
        'Only a Quote document can be converted into an Invoice.'
      );
    }
    if (quote.status === 'void') {
      throw new AuditTrailViolationError(
        'Cannot convert a voided quote into an invoice.'
      );
    }

    const existingDocs = await txRepos.documents.listByJobId(quote.job_id);
    const alreadyConverted = existingDocs.find(
      (d) =>
        d.doc_type === 'invoice' &&
        d.status !== 'void' &&
        d.related_document_id === quote.id
    );
    if (alreadyConverted) {
      throw new AuditTrailViolationError(
        `Quote ${quote.doc_number} was already converted to ${alreadyConverted.doc_number}.`
      );
    }

    const profile = await ensureProfileInTx(txRepos);
    const currentJobLines = await txRepos.lineItems.listByJobId(quote.job_id);
    const quoteSnapshotLines = parseDocumentLinesSnapshot(quote, []);
    const linesToBill =
      currentJobLines.length > 0 ? currentJobLines : quoteSnapshotLines;

    if (linesToBill.length === 0) {
      throw new FormValidationError(
        'Cannot convert an empty quote without line items.',
        { lineItems: 'Quote has no line items.' }
      );
    }

    const quoteLinesMatchCurrent =
      quoteSnapshotLines.length === 0 ||
      (quoteSnapshotLines.length === linesToBill.length &&
        quoteSnapshotLines.every((ql, idx) => {
          const cur = linesToBill[idx];
          return (
            cur !== undefined &&
            ql.type === cur.type &&
            ql.description === cur.description &&
            ql.qty === cur.qty &&
            ql.unit_price_cents === cur.unit_price_cents &&
            ql.is_tax_inclusive === cur.is_tax_inclusive &&
            ql.gst_applicable === cur.gst_applicable
          );
        }));

    const totals = calculateDocumentTotals({
      lines: linesToBill,
      gst_registered: profile.gst_registered,
      doc_type: 'invoice',
      amount_paid_cents: 0,
      current_status: 'sent',
    });

    const invoiceNumber = formatDocumentNumber(
      'invoice',
      profile.next_invoice_num
    );
    await txRepos.businessProfile.incrementNextInvoiceNum();

    const invoice: DocumentRecord = {
      id: params.generateId(),
      job_id: quote.job_id,
      doc_type: 'invoice',
      doc_number: invoiceNumber,
      status: 'sent',
      subtotal_cents: totals.subtotal_cents,
      gst_cents: totals.gst_cents,
      total_cents: totals.total_cents,
      amount_paid_cents: 0,
      signature_path:
        params.signaturePath !== undefined
          ? params.signaturePath
          : quoteLinesMatchCurrent
            ? quote.signature_path
            : null,
      issued_at: params.nowIso,
      paid_at: null,
      related_document_id: quote.id,
      lines_snapshot_json: JSON.stringify(linesToBill),
      void_reason: null,
      voided_at: null,
      gst_registered: profile.gst_registered,
    };

    await txRepos.documents.create(invoice);
    await txRepos.jobs.update(quote.job_id, {
      status: 'invoiced',
      updated_at: params.nowIso,
    });

    createdInvoice = invoice;
    updatedProfile = await txRepos.businessProfile.get();
  });

  if (!createdInvoice || !updatedProfile) {
    throw new Error('Failed to convert quote to invoice.');
  }

  return { invoice: createdInvoice, profile: updatedProfile };
}

/**
 * Records a deposit or partial/final payment against an issued invoice and updates Balance Due & status.
 */
export async function recordDocumentPayment(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly documentId: string;
    readonly paymentCents: number;
    readonly nowIso: string;
  }
): Promise<DocumentRecord> {
  if (!Number.isSafeInteger(params.paymentCents) || params.paymentCents <= 0) {
    throw new FormValidationError('Payment must be a positive integer cent amount.', {
      amount: 'Enter a valid payment greater than $0.00.',
    });
  }

  let updatedDoc: DocumentRecord | null = null;

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const doc = await txRepos.documents.getById(params.documentId);
    if (!doc) {
      throw new Error(`Document not found: ${params.documentId}`);
    }
    if (doc.doc_type !== 'invoice') {
      throw new AuditTrailViolationError(
        'Payments can only be recorded against an invoice.'
      );
    }
    if (doc.status === 'void') {
      throw new AuditTrailViolationError(
        'Cannot record a payment against a voided invoice.'
      );
    }
    if (doc.status === 'draft') {
      throw new AuditTrailViolationError(
        'Issue the invoice before recording payments.'
      );
    }

    const existingDocs = await txRepos.documents.listByJobId(doc.job_id);
    const creditedCents = sumActiveCreditsForInvoice(existingDocs, doc.id);
    const remainingCents = Math.max(
      0,
      doc.total_cents - doc.amount_paid_cents - creditedCents
    );
    if (remainingCents <= 0) {
      throw new FormValidationError('This invoice is already paid in full.', {
        amount: 'Remaining balance is $0.00.',
      });
    }
    if (params.paymentCents > remainingCents) {
      throw new FormValidationError(
        'Payment cannot exceed the remaining balance due.',
        { amount: 'Payment exceeds remaining balance.' }
      );
    }

    const nextAmountPaid = doc.amount_paid_cents + params.paymentCents;
    const summary = calculatePaymentSummary(
      doc.total_cents,
      nextAmountPaid,
      doc.status,
      creditedCents
    );
    const paidAt = summary.derived_status === 'paid' ? params.nowIso : null;

    await txRepos.documents.update(doc.id, {
      amount_paid_cents: nextAmountPaid,
      status: summary.derived_status,
      paid_at: paidAt,
    });

    const jobDocs = await txRepos.documents.listByJobId(doc.job_id);
    const hasUnpaidInvoice = jobDocs.some((d) => {
      if (d.doc_type !== 'invoice' || d.status === 'void' || d.status === 'paid') {
        return false;
      }
      const invCredits = sumActiveCreditsForInvoice(jobDocs, d.id);
      return d.total_cents - d.amount_paid_cents - invCredits > 0;
    });

    await txRepos.jobs.update(doc.job_id, {
      status: hasUnpaidInvoice ? 'invoiced' : 'paid',
      updated_at: params.nowIso,
    });

    updatedDoc = await txRepos.documents.getById(doc.id);
  });

  if (!updatedDoc) {
    throw new Error(`Failed to reload document after payment: ${params.documentId}`);
  }
  return updatedDoc;
}

/**
 * Audit-safe Void: marks a document `status = 'void'` with `void_reason` & `voided_at`
 * while preserving the row and number permanently for ATO audit compliance.
 */
export async function voidIssuedDocument(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly documentId: string;
    readonly reason: string;
    readonly nowIso: string;
  }
): Promise<DocumentRecord> {
  const reasonValidation = validateVoidReason(params.reason);
  if (!reasonValidation.ok) {
    throw new FormValidationError(
      reasonValidation.errors.reason ?? 'Void reason is required.',
      reasonValidation.errors
    );
  }

  let voidedDoc: DocumentRecord | null = null;

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const doc = await txRepos.documents.getById(params.documentId);
    if (!doc) {
      throw new Error(`Document not found: ${params.documentId}`);
    }
    if (doc.status === 'void') {
      throw new AuditTrailViolationError(
        `${doc.doc_number} is already voided.`
      );
    }
    if (doc.doc_type === 'invoice') {
      if (doc.amount_paid_cents > 0) {
        throw new AuditTrailViolationError(
          'Cannot void an invoice with recorded payments. Issue a credit note instead.'
        );
      }
      const preVoidJobDocs = await txRepos.documents.listByJobId(doc.job_id);
      const hasActiveCreditNote = preVoidJobDocs.some(
        (d) =>
          d.doc_type === 'credit_note' &&
          d.status !== 'void' &&
          d.status !== 'draft' &&
          d.related_document_id === doc.id
      );
      if (hasActiveCreditNote) {
        throw new AuditTrailViolationError(
          'Cannot void an invoice that has an active linked credit note.'
        );
      }
    }

    await txRepos.documents.update(doc.id, {
      status: 'void',
      void_reason: reasonValidation.value,
      voided_at: params.nowIso,
    });

    let jobDocs = await txRepos.documents.listByJobId(doc.job_id);

    // If voiding a Credit Note, recompute the linked parent Invoice's status & paid_at
    if (doc.doc_type === 'credit_note' && doc.related_document_id) {
      const parentInvoice = jobDocs.find(
        (d) => d.id === doc.related_document_id && d.doc_type === 'invoice'
      );
      if (
        parentInvoice &&
        parentInvoice.status !== 'void' &&
        parentInvoice.status !== 'draft'
      ) {
        const remainingCredits = sumActiveCreditsForInvoice(
          jobDocs,
          parentInvoice.id
        );
        const summary = calculatePaymentSummary(
          parentInvoice.total_cents,
          parentInvoice.amount_paid_cents,
          'sent',
          remainingCredits
        );
        const nextPaidAt =
          summary.derived_status === 'paid'
            ? (parentInvoice.paid_at ?? params.nowIso)
            : null;
        if (
          parentInvoice.status !== summary.derived_status ||
          parentInvoice.paid_at !== nextPaidAt
        ) {
          await txRepos.documents.update(parentInvoice.id, {
            status: summary.derived_status,
            paid_at: nextPaidAt,
          });
          jobDocs = await txRepos.documents.listByJobId(doc.job_id);
        }
      }
    }

    const activeInvoices = jobDocs.filter(
      (d) =>
        d.doc_type === 'invoice' && d.status !== 'void' && d.status !== 'draft'
    );
    if (activeInvoices.length === 0) {
      const hasActiveQuote = jobDocs.some(
        (d) => d.doc_type === 'quote' && d.status !== 'void'
      );
      await txRepos.jobs.update(doc.job_id, {
        status: hasActiveQuote ? 'quoted' : 'active',
        updated_at: params.nowIso,
      });
    } else {
      const hasUnpaidInvoice = activeInvoices.some((d) => {
        if (d.status === 'paid') {
          return false;
        }
        const invCredits = sumActiveCreditsForInvoice(jobDocs, d.id);
        return d.total_cents - d.amount_paid_cents - invCredits > 0;
      });
      await txRepos.jobs.update(doc.job_id, {
        status: hasUnpaidInvoice ? 'invoiced' : 'paid',
        updated_at: params.nowIso,
      });
    }

    voidedDoc = await txRepos.documents.getById(doc.id);
  });

  if (!voidedDoc) {
    throw new Error(`Failed to reload voided document: ${params.documentId}`);
  }
  return voidedDoc;
}

/**
 * Issues a linked Credit Note (`CN-XXXX`) referencing an issued Invoice (`related_document_id = invoice.id`),
 * preserving the original invoice in the ATO audit trail.
 */
export async function issueCreditNoteForInvoice(
  executor: DatabaseExecutor,
  _repos: DocketPadRepositories,
  params: {
    readonly invoiceId: string;
    readonly reason: string;
    readonly creditAmountCents?: number;
    readonly nowIso: string;
    readonly generateId: () => string;
  }
): Promise<{
  readonly creditNote: DocumentRecord;
  readonly profile: BusinessProfile;
}> {
  const reasonValidation = validateVoidReason(params.reason);
  if (!reasonValidation.ok) {
    throw new FormValidationError(
      reasonValidation.errors.reason ?? 'Credit note reason is required.',
      reasonValidation.errors
    );
  }

  let createdCreditNote: DocumentRecord | null = null;
  let updatedProfile: BusinessProfile | null = null;

  await executor.withTransactionAsync(async (tx) => {
    const txRepos = createRepositories(tx);
    const invoice = await txRepos.documents.getById(params.invoiceId);
    if (!invoice) {
      throw new Error(`Invoice not found: ${params.invoiceId}`);
    }
    if (invoice.doc_type !== 'invoice') {
      throw new AuditTrailViolationError(
        'A credit note can only be issued against an invoice.'
      );
    }
    if (invoice.status === 'void' || invoice.status === 'draft') {
      throw new AuditTrailViolationError(
        'Cannot issue a credit note for a draft or already-voided invoice.'
      );
    }

    const existingDocs = await txRepos.documents.listByJobId(invoice.job_id);
    const alreadyCreditedCents = sumActiveCreditsForInvoice(
      existingDocs,
      invoice.id
    );
    const maxCreditableCents = Math.max(
      0,
      invoice.total_cents - alreadyCreditedCents
    );
    if (maxCreditableCents <= 0) {
      throw new FormValidationError(
        'This invoice has already been credited in full.',
        { amount: 'Invoice already fully credited.' }
      );
    }

    const targetTotal =
      params.creditAmountCents !== undefined
        ? params.creditAmountCents
        : maxCreditableCents;

    if (!Number.isSafeInteger(targetTotal) || targetTotal <= 0) {
      throw new FormValidationError(
        'Credit note amount must be greater than $0.00.',
        { amount: 'Enter a valid credit amount greater than $0.00.' }
      );
    }
    if (targetTotal > maxCreditableCents) {
      throw new FormValidationError(
        'Credit note amount cannot exceed the remaining uncredited invoice total.',
        { amount: 'Credit amount exceeds uncredited invoice total.' }
      );
    }

    const profile = await ensureProfileInTx(txRepos);
    const creditNumber = formatDocumentNumber(
      'credit_note',
      profile.next_invoice_num
    );
    await txRepos.businessProfile.incrementNextInvoiceNum();

    let subtotalCents: number;
    let gstCents: number;
    let totalCents: number;
    let snapshotLines: readonly LineItem[];
    const alreadyCreditedGstCents = existingDocs.reduce(
      (sum, d) =>
        d.doc_type === 'credit_note' &&
        d.status !== 'void' &&
        d.related_document_id === invoice.id
          ? sum + d.gst_cents
          : sum,
      0
    );
    const remainingCreditableGstCents = Math.max(
      0,
      invoice.gst_cents - alreadyCreditedGstCents
    );
    const invoiceHadGst = remainingCreditableGstCents > 0;

    if (targetTotal === maxCreditableCents) {
      totalCents = maxCreditableCents;
      gstCents = remainingCreditableGstCents;
      subtotalCents = totalCents - gstCents;
      if (targetTotal === invoice.total_cents) {
        const fallbackLines = await txRepos.lineItems.listByJobId(invoice.job_id);
        snapshotLines = parseDocumentLinesSnapshot(invoice, fallbackLines);
      } else {
        const finalCreditLine: LineItem = {
          id: params.generateId(),
          job_id: invoice.job_id,
          type: 'allowance',
          description: `Credit Note Adjustment (${invoice.doc_number}): ${reasonValidation.value}`,
          qty: 1,
          unit_price_cents: totalCents,
          is_tax_inclusive: true,
          gst_applicable: gstCents > 0,
          cost_price_cents: null,
        };
        snapshotLines = [finalCreditLine];
      }
    } else {
      const creditLine: LineItem = {
        id: params.generateId(),
        job_id: invoice.job_id,
        type: 'allowance',
        description: `Credit Note Adjustment (${invoice.doc_number}): ${reasonValidation.value}`,
        qty: 1,
        unit_price_cents: targetTotal,
        is_tax_inclusive: true,
        gst_applicable: invoiceHadGst,
        cost_price_cents: null,
      };
      const totals = calculateDocumentTotals({
        lines: [creditLine],
        gst_registered: invoiceHadGst,
        doc_type: 'credit_note',
        amount_paid_cents: 0,
        current_status: 'sent',
      });
      gstCents = Math.min(totals.gst_cents, remainingCreditableGstCents);
      totalCents = targetTotal;
      subtotalCents = totalCents - gstCents;
      snapshotLines = [
        gstCents === 0 ? { ...creditLine, gst_applicable: false } : creditLine,
      ];
    }

    const creditNote: DocumentRecord = {
      id: params.generateId(),
      job_id: invoice.job_id,
      doc_type: 'credit_note',
      doc_number: creditNumber,
      status: 'sent',
      subtotal_cents: subtotalCents,
      gst_cents: gstCents,
      total_cents: totalCents,
      amount_paid_cents: 0,
      signature_path: null,
      issued_at: params.nowIso,
      paid_at: null,
      related_document_id: invoice.id,
      lines_snapshot_json: JSON.stringify(snapshotLines),
      void_reason: reasonValidation.value,
      voided_at: null,
      gst_registered:
        typeof invoice.gst_registered === 'boolean'
          ? invoice.gst_registered
          : invoice.gst_cents > 0,
    };

    await txRepos.documents.create(creditNote);

    const newTotalCredited = alreadyCreditedCents + totalCents;
    if (
      invoice.status !== 'paid' &&
      invoice.amount_paid_cents + newTotalCredited >= invoice.total_cents
    ) {
      await txRepos.documents.update(invoice.id, {
        status: 'paid',
        paid_at: params.nowIso,
      });
    }

    const refreshedJobDocs = await txRepos.documents.listByJobId(invoice.job_id);
    const hasUnpaidInvoice = refreshedJobDocs.some((d) => {
      if (d.doc_type !== 'invoice' || d.status === 'void' || d.status === 'paid') {
        return false;
      }
      const invCredits = sumActiveCreditsForInvoice(refreshedJobDocs, d.id);
      return d.total_cents - d.amount_paid_cents - invCredits > 0;
    });

    await txRepos.jobs.update(invoice.job_id, {
      status: hasUnpaidInvoice ? 'invoiced' : 'paid',
      updated_at: params.nowIso,
    });

    createdCreditNote = creditNote;
    updatedProfile = await txRepos.businessProfile.get();
  });

  if (!createdCreditNote || !updatedProfile) {
    throw new Error('Failed to issue credit note.');
  }

  return { creditNote: createdCreditNote, profile: updatedProfile };
}

/**
 * Application-layer guard reinforcing the SQLite trigger: issued invoices and credit notes
 * can NEVER be silently deleted. Only drafts/unconverted quotes may be deleted.
 */
export async function deleteDraftDocumentOrThrow(
  repos: DocketPadRepositories,
  documentId: string
): Promise<boolean> {
  const existing = await repos.documents.getById(documentId);
  if (!existing) {
    return false;
  }
  if (
    existing.status === 'void' ||
    ((existing.doc_type === 'invoice' || existing.doc_type === 'credit_note') &&
      existing.status !== 'draft')
  ) {
    throw new AuditTrailViolationError(
      'ATO audit trail: issued or voided documents cannot be deleted. Void the document or issue a credit note instead.'
    );
  }
  return repos.documents.deleteById(documentId);
}
