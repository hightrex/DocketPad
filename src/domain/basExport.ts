/**
 * Formula-Safe 1-Tap Quarterly BAS ZIP Export Engine for DocketPad.
 *
 * Pure TypeScript (zero Expo/RN native imports) so Jest unit tests can verify:
 * 1. `sanitizeCsvCell()` neutralizes formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) and escapes CSV quotes/commas.
 * 2. `sanitizeFilename()` strips `../`, `..\`, path separators, null bytes, and unsafe OS symbols.
 * 3. Australian Financial Year quarter boundaries (`Q1 FY27` .. `Q4 FY27`, etc.) and custom date ranges.
 * 4. Staging folder construction inside `<cacheDirectory>/exports/` (swept by `cachePurge.ts`),
 *    `assertPathInsideSandbox()` verification for private supplier receipts (`type === 'receipt'`),
 *    and low-memory native ZIP creation into `DocketPad_BAS_[Period].zip`.
 */

import type {
  BusinessProfile,
  Client,
  DocumentRecord,
  Job,
  LineItem,
  Photo,
} from '../db/types';
import type { DocketPadRepositories } from '../db/repositories';
import {
  assertPathInsideSandbox,
  resolveSandboxedMediaPath,
} from '../media/photoSandbox';
import {
  generateDocumentPdf,
  type PdfGeneratorRuntime,
} from '../pdf/generator';
import {
  assertPathInsideExportCache,
  getExportCacheDir,
  purgeExportCache,
  registerActiveExportStagingDir,
  unregisterActiveExportStagingDir,
} from '../security/cachePurge';
import { sumActiveCreditsForInvoice } from './radar';
import { calculateLineItem } from './tax';
import { createSkippedBusinessProfile } from './validation';

export type AustralianQuarterNumber = 1 | 2 | 3 | 4;

export interface BasQuarterOption {
  readonly id: string; // e.g. "Q2_FY27"
  readonly label: string; // e.g. "Q2 FY27"
  readonly subtitle: string; // e.g. "1 Oct 2026 – 31 Dec 2026"
  readonly quarter: AustralianQuarterNumber;
  readonly fyShortYear: number; // e.g. 27 for FY27 (1 Jul 2026 - 30 Jun 2027)
  readonly startDate: string; // YYYY-MM-DD
  readonly endDate: string; // YYYY-MM-DD
}

export interface BasPeriodSelection {
  readonly periodLabel: string; // e.g. "Q2 FY27" or "2026-10-01_to_2026-12-31"
  readonly startDate: string; // YYYY-MM-DD (inclusive, 00:00:00.000 UTC/local day boundary)
  readonly endDate: string; // YYYY-MM-DD (inclusive, 23:59:59.999)
}

export interface BasCsvRow {
  readonly invoiceNumber: string;
  readonly date: string;
  readonly clientName: string;
  readonly status: string;
  readonly grossCents: number;
  readonly gstCollectedCents: number;
  readonly expensesCents: number;
  readonly gstPaidCents: number;
}

export interface BasSummaryReport {
  readonly rows: readonly BasCsvRow[];
  readonly totalGrossCents: number;
  readonly totalGstCollectedCents: number;
  readonly totalExpensesCents: number;
  readonly totalGstPaidCents: number;
  readonly csvContent: string;
}

export interface BuildBasZipInput {
  readonly period: BasPeriodSelection;
  readonly profile: BusinessProfile;
  readonly clients: readonly Client[];
  readonly jobs: readonly Job[];
  readonly lineItemsByJobId: Readonly<Record<string, readonly LineItem[]>>;
  readonly documentsByJobId: Readonly<Record<string, readonly DocumentRecord[]>>;
  readonly photosByJobId: Readonly<Record<string, readonly Photo[]>>;
  readonly generatedAtIso?: string;
}

export interface BasZipExportRuntime {
  readonly pdfRuntime: PdfGeneratorRuntime;
  ensureDirectoryExists(dirUri: string): Promise<void>;
  writeUtf8File(fileUri: string, content: string): Promise<void>;
  copyFile(fromUri: string, toUri: string): Promise<void>;
  moveFile(fromUri: string, toUri: string): Promise<void>;
  deleteEntryIdempotent(uri: string): Promise<void>;
  /**
   * Native low-memory directory-to-zip archiver (`react-native-zip-archive`).
   */
  zipDirectory(sourceDirUri: string, targetZipUri: string): Promise<void>;
}

export interface BasZipExportResult {
  readonly zipUri: string;
  readonly zipFilename: string;
  readonly summary: BasSummaryReport;
  readonly invoicePdfCount: number;
  readonly receiptPhotoCount: number;
}

