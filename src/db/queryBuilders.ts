/**
 * 100% Parameterized SQL Query Builders (Pure TypeScript, Zero Expo Native Imports).
 *
 * Security Invariants:
 * 1. Every SQL string in this module is a static compile-time literal using `?` placeholders.
 * 2. Zero string interpolation, concatenation, or dynamic identifier construction anywhere.
 * 3. Every monetary value (`*_cents`) is validated as a safe integer before binding.
 * 4. Placeholder count (`?`) is verified against `params.length` on every built query.
 */

import {
  BusinessProfile,
  Client,
  ClientPatch,
  DocumentPatch,
  DocumentRecord,
  DocumentStatus,
  Job,
  JobPatch,
  JobStatus,
  LineItem,
  LineItemPatch,
  ParameterizedQuery,
  Photo,
  PhotoPatch,
  QuickKit,
  QuickKitPatch,
  SqlBindScalar,
} from './types';

function boolToInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

export function assertIntegerCents(value: number, fieldName: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new TypeError(
      `Expected integer cents for "${fieldName}", received non-integer value: ${String(value)}`
    );
  }
  return value;
}

export function assertNonNegativeIntegerCents(
  value: number,
  fieldName: string
): number {
  assertIntegerCents(value, fieldName);
  if (value < 0) {
    throw new RangeError(
      `Expected non-negative integer cents for "${fieldName}", received: ${String(value)}`
    );
  }
  return value;
}

export function assertNullableIntegerCents(
  value: number | null | undefined,
  fieldName: string
): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return assertNonNegativeIntegerCents(value, fieldName);
}

function assertNonNegativeQuantity(qty: number): number {
  if (!Number.isFinite(qty) || qty < 0) {
    throw new RangeError(
      `Expected finite non-negative qty, received: ${String(qty)}`
    );
  }
  return qty;
}

/**
 * Counts `?` placeholders in a static SQL template and verifies parity with `params.length`.
 */
export function buildParameterizedQuery(
  sql: string,
  params: readonly SqlBindScalar[]
): ParameterizedQuery {
  let placeholderCount = 0;
  for (let i = 0; i < sql.length; i += 1) {
    if (sql[i] === '?') {
      placeholderCount += 1;
    }
  }
  if (placeholderCount !== params.length) {
    throw new Error(
      `Parameterized query mismatch: SQL has ${placeholderCount} placeholders, received ${params.length} params.`
    );
  }
  return { sql, params };
}

// ============================================================================
// 1. business_profile
// ============================================================================

const SQL_GET_BUSINESS_PROFILE = `SELECT
  name, abn, gst_registered, trade_pack, licence_no, payid, bsb, acc,
  logo_path, next_invoice_num, default_markup_pct, biometric_lock_enabled
FROM business_profile
WHERE id = ?;`;

const SQL_UPSERT_BUSINESS_PROFILE = `INSERT INTO business_profile (
  id, name, abn, gst_registered, trade_pack, licence_no, payid, bsb, acc,
  logo_path, next_invoice_num, default_markup_pct, biometric_lock_enabled
) VALUES (
  1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
) ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  abn = excluded.abn,
  gst_registered = excluded.gst_registered,
  trade_pack = excluded.trade_pack,
  licence_no = excluded.licence_no,
  payid = excluded.payid,
  bsb = excluded.bsb,
  acc = excluded.acc,
  logo_path = excluded.logo_path,
  next_invoice_num = excluded.next_invoice_num,
  default_markup_pct = excluded.default_markup_pct,
  biometric_lock_enabled = excluded.biometric_lock_enabled;`;

const SQL_INCREMENT_INVOICE_NUM = `UPDATE business_profile
SET next_invoice_num = next_invoice_num + ?
WHERE id = ?;`;

export const businessProfileQueries = {
  get(): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_BUSINESS_PROFILE, [1]);
  },

  upsert(profile: BusinessProfile): ParameterizedQuery {
    if (!Number.isSafeInteger(profile.next_invoice_num) || profile.next_invoice_num < 1) {
      throw new RangeError('next_invoice_num must be a positive integer >= 1.');
    }
    if (!Number.isSafeInteger(profile.default_markup_pct)) {
      throw new TypeError('default_markup_pct must be a safe integer.');
    }
    if (profile.default_markup_pct < 0) {
      throw new RangeError('default_markup_pct must be >= 0.');
    }
    return buildParameterizedQuery(SQL_UPSERT_BUSINESS_PROFILE, [
      profile.name,
      profile.abn,
      boolToInt(profile.gst_registered),
      profile.trade_pack,
      profile.licence_no,
      profile.payid,
      profile.bsb,
      profile.acc,
      profile.logo_path,
      profile.next_invoice_num,
      profile.default_markup_pct,
      boolToInt(profile.biometric_lock_enabled),
    ]);
  },

  incrementNextInvoiceNum(): ParameterizedQuery {
    return buildParameterizedQuery(SQL_INCREMENT_INVOICE_NUM, [1, 1]);
  },
};

