/**
 * Typed Repositories for all DocketPad SQLite tables.
 * Built exclusively atop `DatabaseExecutor` and `queryBuilders` (zero Expo native imports).
 */

import {
  businessProfileQueries,
  clientQueries,
  documentQueries,
  jobQueries,
  lineItemQueries,
  photoQueries,
  quickKitQueries,
} from './queryBuilders';
import {
  BusinessProfile,
  Client,
  ClientPatch,
  DatabaseExecutor,
  DocumentPatch,
  DocumentRecord,
  DocumentStatus,
  Job,
  JobPatch,
  JobStatus,
  LineItem,
  LineItemPatch,
  Photo,
  PhotoPatch,
  QuickKit,
  QuickKitPatch,
  TradePack,
} from './types';

function intToBool(value: number | boolean): boolean {
  return value === 1 || value === true;
}

interface RawBusinessProfileRow {
  name: string;
  abn: string | null;
  gst_registered: number;
  trade_pack: TradePack;
  licence_no: string | null;
  payid: string | null;
  bsb: string | null;
  acc: string | null;
  logo_path: string | null;
  next_invoice_num: number;
  default_markup_pct: number;
  biometric_lock_enabled: number;
}

interface RawLineItemRow {
  id: string;
  job_id: string;
  type: LineItem['type'];
  description: string;
  qty: number;
  unit_price_cents: number;
  is_tax_inclusive: number;
  gst_applicable: number;
  cost_price_cents: number | null;
}

interface RawPhotoRow {
  id: string;
  job_id: string;
  file_path: string;
  type: Photo['type'];
  include_on_pdf: number;
  caption: string | null;
  created_at: string;
}

function mapBusinessProfile(row: RawBusinessProfileRow): BusinessProfile {
  return {
    name: row.name,
    abn: row.abn,
    gst_registered: intToBool(row.gst_registered),
    trade_pack: row.trade_pack,
    licence_no: row.licence_no,
    payid: row.payid,
    bsb: row.bsb,
    acc: row.acc,
    logo_path: row.logo_path,
    next_invoice_num: row.next_invoice_num,
    default_markup_pct: row.default_markup_pct,
    biometric_lock_enabled: intToBool(row.biometric_lock_enabled),
  };
}

function mapLineItem(row: RawLineItemRow): LineItem {
  return {
    id: row.id,
    job_id: row.job_id,
    type: row.type,
    description: row.description,
    qty: row.qty,
    unit_price_cents: row.unit_price_cents,
    is_tax_inclusive: intToBool(row.is_tax_inclusive),
    gst_applicable: intToBool(row.gst_applicable),
    cost_price_cents: row.cost_price_cents,
  };
}

function mapPhoto(row: RawPhotoRow): Photo {
  return {
    id: row.id,
    job_id: row.job_id,
    file_path: row.file_path,
    type: row.type,
    include_on_pdf: intToBool(row.include_on_pdf),
    caption: row.caption,
    created_at: row.created_at,
  };
}

export class BusinessProfileRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async get(): Promise<BusinessProfile | null> {
    const q = businessProfileQueries.get();
    const row = await this.db.getFirstAsync<RawBusinessProfileRow>(q.sql, q.params);
    return row ? mapBusinessProfile(row) : null;
  }

  async upsert(profile: BusinessProfile): Promise<void> {
    const q = businessProfileQueries.upsert(profile);
    await this.db.runAsync(q.sql, q.params);
  }

  async incrementNextInvoiceNum(): Promise<void> {
    const q = businessProfileQueries.incrementNextInvoiceNum();
    await this.db.runAsync(q.sql, q.params);
  }
}

export class ClientsRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async create(client: Client): Promise<void> {
    const q = clientQueries.insert(client);
    await this.db.runAsync(q.sql, q.params);
  }

  async getById(id: string): Promise<Client | null> {
    const q = clientQueries.getById(id);
    return this.db.getFirstAsync<Client>(q.sql, q.params);
  }

  async listAll(): Promise<Client[]> {
    const q = clientQueries.listAll();
    return this.db.getAllAsync<Client>(q.sql, q.params);
  }

  async searchByName(searchTerm: string): Promise<Client[]> {
    const q = clientQueries.searchByName(searchTerm);
    return this.db.getAllAsync<Client>(q.sql, q.params);
  }

  async update(id: string, patch: ClientPatch): Promise<boolean> {
    const q = clientQueries.update(id, patch);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const q = clientQueries.deleteById(id);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }
}

export class JobsRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async create(job: Job): Promise<void> {
    const q = jobQueries.insert(job);
    await this.db.runAsync(q.sql, q.params);
  }

  async getById(id: string): Promise<Job | null> {
    const q = jobQueries.getById(id);
    return this.db.getFirstAsync<Job>(q.sql, q.params);
  }

  async listByClientId(clientId: string): Promise<Job[]> {
    const q = jobQueries.listByClientId(clientId);
    return this.db.getAllAsync<Job>(q.sql, q.params);
  }

  async listByStatus(status: JobStatus): Promise<Job[]> {
    const q = jobQueries.listByStatus(status);
    return this.db.getAllAsync<Job>(q.sql, q.params);
  }

  async update(id: string, patch: JobPatch): Promise<boolean> {
    const q = jobQueries.update(id, patch);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const q = jobQueries.deleteById(id);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }
}

