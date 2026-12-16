/**
 * Zero-Trust On-Device ATO PDF Engine for DocketPad.
 *
 * Security & Compliance Guarantees:
 * 1. 100% pure TypeScript with zero network calls, zero external fonts, and zero CDN links.
 * 2. Strict HTML Content-Security-Policy:
 *    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';">`
 * 3. Every user-entered field passes through `escapeHtml()` before template interpolation.
 * 4. Hard Receipt Exclusion Gate: at render time, re-verifies `photo.type === 'job_proof' && photo.include_on_pdf === true`
 *    AND `assertPathInsideSandbox(photo.file_path, documentDirectory)` before reading any bytes.
 *    Supplier receipts (`type === 'receipt'`) can NEVER leak onto a customer PDF.
 * 5. Writes shareable PDFs strictly to `<cacheDirectory>/exports/` after sweeping stale exports,
 *    and NEVER deletes the new PDF immediately after handoff.
 */

import type {
  BusinessProfile,
  Client,
  DocumentRecord,
  DocumentType,
  LineItem,
  Photo,
} from '../db/types';
import {
  ATO_BUYER_IDENTITY_THRESHOLD_CENTS,
  calculateDocumentTotals,
  calculatePaymentSummary,
  resolveDocumentTitle,
  type DocumentTaxSummary,
} from '../domain/tax';
import { formatAbnDisplay, formatCentsToDollars } from '../domain/validation';
import {
  calculateRiggerShiftBreakdown,
  parseJobTradeMeta,
  type JobTradeMeta,
  type SparkyComplianceReading,
} from '../domain/tradePacks';
import {
  assertPathInsideSandbox,
  resolveSandboxedMediaPath,
  SandboxViolationError,
} from '../media/photoSandbox';
import {
  assertPathInsideExportCache,
  buildExportPdfPath,
  getExportCacheDir,
  purgeExportCache,
  type ExportCacheFileSystem,
} from '../security/cachePurge';

export const PDF_STRICT_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline';";

export const A4_WIDTH_PT = 595;
export const A4_HEIGHT_PT = 842;
export const MAX_PDF_IMAGE_BASE64_LENGTH = 8 * 1024 * 1024;

const SAFE_IMAGE_DATA_URI_REGEX =
  /^data:image\/(?:jpeg|jpg|png|webp);base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/i;
const STRICT_BASE64_BODY_REGEX =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ALLOWED_IMAGE_EXT_REGEX = /\.(?:jpe?g|png|webp)$/i;

export class PdfReceiptExclusionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfReceiptExclusionError';
  }
}

export interface EmbeddedPdfPhoto {
  readonly id: string;
  readonly dataUri: string;
  readonly caption: string | null;
}

export type PdfDocumentSnapshotFields = Pick<
  DocumentRecord,
  | 'doc_type'
  | 'doc_number'
  | 'status'
  | 'amount_paid_cents'
  | 'issued_at'
  | 'paid_at'
  | 'void_reason'
> & {
  readonly subtotal_cents?: number;
  readonly gst_cents?: number;
  readonly total_cents?: number;
  readonly gst_registered?: boolean | null;
};

export interface BuildAtoHtmlInput {
  readonly profile: BusinessProfile;
  readonly client: Client | null;
  readonly document: PdfDocumentSnapshotFields & {
    readonly signature_path?: string | null;
  };
  readonly lines: readonly LineItem[];
  readonly notes: string | null;
  readonly approvedPhotos: readonly EmbeddedPdfPhoto[];
  readonly tradeMeta?: JobTradeMeta | null;
  readonly tradeMetaJson?: string | null;
  readonly logoDataUri?: string | null;
  readonly signatureDataUri?: string | null;
  readonly supervisorSignatureDataUri?: string | null;
  readonly relatedDocNumber?: string | null;
  readonly creditedCents?: number;
  readonly generatedAtIso?: string;
}

export interface GenerateDocumentPdfInput {
  readonly profile: BusinessProfile;
  readonly client: Client | null;
  readonly document: PdfDocumentSnapshotFields &
    Pick<DocumentRecord, 'signature_path'>;
  readonly lines: readonly LineItem[];
  readonly notes: string | null;
  readonly photos: readonly Photo[];
  readonly tradeMeta?: JobTradeMeta | null;
  readonly tradeMetaJson?: string | null;
  readonly relatedDocNumber?: string | null;
  readonly creditedCents?: number;
  readonly generatedAtIso?: string;
  readonly skipPreExportCachePurge?: boolean;
}

export interface PdfGeneratorRuntime {
  readonly documentDirectory: string | null;
  readonly exportCacheFs: ExportCacheFileSystem;
  generateToken(): string;
  readFileAsBase64(uri: string): Promise<string>;
  printHtmlToPdfFile(
    html: string,
    options: { readonly width: number; readonly height: number }
  ): Promise<{ readonly uri: string }>;
  moveFile(fromUri: string, toUri: string): Promise<void>;
  deleteFileIdempotent(uri: string): Promise<void>;
}

export interface GeneratedPdfResult {
  readonly fileUri: string;
  readonly html: string;
  readonly approvedPhotoCount: number;
  readonly rejectedPhotoCount: number;
  readonly totals: DocumentTaxSummary;
}

/**
 * Pure TypeScript zero-trust HTML sanitizer.
 * Neutralizes `<`, `>`, `&`, `"`, `'`, `` ` ``, and strips null bytes.
 */
export function escapeHtml(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) {
    return '';
  }
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;');
}

/**
 * Escapes all HTML characters first and then converts newlines into `<br />`.
 */
export function escapeHtmlMultiline(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) {
    return '';
  }
  return escapeHtml(raw).replace(/\r\n|\r|\n/g, '<br />');
}

/**
 * Hard Receipt Exclusion Gate (Mandatory):
 * Re-verifies `photo.type === 'job_proof' && photo.include_on_pdf === true`
 * AND runs `assertPathInsideSandbox(photo.file_path, documentDirectory)` before any disk read.
 */
export function assertPhotoAllowedOnPdf(
  photo: Photo,
  documentDirectory: string | null
): void {
  if (photo.type !== 'job_proof') {
    throw new PdfReceiptExclusionError(
      'Supplier receipts (type !== job_proof) are strictly excluded from customer PDFs.'
    );
  }
  if (photo.include_on_pdf !== true) {
    throw new PdfReceiptExclusionError(
      'Photo is not approved for PDF inclusion (include_on_pdf !== true).'
    );
  }

  assertPathInsideSandbox(photo.file_path, documentDirectory);

  const normalizedPath = photo.file_path.toLowerCase();
  if (normalizedPath.includes('/receipts/')) {
    throw new PdfReceiptExclusionError(
      'Refusing to embed image from private receipts directory on customer PDF.'
    );
  }
  if (
    normalizedPath.includes('/sqlite/') ||
    !ALLOWED_IMAGE_EXT_REGEX.test(photo.file_path)
  ) {
    throw new SandboxViolationError(
      'Refusing non-image or restricted database path inside sandbox.'
    );
  }
}