const FORMULA_TRIGGER_CHAR_REGEX = /^[=+\-@\t\r]/;
const LEADING_WS_FORMULA_REGEX = /^\s+[=+\-@]/;
const WINDOWS_RESERVED_FILENAME_REGEX =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const ISO_DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Pure-TS CSV cell sanitizer & formula-injection neutralizer.
 * - Neutralizes CSV/Excel formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`, or leading whitespace before formula operators)
 *   by prefixing the cell text with a single quote `'`.
 * - Escapes double quotes (`"` -> `""`) and wraps cells containing `"`, `,`, `\n`, or `\r` in RFC 4180 double quotes.
 */
export function sanitizeCsvCell(
  value: string | number | boolean | null | undefined
): string {
  if (value === null || value === undefined) {
    return '';
  }

  let cell = String(value)
    .replace(/\u0000/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '');

  if (cell.length === 0) {
    return '';
  }

  if (
    FORMULA_TRIGGER_CHAR_REGEX.test(cell) ||
    LEADING_WS_FORMULA_REGEX.test(cell)
  ) {
    cell = `'${cell}`;
  }

  if (
    cell.includes('"') ||
    cell.includes(',') ||
    cell.includes('\n') ||
    cell.includes('\r')
  ) {
    return `"${cell.replace(/"/g, '""')}"`;
  }

  return cell;
}

/**
 * Pure-TS filename component sanitizer.
 * - Strips path traversal sequences (`..`, `../`, `..\`), forward/back slashes (`/`, `\`), null bytes,
 *   control characters, and unsafe OS filename symbols (`<`, `>`, `:`, `"`, `|`, `?`, `*`).
 * - Collapses whitespace/punctuation into clean underscores and guards Windows reserved device names.
 */
