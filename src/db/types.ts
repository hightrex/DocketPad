/**
 * Pure TypeScript domain/database record types and executor contracts.
 * Zero Expo native imports so query builders and repositories run cleanly in Node/Jest.
 */

export type TradePack = 'general' | 'mechanic' | 'sparky' | 'rigger';

export type JobStatus = 'active' | 'quoted' | 'invoiced' | 'paid' | 'void';

export type LineItemType = 'labour' | 'part' | 'callout' | 'allowance';

export type PhotoType = 'job_proof' | 'receipt';

export type DocumentType = 'quote' | 'invoice' | 'credit_note';

export type DocumentStatus = 'draft' | 'sent' | 'partial' | 'paid' | 'void';

export interface BusinessProfile {
  name: string;
  abn: string | null;
  gst_registered: boolean;
  trade_pack: TradePack;
  licence_no: string | null;
  payid: string | null;
  bsb: string | null;
  acc: string | null;
  logo_path: string | null;
  next_invoice_num: number;
  default_markup_pct: number;
  biometric_lock_enabled: boolean;
}

export interface Client {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  abn: string | null;
  address: string | null;
}

export type ClientPatch = Partial<Omit<Client, 'id'>>;

export interface Job {
  id: string;
  client_id: string;
  status: JobStatus;
  trade_meta_json: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export type JobPatch = Partial<Omit<Job, 'id' | 'created_at'>> & {
  updated_at: string;
};

export interface LineItem {
  id: string;
  job_id: string;
  type: LineItemType;
  description: string;
  qty: number;
  unit_price_cents: number;
  is_tax_inclusive: boolean;
  gst_applicable: boolean;
  cost_price_cents: number | null;
}

export type LineItemPatch = Partial<Omit<LineItem, 'id' | 'job_id'>>;

export interface Photo {
  id: string;
  job_id: string;
  file_path: string;
  type: PhotoType;
  include_on_pdf: boolean;
  caption: string | null;
  created_at: string;
}

export type PhotoPatch = Partial<
  Pick<Photo, 'file_path' | 'type' | 'include_on_pdf' | 'caption'>
>;

export interface DocumentRecord {
  id: string;
  job_id: string;
  doc_type: DocumentType;
  doc_number: string;
  status: DocumentStatus;
  subtotal_cents: number;
  gst_cents: number;
  total_cents: number;
  amount_paid_cents: number;
  signature_path: string | null;
  issued_at: string | null;
  paid_at: string | null;
  /** Quote -> Invoice source link, or Credit Note -> credited Invoice link (schema v2). */
  related_document_id: string | null;
  /** Frozen JSON array of billed line items captured at issue time (schema v2). */
  lines_snapshot_json: string | null;
  /** Audit reason recorded when a document is voided (schema v2). */
  void_reason: string | null;
  voided_at: string | null;
  /** Snapshot of supplier GST registration at issue time (schema v3). */
  gst_registered?: boolean | null;
}

export type DocumentPatch = Partial<Omit<DocumentRecord, 'id' | 'job_id'>>;

export interface QuickKit {
  id: string;
  name: string;
  items_json: string;
}

export type QuickKitPatch = Partial<Omit<QuickKit, 'id'>>;

/**
 * Allowed SQLite bind parameter scalar values.
 */
export type SqlBindScalar = string | number | null;

export interface ParameterizedQuery {
  readonly sql: string;
  readonly params: readonly SqlBindScalar[];
}

export interface SqlRunSummary {
  readonly changes: number;
  readonly lastInsertRowId: number;
}

/**
 * Minimal database execution adapter decoupled from native `expo-sqlite`.
 */
export interface DatabaseExecutor {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params: readonly SqlBindScalar[]): Promise<SqlRunSummary>;
  getFirstAsync<T>(sql: string, params: readonly SqlBindScalar[]): Promise<T | null>;
  getAllAsync<T>(sql: string, params: readonly SqlBindScalar[]): Promise<T[]>;
  withTransactionAsync(task: (tx: DatabaseExecutor) => Promise<void>): Promise<void>;
  closeAsync(): Promise<void>;
}