/**
 * Non-throwing predicate wrapper around the Hard Receipt Exclusion Gate.
 */
export function isPhotoAllowedOnPdf(
  photo: Photo,
  documentDirectory: string | null
):
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'receipt' | 'not_included' | 'outside_sandbox' } {
  if (photo.type !== 'job_proof') {
    return { allowed: false, reason: 'receipt' };
  }
  if (photo.include_on_pdf !== true) {
    return { allowed: false, reason: 'not_included' };
  }
  try {
    assertPhotoAllowedOnPdf(photo, documentDirectory);
    return { allowed: true };
  } catch (err) {
    if (err instanceof PdfReceiptExclusionError) {
      return { allowed: false, reason: 'receipt' };
    }
    return { allowed: false, reason: 'outside_sandbox' };
  }
}

function inferImageMimeType(
  filePath: string,
  fallbackMime: 'image/jpeg' | 'image/png'
): 'image/jpeg' | 'image/png' {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.png')) {
    return 'image/png';
  }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
    return 'image/jpeg';
  }
  return fallbackMime;
}

function sanitizeBase64ToDataUri(
  base64Raw: string,
  mimeType: 'image/jpeg' | 'image/png'
): string {
  const cleaned = base64Raw.replace(/\s+/g, '');
  if (
    cleaned.length === 0 ||
    cleaned.length % 4 !== 0 ||
    cleaned.length > MAX_PDF_IMAGE_BASE64_LENGTH ||
    !STRICT_BASE64_BODY_REGEX.test(cleaned)
  ) {
    throw new Error('Invalid or oversized base64 image payload encountered while building PDF.');
  }
  const dataUri = `data:${mimeType};base64,${cleaned}`;
  if (!SAFE_IMAGE_DATA_URI_REGEX.test(dataUri)) {
    throw new Error('Image data URI failed strict CSP validation.');
  }
  return dataUri;
}

function assertSafeDataUri(
  dataUri: string | null | undefined
): string | null {
  if (!dataUri) {
    return null;
  }
  const trimmed = dataUri.trim();
  if (
    trimmed.length > MAX_PDF_IMAGE_BASE64_LENGTH + 64 ||
    !SAFE_IMAGE_DATA_URI_REGEX.test(trimmed)
  ) {
    throw new SandboxViolationError(
      'Refusing non-data or malformed image URI under strict PDF Content-Security-Policy.'
    );
  }
  return trimmed;
}

async function loadSandboxedImageDataUri(
  filePath: string | null,
  documentDirectory: string | null,
  readFileAsBase64: (uri: string) => Promise<string>,
  fallbackMime: 'image/jpeg' | 'image/png'
): Promise<string | null> {
  const resolvedPath = resolveSandboxedMediaPath(filePath, documentDirectory);
  if (!resolvedPath) {
    return null;
  }
  assertPathInsideSandbox(resolvedPath, documentDirectory);
  const lower = resolvedPath.toLowerCase();
  if (lower.includes('/receipts/')) {
    throw new PdfReceiptExclusionError(
      'Refusing to read image from private receipts directory.'
    );
  }
  if (lower.includes('/sqlite/') || !ALLOWED_IMAGE_EXT_REGEX.test(resolvedPath)) {
    throw new SandboxViolationError(
      'Refusing non-image or restricted database path inside sandbox.'
    );
  }
  const base64 = await readFileAsBase64(resolvedPath);
  const mime = inferImageMimeType(resolvedPath, fallbackMime);
  return sanitizeBase64ToDataUri(base64, mime);
}

/**
 * Loads an on-glass customer or supervisor PNG signature strictly from `FileSystem.documentDirectory`.
 * Verifies `assertPathInsideSandbox(signaturePath, documentDirectory)` and encodes strictly as `data:image/png;base64,...`
 * so it renders cleanly under `img-src data:` CSP.
 */
export async function loadSandboxedSignatureDataUri(
  signaturePath: string | null | undefined,
  documentDirectory: string | null,
  readFileAsBase64: (uri: string) => Promise<string>
): Promise<string | null> {
  const resolvedPath = resolveSandboxedMediaPath(signaturePath, documentDirectory);
  if (!resolvedPath) {
    return null;
  }
  assertPathInsideSandbox(resolvedPath, documentDirectory);
  const lower = resolvedPath.toLowerCase();
  if (lower.includes('/receipts/')) {
    throw new PdfReceiptExclusionError(
      'Refusing to read signature from private receipts directory.'
    );
  }
  if (lower.includes('/sqlite/') || !lower.endsWith('.png')) {
    throw new SandboxViolationError(
      'Refusing non-PNG or restricted path for signature inside sandbox.'
    );
  }
  const base64 = await readFileAsBase64(resolvedPath);
  return sanitizeBase64ToDataUri(base64, 'image/png');
}

/**
 * Filters job photos through the Hard Receipt Exclusion Gate and loads ONLY approved
 * sandboxed `job_proof` photos as inline base64 `data:image/...` URIs.
 * Throws `SandboxViolationError` immediately if an approved photo path escapes the sandbox.
 */
export async function loadApprovedPdfPhotos(
  photos: readonly Photo[],
  documentDirectory: string | null,
  readFileAsBase64: (uri: string) => Promise<string>
): Promise<{
  readonly approved: EmbeddedPdfPhoto[];
  readonly rejectedCount: number;
}> {
  const approved: EmbeddedPdfPhoto[] = [];
  let rejectedCount = 0;

  for (const photo of photos) {
    if (photo.type !== 'job_proof' || photo.include_on_pdf !== true) {
      rejectedCount += 1;
      continue;
    }

    const resolvedPath =
      resolveSandboxedMediaPath(photo.file_path, documentDirectory) ??
      photo.file_path;
    const resolvedPhoto: Photo =
      resolvedPath === photo.file_path
        ? photo
        : { ...photo, file_path: resolvedPath };

    // Re-verify sandbox containment & receipt exclusion right before reading disk.
    assertPhotoAllowedOnPdf(resolvedPhoto, documentDirectory);

    const base64 = await readFileAsBase64(resolvedPhoto.file_path);
    const mime = inferImageMimeType(resolvedPhoto.file_path, 'image/jpeg');
    const dataUri = sanitizeBase64ToDataUri(base64, mime);

    approved.push({
      id: photo.id,
      dataUri,
      caption: photo.caption,
    });
  }

  return { approved, rejectedCount };
}

function formatIsoDateForPdf(iso: string | null | undefined): string {
  if (!iso || iso.trim().length === 0) {
    return '';
  }
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return iso.slice(0, 10);
  }
  const d = new Date(parsed);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear());
  return `${day}/${month}/${year}`;
}