export class LineItemsRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async create(item: LineItem): Promise<void> {
    const q = lineItemQueries.insert(item);
    await this.db.runAsync(q.sql, q.params);
  }

  async getById(id: string): Promise<LineItem | null> {
    const q = lineItemQueries.getById(id);
    const row = await this.db.getFirstAsync<RawLineItemRow>(q.sql, q.params);
    return row ? mapLineItem(row) : null;
  }

  async listByJobId(jobId: string): Promise<LineItem[]> {
    const q = lineItemQueries.listByJobId(jobId);
    const rows = await this.db.getAllAsync<RawLineItemRow>(q.sql, q.params);
    return rows.map(mapLineItem);
  }

  async update(id: string, patch: LineItemPatch): Promise<boolean> {
    const q = lineItemQueries.update(id, patch);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const q = lineItemQueries.deleteById(id);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }
}

export class PhotosRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async create(photo: Photo): Promise<void> {
    const q = photoQueries.insert(photo);
    await this.db.runAsync(q.sql, q.params);
  }

  async getById(id: string): Promise<Photo | null> {
    const q = photoQueries.getById(id);
    const row = await this.db.getFirstAsync<RawPhotoRow>(q.sql, q.params);
    return row ? mapPhoto(row) : null;
  }

  async listByJobId(jobId: string): Promise<Photo[]> {
    const q = photoQueries.listByJobId(jobId);
    const rows = await this.db.getAllAsync<RawPhotoRow>(q.sql, q.params);
    return rows.map(mapPhoto);
  }

  async update(id: string, patch: PhotoPatch): Promise<boolean> {
    const q = photoQueries.update(id, patch);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const q = photoQueries.deleteById(id);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }
}

interface RawDocumentRow extends Omit<DocumentRecord, 'gst_registered'> {
  gst_registered: number | boolean | null;
}

function mapDocumentRow(row: RawDocumentRow): DocumentRecord {
  return {
    ...row,
    gst_registered:
      row.gst_registered === null || row.gst_registered === undefined
        ? null
        : intToBool(row.gst_registered),
  };
}

export class DocumentsRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async create(doc: DocumentRecord): Promise<void> {
    const q = documentQueries.insert(doc);
    await this.db.runAsync(q.sql, q.params);
  }

  async getById(id: string): Promise<DocumentRecord | null> {
    const q = documentQueries.getById(id);
    const row = await this.db.getFirstAsync<RawDocumentRow>(q.sql, q.params);
    return row ? mapDocumentRow(row) : null;
  }

  async listByJobId(jobId: string): Promise<DocumentRecord[]> {
    const q = documentQueries.listByJobId(jobId);
    const rows = await this.db.getAllAsync<RawDocumentRow>(q.sql, q.params);
    return rows.map(mapDocumentRow);
  }

  async listByStatus(status: DocumentStatus): Promise<DocumentRecord[]> {
    const q = documentQueries.listByStatus(status);
    const rows = await this.db.getAllAsync<RawDocumentRow>(q.sql, q.params);
    return rows.map(mapDocumentRow);
  }

  async update(id: string, patch: DocumentPatch): Promise<boolean> {
    const q = documentQueries.update(id, patch);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const q = documentQueries.deleteById(id);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async countIssuedInvoicesInRange(
    startIso: string,
    endExclusiveIso: string
  ): Promise<number> {
    const q = documentQueries.countIssuedInvoicesInRange(
      startIso,
      endExclusiveIso
    );
    const row = await this.db.getFirstAsync<{ count?: number }>(
      q.sql,
      q.params
    );
    return typeof row?.count === 'number' && Number.isSafeInteger(row.count)
      ? row.count
      : 0;
  }
}

export class QuickKitsRepository {
  constructor(private readonly db: DatabaseExecutor) {}

  async create(kit: QuickKit): Promise<void> {
    const q = quickKitQueries.insert(kit);
    await this.db.runAsync(q.sql, q.params);
  }

  async getById(id: string): Promise<QuickKit | null> {
    const q = quickKitQueries.getById(id);
    return this.db.getFirstAsync<QuickKit>(q.sql, q.params);
  }

  async listAll(): Promise<QuickKit[]> {
    const q = quickKitQueries.listAll();
    return this.db.getAllAsync<QuickKit>(q.sql, q.params);
  }

  async update(id: string, patch: QuickKitPatch): Promise<boolean> {
    const q = quickKitQueries.update(id, patch);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }

  async deleteById(id: string): Promise<boolean> {
    const q = quickKitQueries.deleteById(id);
    const res = await this.db.runAsync(q.sql, q.params);
    return res.changes > 0;
  }
}

export interface DocketPadRepositories {
  readonly businessProfile: BusinessProfileRepository;
  readonly clients: ClientsRepository;
  readonly jobs: JobsRepository;
  readonly lineItems: LineItemsRepository;
  readonly photos: PhotosRepository;
  readonly documents: DocumentsRepository;
  readonly quickKits: QuickKitsRepository;
}

export function createRepositories(db: DatabaseExecutor): DocketPadRepositories {
  return {
    businessProfile: new BusinessProfileRepository(db),
    clients: new ClientsRepository(db),
    jobs: new JobsRepository(db),
    lineItems: new LineItemsRepository(db),
    photos: new PhotosRepository(db),
    documents: new DocumentsRepository(db),
    quickKits: new QuickKitsRepository(db),
  };
}