// ============================================================================
// 2. clients
// ============================================================================

const SQL_INSERT_CLIENT = `INSERT INTO clients (
  id, name, phone, email, abn, address
) VALUES (?, ?, ?, ?, ?, ?);`;

const SQL_GET_CLIENT_BY_ID = `SELECT
  id, name, phone, email, abn, address
FROM clients
WHERE id = ?;`;

const SQL_LIST_CLIENTS = `SELECT
  id, name, phone, email, abn, address
FROM clients
ORDER BY name COLLATE NOCASE ASC;`;

const SQL_SEARCH_CLIENTS = `SELECT
  id, name, phone, email, abn, address
FROM clients
WHERE name LIKE ? ESCAPE '\\'
ORDER BY name COLLATE NOCASE ASC;`;

const SQL_UPDATE_CLIENT = `UPDATE clients SET
  name = CASE WHEN ? = 1 THEN ? ELSE name END,
  phone = CASE WHEN ? = 1 THEN ? ELSE phone END,
  email = CASE WHEN ? = 1 THEN ? ELSE email END,
  abn = CASE WHEN ? = 1 THEN ? ELSE abn END,
  address = CASE WHEN ? = 1 THEN ? ELSE address END
WHERE id = ?;`;

const SQL_DELETE_CLIENT = `DELETE FROM clients WHERE id = ?;`;

function escapeLikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`;
}

export const clientQueries = {
  insert(client: Client): ParameterizedQuery {
    return buildParameterizedQuery(SQL_INSERT_CLIENT, [
      client.id,
      client.name,
      client.phone,
      client.email,
      client.abn,
      client.address,
    ]);
  },

  getById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_CLIENT_BY_ID, [id]);
  },

  listAll(): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_CLIENTS, []);
  },

  searchByName(searchTerm: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_SEARCH_CLIENTS, [escapeLikePattern(searchTerm)]);
  },

  update(id: string, patch: ClientPatch): ParameterizedQuery {
    return buildParameterizedQuery(SQL_UPDATE_CLIENT, [
      patch.name !== undefined ? 1 : 0,
      patch.name ?? '',
      patch.phone !== undefined ? 1 : 0,
      patch.phone ?? null,
      patch.email !== undefined ? 1 : 0,
      patch.email ?? null,
      patch.abn !== undefined ? 1 : 0,
      patch.abn ?? null,
      patch.address !== undefined ? 1 : 0,
      patch.address ?? null,
      id,
    ]);
  },

  deleteById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_DELETE_CLIENT, [id]);
  },
};

// ============================================================================
// 3. jobs
// ============================================================================

const SQL_INSERT_JOB = `INSERT INTO jobs (
  id, client_id, status, trade_meta_json, notes, created_at, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?);`;

const SQL_GET_JOB_BY_ID = `SELECT
  id, client_id, status, trade_meta_json, notes, created_at, updated_at
FROM jobs
WHERE id = ?;`;

const SQL_LIST_JOBS_BY_CLIENT = `SELECT
  id, client_id, status, trade_meta_json, notes, created_at, updated_at
FROM jobs
WHERE client_id = ?
ORDER BY updated_at DESC;`;

const SQL_LIST_JOBS_BY_STATUS = `SELECT
  id, client_id, status, trade_meta_json, notes, created_at, updated_at
FROM jobs
WHERE status = ?
ORDER BY updated_at DESC;`;

const SQL_UPDATE_JOB = `UPDATE jobs SET
  client_id = CASE WHEN ? = 1 THEN ? ELSE client_id END,
  status = CASE WHEN ? = 1 THEN ? ELSE status END,
  trade_meta_json = CASE WHEN ? = 1 THEN ? ELSE trade_meta_json END,
  notes = CASE WHEN ? = 1 THEN ? ELSE notes END,
  updated_at = ?