function formatIsoDateTimeForPdf(iso: string | null | undefined): string {
  if (!iso || iso.trim().length === 0) {
    return '';
  }
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) {
    return iso;
  }
  const d = new Date(parsed);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const year = String(d.getFullYear());
  const hours = String(d.getHours()).padStart(2, '0');
  const mins = String(d.getMinutes()).padStart(2, '0');
  return `${day}/${month}/${year} ${hours}:${mins}`;
}

function formatQtyDisplay(qty: number): string {
  if (Number.isInteger(qty)) {
    return String(qty);
  }
  return qty.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
}

function formatLineTypeLabel(type: LineItem['type']): string {
  switch (type) {
    case 'labour':
      return 'LABOUR';
    case 'part':
      return 'PART';
    case 'callout':
      return 'CALLOUT';
    case 'allowance':
      return 'ALLOWANCE';
  }
}

function formatDocumentStatusBadge(
  status: DocumentRecord['status'],
  docType: DocumentType
): string {
  if (status === 'void') {
    return 'VOID';
  }
  if (docType === 'quote') {
    return status === 'sent' ? 'ISSUED QUOTE' : status.toUpperCase();
  }
  if (docType === 'credit_note') {
    return 'ISSUED CREDIT';
  }
  if (status === 'paid') {
    return 'PAID IN FULL';
  }
  if (status === 'partial') {
    return 'PARTIAL PAYMENT';
  }
  if (status === 'sent') {
    return 'DUE';
  }
  return 'DRAFT';
}

function resolveAuthoritativePdfTotals(input: {
  readonly profile: BusinessProfile;
  readonly document: PdfDocumentSnapshotFields;
  readonly lines: readonly LineItem[];
  readonly creditedCents: number;
}): {
  readonly totals: DocumentTaxSummary;
  readonly effectiveGstRegistered: boolean;
} {
  const hasFrozenSnapshotTotals =
    input.document.status !== 'draft' &&
    typeof input.document.subtotal_cents === 'number' &&
    typeof input.document.gst_cents === 'number' &&
    typeof input.document.total_cents === 'number';

  let effectiveGstRegistered = input.profile.gst_registered;
  if (typeof input.document.gst_registered === 'boolean') {
    effectiveGstRegistered = input.document.gst_registered;
  } else if (hasFrozenSnapshotTotals) {
    if ((input.document.gst_cents ?? 0) > 0) {
      effectiveGstRegistered = true;
    } else if (
      input.lines.some(
        (l) => l.gst_applicable && l.qty > 0 && l.unit_price_cents > 0
      )
    ) {
      effectiveGstRegistered = false;
    }
  }

  const lineComputed = calculateDocumentTotals({
    lines: input.lines,
    gst_registered: effectiveGstRegistered,
    doc_type: input.document.doc_type,
    amount_paid_cents: input.document.amount_paid_cents,
    credited_cents: input.creditedCents,
    current_status: input.document.status,
  });

  if (!hasFrozenSnapshotTotals) {
    return { totals: lineComputed, effectiveGstRegistered };
  }

  const frozenSubtotal = input.document.subtotal_cents!;
  const frozenGst = input.document.gst_cents!;
  const frozenTotal = input.document.total_cents!;
  const payment = calculatePaymentSummary(
    frozenTotal,
    input.document.amount_paid_cents,
    input.document.status,
    input.creditedCents
  );

  return {
    effectiveGstRegistered,
    totals: {
      documentTitle: resolveDocumentTitle(
        effectiveGstRegistered,
        input.document.doc_type
      ),
      lines: lineComputed.lines,
      subtotal_cents: frozenSubtotal,
      gst_cents: frozenGst,
      total_cents: frozenTotal,
      amount_paid_cents: payment.amount_paid_cents,
      balance_due_cents: payment.balance_due_cents,
      overpaid_cents: payment.overpaid_cents,
      derived_status: payment.derived_status,
      requiresBuyerIdentity:
        effectiveGstRegistered &&
        frozenTotal >= ATO_BUYER_IDENTITY_THRESHOLD_CENTS,
    },
  };
}

/**
 * Renders the zero-trust, self-contained A4 HTML document with strict CSP and full HTML escaping.
 */
