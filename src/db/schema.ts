/**
 * Immutable DDL statements, versioned migrations, and security PRAGMAs
 * for DocketPad's encrypted local SQLite database.
 * Zero dynamic string interpolation.
 */

export const PRAGMA_CIPHER_VERSION = 'PRAGMA cipher_version;';
export const SQL_VERIFY_KEY_INTEGRITY = 'SELECT count(*) AS table_count FROM sqlite_master;';
export const PRAGMA_JOURNAL_WAL = 'PRAGMA journal_mode = WAL;';
export const PRAGMA_SECURE_DELETE_ON = 'PRAGMA secure_delete = ON;';
export const PRAGMA_TEMP_STORE_MEMORY = 'PRAGMA temp_store = MEMORY;';
export const PRAGMA_TRUSTED_SCHEMA_OFF = 'PRAGMA trusted_schema = OFF;';
export const PRAGMA_FOREIGN_KEYS_ON = 'PRAGMA foreign_keys = ON;';
export const PRAGMA_GET_USER_VERSION = 'PRAGMA user_version;';
export const PRAGMA_WAL_CHECKPOINT_TRUNCATE = 'PRAGMA wal_checkpoint(TRUNCATE);';

export const SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS business_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    name TEXT NOT NULL DEFAULT '',
    abn TEXT,
    gst_registered INTEGER NOT NULL DEFAULT 0 CHECK (gst_registered IN (0, 1)),
    trade_pack TEXT NOT NULL DEFAULT 'general' CHECK (trade_pack IN ('general', 'mechanic', 'sparky', 'rigger')),
    licence_no TEXT,
    payid TEXT,
    bsb TEXT,
    acc TEXT,
    logo_path TEXT,
    next_invoice_num INTEGER NOT NULL DEFAULT 1 CHECK (next_invoice_num >= 1),
    default_markup_pct INTEGER NOT NULL DEFAULT 0 CHECK (default_markup_pct >= 0),
    biometric_lock_enabled INTEGER NOT NULL DEFAULT 0 CHECK (biometric_lock_enabled IN (0, 1))
  );`,

  `CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    phone TEXT,
    email TEXT,
    abn TEXT,
    address TEXT
  );`,

  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY NOT NULL,
    client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE RESTRICT,
    status TEXT NOT NULL CHECK (status IN ('active', 'quoted', 'invoiced', 'paid', 'void')),
    trade_meta_json TEXT,
    notes TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );`,

  `CREATE INDEX IF NOT EXISTS idx_jobs_client_id ON jobs(client_id);`,
  `CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);`,

  `CREATE TABLE IF NOT EXISTS line_items (
    id TEXT PRIMARY KEY NOT NULL,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('labour', 'part', 'callout', 'allowance')),
    description TEXT NOT NULL,
    qty REAL NOT NULL CHECK (qty >= 0),
    unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
    is_tax_inclusive INTEGER NOT NULL CHECK (is_tax_inclusive IN (0, 1)),
    gst_applicable INTEGER NOT NULL CHECK (gst_applicable IN (0, 1)),
    cost_price_cents INTEGER CHECK (cost_price_cents IS NULL OR cost_price_cents >= 0)
  );`,

  `CREATE INDEX IF NOT EXISTS idx_line_items_job_id ON line_items(job_id);`,

  `CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY NOT NULL,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    file_path TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('job_proof', 'receipt')),
    include_on_pdf INTEGER NOT NULL DEFAULT 0 CHECK (include_on_pdf IN (0, 1)),
    caption TEXT,
    created_at TEXT NOT NULL
  );`,

  `CREATE INDEX IF NOT EXISTS idx_photos_job_id ON photos(job_id);`,

  `CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY NOT NULL,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
    doc_type TEXT NOT NULL CHECK (doc_type IN ('quote', 'invoice', 'credit_note')),
    doc_number TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'partial', 'paid', 'void')),
    subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
    gst_cents INTEGER NOT NULL CHECK (gst_cents >= 0),
    total_cents INTEGER NOT NULL CHECK (total_cents >= 0 AND total_cents = subtotal_cents + gst_cents),
    amount_paid_cents INTEGER NOT NULL DEFAULT 0 CHECK (amount_paid_cents >= 0),
    signature_path TEXT,
    issued_at TEXT,
    paid_at TEXT
  );`,

  `CREATE INDEX IF NOT EXISTS idx_documents_job_id ON documents(job_id);`,
  `CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);`,

  `CREATE TABLE IF NOT EXISTS quick_kits (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    items_json TEXT NOT NULL
  );`,
];

export interface SchemaMigration {
  readonly version: number;
  readonly statements: readonly string[];
  readonly setUserVersionSql: string;
}

/**
 * v2: ATO audit-trail hardening for issued tax documents.
 * - `related_document_id` links Quote -> Invoice conversions and Credit Note -> Invoice adjustments.
 * - `lines_snapshot_json` freezes the exact billed line items at issue time so later job edits never
 *   silently alter an issued invoice.
 * - `void_reason` / `voided_at` record why and when a document was voided (never deleted).
 * - Triggers enforce at the storage layer that issued invoices / credit notes can never be deleted,
 *   un-voided, or have their numbers, totals, or frozen line snapshot rewritten.
 */