WHERE id = ?;`;

const SQL_DELETE_JOB = `DELETE FROM jobs WHERE id = ?;`;

export const jobQueries = {
  insert(job: Job): ParameterizedQuery {
    return buildParameterizedQuery(SQL_INSERT_JOB, [
      job.id,
      job.client_id,
      job.status,
      job.trade_meta_json,
      job.notes,
      job.created_at,
      job.updated_at,
    ]);
  },

  getById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_JOB_BY_ID, [id]);
  },

  listByClientId(clientId: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_JOBS_BY_CLIENT, [clientId]);
  },

  listByStatus(status: JobStatus): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_JOBS_BY_STATUS, [status]);
  },

  update(id: string, patch: JobPatch): ParameterizedQuery {
    return buildParameterizedQuery(SQL_UPDATE_JOB, [
      patch.client_id !== undefined ? 1 : 0,
      patch.client_id ?? '',
      patch.status !== undefined ? 1 : 0,
      patch.status ?? 'active',
      patch.trade_meta_json !== undefined ? 1 : 0,
      patch.trade_meta_json ?? null,
      patch.notes !== undefined ? 1 : 0,
      patch.notes ?? null,
      patch.updated_at,
      id,
    ]);
  },

  deleteById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_DELETE_JOB, [id]);
  },
};

// ============================================================================
// 4. line_items
// ============================================================================

const SQL_INSERT_LINE_ITEM = `INSERT INTO line_items (
  id, job_id, type, description, qty, unit_price_cents,
  is_tax_inclusive, gst_applicable, cost_price_cents
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`;

const SQL_GET_LINE_ITEM_BY_ID = `SELECT
  id, job_id, type, description, qty, unit_price_cents,
  is_tax_inclusive, gst_applicable, cost_price_cents
FROM line_items
WHERE id = ?;`;

const SQL_LIST_LINE_ITEMS_BY_JOB = `SELECT
  id, job_id, type, description, qty, unit_price_cents,
  is_tax_inclusive, gst_applicable, cost_price_cents
FROM line_items
WHERE job_id = ?
ORDER BY rowid ASC;`;

const SQL_UPDATE_LINE_ITEM = `UPDATE line_items SET
  type = CASE WHEN ? = 1 THEN ? ELSE type END,
  description = CASE WHEN ? = 1 THEN ? ELSE description END,
  qty = CASE WHEN ? = 1 THEN ? ELSE qty END,
  unit_price_cents = CASE WHEN ? = 1 THEN ? ELSE unit_price_cents END,
  is_tax_inclusive = CASE WHEN ? = 1 THEN ? ELSE is_tax_inclusive END,
  gst_applicable = CASE WHEN ? = 1 THEN ? ELSE gst_applicable END,
  cost_price_cents = CASE WHEN ? = 1 THEN ? ELSE cost_price_cents END
WHERE id = ?;`;

const SQL_DELETE_LINE_ITEM = `DELETE FROM line_items WHERE id = ?;`;

export const lineItemQueries = {
  insert(item: LineItem): ParameterizedQuery {
    return buildParameterizedQuery(SQL_INSERT_LINE_ITEM, [
      item.id,
      item.job_id,
      item.type,
      item.description,
      assertNonNegativeQuantity(item.qty),
      assertNonNegativeIntegerCents(item.unit_price_cents, 'unit_price_cents'),
      boolToInt(item.is_tax_inclusive),
      boolToInt(item.gst_applicable),
      assertNullableIntegerCents(item.cost_price_cents, 'cost_price_cents'),
    ]);
  },

  getById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_LINE_ITEM_BY_ID, [id]);
  },

  listByJobId(jobId: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_LINE_ITEMS_BY_JOB, [jobId]);
  },

  update(id: string, patch: LineItemPatch): ParameterizedQuery {
    const qty =
      patch.qty !== undefined ? assertNonNegativeQuantity(patch.qty) : 0;
    const unitPrice =
      patch.unit_price_cents !== undefined
        ? assertNonNegativeIntegerCents(patch.unit_price_cents, 'unit_price_cents')
        : 0;
    const costPrice =
      patch.cost_price_cents !== undefined
        ? assertNullableIntegerCents(patch.cost_price_cents, 'cost_price_cents')
        : null;

    return buildParameterizedQuery(SQL_UPDATE_LINE_ITEM, [
      patch.type !== undefined ? 1 : 0,
      patch.type ?? 'labour',
      patch.description !== undefined ? 1 : 0,
      patch.description ?? '',
      patch.qty !== undefined ? 1 : 0,
      qty,
      patch.unit_price_cents !== undefined ? 1 : 0,
      unitPrice,
      patch.is_tax_inclusive !== undefined ? 1 : 0,
      patch.is_tax_inclusive !== undefined ? boolToInt(patch.is_tax_inclusive) : 0,
      patch.gst_applicable !== undefined ? 1 : 0,
      patch.gst_applicable !== undefined ? boolToInt(patch.gst_applicable) : 0,
      patch.cost_price_cents !== undefined ? 1 : 0,
      costPrice,
      id,
    ]);
  },

  deleteById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_DELETE_LINE_ITEM, [id]);
  },
};

// ============================================================================
// 5. photos
// ============================================================================

const SQL_INSERT_PHOTO = `INSERT INTO photos (
  id, job_id, file_path, type, include_on_pdf, caption, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?);`;

const SQL_GET_PHOTO_BY_ID = `SELECT
  id, job_id, file_path, type, include_on_pdf, caption, created_at
FROM photos
WHERE id = ?;`;

const SQL_LIST_PHOTOS_BY_JOB = `SELECT
  id, job_id, file_path, type, include_on_pdf, caption, created_at
FROM photos
WHERE job_id = ?
ORDER BY created_at ASC;`;

const SQL_UPDATE_PHOTO = `UPDATE photos SET
  file_path = CASE WHEN ? = 1 THEN ? ELSE file_path END,
  type = CASE WHEN ? = 1 THEN ? ELSE type END,
  include_on_pdf = CASE WHEN ? = 1 THEN ? ELSE include_on_pdf END,
  caption = CASE WHEN ? = 1 THEN ? ELSE caption END
WHERE id = ?;`;

const SQL_DELETE_PHOTO = `DELETE FROM photos WHERE id = ?;`;

export const photoQueries = {
  insert(photo: Photo): ParameterizedQuery {
    return buildParameterizedQuery(SQL_INSERT_PHOTO, [
      photo.id,
      photo.job_id,
      photo.file_path,
      photo.type,
      boolToInt(photo.include_on_pdf),
      photo.caption,
      photo.created_at,
    ]);
  },

  getById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_PHOTO_BY_ID, [id]);
  },

  listByJobId(jobId: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_PHOTOS_BY_JOB, [jobId]);
  },

  update(id: string, patch: PhotoPatch): ParameterizedQuery {
    return buildParameterizedQuery(SQL_UPDATE_PHOTO, [
      patch.file_path !== undefined ? 1 : 0,
      patch.file_path ?? '',
      patch.type !== undefined ? 1 : 0,
      patch.type ?? 'job_proof',
      patch.include_on_pdf !== undefined ? 1 : 0,
      patch.include_on_pdf !== undefined ? boolToInt(patch.include_on_pdf) : 0,
      patch.caption !== undefined ? 1 : 0,
      patch.caption ?? null,
      id,
    ]);
  },

  deleteById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_DELETE_PHOTO, [id]);
  },
};

// ============================================================================
// 6. documents
// ============================================================================

const SQL_INSERT_DOCUMENT = `INSERT INTO documents (
  id, job_id, doc_type, doc_number, status,
  subtotal_cents, gst_cents, total_cents, amount_paid_cents,
  signature_path, issued_at, paid_at,
  related_document_id, lines_snapshot_json, void_reason, voided_at, gst_registered
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`;

const SQL_GET_DOCUMENT_BY_ID = `SELECT
  id, job_id, doc_type, doc_number, status,
  subtotal_cents, gst_cents, total_cents, amount_paid_cents,
  signature_path, issued_at, paid_at,
  related_document_id, lines_snapshot_json, void_reason, voided_at, gst_registered
FROM documents
WHERE id = ?;`;

const SQL_LIST_DOCUMENTS_BY_JOB = `SELECT
  id, job_id, doc_type, doc_number, status,
  subtotal_cents, gst_cents, total_cents, amount_paid_cents,
  signature_path, issued_at, paid_at,
  related_document_id, lines_snapshot_json, void_reason, voided_at, gst_registered
FROM documents
WHERE job_id = ?
ORDER BY rowid DESC;`;

const SQL_LIST_DOCUMENTS_BY_STATUS = `SELECT
  id, job_id, doc_type, doc_number, status,
  subtotal_cents, gst_cents, total_cents, amount_paid_cents,
  signature_path, issued_at, paid_at,
  related_document_id, lines_snapshot_json, void_reason, voided_at, gst_registered
FROM documents
WHERE status = ?
ORDER BY rowid DESC;`;

const SQL_UPDATE_DOCUMENT = `UPDATE documents SET
  doc_type = CASE WHEN ? = 1 THEN ? ELSE doc_type END,
  doc_number = CASE WHEN ? = 1 THEN ? ELSE doc_number END,
  status = CASE WHEN ? = 1 THEN ? ELSE status END,
  subtotal_cents = CASE WHEN ? = 1 THEN ? ELSE subtotal_cents END,
  gst_cents = CASE WHEN ? = 1 THEN ? ELSE gst_cents END,
  total_cents = CASE WHEN ? = 1 THEN ? ELSE total_cents END,
  amount_paid_cents = CASE WHEN ? = 1 THEN ? ELSE amount_paid_cents END,
  signature_path = CASE WHEN ? = 1 THEN ? ELSE signature_path END,
  issued_at = CASE WHEN ? = 1 THEN ? ELSE issued_at END,
  paid_at = CASE WHEN ? = 1 THEN ? ELSE paid_at END,
  related_document_id = CASE WHEN ? = 1 THEN ? ELSE related_document_id END,
  lines_snapshot_json = CASE WHEN ? = 1 THEN ? ELSE lines_snapshot_json END,
  void_reason = CASE WHEN ? = 1 THEN ? ELSE void_reason END,
  voided_at = CASE WHEN ? = 1 THEN ? ELSE voided_at END,
  gst_registered = CASE WHEN ? = 1 THEN ? ELSE gst_registered END
WHERE id = ?;`;

const SQL_DELETE_DOCUMENT = `DELETE FROM documents WHERE id = ?;`;

const SQL_COUNT_ISSUED_INVOICES_IN_RANGE = `SELECT COUNT(*) AS count
FROM documents
WHERE doc_type = ?
  AND status <> ?
  AND status <> ?
  AND issued_at >= ?
  AND issued_at < ?;`;

export const documentQueries = {
  insert(doc: DocumentRecord): ParameterizedQuery {
    const subtotalCents = assertNonNegativeIntegerCents(
      doc.subtotal_cents,
      'subtotal_cents'
    );
    const gstCents = assertNonNegativeIntegerCents(doc.gst_cents, 'gst_cents');
    const totalCents = assertNonNegativeIntegerCents(
      doc.total_cents,
      'total_cents'
    );
    const amountPaidCents = assertNonNegativeIntegerCents(
      doc.amount_paid_cents,
      'amount_paid_cents'
    );

    if (totalCents !== subtotalCents + gstCents) {
      throw new RangeError(
        `Document total_cents (${totalCents}) must equal subtotal_cents (${subtotalCents}) + gst_cents (${gstCents}).`
      );
    }

    return buildParameterizedQuery(SQL_INSERT_DOCUMENT, [
      doc.id,
      doc.job_id,
      doc.doc_type,
      doc.doc_number,
      doc.status,
      subtotalCents,
      gstCents,
      totalCents,
      amountPaidCents,
      doc.signature_path,
      doc.issued_at,
      doc.paid_at,
      doc.related_document_id,
      doc.lines_snapshot_json,
      doc.void_reason,
      doc.voided_at,
      doc.gst_registered === undefined || doc.gst_registered === null
        ? null
        : boolToInt(doc.gst_registered),
    ]);
  },

  getById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_DOCUMENT_BY_ID, [id]);
  },

  listByJobId(jobId: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_DOCUMENTS_BY_JOB, [jobId]);
  },

  listByStatus(status: DocumentStatus): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_DOCUMENTS_BY_STATUS, [status]);
  },

  update(id: string, patch: DocumentPatch): ParameterizedQuery {
    const hasAnyTotalField =
      patch.subtotal_cents !== undefined ||
      patch.gst_cents !== undefined ||
      patch.total_cents !== undefined;
    if (hasAnyTotalField) {
      if (
        patch.subtotal_cents === undefined ||
        patch.gst_cents === undefined ||
        patch.total_cents === undefined
      ) {
        throw new RangeError(
          'Updating document totals requires subtotal_cents, gst_cents, and total_cents together.'
        );
      }
      if (patch.total_cents !== patch.subtotal_cents + patch.gst_cents) {
        throw new RangeError(
          `Document total_cents (${patch.total_cents}) must equal subtotal_cents (${patch.subtotal_cents}) + gst_cents (${patch.gst_cents}).`
        );
      }
    }

    return buildParameterizedQuery(SQL_UPDATE_DOCUMENT, [
      patch.doc_type !== undefined ? 1 : 0,
      patch.doc_type ?? 'invoice',
      patch.doc_number !== undefined ? 1 : 0,
      patch.doc_number ?? '',
      patch.status !== undefined ? 1 : 0,
      patch.status ?? 'draft',
      patch.subtotal_cents !== undefined ? 1 : 0,
      patch.subtotal_cents !== undefined
        ? assertNonNegativeIntegerCents(patch.subtotal_cents, 'subtotal_cents')
        : 0,
      patch.gst_cents !== undefined ? 1 : 0,
      patch.gst_cents !== undefined
        ? assertNonNegativeIntegerCents(patch.gst_cents, 'gst_cents')
        : 0,
      patch.total_cents !== undefined ? 1 : 0,
      patch.total_cents !== undefined
        ? assertNonNegativeIntegerCents(patch.total_cents, 'total_cents')
        : 0,
      patch.amount_paid_cents !== undefined ? 1 : 0,
      patch.amount_paid_cents !== undefined
        ? assertNonNegativeIntegerCents(patch.amount_paid_cents, 'amount_paid_cents')
        : 0,
      patch.signature_path !== undefined ? 1 : 0,
      patch.signature_path ?? null,
      patch.issued_at !== undefined ? 1 : 0,
      patch.issued_at ?? null,
      patch.paid_at !== undefined ? 1 : 0,
      patch.paid_at ?? null,
      patch.related_document_id !== undefined ? 1 : 0,
      patch.related_document_id ?? null,
      patch.lines_snapshot_json !== undefined ? 1 : 0,
      patch.lines_snapshot_json ?? null,
      patch.void_reason !== undefined ? 1 : 0,
      patch.void_reason ?? null,
      patch.voided_at !== undefined ? 1 : 0,
      patch.voided_at ?? null,
      patch.gst_registered !== undefined ? 1 : 0,
      patch.gst_registered === undefined || patch.gst_registered === null
        ? null
        : boolToInt(patch.gst_registered),
      id,
    ]);
  },

  deleteById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_DELETE_DOCUMENT, [id]);
  },

  countIssuedInvoicesInRange(
    startIso: string,
    endExclusiveIso: string
  ): ParameterizedQuery {
    return buildParameterizedQuery(SQL_COUNT_ISSUED_INVOICES_IN_RANGE, [
      'invoice',
      'draft',
      'void',
      startIso,
      endExclusiveIso,
    ]);
  },
};

// ============================================================================
// 7. quick_kits
// ============================================================================

const SQL_INSERT_QUICK_KIT = `INSERT INTO quick_kits (
  id, name, items_json
) VALUES (?, ?, ?);`;

const SQL_GET_QUICK_KIT_BY_ID = `SELECT
  id, name, items_json
FROM quick_kits
WHERE id = ?;`;

const SQL_LIST_QUICK_KITS = `SELECT
  id, name, items_json
FROM quick_kits
ORDER BY name COLLATE NOCASE ASC;`;

const SQL_UPDATE_QUICK_KIT = `UPDATE quick_kits SET
  name = CASE WHEN ? = 1 THEN ? ELSE name END,
  items_json = CASE WHEN ? = 1 THEN ? ELSE items_json END
WHERE id = ?;`;

const SQL_DELETE_QUICK_KIT = `DELETE FROM quick_kits WHERE id = ?;`;

export const quickKitQueries = {
  insert(kit: QuickKit): ParameterizedQuery {
    return buildParameterizedQuery(SQL_INSERT_QUICK_KIT, [
      kit.id,
      kit.name,
      kit.items_json,
    ]);
  },

  getById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_GET_QUICK_KIT_BY_ID, [id]);
  },

  listAll(): ParameterizedQuery {
    return buildParameterizedQuery(SQL_LIST_QUICK_KITS, []);
  },

  update(id: string, patch: QuickKitPatch): ParameterizedQuery {
    return buildParameterizedQuery(SQL_UPDATE_QUICK_KIT, [
      patch.name !== undefined ? 1 : 0,
      patch.name ?? '',
      patch.items_json !== undefined ? 1 : 0,
      patch.items_json ?? '[]',
      id,
    ]);
  },

  deleteById(id: string): ParameterizedQuery {
    return buildParameterizedQuery(SQL_DELETE_QUICK_KIT, [id]);
  },
};