export function buildAtoDocumentHtml(input: BuildAtoHtmlInput): string {
  const creditedCents = Math.max(0, input.creditedCents ?? 0);
  const { totals, effectiveGstRegistered } = resolveAuthoritativePdfTotals({
    profile: input.profile,
    document: input.document,
    lines: input.lines,
    creditedCents,
  });

  const safeLogoUri = assertSafeDataUri(input.logoDataUri);
  const safeSignatureUri = assertSafeDataUri(input.signatureDataUri);
  const safeSupervisorSignatureUri = assertSafeDataUri(
    input.supervisorSignatureDataUri
  );
  const tradeMeta: JobTradeMeta =
    input.tradeMeta ?? parseJobTradeMeta(input.tradeMetaJson);
  const safePhotos = input.approvedPhotos.map((photo, index) => ({
    dataUri: assertSafeDataUri(photo.dataUri) ?? '',
    caption:
      photo.caption && photo.caption.trim().length > 0
        ? photo.caption.trim()
        : index === 0
          ? 'Before / Site Photo'
          : index === 1
            ? 'After / Completed Work'
            : `Job Proof ${index + 1}`,
  }));

  const businessName =
    input.profile.name.trim().length > 0 ? input.profile.name : 'DocketPad Trade';
  const businessAbn = formatAbnDisplay(input.profile.abn);
  const licenceNo = input.profile.licence_no?.trim() ?? '';
  const payId = input.profile.payid?.trim() ?? '';
  const bsb = input.profile.bsb?.trim() ?? '';
  const acc = input.profile.acc?.trim() ?? '';
  const docNumber = input.document.doc_number;
  const issueDate = formatIsoDateForPdf(
    input.document.issued_at ?? input.generatedAtIso
  );
  const paidDate = formatIsoDateForPdf(input.document.paid_at);
  const statusLabel = formatDocumentStatusBadge(
    input.document.status,
    input.document.doc_type
  );

  const clientName = input.client?.name?.trim() || 'Cash / Walk-In Customer';
  const clientAbn = formatAbnDisplay(input.client?.abn);
  const clientPhone = input.client?.phone?.trim() ?? '';
  const clientEmail = input.client?.email?.trim() ?? '';
  const clientAddress = input.client?.address?.trim() ?? '';

  const lineRowsHtml = input.lines
    .map((line, index) => {
      const calc = totals.lines[index];
      const lineTotalCents = calc ? calc.total_cents : 0;
      const gstBadge = !effectiveGstRegistered
        ? 'N/A'
        : line.gst_applicable
          ? '10%'
          : 'GST Free';

      return `<tr>
        <td><span class="type-pill">${escapeHtml(formatLineTypeLabel(line.type))}</span></td>
        <td class="desc-col">${escapeHtml(line.description)}</td>
        <td class="num-col">${escapeHtml(formatQtyDisplay(line.qty))}</td>
        <td class="num-col">${escapeHtml(formatCentsToDollars(line.unit_price_cents))}</td>
        <td class="center-col">${escapeHtml(gstBadge)}</td>
        <td class="num-col strong">${escapeHtml(formatCentsToDollars(lineTotalCents))}</td>
      </tr>`;
    })
    .join('\n');

  const voidBannerHtml =
    input.document.status === 'void'
      ? `<div class="void-banner">
          <div class="void-title">VOID DOCUMENT — DO NOT PAY</div>
          ${
            input.document.void_reason
              ? `<div class="void-reason">Audit Reason: ${escapeHtml(input.document.void_reason)}</div>`
              : ''
          }
        </div>`
      : '';

  const creditRefHtml =
    input.document.doc_type === 'credit_note'
      ? `<div class="credit-banner">
          <strong>CREDIT NOTE</strong>${
            input.relatedDocNumber
              ? ` — Crediting Invoice #${escapeHtml(input.relatedDocNumber)}`
              : ''
          }${
            input.document.void_reason
              ? ` • Reason: ${escapeHtml(input.document.void_reason)}`
              : ''
          }
        </div>`
      : '';

  const notesHtml =
    input.notes && input.notes.trim().length > 0
      ? `<section class="notes-box">
          <div class="section-heading">WORK PERFORMED / NOTES</div>
          <div class="notes-body">${escapeHtmlMultiline(input.notes)}</div>
        </section>`
      : '';

  const hasPaymentDetails =
    payId.length > 0 || (bsb.length > 0 && acc.length > 0);
  const paymentBlockHtml =
    input.document.doc_type !== 'credit_note'
      ? `<section class="payment-box">
          <div class="payment-header">HOW TO PAY</div>
          <div class="payment-grid">
            ${
              payId.length > 0
                ? `<div class="pay-item">
                    <span class="pay-label">PayID</span>
                    <span class="pay-val">${escapeHtml(payId)}</span>
                  </div>`
                : ''
            }
            ${
              bsb.length > 0 || acc.length > 0
                ? `<div class="pay-item">
                    <span class="pay-label">BSB / Account</span>
                    <span class="pay-val">${escapeHtml(bsb || '—')} &nbsp;|&nbsp; ${escapeHtml(acc || '—')}</span>
                  </div>`
                : ''
            }
            <div class="pay-item">
              <span class="pay-label">Payment Reference</span>
              <span class="pay-val">${escapeHtml(docNumber)}</span>
            </div>
          </div>
          ${
            !hasPaymentDetails
              ? `<div class="pay-hint">Please quote reference <strong>${escapeHtml(docNumber)}</strong> with payment.</div>`
              : ''
          }
        </section>`
      : '';

  const quoteApproval = tradeMeta.quote_approval;
  const docSigPath = input.document.signature_path;
  const approvalMatchesDoc =
    quoteApproval !== undefined &&
    (docSigPath === undefined ||
      docSigPath === quoteApproval.signature_path);
  const signatureSignedAt =
    approvalMatchesDoc && quoteApproval?.signed_at
      ? formatIsoDateTimeForPdf(quoteApproval.signed_at)
      : '';
  const signatureSignerName = approvalMatchesDoc
    ? quoteApproval?.signer_name?.trim() ?? ''
    : '';

  const signatureHtml = safeSignatureUri
    ? `<section class="signature-box">
        <div class="section-heading">CUSTOMER ACCEPTANCE / SIGN-OFF</div>
        <img class="signature-img" src="${safeSignatureUri}" alt="Customer Signature" />
        ${
          signatureSignerName || signatureSignedAt
            ? `<div class="sig-meta">${[
                signatureSignerName
                  ? `Signed by: ${escapeHtml(signatureSignerName)}`
                  : '',
                signatureSignedAt
                  ? `Timestamp: ${escapeHtml(signatureSignedAt)}`
                  : '',
              ]
                .filter(Boolean)
                .join(' &nbsp;•&nbsp; ')}</div>`
            : ''
        }
      </section>`
    : '';

  // =========================================================================
  // Modular Trade Pack PDF Sections (strictly HTML-escaped)
  // =========================================================================
  const activeTradePack = input.profile.trade_pack;
  const mechanic = activeTradePack === 'mechanic' ? tradeMeta.mechanic : undefined;
  const sparky = activeTradePack === 'sparky' ? tradeMeta.sparky : undefined;
  const rigger = activeTradePack === 'rigger' ? tradeMeta.rigger : undefined;

  // 1. Mechanic: Vehicle details, Advisory/Deferred Notes box, Additional Work Authorisation log
  const hasMechanicVehicle = Boolean(
    mechanic &&
      (mechanic.rego ||
        mechanic.make_model ||
        mechanic.odometer_in ||
        mechanic.odometer_out)
  );
  const mechanicVehicleHtml =
    hasMechanicVehicle && mechanic
      ? `<section class="trade-box">
          <div class="section-heading">VEHICLE DETAILS (MECHANIC)</div>
          <div class="trade-grid-4">
            <div><span class="trade-lbl">Rego:</span> <strong>${escapeHtml(mechanic.rego || '—')}</strong></div>
            <div><span class="trade-lbl">Make / Model:</span> <strong>${escapeHtml(mechanic.make_model || '—')}</strong></div>
            <div><span class="trade-lbl">Odometer In:</span> <strong>${escapeHtml(mechanic.odometer_in || '—')}</strong></div>
            <div><span class="trade-lbl">Odometer Out:</span> <strong>${escapeHtml(mechanic.odometer_out || '—')}</strong></div>
          </div>
        </section>`
      : '';

  const mechanicAdvisoryHtml =
    mechanic && mechanic.advisory_notes.length > 0
      ? `<section class="advisory-box">
          <div class="advisory-heading">ADVISORY / DEFERRED WORK NOTES</div>
          <div class="notes-body">${escapeHtmlMultiline(mechanic.advisory_notes)}</div>
        </section>`
      : '';

  const mechanicAuthLogHtml =
    mechanic && mechanic.additional_work.length > 0
      ? `<section class="trade-box">
          <div class="section-heading">ADDITIONAL WORK AUTHORISATION LOG</div>
          <table class="items-table compact-table">
            <thead>
              <tr>
                <th>Authorised Work Item</th>
                <th>Approved Via</th>
                <th>Timestamp</th>
                <th class="num-col">Authorised Price</th>
              </tr>
            </thead>
            <tbody>
              ${mechanic.additional_work
                .map(
                  (auth) => `<tr>
                    <td>${escapeHtml(auth.description)}</td>
                    <td>${escapeHtml(auth.approved_method)}</td>
                    <td>${escapeHtml(formatIsoDateTimeForPdf(auth.approved_at) || auth.approved_at)}</td>
                    <td class="num-col strong">${escapeHtml(formatCentsToDollars(auth.price_cents))}</td>
                  </tr>`
                )
                .join('\n')}
            </tbody>
          </table>
        </section>`
      : '';

  // 2. Sparky: Switchboard / Circuit ID & Compliance Test Readings (printed when include_on_pdf === true)
  const sparkyRows: SparkyComplianceReading[] = [];
  if (sparky && sparky.include_on_pdf) {
    if (
      sparky.switchboard_circuit_id ||
      sparky.insulation_resistance_mohm ||
      sparky.earth_continuity_ohm ||
      sparky.rcd_trip_time_ms
    ) {
      sparkyRows.push({
        id: 'primary',
        switchboard_circuit_id: sparky.switchboard_circuit_id,
        insulation_resistance_mohm: sparky.insulation_resistance_mohm,
        earth_continuity_ohm: sparky.earth_continuity_ohm,
        rcd_trip_time_ms: sparky.rcd_trip_time_ms,
        recorded_at: '',
      });
    }
    for (const row of sparky.compliance_log) {
      sparkyRows.push(row);
    }
  }

  const sparkyComplianceHtml =
    sparkyRows.length > 0
      ? `<section class="trade-box">
          <div class="section-heading">ELECTRICAL COMPLIANCE TEST READINGS</div>
          <table class="items-table compact-table">
            <thead>
              <tr>
                <th>Switchboard / Circuit ID</th>
                <th class="num-col">Insulation Resistance (M&Omega;)</th>
                <th class="num-col">Earth Continuity (&Omega;)</th>
                <th class="num-col">RCD Trip Time (ms)</th>
              </tr>
            </thead>
            <tbody>
              ${sparkyRows
                .map(
                  (r) => `<tr>
                    <td class="strong">${escapeHtml(r.switchboard_circuit_id || '—')}</td>
                    <td class="num-col">${escapeHtml(r.insulation_resistance_mohm ? `${r.insulation_resistance_mohm} MΩ` : '—')}</td>
                    <td class="num-col">${escapeHtml(r.earth_continuity_ohm ? `${r.earth_continuity_ohm} Ω` : '—')}</td>
                    <td class="num-col">${escapeHtml(r.rcd_trip_time_ms ? `${r.rcd_trip_time_ms} ms` : '—')}</td>
                  </tr>`
                )
                .join('\n')}
            </tbody>
          </table>
        </section>`
      : '';

  // 3. Rigger / Plant: Prominent PO Number / Site Ref header banner + Shift breakdown + Optional Page 2 Supervisor Timesheet
  const riggerHeaderRefHtml =
    rigger && (rigger.po_number.length > 0 || rigger.site_ref.length > 0)
      ? `<div class="rigger-po-banner">
          ${
            rigger.po_number.length > 0
              ? `<div class="rigger-po-item"><span class="rigger-po-lbl">PO NUMBER:</span> <span class="rigger-po-val">${escapeHtml(rigger.po_number)}</span></div>`
              : ''
          }
          ${
            rigger.site_ref.length > 0
              ? `<div class="rigger-po-item"><span class="rigger-po-lbl">SITE REF:</span> <span class="rigger-po-val">${escapeHtml(rigger.site_ref)}</span></div>`
              : ''
          }
        </div>`
      : '';

  const riggerShiftBreakdown = rigger
    ? calculateRiggerShiftBreakdown(rigger.shift)
    : null;

  const riggerShiftSummaryHtml =
    rigger && riggerShiftBreakdown && riggerShiftBreakdown.shift_total_cents > 0
      ? `<section class="trade-box">
          <div class="section-heading">PLANT &amp; RIGGING SHIFT BREAKDOWN (${escapeHtml(riggerShiftBreakdown.rate_mode.toUpperCase())} RATE)</div>
          <div class="trade-grid-4">
            <div><span class="trade-lbl">Ordinary (1x):</span> <strong>${escapeHtml(formatQtyDisplay(riggerShiftBreakdown.ordinary_qty))} ${escapeHtml(riggerShiftBreakdown.unit_label)} &times; ${escapeHtml(formatCentsToDollars(riggerShiftBreakdown.ordinary_unit_cents))}</strong></div>
            <div><span class="trade-lbl">Overtime (1.5x):</span> <strong>${escapeHtml(formatQtyDisplay(riggerShiftBreakdown.overtime_1_5x_qty))} ${escapeHtml(riggerShiftBreakdown.unit_label)} &times; ${escapeHtml(formatCentsToDollars(riggerShiftBreakdown.overtime_1_5x_unit_cents))}</strong></div>
            <div><span class="trade-lbl">Double Time (2x):</span> <strong>${escapeHtml(formatQtyDisplay(riggerShiftBreakdown.overtime_2x_qty))} ${escapeHtml(riggerShiftBreakdown.unit_label)} &times; ${escapeHtml(formatCentsToDollars(riggerShiftBreakdown.overtime_2x_unit_cents))}</strong></div>
            <div><span class="trade-lbl">${escapeHtml(riggerShiftBreakdown.allowance_label || 'Allowances')}:</span> <strong>${escapeHtml(formatCentsToDollars(riggerShiftBreakdown.allowances_cents))}</strong></div>
          </div>
        </section>`
      : '';

  const riggerTimesheetPageHtml =
    rigger && rigger.include_timesheet_page
      ? `<div class="timesheet-page">
          <header class="header-row">
            <div class="brand-col">
              <div>
                <h2 class="biz-name">${escapeHtml(businessName)}</h2>
                ${businessAbn ? `<div class="biz-meta"><strong>ABN:</strong> ${escapeHtml(businessAbn)}</div>` : ''}
                ${licenceNo ? `<div class="biz-meta"><strong>HRW / Licence #:</strong> ${escapeHtml(licenceNo)}</div>` : ''}
              </div>
            </div>
            <div class="title-col">
              <div class="doc-title">SUPERVISOR TIMESHEET</div>
              <div class="doc-num">Ref #${escapeHtml(docNumber)}</div>
              ${issueDate ? `<div class="biz-meta">Date: ${escapeHtml(issueDate)}</div>` : ''}
            </div>
          </header>

          ${riggerHeaderRefHtml}

          <section class="buyer-box">
            <div class="section-heading">SITE &amp; CLIENT DETAILS</div>
            <div class="buyer-name">${escapeHtml(clientName)}</div>
            ${clientAddress ? `<div class="buyer-meta">${escapeHtml(clientAddress)}</div>` : ''}
            ${
              rigger.equipment_unit || rigger.shift_start || rigger.shift_finish
                ? `<div class="buyer-meta" style="margin-top:6px;">
                    ${rigger.equipment_unit ? `<strong>Plant / Crew:</strong> ${escapeHtml(rigger.equipment_unit)} &nbsp;•&nbsp; ` : ''}
                    ${rigger.shift_start || rigger.shift_finish ? `<strong>Shift Window:</strong> ${escapeHtml(rigger.shift_start || '—')} – ${escapeHtml(rigger.shift_finish || '—')}` : ''}
                  </div>`
                : ''
            }
          </section>

          <section class="trade-box">
            <div class="section-heading">RECORDED SHIFT &amp; ALLOWANCES</div>
            <table class="items-table compact-table">
              <thead>
                <tr>
                  <th>Category</th>
                  <th class="num-col">Units (${escapeHtml(riggerShiftBreakdown?.unit_label ?? 'hr')})</th>
                  <th class="num-col">Rate</th>
                  <th class="num-col">Subtotal</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Ordinary Shift (1x)</td>
                  <td class="num-col">${escapeHtml(formatQtyDisplay(riggerShiftBreakdown?.ordinary_qty ?? 0))}</td>
                  <td class="num-col">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.ordinary_unit_cents ?? 0))}</td>
                  <td class="num-col strong">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.ordinary_total_cents ?? 0))}</td>
                </tr>
                <tr>
                  <td>Overtime (1.5x)</td>
                  <td class="num-col">${escapeHtml(formatQtyDisplay(riggerShiftBreakdown?.overtime_1_5x_qty ?? 0))}</td>
                  <td class="num-col">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.overtime_1_5x_unit_cents ?? 0))}</td>
                  <td class="num-col strong">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.overtime_1_5x_total_cents ?? 0))}</td>
                </tr>
                <tr>
                  <td>Double Time (2x)</td>
                  <td class="num-col">${escapeHtml(formatQtyDisplay(riggerShiftBreakdown?.overtime_2x_qty ?? 0))}</td>
                  <td class="num-col">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.overtime_2x_unit_cents ?? 0))}</td>
                  <td class="num-col strong">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.overtime_2x_total_cents ?? 0))}</td>
                </tr>
                <tr>
                  <td>${escapeHtml(riggerShiftBreakdown?.allowance_label || 'Allowances')}</td>
                  <td class="num-col">1</td>
                  <td class="num-col">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.allowances_cents ?? 0))}</td>
                  <td class="num-col strong">${escapeHtml(formatCentsToDollars(riggerShiftBreakdown?.allowances_cents ?? 0))}</td>
                </tr>
              </tbody>
            </table>
          </section>

          ${notesHtml}

          <section class="signature-box">
            <div class="section-heading">SUPERVISOR SIGN-OFF &amp; VERIFICATION</div>
            <div class="buyer-meta" style="margin-bottom:6px;">
              <strong>Supervisor:</strong> ${escapeHtml(rigger.supervisor_name || '—')}
              ${rigger.supervisor_role ? ` (${escapeHtml(rigger.supervisor_role)})` : ''}
              ${
                rigger.supervisor_signed_at
                  ? ` &nbsp;•&nbsp; <strong>Signed:</strong> ${escapeHtml(formatIsoDateTimeForPdf(rigger.supervisor_signed_at))}`
                  : ''
              }
            </div>
            ${
              safeSupervisorSignatureUri
                ? `<img class="signature-img" src="${safeSupervisorSignatureUri}" alt="Supervisor Signature" />`
                : `<div class="sig-placeholder">Awaiting on-glass supervisor signature</div>`
            }
          </section>

          <footer class="footer-note">
            Page 2 • Supervisor-Signed Timesheet • DocketPad #${escapeHtml(docNumber)}
          </footer>
        </div>`
      : '';

  const photoGridHtml =
    safePhotos.length > 0
      ? `<section class="photos-section">
          <div class="section-heading">BEFORE &amp; AFTER PHOTO PROOF</div>
          <div class="photo-grid">
            ${safePhotos
              .map(
                (p) => `<div class="photo-card">
                  <img class="photo-img" src="${p.dataUri}" alt="${escapeHtml(p.caption)}" />
                  <div class="photo-caption">${escapeHtml(p.caption)}</div>
                </div>`
              )
              .join('\n')}
          </div>
        </section>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="${PDF_STRICT_CSP}" />
  <title>${escapeHtml(totals.documentTitle)} ${escapeHtml(docNumber)}</title>
  <style>
    @page {
      size: A4;
      margin: 14mm;
    }
    * {
      box-sizing: border-box;
    }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #111827;
      background: #ffffff;
      margin: 0;
      padding: 0;
      font-size: 12px;
      line-height: 1.45;
    }
    .doc-wrap {
      width: 100%;
    }
    .header-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 3px solid #111827;
      padding-bottom: 12px;
      margin-bottom: 14px;
      gap: 16px;
    }
    .brand-col {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      flex: 1;
    }
    .logo-img {
      max-width: 72px;
      max-height: 72px;
      object-fit: contain;
      border-radius: 4px;
    }
    .biz-name {
      font-size: 20px;
      font-weight: 800;
      color: #111827;
      margin: 0 0 4px 0;
    }
    .biz-meta {
      font-size: 11px;
      color: #374151;
      margin: 2px 0;
    }
    .title-col {
      text-align: right;
      min-width: 190px;
    }
    .doc-title {
      font-size: 22px;
      font-weight: 900;
      letter-spacing: 0.5px;
      color: #111827;
      margin: 0 0 4px 0;
    }
    .doc-num {
      font-size: 14px;
      font-weight: 800;
      color: #b45309;
      margin-bottom: 4px;
    }
    .status-pill {
      display: inline-block;
      padding: 2px 8px;
      font-size: 10px;
      font-weight: 800;
      border-radius: 4px;
      border: 1px solid #111827;
      background: #fef3c7;
      color: #111827;
      margin-bottom: 6px;
    }
    .status-void {
      background: #fee2e2;
      border-color: #b91c1c;
      color: #991b1b;
    }
    .status-paid {
      background: #d1fae5;
      border-color: #047857;
      color: #065f46;
    }
    .void-banner {
      border: 2px solid #b91c1c;
      background: #fef2f2;
      color: #991b1b;
      padding: 10px 12px;
      border-radius: 6px;
      margin-bottom: 12px;
    }
    .void-title {
      font-size: 14px;
      font-weight: 900;
      letter-spacing: 0.6px;
    }
    .void-reason {
      font-size: 11px;
      margin-top: 3px;
      font-weight: 600;
    }
    .credit-banner {
      border: 2px solid #b45309;
      background: #fffbeb;
      color: #78350f;
      padding: 8px 12px;
      border-radius: 6px;
      margin-bottom: 12px;
      font-size: 12px;
    }
    .buyer-box {
      border: 1px solid #d1d5db;
      background: #f9fafb;
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
    }
    .section-heading {
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 0.8px;
      color: #4b5563;
      margin-bottom: 4px;
      text-transform: uppercase;
    }
    .buyer-name {
      font-size: 14px;
      font-weight: 800;
      color: #111827;
      margin-bottom: 2px;
    }
    .buyer-meta {
      font-size: 11px;
      color: #374151;
    }
    .notes-box {
      border: 1px solid #e5e7eb;
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
    }
    .notes-body {
      font-size: 11.5px;
      color: #1f2937;
    }
    table.items-table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 14px;
    }
    table.items-table th {
      background: #111827;
      color: #ffffff;
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      padding: 8px 8px;
      text-align: left;
    }
    table.items-table th.num-col,
    table.items-table td.num-col {
      text-align: right;
      white-space: nowrap;
    }
    table.items-table th.center-col,
    table.items-table td.center-col {
      text-align: center;
      white-space: nowrap;
    }
    table.items-table td {
      padding: 8px 8px;
      border-bottom: 1px solid #e5e7eb;
      vertical-align: top;
      font-size: 11.5px;
    }
    table.items-table tr:nth-child(even) td {
      background: #f9fafb;
    }
    .type-pill {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 3px;
      background: #e5e7eb;
      color: #111827;
      font-size: 9.5px;
      font-weight: 800;
    }
    .desc-col {
      width: 44%;
      word-break: break-word;
    }
    .strong {
      font-weight: 700;
    }
    .summary-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      margin-bottom: 16px;
      break-inside: avoid;
    }
    .payment-box {
      flex: 1.25;
      border: 2px solid #111827;
      background: #fffbeb;
      border-radius: 6px;
      padding: 10px 12px;
    }
    .payment-header {
      font-size: 11px;
      font-weight: 900;
      letter-spacing: 0.7px;
      color: #92400e;
      margin-bottom: 6px;
    }
    .payment-grid {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .pay-item {
      display: flex;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
    }
    .pay-label {
      font-weight: 700;
      color: #4b5563;
    }
    .pay-val {
      font-weight: 800;
      color: #111827;
    }
    .pay-hint {
      font-size: 11px;
      color: #374151;
      margin-top: 4px;
    }
    .totals-box {
      flex: 1;
      border: 1px solid #d1d5db;
      border-radius: 6px;
      padding: 10px 12px;
      background: #f9fafb;
    }
    .tot-line {
      display: flex;
      justify-content: space-between;
      font-size: 11.5px;
      padding: 3px 0;
      color: #374151;
    }
    .tot-grand {
      display: flex;
      justify-content: space-between;
      font-size: 14px;
      font-weight: 900;
      color: #111827;
      border-top: 2px solid #111827;
      margin-top: 6px;
      padding-top: 6px;
    }
    .tot-balance {
      display: flex;
      justify-content: space-between;
      font-size: 15px;
      font-weight: 900;
      color: #b45309;
      border-top: 1px solid #d1d5db;
      margin-top: 6px;
      padding-top: 6px;
    }
    .signature-box {
      border: 1px solid #d1d5db;
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
      break-inside: avoid;
    }
    .signature-img {
      max-height: 70px;
      max-width: 240px;
      object-fit: contain;
      display: block;
      margin-top: 4px;
    }
    .sig-meta {
      font-size: 10.5px;
      color: #374151;
      margin-top: 6px;
      font-weight: 600;
    }
    .sig-placeholder {
      height: 56px;
      border: 1px dashed #9ca3af;
      border-radius: 4px;
      display: flex;
      align-items: center;
      padding: 0 12px;
      color: #6b7280;
      font-size: 11px;
    }
    .trade-box {
      border: 1px solid #d1d5db;
      background: #f9fafb;
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
      break-inside: avoid;
    }
    .trade-grid-4 {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px 16px;
      font-size: 11.5px;
      color: #111827;
    }
    .trade-lbl {
      color: #4b5563;
      font-weight: 600;
    }
    .advisory-box {
      border: 2px solid #b45309;
      background: #fffbeb;
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
      break-inside: avoid;
    }
    .advisory-heading {
      font-size: 10.5px;
      font-weight: 900;
      letter-spacing: 0.8px;
      color: #92400e;
      margin-bottom: 4px;
      text-transform: uppercase;
    }
    .compact-table {
      margin-bottom: 0 !important;
    }
    .rigger-po-banner {
      display: flex;
      flex-wrap: wrap;
      gap: 18px;
      border: 2px solid #111827;
      background: #fef3c7;
      border-radius: 6px;
      padding: 8px 12px;
      margin-bottom: 12px;
    }
    .rigger-po-item {
      font-size: 13px;
    }
    .rigger-po-lbl {
      font-weight: 800;
      color: #78350f;
      letter-spacing: 0.4px;
    }
    .rigger-po-val {
      font-weight: 900;
      color: #111827;
      font-size: 14px;
    }
    .timesheet-page {
      page-break-before: always;
      break-before: page;
      padding-top: 4px;
    }
    .photos-section {
      margin-top: 14px;
      break-inside: avoid;
    }
    .photo-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 6px;
    }
    .photo-card {
      border: 1px solid #d1d5db;
      border-radius: 6px;
      padding: 6px;
      background: #ffffff;
      break-inside: avoid;
    }
    .photo-img {
      width: 100%;
      height: 170px;
      object-fit: contain;
      background: #f3f4f6;
      border-radius: 4px;
      display: block;
    }
    .photo-caption {
      font-size: 10.5px;
      font-weight: 700;
      color: #374151;
      margin-top: 5px;
    }
    .footer-note {
      margin-top: 16px;
      border-top: 1px solid #e5e7eb;
      padding-top: 8px;
      font-size: 10px;
      color: #6b7280;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="doc-wrap">
    <header class="header-row">
      <div class="brand-col">
        ${safeLogoUri ? `<img class="logo-img" src="${safeLogoUri}" alt="Business Logo" />` : ''}
        <div>
          <h1 class="biz-name">${escapeHtml(businessName)}</h1>
          ${businessAbn ? `<div class="biz-meta"><strong>ABN:</strong> ${escapeHtml(businessAbn)}</div>` : ''}
          ${licenceNo ? `<div class="biz-meta"><strong>Licence #:</strong> ${escapeHtml(licenceNo)}</div>` : ''}
          <div class="biz-meta">${
            effectiveGstRegistered
              ? 'Registered for GST'
              : 'Not Registered for GST'
          }</div>
        </div>
      </div>

      <div class="title-col">
        <div class="doc-title">${escapeHtml(totals.documentTitle)}</div>
        <div class="doc-num">#${escapeHtml(docNumber)}</div>
        <div class="status-pill ${
          input.document.status === 'void'
            ? 'status-void'
            : input.document.status === 'paid'
              ? 'status-paid'
              : ''
        }">${escapeHtml(statusLabel)}</div>
        ${issueDate ? `<div class="biz-meta">Issued: ${escapeHtml(issueDate)}</div>` : ''}
        ${paidDate ? `<div class="biz-meta">Paid: ${escapeHtml(paidDate)}</div>` : ''}
      </div>
    </header>

    ${riggerHeaderRefHtml}
    ${voidBannerHtml}
    ${creditRefHtml}

    <section class="buyer-box">
      <div class="section-heading">BILL TO / CLIENT</div>
      <div class="buyer-name">${escapeHtml(clientName)}</div>
      ${clientAbn ? `<div class="buyer-meta"><strong>Client ABN:</strong> ${escapeHtml(clientAbn)}</div>` : ''}
      ${clientAddress ? `<div class="buyer-meta">${escapeHtml(clientAddress)}</div>` : ''}
      ${
        clientPhone || clientEmail
          ? `<div class="buyer-meta">${[clientPhone, clientEmail]
              .filter(Boolean)
              .map((v) => escapeHtml(v))
              .join(' &nbsp;•&nbsp; ')}</div>`
          : ''
      }
    </section>

    ${mechanicVehicleHtml}
    ${riggerShiftSummaryHtml}
    ${notesHtml}
    ${mechanicAdvisoryHtml}
    ${mechanicAuthLogHtml}
    ${sparkyComplianceHtml}

    <table class="items-table">
      <thead>
        <tr>
          <th>Type</th>
          <th>Description</th>
          <th class="num-col">Qty</th>
          <th class="num-col">Unit Price</th>
          <th class="center-col">GST</th>
          <th class="num-col">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${
          lineRowsHtml ||
          `<tr><td colspan="6" style="text-align:center;color:#6b7280;">No line items</td></tr>`
        }
      </tbody>
    </table>

    <div class="summary-row">
      ${paymentBlockHtml || '<div style="flex:1.25;"></div>'}
      <section class="totals-box">
        <div class="tot-line">
          <span>Subtotal ${effectiveGstRegistered ? '(Ex GST)' : ''}</span>
          <span>${escapeHtml(formatCentsToDollars(totals.subtotal_cents))}</span>
        </div>
        <div class="tot-line">
          <span>${effectiveGstRegistered ? 'GST (10%)' : 'GST (Not Registered)'}</span>
          <span>${escapeHtml(formatCentsToDollars(totals.gst_cents))}</span>
        </div>
        <div class="tot-grand">
          <span>TOTAL (AUD)</span>
          <span>${escapeHtml(formatCentsToDollars(totals.total_cents))}</span>
        </div>
        <div class="tot-line">
          <span>Amount Paid</span>
          <span>${escapeHtml(formatCentsToDollars(totals.amount_paid_cents))}</span>
        </div>
        ${
          creditedCents > 0
            ? `<div class="tot-line">
          <span>Credited</span>
          <span>-${escapeHtml(formatCentsToDollars(creditedCents))}</span>
        </div>`
            : ''
        }
        <div class="tot-balance">
          <span>BALANCE DUE</span>
          <span>${escapeHtml(formatCentsToDollars(totals.balance_due_cents))}</span>
        </div>
      </section>
    </div>

    ${signatureHtml}
    ${photoGridHtml}

    <footer class="footer-note">
      Generated offline on device by DocketPad • ${escapeHtml(docNumber)}
    </footer>

    ${riggerTimesheetPageHtml}
  </div>