export function sanitizeFilename(
  raw: string | null | undefined,
  fallback: string = 'Item'
): string {
  const safeFallback =
    fallback.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'Item';

  if (!raw) {
    return safeFallback;
  }

  let cleaned = raw
    .replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
    // Strip path traversal patterns (`../`, `..\`, `/..`, `\..`, `..`)
    .replace(/(?:\.\.[\\/]+)+/g, '_')
    .replace(/(?:[\\/]+\.\.)+/g, '_')
    .replace(/\.\.+/g, '_')
    // Strip slashes and OS-forbidden symbols
    .replace(/[\\/<>:"|?*'`$%;&#]+/g, '_')
    // Keep only safe ASCII filename characters
    .replace(/[^A-Za-z0-9._ -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '');

  // Final defense-in-depth check: guarantee zero `..`, `/`, or `\` remain
  while (cleaned.includes('..')) {
    cleaned = cleaned.replace(/\.\.+/g, '_');
  }
  cleaned = cleaned.replace(/[\\/]/g, '_').replace(/^[._-]+|[._-]+$/g, '');

  if (cleaned.length === 0) {
    return safeFallback;
  }

  if (WINDOWS_RESERVED_FILENAME_REGEX.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  return cleaned.slice(0, 64).replace(/[._-]+$/g, '') || safeFallback;
}

/**
 * Formats integer cents as plain decimal dollars (e.g. `125000` -> `"1250.00"`, `-5000` -> `"-50.00"`) for Excel/Xero/MYOB CSV columns.
 */
export function formatCentsForCsvDollars(cents: number): string {
  const safe = Number.isSafeInteger(cents) ? cents : 0;
  const sign = safe < 0 ? '-' : '';
  const abs = Math.abs(safe);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${frac}`;
}

/**
 * Resolves an Australian Financial Year (`FY27` = 1 Jul 2026 – 30 Jun 2027) and Quarter (`Q1`..`Q4`)
 * into exact `YYYY-MM-DD` start/end dates.
 */
export function resolveAustralianQuarter(
  quarter: AustralianQuarterNumber,
  fyFourDigitYear: number
): BasQuarterOption {
  if (!Number.isSafeInteger(fyFourDigitYear) || fyFourDigitYear < 2000 || fyFourDigitYear > 2100) {
    throw new RangeError(`Invalid Australian Financial Year: ${String(fyFourDigitYear)}`);
  }
  const fyStartCalendarYear = fyFourDigitYear - 1;
  const fyShortYear = fyFourDigitYear % 100;
  const fyTag = `FY${String(fyShortYear).padStart(2, '0')}`;

  switch (quarter) {
    case 1:
      return {
        id: `Q1_${fyTag}`,
        label: `Q1 ${fyTag}`,
        subtitle: `1 Jul ${fyStartCalendarYear} – 30 Sep ${fyStartCalendarYear}`,
        quarter: 1,
        fyShortYear,
        startDate: `${fyStartCalendarYear}-07-01`,
        endDate: `${fyStartCalendarYear}-09-30`,
      };
    case 2:
      return {
        id: `Q2_${fyTag}`,
        label: `Q2 ${fyTag}`,
        subtitle: `1 Oct ${fyStartCalendarYear} – 31 Dec ${fyStartCalendarYear}`,
        quarter: 2,
        fyShortYear,
        startDate: `${fyStartCalendarYear}-10-01`,
        endDate: `${fyStartCalendarYear}-12-31`,
      };
    case 3:
      return {
        id: `Q3_${fyTag}`,
        label: `Q3 ${fyTag}`,
        subtitle: `1 Jan ${fyFourDigitYear} – 31 Mar ${fyFourDigitYear}`,
        quarter: 3,
        fyShortYear,
        startDate: `${fyFourDigitYear}-01-01`,
        endDate: `${fyFourDigitYear}-03-31`,
      };
    case 4:
      return {
        id: `Q4_${fyTag}`,
        label: `Q4 ${fyTag}`,
        subtitle: `1 Apr ${fyFourDigitYear} – 30 Jun ${fyFourDigitYear}`,
        quarter: 4,
        fyShortYear,
        startDate: `${fyFourDigitYear}-04-01`,
        endDate: `${fyFourDigitYear}-06-30`,
      };
  }
}

/**
 * Determines the current Australian Financial Year quarter for a given timestamp.
 */
export function getCurrentAustralianQuarter(
  nowMs: number = Date.now()
): BasQuarterOption {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = d.getMonth() + 1; // 1..12

  if (month >= 7 && month <= 9) {
    return resolveAustralianQuarter(1, year + 1);
  }
  if (month >= 10 && month <= 12) {
    return resolveAustralianQuarter(2, year + 1);
  }
  if (month >= 1 && month <= 3) {
    return resolveAustralianQuarter(3, year);
  }
  return resolveAustralianQuarter(4, year);
}

/**
 * Returns recent and upcoming Australian Financial Year quarters (defaulting around `nowMs`)
 * for 1-tap selection in the BAS Export screen/modal.
 */
export function listAustralianQuarterPresets(
  nowMs: number = Date.now()
): readonly BasQuarterOption[] {
  const current = getCurrentAustralianQuarter(nowMs);
  const currentFyFourDigit = 2000 + current.fyShortYear;

  const all: BasQuarterOption[] = [];
  for (const fy of [
    currentFyFourDigit - 1,
    currentFyFourDigit,
    currentFyFourDigit + 1,
  ]) {
    for (const q of [1, 2, 3, 4] as const) {
      all.push(resolveAustralianQuarter(q, fy));
    }
  }

  const currentIdx = all.findIndex((opt) => opt.id === current.id);
  if (currentIdx === -1) {
    return all.slice(0, 6);
  }
  const startIdx = Math.max(0, currentIdx - 4);
  return all.slice(startIdx, startIdx + 6).reverse();
}

/**
 * Validates a `YYYY-MM-DD` custom date range and converts to UTC millisecond bounds.
 */
export function parseBasDateRangeBounds(
  startDate: string,
  endDate: string
): {
  readonly startMs: number;
  readonly endMs: number;
  readonly startDate: string;
  readonly endDate: string;
} {
  const cleanStart = startDate.trim();
  const cleanEnd = endDate.trim();
  const startMatch = ISO_DATE_ONLY_REGEX.exec(cleanStart);
  const endMatch = ISO_DATE_ONLY_REGEX.exec(cleanEnd);

  if (!startMatch || !endMatch) {
    throw new Error('Dates must be formatted as YYYY-MM-DD (e.g. 2026-10-01).');
  }

  const sYear = Number(startMatch[1]);
  const sMonth = Number(startMatch[2]);
  const sDay = Number(startMatch[3]);
  const eYear = Number(endMatch[1]);
  const eMonth = Number(endMatch[2]);
  const eDay = Number(endMatch[3]);

  const startLocal = new Date(sYear, sMonth - 1, sDay, 0, 0, 0, 0);
  const endLocal = new Date(eYear, eMonth - 1, eDay, 23, 59, 59, 999);

  if (
    startLocal.getFullYear() !== sYear ||
    startLocal.getMonth() + 1 !== sMonth ||
    startLocal.getDate() !== sDay
  ) {
    throw new Error(`Invalid calendar start date: ${cleanStart}`);
  }
  if (
    endLocal.getFullYear() !== eYear ||
    endLocal.getMonth() + 1 !== eMonth ||
    endLocal.getDate() !== eDay
  ) {
    throw new Error(`Invalid calendar end date: ${cleanEnd}`);
  }

  const startMs = startLocal.getTime();
  const endMs = endLocal.getTime();
  if (endMs < startMs) {
    throw new Error('End date must be on or after start date.');
  }

  return {
    startMs,
    endMs,
    startDate: cleanStart,
    endDate: cleanEnd,
  };
}

function isIsoWithinBounds(
  iso: string | null | undefined,
  startMs: number,
  endMs: number
): boolean {
  if (!iso || iso.trim().length === 0) {
    return false;
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return false;
  }
  return ms >= startMs && ms <= endMs;
}

function formatIsoToDateString(iso: string | null | undefined): string {
  if (!iso || iso.trim().length === 0) {
    return 'Unknown-Date';
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return iso.slice(0, 10);
  }
  const d = new Date(ms);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function computeJobSupplierExpenses(
  items: readonly LineItem[],
  gstRegistered: boolean
): {
  readonly expensesGrossCents: number;
  readonly gstPaidCents: number;
} {
  let expensesGrossCents = 0;
  let gstPaidCents = 0;

  for (const item of items) {
    if (
      item.cost_price_cents !== null &&
      Number.isSafeInteger(item.cost_price_cents) &&
      item.cost_price_cents > 0 &&
      item.qty > 0
    ) {
      const calc = calculateLineItem(
        {
          qty: 1,
          unit_price_cents: item.cost_price_cents,
          is_tax_inclusive: true,
          gst_applicable: item.gst_applicable,
        },
        gstRegistered
      );
      expensesGrossCents += calc.total_cents;
      gstPaidCents += calc.gst_cents;
    }
  }

  return { expensesGrossCents, gstPaidCents };
}

function parseSnapshotOrFallbackLines(
  doc: DocumentRecord,
  fallbackLines: readonly LineItem[]
): readonly LineItem[] {
  if (!doc.lines_snapshot_json) {
    return fallbackLines;
  }
  try {
    const parsed: unknown = JSON.parse(doc.lines_snapshot_json);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return fallbackLines;
    }
    return parsed as LineItem[];
  } catch {
    return fallbackLines;
  }
}

/**
 * Builds the sanitized, formula-safe `INV-[Num]_[SafeClientName]_[Date].pdf` filename.
 */
export function buildBasInvoicePdfFilename(
  docNumber: string,
  clientName: string,
  issuedAtIso: string | null | undefined
): string {
  const trimmedDoc = docNumber.trim();
  const isCreditNote = /^CN[-_\s]*/i.test(trimmedDoc);
  const prefix = isCreditNote ? 'CN' : 'INV';
  const strippedPrefix = isCreditNote
    ? trimmedDoc.replace(/^CN[-_\s]*/i, '')
    : trimmedDoc.replace(/^INV[-_\s]*/i, '');
  const safeNum = sanitizeFilename(strippedPrefix || trimmedDoc, '0001');
  const safeClient = sanitizeFilename(clientName, 'Walk_In_Customer');
  const safeDate = sanitizeFilename(
    formatIsoToDateString(issuedAtIso),
    'Undated'
  );
  return `${prefix}-${safeNum}_${safeClient}_${safeDate}.pdf`;
}

/**
 * Builds the sanitized receipt photo filename `Receipt_[Date]_[SafeJobRef]_[Index].jpg`.
 */
export function buildBasReceiptFilename(
  createdAtIso: string,
  jobOrClientLabel: string,
  index: number
): string {
  const safeDate = sanitizeFilename(
    formatIsoToDateString(createdAtIso),
    'Undated'
  );
  const safeJob = sanitizeFilename(jobOrClientLabel, 'Job');
  const seq = String(index + 1).padStart(2, '0');
  return `Receipt_${safeDate}_${safeJob}_${seq}.jpg`;
}

/**
 * Computes BAS summary rows & renders `BAS_Summary.csv` with mandatory `sanitizeCsvCell()` protection.
 */
export function buildBasSummaryCsv(input: BuildBasZipInput): BasSummaryReport {
  const { startMs, endMs } = parseBasDateRangeBounds(
    input.period.startDate,
    input.period.endDate
  );

  const clientById = new Map<string, Client>();
  for (const c of input.clients) {
    clientById.set(c.id, c);
  }

  const jobById = new Map<string, Job>();
  for (const j of input.jobs) {
    jobById.set(j.id, j);
  }

  const expenseClaimedJobIds = new Set<string>();
  const deductedCreditNoteIds = new Set<string>();
  const voidedInvoiceIds = new Set<string>();
  const rows: BasCsvRow[] = [];

  // Collect all non-draft invoices issued within [startMs, endMs]
  const periodInvoices: { doc: DocumentRecord; jobDocs: readonly DocumentRecord[] }[] = [];
  const periodStandaloneCreditNotes: DocumentRecord[] = [];
  for (const job of input.jobs) {
    const docs = input.documentsByJobId[job.id] ?? [];
    for (const doc of docs) {
      if (doc.doc_type === 'invoice' && doc.status === 'void') {
        voidedInvoiceIds.add(doc.id);
      }
      if (
        doc.doc_type === 'invoice' &&
        doc.status !== 'draft' &&
        isIsoWithinBounds(doc.issued_at, startMs, endMs)
      ) {
        periodInvoices.push({ doc, jobDocs: docs });
      } else if (
        doc.doc_type === 'credit_note' &&
        doc.status !== 'draft' &&
        doc.status !== 'void' &&
        isIsoWithinBounds(doc.issued_at, startMs, endMs)
      ) {
        periodStandaloneCreditNotes.push(doc);
      }
    }
  }

  periodInvoices.sort((a, b) =>
    (a.doc.issued_at ?? '').localeCompare(b.doc.issued_at ?? '') ||
    a.doc.doc_number.localeCompare(b.doc.doc_number)
  );

  for (const { doc, jobDocs } of periodInvoices) {
    const job = jobById.get(doc.job_id);
    const client = job ? clientById.get(job.client_id) : undefined;
    const clientName = client?.name?.trim() || 'Cash / Walk-In Customer';
    const dateStr = formatIsoToDateString(doc.issued_at);

    if (doc.status === 'void') {
      for (const other of jobDocs) {
        if (
          other.doc_type === 'credit_note' &&
          other.related_document_id === doc.id
        ) {
          deductedCreditNoteIds.add(other.id);
        }
      }
      rows.push({
        invoiceNumber: doc.doc_number,
        date: dateStr,
        clientName,
        status: 'VOID',
        grossCents: 0,
        gstCollectedCents: 0,
        expensesCents: 0,
        gstPaidCents: 0,
      });
      continue;
    }

    // Deduct linked active credit notes issued within the same period so prior-quarter BAS is never retroactively mutated
    let creditedTotalCents = 0;
    let creditedGstCents = 0;
    for (const other of jobDocs) {
      if (
        other.doc_type === 'credit_note' &&
        other.status !== 'void' &&
        other.status !== 'draft' &&
        other.related_document_id === doc.id &&
        isIsoWithinBounds(other.issued_at, startMs, endMs)
      ) {
        creditedTotalCents += other.total_cents;
        creditedGstCents += other.gst_cents;
        deductedCreditNoteIds.add(other.id);
      }
    }

    const netGrossCents = Math.max(0, doc.total_cents - creditedTotalCents);
    const netGstCollectedCents = Math.max(0, doc.gst_cents - creditedGstCents);

    let expensesCents = 0;
    let gstPaidCents = 0;
    if (!expenseClaimedJobIds.has(doc.job_id)) {
      expenseClaimedJobIds.add(doc.job_id);
      const jobLines = parseSnapshotOrFallbackLines(
        doc,
        input.lineItemsByJobId[doc.job_id] ?? []
      );
      const docGstRegistered =
        typeof doc.gst_registered === 'boolean'
          ? doc.gst_registered
          : doc.gst_cents > 0
            ? true
            : input.profile.gst_registered;
      const exp = computeJobSupplierExpenses(
        jobLines,
        docGstRegistered
      );
      expensesCents = exp.expensesGrossCents;
      gstPaidCents = exp.gstPaidCents;
    }

    rows.push({
      invoiceNumber: doc.doc_number,
      date: dateStr,
      clientName,
      status: doc.status.toUpperCase(),
      grossCents: netGrossCents,
      gstCollectedCents: netGstCollectedCents,
      expensesCents,
      gstPaidCents,
    });
  }

  // Emit standalone credit notes issued in this period (e.g. crediting an invoice from an earlier quarter)
  periodStandaloneCreditNotes.sort(
    (a, b) =>
      (a.issued_at ?? '').localeCompare(b.issued_at ?? '') ||
      a.doc_number.localeCompare(b.doc_number)
  );
  for (const cn of periodStandaloneCreditNotes) {
    if (
      deductedCreditNoteIds.has(cn.id) ||
      (cn.related_document_id && voidedInvoiceIds.has(cn.related_document_id))
    ) {
      continue;
    }
    const job = jobById.get(cn.job_id);
    const client = job ? clientById.get(job.client_id) : undefined;
    const clientName = client?.name?.trim() || 'Cash / Walk-In Customer';
    rows.push({
      invoiceNumber: cn.doc_number,
      date: formatIsoToDateString(cn.issued_at),
      clientName,
      status: 'CREDIT_NOTE',
      grossCents: -cn.total_cents,
      gstCollectedCents: -cn.gst_cents,
      expensesCents: 0,
      gstPaidCents: 0,
    });
  }

  // Also include un-invoiced jobs updated/created in the period that have supplier part costs
  // (Skip any job that already has a non-void invoice in any period so expenses are never double-claimed across quarters)
  for (const job of input.jobs) {
    if (job.status === 'void' || expenseClaimedJobIds.has(job.id)) {
      continue;
    }
    const jobDocs = input.documentsByJobId[job.id] ?? [];
    if (jobDocs.some((d) => d.doc_type === 'invoice' && d.status !== 'void')) {
      continue;
    }
    const inPeriod =
      isIsoWithinBounds(job.created_at, startMs, endMs) ||
      isIsoWithinBounds(job.updated_at, startMs, endMs);
    if (!inPeriod) {
      continue;
    }
    const items = input.lineItemsByJobId[job.id] ?? [];
    const exp = computeJobSupplierExpenses(items, input.profile.gst_registered);
    if (exp.expensesGrossCents > 0) {
      expenseClaimedJobIds.add(job.id);
      const client = clientById.get(job.client_id);
      rows.push({
        invoiceNumber: `JOB-${job.id.slice(0, 8)}`,
        date: formatIsoToDateString(job.updated_at),
        clientName: client?.name?.trim() || 'Job Expense',
        status: 'EXPENSE_ONLY',
        grossCents: 0,
        gstCollectedCents: 0,
        expensesCents: exp.expensesGrossCents,
        gstPaidCents: exp.gstPaidCents,
      });
    }
  }

  let totalGrossCents = 0;
  let totalGstCollectedCents = 0;
  let totalExpensesCents = 0;
  let totalGstPaidCents = 0;

  for (const r of rows) {
    totalGrossCents += r.grossCents;
    totalGstCollectedCents += r.gstCollectedCents;
    totalExpensesCents += r.expensesCents;
    totalGstPaidCents += r.gstPaidCents;
  }

  const headerLine = [
    'Invoice #',
    'Date',
    'Client',
    'Status',
    'Gross',
    'GST Collected',
    'Expenses',
    'GST Paid',
  ]
    .map((h) => sanitizeCsvCell(h))
    .join(',');

  const bodyLines = rows.map((r) =>
    [
      sanitizeCsvCell(r.invoiceNumber),
      sanitizeCsvCell(r.date),
      sanitizeCsvCell(r.clientName),
      sanitizeCsvCell(r.status),
      sanitizeCsvCell(formatCentsForCsvDollars(r.grossCents)),
      sanitizeCsvCell(formatCentsForCsvDollars(r.gstCollectedCents)),
      sanitizeCsvCell(formatCentsForCsvDollars(r.expensesCents)),
      sanitizeCsvCell(formatCentsForCsvDollars(r.gstPaidCents)),
    ].join(',')
  );

  const totalLine = [
    sanitizeCsvCell('TOTAL'),
    sanitizeCsvCell(''),
    sanitizeCsvCell(''),
    sanitizeCsvCell(''),
    sanitizeCsvCell(formatCentsForCsvDollars(totalGrossCents)),
    sanitizeCsvCell(formatCentsForCsvDollars(totalGstCollectedCents)),
    sanitizeCsvCell(formatCentsForCsvDollars(totalExpensesCents)),
    sanitizeCsvCell(formatCentsForCsvDollars(totalGstPaidCents)),
  ].join(',');

  const csvContent = `${[headerLine, ...bodyLines, totalLine].join('\r\n')}\r\n`;

  return {
    rows,
    totalGrossCents,
    totalGstCollectedCents,
    totalExpensesCents,
    totalGstPaidCents,
    csvContent,
  };
}

/**
 * Builds the temporary staging directory inside `<cacheDirectory>/exports/`, writes `BAS_Summary.csv`,
 * renders issued invoice PDFs into `/Invoices/`, copies sandbox-verified receipt photos into `/Receipts/`,
 * zips natively via `react-native-zip-archive` into `DocketPad_BAS_[Period].zip`, and cleans up the uncompressed staging directory.
 */
export async function buildBasExportZip(
  input: BuildBasZipInput,
  runtime: BasZipExportRuntime
): Promise<BasZipExportResult> {
  const { startMs, endMs } = parseBasDateRangeBounds(
    input.period.startDate,
    input.period.endDate
  );

  const cacheDir = runtime.pdfRuntime.exportCacheFs.cacheDirectory;
  const exportsDir = getExportCacheDir(cacheDir);

  // 1. Pre-export sweep of stale PDFs, ZIPs & staging directories inside /exports/
  await purgeExportCache(runtime.pdfRuntime.exportCacheFs, {
    minAgeMs: 0,
    respectActiveShareGrace: false,
  });
  await runtime.ensureDirectoryExists(exportsDir);

  const token =
    runtime.pdfRuntime
      .generateToken()
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 16) || 'bas';
  const safePeriodTag = sanitizeFilename(input.period.periodLabel, 'Period');

  const stagingDirName = `docketpad_bas_stage_${token}`;
  const stagingDirUri = `${exportsDir}${stagingDirName}/`;
  assertPathInsideExportCache(stagingDirUri, cacheDir);

  const invoicesDirUri = `${stagingDirUri}Invoices/`;
  const receiptsDirUri = `${stagingDirUri}Receipts/`;
  assertPathInsideExportCache(invoicesDirUri, cacheDir);
  assertPathInsideExportCache(receiptsDirUri, cacheDir);

  const zipFilename = `DocketPad_BAS_${safePeriodTag}.zip`;
  const zipUri = `${exportsDir}${zipFilename}`;
  assertPathInsideExportCache(zipUri, cacheDir);

  const clientById = new Map<string, Client>();
  for (const c of input.clients) {
    clientById.set(c.id, c);
  }

  registerActiveExportStagingDir(stagingDirName);
  try {
    await runtime.ensureDirectoryExists(stagingDirUri);
    await runtime.ensureDirectoryExists(invoicesDirUri);
    await runtime.ensureDirectoryExists(receiptsDirUri);

    // 2. Write formula-safe BAS_Summary.csv
    const summary = buildBasSummaryCsv(input);
    const csvUri = `${stagingDirUri}BAS_Summary.csv`;
    assertPathInsideExportCache(csvUri, cacheDir);
    await runtime.writeUtf8File(csvUri, summary.csvContent);

    // 3. Render issued Invoice PDFs into /Invoices/INV-[Num]_[SafeClientName]_[Date].pdf
    const voidedInvoiceIds = new Set<string>();
    for (const job of input.jobs) {
      const docs = input.documentsByJobId[job.id] ?? [];
      for (const d of docs) {
        if (d.doc_type === 'invoice' && d.status === 'void') {
          voidedInvoiceIds.add(d.id);
        }
      }
    }

    const usedInvoiceNames = new Set<string>();
    const invoicedJobIdsInPeriod = new Set<string>();
    let invoicePdfCount = 0;

    for (const job of input.jobs) {
      const docs = input.documentsByJobId[job.id] ?? [];
      const jobPhotos = input.photosByJobId[job.id] ?? [];
      const liveLines = input.lineItemsByJobId[job.id] ?? [];
      const client = clientById.get(job.client_id) ?? null;

      for (const doc of docs) {
        if (
          (doc.doc_type !== 'invoice' && doc.doc_type !== 'credit_note') ||
          doc.status === 'draft' ||
          doc.status === 'void' ||
          !isIsoWithinBounds(doc.issued_at, startMs, endMs) ||
          (doc.doc_type === 'credit_note' &&
            doc.related_document_id &&
            voidedInvoiceIds.has(doc.related_document_id))
        ) {
          continue;
        }

        if (doc.doc_type === 'invoice') {
          invoicedJobIdsInPeriod.add(job.id);
        }
        const creditedCents =
          doc.doc_type === 'invoice'
            ? sumActiveCreditsForInvoice(docs, doc.id)
            : 0;
        const linesForPdf = parseSnapshotOrFallbackLines(doc, liveLines);
        const relatedDoc = doc.related_document_id
          ? docs.find((d) => d.id === doc.related_document_id) ?? null
          : null;

        const generated = await generateDocumentPdf(
          {
            profile: input.profile,
            client,
            document: doc,
            lines: [...linesForPdf],
            notes: job.notes,
            photos: jobPhotos,
            tradeMetaJson: job.trade_meta_json,
            relatedDocNumber: relatedDoc?.doc_number ?? null,
            creditedCents,
            generatedAtIso: input.generatedAtIso,
            skipPreExportCachePurge: true,
          },
          runtime.pdfRuntime
        );

        let pdfName = buildBasInvoicePdfFilename(
          doc.doc_number,
          client?.name ?? 'Walk_In_Customer',
          doc.issued_at
        );
        if (usedInvoiceNames.has(pdfName)) {
          const base = pdfName.slice(0, -4);
          pdfName = `${base}_${invoicePdfCount + 1}.pdf`;
        }
        usedInvoiceNames.add(pdfName);

        const destPdfUri = `${invoicesDirUri}${pdfName}`;
        assertPathInsideExportCache(destPdfUri, cacheDir);
        await runtime.moveFile(generated.fileUri, destPdfUri);
        invoicePdfCount += 1;
      }
    }

    // 4. Copy private supplier receipt photos (type === 'receipt', verified via assertPathInsideSandbox) into /Receipts/
    let receiptPhotoCount = 0;
    const copiedPhotoIds = new Set<string>();

    for (const job of input.jobs) {
      const jobPhotos = input.photosByJobId[job.id] ?? [];
      const client = clientById.get(job.client_id);
      const jobLabel = client?.name
        ? `${client.name}_${job.id.slice(0, 6)}`
        : job.id.slice(0, 8);

      for (const photo of jobPhotos) {
        if (photo.type !== 'receipt' || copiedPhotoIds.has(photo.id)) {
          continue;
        }
        const inPeriod =
          isIsoWithinBounds(photo.created_at, startMs, endMs) ||
          invoicedJobIdsInPeriod.has(job.id);
        if (!inPeriod) {
          continue;
        }

        const resolvedReceiptPath =
          resolveSandboxedMediaPath(
            photo.file_path,
            runtime.pdfRuntime.documentDirectory
          ) ?? photo.file_path;

        // Mandatory sandbox containment verification before touching file
        assertPathInsideSandbox(
          resolvedReceiptPath,
          runtime.pdfRuntime.documentDirectory
        );

        const receiptFilename = buildBasReceiptFilename(
          photo.created_at,
          jobLabel,
          receiptPhotoCount
        );
        const destReceiptUri = `${receiptsDirUri}${receiptFilename}`;
        assertPathInsideExportCache(destReceiptUri, cacheDir);

        await runtime.copyFile(resolvedReceiptPath, destReceiptUri);
        copiedPhotoIds.add(photo.id);
        receiptPhotoCount += 1;
      }
    }

    // 5. Native low-memory ZIP archive creation
    await runtime.deleteEntryIdempotent(zipUri);
    await runtime.zipDirectory(stagingDirUri, zipUri);

    return {
      zipUri,
      zipFilename,
      summary,
      invoicePdfCount,
      receiptPhotoCount,
    };
  } finally {
    unregisterActiveExportStagingDir(stagingDirName);
    // Always wipe the uncompressed staging folder inside /exports/, leaving only DocketPad_BAS_[Period].zip
    await runtime.deleteEntryIdempotent(stagingDirUri).catch(() => undefined);
  }
}

/**
 * Loads all encrypted SQLite records for the selected BAS period and builds `DocketPad_BAS_[Period].zip`.
 */
export async function exportBasZipForRepositories(
  repos: DocketPadRepositories,
  period: BasPeriodSelection,
  runtime: BasZipExportRuntime,
  generatedAtIso: string = new Date().toISOString()
): Promise<BasZipExportResult> {
  const [
    existingProfile,
    clients,
    activeJobs,
    quotedJobs,
    invoicedJobs,
    paidJobs,
    voidJobs,
  ] = await Promise.all([
    repos.businessProfile.get(),
    repos.clients.listAll(),
    repos.jobs.listByStatus('active'),
    repos.jobs.listByStatus('quoted'),
    repos.jobs.listByStatus('invoiced'),
    repos.jobs.listByStatus('paid'),
    repos.jobs.listByStatus('void'),
  ]);

  const profile = existingProfile ?? createSkippedBusinessProfile();
  const jobs = [
    ...activeJobs,
    ...quotedJobs,
    ...invoicedJobs,
    ...paidJobs,
    ...voidJobs,
  ];

  const lineItemsByJobId: Record<string, readonly LineItem[]> = {};
  const documentsByJobId: Record<string, readonly DocumentRecord[]> = {};
  const photosByJobId: Record<string, readonly Photo[]> = {};

  const BATCH_SIZE = 10;
  for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
    const chunk = jobs.slice(i, i + BATCH_SIZE);
    await Promise.all(
      chunk.map(async (job) => {
        const [items, docs, photos] = await Promise.all([
          repos.lineItems.listByJobId(job.id),
          repos.documents.listByJobId(job.id),
          repos.photos.listByJobId(job.id),
        ]);
        lineItemsByJobId[job.id] = items;
        documentsByJobId[job.id] = docs;
        photosByJobId[job.id] = photos;
      })
    );
  }

  return buildBasExportZip(
    {
      period,
      profile,
      clients,
      jobs,
      lineItemsByJobId,
      documentsByJobId,
      photosByJobId,
      generatedAtIso,
    },
    runtime
  );
}
