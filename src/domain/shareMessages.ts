/**
 * Pure TypeScript Share & Overdue SMS Message Builders for DocketPad.
 * Zero Expo or React Native imports.
 */

import type { DocumentType } from '../db/types';
import { formatCentsToDollars } from './validation';

export interface ShareDocumentMessageParams {
  readonly clientName: string;
  readonly docType: DocumentType;
  readonly docNumber: string;
  readonly totalCents: number;
  readonly balanceDueCents: number;
  readonly payId: string | null;
  readonly bsb?: string | null;
  readonly acc?: string | null;
  readonly relatedDocNumber?: string | null;
}

export interface OverdueReminderMessageParams {
  readonly clientName: string;
  readonly docNumber: string | null;
  readonly balanceDueCents: number;
  readonly overdueDays: number;
  readonly payId: string | null;
  readonly bsb?: string | null;
  readonly acc?: string | null;
}

function cleanSingleLine(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Formats the pre-filled SMS / WhatsApp share handoff message.
 * For invoices with PayID:
 * `"Hi [Name], invoice #[Num] for $[Balance] attached. PayID: [PayID] (Ref: [Num])."`
 */
export function buildShareDocumentMessage(
  params: ShareDocumentMessageParams
): string {
  const safeName = cleanSingleLine(params.clientName, 'there');
  const safeNum = cleanSingleLine(params.docNumber, 'DOC');
  const safePayId = params.payId ? cleanSingleLine(params.payId, '') : '';
  const safeBsb = params.bsb ? cleanSingleLine(params.bsb, '') : '';
  const safeAcc = params.acc ? cleanSingleLine(params.acc, '') : '';

  if (params.docType === 'quote') {
    const formattedTotal = formatCentsToDollars(params.totalCents);
    return `Hi ${safeName}, quote #${safeNum} for ${formattedTotal} attached. Reply to approve and we'll get started.`;
  }

  if (params.docType === 'credit_note') {
    const formattedTotal = formatCentsToDollars(params.totalCents);
    const refPart = params.relatedDocNumber
      ? ` (Ref: ${cleanSingleLine(params.relatedDocNumber, '')})`
      : '';
    return `Hi ${safeName}, credit note #${safeNum} for ${formattedTotal} attached${refPart}.`;
  }

  const formattedBalance = formatCentsToDollars(params.balanceDueCents);
  if (safePayId.length > 0) {
    return `Hi ${safeName}, invoice #${safeNum} for ${formattedBalance} attached. PayID: ${safePayId} (Ref: ${safeNum}).`;
  }
  if (safeBsb.length > 0 && safeAcc.length > 0) {
    return `Hi ${safeName}, invoice #${safeNum} for ${formattedBalance} attached. BSB: ${safeBsb} Acc: ${safeAcc} (Ref: ${safeNum}).`;
  }
  return `Hi ${safeName}, invoice #${safeNum} for ${formattedBalance} attached (Ref: ${safeNum}).`;
}

/**
 * Builds the 1-tap overdue payment reminder SMS text for the Home Radar Unpaid tab.
 */
export function buildOverdueReminderMessage(
  params: OverdueReminderMessageParams
): string {
  const safeName = cleanSingleLine(params.clientName, 'there');
  const invoiceLabel = params.docNumber
    ? `invoice #${cleanSingleLine(params.docNumber, '')}`
    : 'your invoice';
  const refNum = params.docNumber
    ? cleanSingleLine(params.docNumber, 'Invoice')
    : 'Invoice';
  const formattedBalance = formatCentsToDollars(params.balanceDueCents);
  const dueClause =
    params.overdueDays >= 1
      ? `(${params.overdueDays} day${params.overdueDays === 1 ? '' : 's'} overdue)`
      : '(due today)';

  const safePayId = params.payId ? cleanSingleLine(params.payId, '') : '';
  const safeBsb = params.bsb ? cleanSingleLine(params.bsb, '') : '';
  const safeAcc = params.acc ? cleanSingleLine(params.acc, '') : '';

  if (safePayId.length > 0) {
    return `Hi ${safeName}, friendly reminder that ${invoiceLabel} for ${formattedBalance} is outstanding ${dueClause}. PayID: ${safePayId} (Ref: ${refNum}). Thanks!`;
  }
  if (safeBsb.length > 0 && safeAcc.length > 0) {
    return `Hi ${safeName}, friendly reminder that ${invoiceLabel} for ${formattedBalance} is outstanding ${dueClause}. BSB: ${safeBsb} Acc: ${safeAcc} (Ref: ${refNum}). Thanks!`;
  }
  return `Hi ${safeName}, friendly reminder that ${invoiceLabel} for ${formattedBalance} is outstanding ${dueClause} (Ref: ${refNum}). Thanks!`;
}

/**
 * Builds a platform-safe `sms:` deep link with pre-filled body (`&body=` on iOS, `?body=` on Android).
 */
export function buildSmsUrl(
  phone: string | null | undefined,
  body: string,
  platformOs: string
): string {
  const trimmed = (phone ?? '').trim();
  const hasLeadingPlus = trimmed.startsWith('+');
  const digitsOnly = trimmed.replace(/\D/g, '').slice(0, 20);
  const sanitizedPhone =
    hasLeadingPlus && digitsOnly.length > 0 ? `+${digitsOnly}` : digitsOnly;
  const separator = platformOs === 'ios' ? '&' : '?';
  return `sms:${sanitizedPhone}${separator}body=${encodeURIComponent(body)}`;
}