</body>
</html>`;
}

/**
 * Generates an offline A4 PDF inside `<cacheDirectory>/exports/`.
 * - Sweeps stale `/exports/` files right before generation (unless `skipPreExportCachePurge` is set for BAS batching).
 * - Enforces Hard Receipt Exclusion Gate + sandbox validation on all images and signatures.
 * - Never deletes the generated PDF after returning (OS share targets read asynchronously).
 */
export async function generateDocumentPdf(
  input: GenerateDocumentPdfInput,
  runtime: PdfGeneratorRuntime
): Promise<GeneratedPdfResult> {
  // 1. Pre-export sweep of stale PDFs inside /exports/
  if (!input.skipPreExportCachePurge) {
    await purgeExportCache(runtime.exportCacheFs, {
      minAgeMs: 0,
      respectActiveShareGrace: false,
    });
  }

  const resolvedTradeMeta =
    input.tradeMeta ?? parseJobTradeMeta(input.tradeMetaJson);

  // 2. Load logo & PNG signatures strictly from app-private sandbox
  const logoDataUri = await loadSandboxedImageDataUri(
    input.profile.logo_path,
    runtime.documentDirectory,
    runtime.readFileAsBase64,
    'image/png'
  );
  const effectiveSignaturePath =
    input.document.signature_path ??
    (input.document.doc_type === 'quote'
      ? resolvedTradeMeta.quote_approval?.signature_path ?? null
      : null);
  const signatureDataUri = await loadSandboxedSignatureDataUri(
    effectiveSignaturePath,
    runtime.documentDirectory,
    runtime.readFileAsBase64
  );
  const supervisorSignatureDataUri =
    input.profile.trade_pack === 'rigger' &&
    resolvedTradeMeta.rigger?.include_timesheet_page
      ? await loadSandboxedSignatureDataUri(
          resolvedTradeMeta.rigger.supervisor_signature_path,
          runtime.documentDirectory,
          runtime.readFileAsBase64
        )
      : null;

  // 3. Hard Receipt Exclusion Gate on all photos
  const { approved, rejectedCount } = await loadApprovedPdfPhotos(
    input.photos,
    runtime.documentDirectory,
    runtime.readFileAsBase64
  );

  // 4. Build escaped + CSP-hardened HTML
  const creditedCents = Math.max(0, input.creditedCents ?? 0);
  const html = buildAtoDocumentHtml({
    profile: input.profile,
    client: input.client,
    document: input.document,
    lines: input.lines,
    notes: input.notes,
    approvedPhotos: approved,
    tradeMeta: resolvedTradeMeta,
    logoDataUri,
    signatureDataUri,
    supervisorSignatureDataUri,
    relatedDocNumber: input.relatedDocNumber,
    creditedCents,
    generatedAtIso: input.generatedAtIso,
  });

  const { totals } = resolveAuthoritativePdfTotals({
    profile: input.profile,
    document: input.document,
    lines: input.lines,
    creditedCents,
  });

  // 5. Render locally to PDF and store strictly inside <cacheDirectory>/exports/
  const exportsDir = getExportCacheDir(runtime.exportCacheFs.cacheDirectory);
  await runtime.exportCacheFs.ensureDirectoryExists(exportsDir);

  const targetUri = buildExportPdfPath(
    runtime.exportCacheFs.cacheDirectory,
    input.document.doc_number,
    runtime.generateToken()
  );
  assertPathInsideExportCache(targetUri, runtime.exportCacheFs.cacheDirectory);

  const printed = await runtime.printHtmlToPdfFile(html, {
    width: A4_WIDTH_PT,
    height: A4_HEIGHT_PT,
  });

  if (printed.uri !== targetUri) {
    try {
      await runtime.moveFile(printed.uri, targetUri);
    } catch (err) {
      await runtime.deleteFileIdempotent(printed.uri);
      throw err;
    }
  }

  return {
    fileUri: targetUri,
    html,
    approvedPhotoCount: approved.length,
    rejectedPhotoCount: rejectedCount,
    totals,
  };
}