export const SCHEMA_V2_AUDIT_STATEMENTS: readonly string[] = [
  `ALTER TABLE documents ADD COLUMN related_document_id TEXT REFERENCES documents(id) ON DELETE RESTRICT;`,
  `ALTER TABLE documents ADD COLUMN lines_snapshot_json TEXT;`,
  `ALTER TABLE documents ADD COLUMN void_reason TEXT;`,
  `ALTER TABLE documents ADD COLUMN voided_at TEXT;`,
  `CREATE INDEX IF NOT EXISTS idx_documents_related_document_id ON documents(related_document_id);`,

  `CREATE TRIGGER IF NOT EXISTS trg_documents_block_delete_issued
  BEFORE DELETE ON documents
  WHEN (OLD.doc_type IN ('invoice', 'credit_note') AND OLD.status <> 'draft') OR OLD.status = 'void'
  BEGIN
    SELECT RAISE(ABORT, 'ATO audit trail: issued or voided documents cannot be deleted. Void the document or issue a credit note instead.');
  END;`,

  `CREATE TRIGGER IF NOT EXISTS trg_documents_freeze_issued
  BEFORE UPDATE ON documents
  WHEN OLD.doc_type IN ('invoice', 'credit_note') AND OLD.status <> 'draft' AND (
    NEW.job_id IS NOT OLD.job_id OR
    NEW.doc_type IS NOT OLD.doc_type OR
    NEW.doc_number IS NOT OLD.doc_number OR
    NEW.subtotal_cents IS NOT OLD.subtotal_cents OR
    NEW.gst_cents IS NOT OLD.gst_cents OR
    NEW.total_cents IS NOT OLD.total_cents OR
    NEW.issued_at IS NOT OLD.issued_at OR
    NEW.related_document_id IS NOT OLD.related_document_id OR
    NEW.lines_snapshot_json IS NOT OLD.lines_snapshot_json OR
    NEW.signature_path IS NOT OLD.signature_path OR
    NEW.amount_paid_cents < OLD.amount_paid_cents OR
    NEW.amount_paid_cents > OLD.total_cents OR
    NEW.status = 'draft'
  )
  BEGIN
    SELECT RAISE(ABORT, 'ATO audit trail: issued invoice / credit note numbers, totals, payments and line items are frozen.');
  END;`,

  `CREATE TRIGGER IF NOT EXISTS trg_documents_block_unvoid
  BEFORE UPDATE ON documents
  WHEN OLD.status = 'void'
  BEGIN
    SELECT RAISE(ABORT, 'ATO audit trail: a voided document is sealed and cannot be reinstated or modified.');
  END;`,
];

/**
 * v3: Snapshot `gst_registered` status onto issued documents so historical non-GST `INVOICE`s
 * can never be retroactively re-titled as `TAX INVOICE` if the tradie later registers for GST.
 */
export const SCHEMA_V3_GST_SNAPSHOT_STATEMENTS: readonly string[] = [
  `ALTER TABLE documents ADD COLUMN gst_registered INTEGER CHECK (gst_registered IS NULL OR gst_registered IN (0, 1));`,

  `DROP TRIGGER IF EXISTS trg_documents_freeze_issued;`,

  `CREATE TRIGGER IF NOT EXISTS trg_documents_freeze_issued
  BEFORE UPDATE ON documents
  WHEN OLD.doc_type IN ('invoice', 'credit_note') AND OLD.status <> 'draft' AND (
    NEW.job_id IS NOT OLD.job_id OR
    NEW.doc_type IS NOT OLD.doc_type OR
    NEW.doc_number IS NOT OLD.doc_number OR
    NEW.subtotal_cents IS NOT OLD.subtotal_cents OR
    NEW.gst_cents IS NOT OLD.gst_cents OR
    NEW.total_cents IS NOT OLD.total_cents OR
    NEW.issued_at IS NOT OLD.issued_at OR
    NEW.related_document_id IS NOT OLD.related_document_id OR
    NEW.lines_snapshot_json IS NOT OLD.lines_snapshot_json OR
    NEW.signature_path IS NOT OLD.signature_path OR
    NEW.gst_registered IS NOT OLD.gst_registered OR
    NEW.amount_paid_cents < OLD.amount_paid_cents OR
    NEW.amount_paid_cents > OLD.total_cents OR
    NEW.status = 'draft'
  )
  BEGIN
    SELECT RAISE(ABORT, 'ATO audit trail: issued invoice / credit note numbers, totals, payments and line items are frozen.');
  END;`,
];

export const LATEST_SCHEMA_VERSION = 3;

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 1,
    statements: SCHEMA_STATEMENTS,
    setUserVersionSql: 'PRAGMA user_version = 1;',
  },
  {
    version: 2,
    statements: SCHEMA_V2_AUDIT_STATEMENTS,
    setUserVersionSql: 'PRAGMA user_version = 2;',
  },
  {
    version: 3,
    statements: SCHEMA_V3_GST_SNAPSHOT_STATEMENTS,
    setUserVersionSql: 'PRAGMA user_version = 3;',
  },
];
