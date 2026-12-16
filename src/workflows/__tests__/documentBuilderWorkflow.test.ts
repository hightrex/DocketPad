/// <reference types="node" />
import * as fs from 'fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';

import {
  bootstrapEncryptedConnection,
  createRepositories,
  PRAGMA_CIPHER_VERSION,
  type DatabaseExecutor,
  type SqlBindScalar,
} from '../../db';
import {
  buildHomeRadarModel,
  buildOverdueReminderMessage,
  buildShareDocumentMessage,
  buildSmsUrl,
  calculateDocumentTotals,
  getDefaultQuickKitsForTradePack,
  isBuyerIdentityMissing,
} from '../../domain';
import {
  SandboxViolationError,
  type PhotoSandboxRuntime,
} from '../../media/photoSandbox';
import { buildAtoDocumentHtml } from '../../pdf';
import {
  addLineItemToJob,
  applyQuickKitToJob,
  AuditTrailViolationError,
  convertQuoteToInvoice,
  deleteDraftDocumentOrThrow,
  issueCreditNoteForInvoice,
  issueDocumentForJob,
  parseDocumentLinesSnapshot,
  recordDocumentPayment,
  saveQuickKitFromLineItems,
  setJobLineItemsTaxMode,
  updateJobLineItem,
  voidIssuedDocument,
} from '../documentBuilderService';
import {
  ensureJobPersistedWithClient,
  FormValidationError,
  overwritePhotoWithMarkup,
  removeSandboxedPhoto,
  saveOnboardingBusinessProfile,
} from '../jobWorkspaceService';

const TEST_HEX_KEY = 'b2'.repeat(32);

function createNodeSqliteExecutor(dbFilePath: string): DatabaseExecutor {
  const db = new DatabaseSync(dbFilePath);

  const runExec = (sql: string): void => {
    if (sql.startsWith('PRAGMA key =')) {
      return;
    }
    db.exec(sql);
  };

  const executor: DatabaseExecutor = {
    async execAsync(sql: string): Promise<void> {
      runExec(sql);
    },
    async runAsync(sql: string, params: readonly SqlBindScalar[]) {
      const stmt = db.prepare(sql);
      const info = stmt.run(...(params as SQLInputValue[]));
      return {
        changes: Number(info.changes),
        lastInsertRowId: Number(info.lastInsertRowid),
      };
    },
    async getFirstAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T | null> {
      if (sql === PRAGMA_CIPHER_VERSION) {
        return { cipher_version: '4.5.6 community' } as unknown as T;
      }
      const stmt = db.prepare(sql);
      const row = stmt.get(...(params as SQLInputValue[]));
      return (row as T | undefined) ?? null;
    },
    async getAllAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T[]> {
      const stmt = db.prepare(sql);
      return stmt.all(...(params as SQLInputValue[])) as T[];
    },
    async withTransactionAsync(task): Promise<void> {
      db.exec('BEGIN IMMEDIATE;');
      try {
        await task(executor);
        db.exec('COMMIT;');
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    },
    async closeAsync(): Promise<void> {
      db.close();
    },
  };

  return executor;
}

describe('Quote/Invoice Builder Workflows, Audit-Safe Triggers & Share Handoff', () => {
  let tempDir: string;
  let dbPath: string;
  let executor: DatabaseExecutor;
  let idCounter: number;

  const nextId = () => {
    idCounter += 1;
    return `id-${idCounter}`;
  };

  beforeEach(async () => {
    idCounter = 0;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docketpad-builder-test-'));
    dbPath = path.join(tempDir, 'docketpad.db');
    executor = createNodeSqliteExecutor(dbPath);
    await bootstrapEncryptedConnection(executor, TEST_HEX_KEY);
  });

  afterEach(async () => {
    try {
      await executor.closeAsync();
    } catch {
      // ignore if already closed
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('supports line-item CRUD, Quick Kits, live Ex-GST<->Inc-GST toggle, and $1,000+ ATO buyer identity warning', async () => {
    const repos = createRepositories(executor);
    await saveOnboardingBusinessProfile(repos, {
      name: 'Apex Sparky Pty Ltd',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC-111',
      payid: '0412345678',
      bsb: '062-000',
      acc: '12345678',
      biometric_lock_enabled: false,
    });

    // Client WITHOUT ABN initially
    const { job, client } = await ensureJobPersistedWithClient(executor, repos, {
      existingJobId: null,
      newClient: {
        name: 'Kalgoorlie Mining Ops',
        phone: '0499 888 777',
        address: 'Lot 9 Goldfields Hwy',
        abn: '',
      },
      notes: 'Upgrade distribution board',
      nowIso: '2026-12-06T08:00:00.000Z',
      generateId: nextId,
    });

    // Apply a built-in Sparky Quick Kit
    const sparkyKits = getDefaultQuickKitsForTradePack('sparky');
    const kit = sparkyKits[0]!;
    const kitItems = await applyQuickKitToJob(executor, repos, {
      jobId: job.id,
      kit,
      isTaxInclusive: true,
      gstRegistered: true,
      nowIso: '2026-12-06T08:05:00.000Z',
      generateId: nextId,
    });
    expect(kitItems.length).toBeGreaterThanOrEqual(2);

    // Add a large Labour line item pushing total >= $1,000 inc. GST
    const bigLabour = await addLineItemToJob(executor, repos, {
      jobId: job.id,
      input: {
        type: 'labour',
        description: '3-Phase Switchboard Overhaul',
        qtyInput: '8',
        unitPriceInput: '110.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-06T08:10:00.000Z',
      generateId: nextId,
    });

    // Update line item qty
    const updatedLabour = await updateJobLineItem(executor, repos, {
      lineItemId: bigLabour.id,
      jobId: job.id,
      input: {
        type: 'labour',
        description: '3-Phase Switchboard Overhaul',
        qtyInput: '9',
        unitPriceInput: '110.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-06T08:12:00.000Z',
    });
    expect(updatedLabour.qty).toBe(9);

    // Save custom Quick Kit from current items
    let currentItems = await repos.lineItems.listByJobId(job.id);
    const customKit = await saveQuickKitFromLineItems(repos, {
      name: '3-Phase Overhaul Standard',
      items: currentItems,
      generateId: nextId,
    });
    expect(customKit.name).toBe('3-Phase Overhaul Standard');

    // Live toggle Inc-GST -> Ex-GST recalculates GST (+10% instead of 1/11th extracted)
    const incTotals = calculateDocumentTotals({
      lines: currentItems,
      gst_registered: true,
      doc_type: 'invoice',
    });
    expect(incTotals.total_cents).toBeGreaterThanOrEqual(100_000);
    expect(incTotals.requiresBuyerIdentity).toBe(true);
    expect(isBuyerIdentityMissing(client, incTotals.requiresBuyerIdentity)).toBe(
      true
    );

    currentItems = await setJobLineItemsTaxMode(executor, repos, {
      jobId: job.id,
      isTaxInclusive: false,
      nowIso: '2026-12-06T08:15:00.000Z',
    });
    expect(currentItems.every((i) => i.is_tax_inclusive === false)).toBe(true);

    const exTotals = calculateDocumentTotals({
      lines: currentItems,
      gst_registered: true,
      doc_type: 'invoice',
    });
    expect(exTotals.total_cents).toBeGreaterThan(incTotals.total_cents);

    // Adding valid Buyer ABN clears the ATO $1,000+ warning
    await repos.clients.update(client.id, { abn: '51824753556' });
    const clientWithAbn = await repos.clients.getById(client.id);
    expect(
      isBuyerIdentityMissing(clientWithAbn, exTotals.requiresBuyerIdentity)
    ).toBe(false);
  });

  it('converts Quote -> Invoice in 1 tap, records deposits/partial payments, and enforces ATO audit-safe Void & Credit Notes', async () => {
    const repos = createRepositories(executor);
    await saveOnboardingBusinessProfile(repos, {
      name: 'Apex Sparky Pty Ltd',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC-111',
      payid: '0412345678',
      bsb: '062-000',
      acc: '12345678',
      biometric_lock_enabled: false,
    });

    const { job, client } = await ensureJobPersistedWithClient(executor, repos, {
      existingJobId: null,
      newClient: {
        name: 'Dave Builder',
        phone: '0411 222 333',
        address: '55 High St',
        abn: '51824753556',
      },
      nowIso: '2026-12-06T09:00:00.000Z',
      generateId: nextId,
    });

    await addLineItemToJob(executor, repos, {
      jobId: job.id,
      input: {
        type: 'callout',
        description: 'Callout & Safety Test',
        qtyInput: '1',
        unitPriceInput: '500.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-06T09:05:00.000Z',
      generateId: nextId,
    });

    // 1. Issue Quote QT-0001
    const quoteRes = await issueDocumentForJob(executor, repos, {
      jobId: job.id,
      docType: 'quote',
      nowIso: '2026-12-06T09:10:00.000Z',
      generateId: nextId,
    });
    expect(quoteRes.document.doc_number).toBe('QT-0001');
    expect(quoteRes.document.total_cents).toBe(50000);
    expect((await repos.jobs.getById(job.id))?.status).toBe('quoted');

    // 2. 1-tap Convert Quote to Invoice INV-0002
    const invRes = await convertQuoteToInvoice(executor, repos, {
      quoteId: quoteRes.document.id,
      nowIso: '2026-12-06T09:15:00.000Z',
      generateId: nextId,
    });
    const invoice = invRes.invoice;
    expect(invoice.doc_number).toBe('INV-0002');
    expect(invoice.related_document_id).toBe(quoteRes.document.id);
    expect(invoice.total_cents).toBe(50000);
    expect(invRes.profile.next_invoice_num).toBe(3);
    expect((await repos.jobs.getById(job.id))?.status).toBe('invoiced');

    // Frozen snapshot protects issued invoice even if job line items are later edited
    const frozen = parseDocumentLinesSnapshot(invoice, []);
    expect(frozen).toHaveLength(1);
    expect(frozen[0]?.description).toBe('Callout & Safety Test');

    // 3. Record deposit ($200.00 -> partial, Balance Due = $300.00)
    const partialDoc = await recordDocumentPayment(executor, repos, {
      documentId: invoice.id,
      paymentCents: 20000,
      nowIso: '2026-12-06T10:00:00.000Z',
    });
    expect(partialDoc.status).toBe('partial');
    expect(partialDoc.amount_paid_cents).toBe(20000);
    expect(partialDoc.total_cents - partialDoc.amount_paid_cents).toBe(30000);

    // 4. Share message & Overdue Reminder SMS formatting
    const shareMsg = buildShareDocumentMessage({
      clientName: client.name,
      docType: 'invoice',
      docNumber: partialDoc.doc_number,
      totalCents: partialDoc.total_cents,
      balanceDueCents: partialDoc.total_cents - partialDoc.amount_paid_cents,
      payId: '0412345678',
    });
    expect(shareMsg).toBe(
      'Hi Dave Builder, invoice #INV-0002 for $300.00 attached. PayID: 0412345678 (Ref: INV-0002).'
    );

    const radar = buildHomeRadarModel({
      jobs: [(await repos.jobs.getById(job.id))!],
      clients: [client],
      lineItemsByJobId: { [job.id]: await repos.lineItems.listByJobId(job.id) },
      documentsByJobId: { [job.id]: [partialDoc, quoteRes.document] },
      gstRegistered: true,
      nowMs: Date.parse('2026-12-10T10:00:00.000Z'),
    });
    expect(radar.unpaid).toHaveLength(1);
    expect(radar.unpaid[0]?.clientPhone).toBe('0411 222 333');
    expect(radar.unpaid[0]?.unpaidCents).toBe(30000);
    expect(radar.unpaid[0]?.overdueDays).toBe(4);

    const reminderMsg = buildOverdueReminderMessage({
      clientName: client.name,
      docNumber: partialDoc.doc_number,
      balanceDueCents: 30000,
      overdueDays: 4,
      payId: '0412345678',
    });
    expect(reminderMsg).toContain('INV-0002');
    expect(reminderMsg).toContain('$300.00');
    expect(reminderMsg).toContain('4 days overdue');
    expect(buildSmsUrl(client.phone, reminderMsg, 'ios')).toContain(
      'sms:0411222333&body='
    );
    expect(buildSmsUrl(client.phone, reminderMsg, 'android')).toContain(
      'sms:0411222333?body='
    );

    // 5. ATO Audit Trail Enforcement (SQLite triggers + service guard)
    await expect(
      deleteDraftDocumentOrThrow(repos, partialDoc.id)
    ).rejects.toThrow(AuditTrailViolationError);

    // Direct SQL DELETE blocked by trg_documents_block_delete_issued
    await expect(repos.documents.deleteById(partialDoc.id)).rejects.toThrow(
      /ATO audit trail/
    );

    // Direct SQL rewrite of issued total blocked by trg_documents_freeze_issued
    await expect(
      repos.documents.update(partialDoc.id, {
        subtotal_cents: 1000,
        gst_cents: 100,
        total_cents: 1100,
      })
    ).rejects.toThrow(/ATO audit trail/);

    // 6. Issue linked Credit Note CN-0003 for partial adjustment ($110.00 inc GST)
    // Net collectible balance on $500.00 invoice ($200.00 paid + $110.00 credited) becomes $190.00 (19000c).
    const cnRes = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: partialDoc.id,
      reason: 'Discount for delayed part arrival',
      creditAmountCents: 11000,
      nowIso: '2026-12-06T11:00:00.000Z',
      generateId: nextId,
    });
    expect(cnRes.creditNote.doc_type).toBe('credit_note');
    expect(cnRes.creditNote.doc_number).toBe('CN-0003');
    expect(cnRes.creditNote.related_document_id).toBe(partialDoc.id);
    expect(cnRes.creditNote.subtotal_cents).toBe(10000);
    expect(cnRes.creditNote.gst_cents).toBe(1000);
    expect(cnRes.creditNote.total_cents).toBe(11000);

    // Radar reflects net post-credit balance ($190.00 = 19000c)
    const radarAfterCredit = buildHomeRadarModel({
      jobs: [(await repos.jobs.getById(job.id))!],
      clients: [client],
      lineItemsByJobId: { [job.id]: await repos.lineItems.listByJobId(job.id) },
      documentsByJobId: {
        [job.id]: [partialDoc, cnRes.creditNote, quoteRes.document],
      },
      gstRegistered: true,
      nowMs: Date.parse('2026-12-10T10:00:00.000Z'),
    });
    expect(radarAfterCredit.totalUnpaidCents).toBe(19000);

    // Over-collecting ($300.00 > $190.00 net balance) is rejected
    await expect(
      recordDocumentPayment(executor, repos, {
        documentId: partialDoc.id,
        paymentCents: 30000,
        nowIso: '2026-12-06T11:30:00.000Z',
      })
    ).rejects.toThrow(FormValidationError);

    // Over-crediting beyond remaining uncredited invoice total ($400.00 > $390.00 uncredited) is rejected
    await expect(
      issueCreditNoteForInvoice(executor, repos, {
        invoiceId: partialDoc.id,
        reason: 'Excess credit attempt',
        creditAmountCents: 40000,
        nowIso: '2026-12-06T11:35:00.000Z',
        generateId: nextId,
      })
    ).rejects.toThrow(FormValidationError);

    // 7. Complete final net payment ($190.00 -> paid: $390.00 paid + $110.00 credited = $500.00)
    const paidDoc = await recordDocumentPayment(executor, repos, {
      documentId: partialDoc.id,
      paymentCents: 19000,
      nowIso: '2026-12-06T12:00:00.000Z',
    });
    expect(paidDoc.status).toBe('paid');
    expect(paidDoc.amount_paid_cents).toBe(39000);
    expect((await repos.jobs.getById(job.id))?.status).toBe('paid');

    // Direct SQL reduction of amount_paid_cents on issued invoice is blocked by trg_documents_freeze_issued
    await expect(
      repos.documents.update(paidDoc.id, { amount_paid_cents: 10000 })
    ).rejects.toThrow(/ATO audit trail/);

    // Deleting a Job or Client with issued documents is blocked by ON DELETE RESTRICT
    await expect(repos.jobs.deleteById(job.id)).rejects.toThrow();
    await expect(repos.clients.deleteById(client.id)).rejects.toThrow();

    // 8. Issue a second invoice INV-0004 and void it (audit-safe, sealed forever)
    const inv2 = await issueDocumentForJob(executor, repos, {
      jobId: job.id,
      docType: 'invoice',
      nowIso: '2026-12-06T13:00:00.000Z',
      generateId: nextId,
    });
    const voided = await voidIssuedDocument(executor, repos, {
      documentId: inv2.document.id,
      reason: 'Duplicate invoice issued in error',
      nowIso: '2026-12-06T13:05:00.000Z',
    });
    expect(voided.status).toBe('void');
    expect(voided.void_reason).toBe('Duplicate invoice issued in error');
    expect(await repos.documents.getById(inv2.document.id)).not.toBeNull();

    // Un-voiding OR mutating any column on a voided document is blocked by trg_documents_block_unvoid
    await expect(
      repos.documents.update(voided.id, { status: 'sent' })
    ).rejects.toThrow(/ATO audit trail/);
    await expect(
      repos.documents.update(voided.id, { void_reason: 'Tampered reason' })
    ).rejects.toThrow(/ATO audit trail/);
  });

  it('settles an unpaid invoice via a 100% full Credit Note and blocks photo deletion outside docketpad_media', async () => {
    const repos = createRepositories(executor);
    await saveOnboardingBusinessProfile(repos, {
      name: 'Rigger Co',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'rigger',
      licence_no: 'HRW-77',
      payid: '0412345678',
      bsb: '',
      acc: '',
      biometric_lock_enabled: false,
    });

    const { job, client } = await ensureJobPersistedWithClient(executor, repos, {
      existingJobId: null,
      newClient: {
        name: 'Port Logistics',
        phone: '0400 111 222',
        address: 'Berth 4',
        abn: '51824753556',
      },
      nowIso: '2026-12-06T14:00:00.000Z',
      generateId: nextId,
    });

    await addLineItemToJob(executor, repos, {
      jobId: job.id,
      input: {
        type: 'labour',
        description: 'Crane lift supervision',
        qtyInput: '2',
        unitPriceInput: '220.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-06T14:05:00.000Z',
      generateId: nextId,
    });

    const issued = await issueDocumentForJob(executor, repos, {
      jobId: job.id,
      docType: 'invoice',
      nowIso: '2026-12-06T14:10:00.000Z',
      generateId: nextId,
    });

    // Full credit note (omitting creditAmountCents credits 100% of remaining invoice)
    const fullCn = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: issued.document.id,
      reason: 'Job cancelled due to high wind stand-down',
      nowIso: '2026-12-06T14:20:00.000Z',
      generateId: nextId,
    });
    expect(fullCn.creditNote.total_cents).toBe(44000);
    expect((await repos.documents.getById(issued.document.id))?.status).toBe('paid');
    expect((await repos.jobs.getById(job.id))?.status).toBe('paid');

    const radar = buildHomeRadarModel({
      jobs: [(await repos.jobs.getById(job.id))!],
      clients: [client],
      lineItemsByJobId: { [job.id]: await repos.lineItems.listByJobId(job.id) },
      documentsByJobId: { [job.id]: await repos.documents.listByJobId(job.id) },
      gstRegistered: true,
    });
    expect(radar.totalUnpaidCents).toBe(0);
    expect(radar.unpaid).toHaveLength(0);

    // Tampered photo row pointing to SQLite DB inside documentDirectory cannot be deleted via removeSandboxedPhoto
    const docDir = `file://${tempDir}/`;
    await repos.photos.create({
      id: 'tampered-photo',
      job_id: job.id,
      file_path: `${docDir}SQLite/docketpad.db`,
      type: 'job_proof',
      include_on_pdf: false,
      caption: null,
      created_at: '2026-12-06T14:30:00.000Z',
    });

    const dummySandboxRuntime: PhotoSandboxRuntime = {
      documentDirectory: docDir,
      cacheDirectory: `${docDir}cache/`,
      generateId: nextId,
      ensureDirectoryExists: async () => undefined,
      manipulateToJpegBase64: async () => ({
        uri: '',
        width: 100,
        height: 100,
        base64: '',
      }),
      writeBase64File: async () => undefined,
      deleteFileIdempotent: async () => {
        throw new Error('Should never reach deleteFileIdempotent');
      },
    };

    await expect(
      removeSandboxedPhoto(
        repos,
        dummySandboxRuntime,
        'tampered-photo',
        '2026-12-06T14:35:00.000Z'
      )
    ).rejects.toThrow(SandboxViolationError);
  });

  it('keeps paid jobs in radar.paid, keeps jobs with unpaid invoices in radar.unpaid, caps partial credit note GST (#8), and freezes signature_path in trigger (#9)', async () => {
    const repos = createRepositories(executor);
    await saveOnboardingBusinessProfile(repos, {
      name: 'Apex Sparky Pty Ltd',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC-111',
      payid: '0412345678',
      bsb: '062-000',
      acc: '12345678',
      biometric_lock_enabled: false,
    });

    const { job, client } = await ensureJobPersistedWithClient(executor, repos, {
      existingJobId: null,
      newClient: {
        name: 'Mixed Supply Client',
        phone: '0411 222 333',
        address: '10 Test St',
        abn: '',
      },
      notes: 'Mixed GST + GST-free disbursement',
      nowIso: '2026-12-06T08:00:00.000Z',
      generateId: nextId,
    });

    // $110 taxable ($10 GST) + $550 GST-free disbursement ($0 GST) = $660 total, $10 GST
    await addLineItemToJob(executor, repos, {
      jobId: job.id,
      input: {
        type: 'labour',
        description: 'Taxable Labour',
        qtyInput: '1',
        unitPriceInput: '110.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-06T08:05:00.000Z',
      generateId: nextId,
    });
    await addLineItemToJob(executor, repos, {
      jobId: job.id,
      input: {
        type: 'allowance',
        description: 'GST-Free Council Fee',
        qtyInput: '1',
        unitPriceInput: '550.00',
        is_tax_inclusive: true,
        gst_applicable: false,
      },
      nowIso: '2026-12-06T08:06:00.000Z',
      generateId: nextId,
    });

    const issued = await issueDocumentForJob(executor, repos, {
      jobId: job.id,
      docType: 'invoice',
      nowIso: '2026-12-06T09:00:00.000Z',
      generateId: nextId,
    });
    expect(issued.document.total_cents).toBe(66000);
    expect(issued.document.gst_cents).toBe(1000);
    expect(issued.document.gst_registered).toBe(true);

    // #9: Issued invoice signature_path is frozen by trg_documents_freeze_issued
    await expect(
      repos.documents.update(issued.document.id, {
        signature_path: 'file:///sandbox/fake.png',
      })
    ).rejects.toThrow(/ATO audit trail/i);

    // #8: Issuing a $550.00 partial credit note cannot exceed the $10.00 invoice GST
    const cn1 = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: issued.document.id,
      reason: 'Refund disbursement',
      creditAmountCents: 55000,
      nowIso: '2026-12-06T10:00:00.000Z',
      generateId: nextId,
    });
    expect(cn1.creditNote.total_cents).toBe(55000);
    expect(cn1.creditNote.gst_cents).toBe(1000);
    expect(cn1.creditNote.subtotal_cents).toBe(54000);

    // Second credit note for the remaining $110.00 has $0 GST left to credit
    const cn2 = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: issued.document.id,
      reason: 'Remaining balance credit',
      creditAmountCents: 11000,
      nowIso: '2026-12-06T11:00:00.000Z',
      generateId: nextId,
    });
    expect(cn2.creditNote.total_cents).toBe(11000);
    expect(cn2.creditNote.gst_cents).toBe(0);
    expect(cn2.creditNote.subtotal_cents).toBe(11000);

    // #1: Paid job appears in radar.paid
    const paidJob = (await repos.jobs.getById(job.id))!;
    expect(paidJob.status).toBe('paid');
    const paidRadar = buildHomeRadarModel({
      jobs: [paidJob],
      clients: [client],
      lineItemsByJobId: { [job.id]: await repos.lineItems.listByJobId(job.id) },
      documentsByJobId: { [job.id]: await repos.documents.listByJobId(job.id) },
      gstRegistered: true,
    });
    expect(paidRadar.paid).toHaveLength(1);
    expect(paidRadar.paid[0]?.docNumber).toBe(issued.document.doc_number);

    // #1: If a job has status='paid' but an unpaid invoice, radar still keeps it in unpaid
    const { job: job2, client: client2 } = await ensureJobPersistedWithClient(
      executor,
      repos,
      {
        existingJobId: null,
        newClient: {
          name: 'Unpaid Guard Client',
          phone: '',
          address: '',
          abn: '',
        },
        notes: 'Test guard',
        nowIso: '2026-12-06T08:00:00.000Z',
        generateId: nextId,
      }
    );
    await addLineItemToJob(executor, repos, {
      jobId: job2.id,
      input: {
        type: 'labour',
        description: 'Work',
        qtyInput: '1',
        unitPriceInput: '220.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-06T08:05:00.000Z',
      generateId: nextId,
    });
    await issueDocumentForJob(executor, repos, {
      jobId: job2.id,
      docType: 'invoice',
      nowIso: '2026-12-06T09:00:00.000Z',
      generateId: nextId,
    });
    await repos.jobs.update(job2.id, {
      status: 'paid',
      updated_at: '2026-12-06T09:30:00.000Z',
    });
    const guardRadar = buildHomeRadarModel({
      jobs: [(await repos.jobs.getById(job2.id))!],
      clients: [client2],
      lineItemsByJobId: { [job2.id]: await repos.lineItems.listByJobId(job2.id) },
      documentsByJobId: { [job2.id]: await repos.documents.listByJobId(job2.id) },
      gstRegistered: true,
    });
    expect(guardRadar.unpaid).toHaveLength(1);
    expect(guardRadar.paid).toHaveLength(0);
    expect(guardRadar.totalUnpaidCents).toBe(22000);

    // Bug 5: Voiding an invoice with recorded payments or an active linked credit note is rejected
    const invForCredit = await repos.documents.listByJobId(job2.id);
    const activeInv = invForCredit.find((d) => d.doc_type === 'invoice')!;
    await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: activeInv.id,
      reason: 'Partial adjustment',
      creditAmountCents: 5000,
      nowIso: '2026-12-06T10:00:00.000Z',
      generateId: nextId,
    });
    await expect(
      voidIssuedDocument(executor, repos, {
        documentId: activeInv.id,
        reason: 'Attempt void after credit note',
        nowIso: '2026-12-06T10:05:00.000Z',
      })
    ).rejects.toThrow(AuditTrailViolationError);

    // Bug 9: convertQuoteToInvoice drops quote signature when line items were modified after signing
    const { job: jobMod } = await ensureJobPersistedWithClient(executor, repos, {
      existingJobId: null,
      existingClientId: client2.id,
      nowIso: '2026-12-07T08:00:00.000Z',
      generateId: nextId,
    });
    await addLineItemToJob(executor, repos, {
      jobId: jobMod.id,
      input: {
        type: 'labour',
        description: 'Original quote item',
        qtyInput: '1',
        unitPriceInput: '550.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-07T08:05:00.000Z',
      generateId: nextId,
    });
    const signedQuote = await issueDocumentForJob(executor, repos, {
      jobId: jobMod.id,
      docType: 'quote',
      signaturePath: 'file:///sandbox/docketpad_media/signatures/sig_q.png',
      nowIso: '2026-12-07T08:10:00.000Z',
      generateId: nextId,
    });
    await addLineItemToJob(executor, repos, {
      jobId: jobMod.id,
      input: {
        type: 'part',
        description: 'Added extra part after quote signed',
        qtyInput: '1',
        unitPriceInput: '220.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-07T08:15:00.000Z',
      generateId: nextId,
    });
    const convertedModified = await convertQuoteToInvoice(executor, repos, {
      quoteId: signedQuote.document.id,
      nowIso: '2026-12-07T08:20:00.000Z',
      generateId: nextId,
    });
    expect(convertedModified.invoice.signature_path).toBeNull();

    // Bug 10: Multiple partial credit notes settle exact remaining GST without rounding drift
    const partialCn1 = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: convertedModified.invoice.id,
      reason: 'Partial credit 1',
      creditAmountCents: 38500,
      nowIso: '2026-12-07T09:00:00.000Z',
      generateId: nextId,
    });
    const partialCn2 = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: convertedModified.invoice.id,
      reason: 'Final partial credit 2',
      creditAmountCents: 38500,
      nowIso: '2026-12-07T09:05:00.000Z',
      generateId: nextId,
    });
    expect(partialCn1.creditNote.gst_cents + partialCn2.creditNote.gst_cents).toBe(
      convertedModified.invoice.gst_cents
    );

    // Bug 14: Paid job with converted quote stays in Paid tab even if job.status is toggled to active
    await repos.jobs.update(jobMod.id, {
      status: 'active',
      updated_at: '2026-12-07T09:10:00.000Z',
    });
    const radarPaidGuard = buildHomeRadarModel({
      jobs: [(await repos.jobs.getById(jobMod.id))!],
      clients: [client2],
      lineItemsByJobId: { [jobMod.id]: await repos.lineItems.listByJobId(jobMod.id) },
      documentsByJobId: { [jobMod.id]: await repos.documents.listByJobId(jobMod.id) },
      gstRegistered: true,
    });
    expect(radarPaidGuard.paid).toHaveLength(1);
    expect(radarPaidGuard.quotes).toHaveLength(0);
  });

  it('reverts parent invoice and job status when voiding a credit note, allows re-invoicing after settlement, and resolves rotated iOS container media paths', async () => {
    const repos = createRepositories(executor);
    const profile = await saveOnboardingBusinessProfile(repos, {
      name: 'Southern Sparky Pty Ltd',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC-888',
      payid: '0412345678',
      bsb: '062-000',
      acc: '12345678',
      biometric_lock_enabled: false,
    });

    const { job, client } = await ensureJobPersistedWithClient(executor, repos, {
      existingJobId: null,
      newClient: {
        name: 'Harbour Civil Pty Ltd',
        phone: '0411 000 111',
        address: '12 Wharf Rd',
        abn: '51824753556',
      },
      nowIso: '2026-12-10T08:00:00.000Z',
      generateId: nextId,
    });

    await addLineItemToJob(executor, repos, {
      jobId: job.id,
      input: {
        type: 'labour',
        description: 'Switchboard repair',
        qtyInput: '1',
        unitPriceInput: '500.00',
        is_tax_inclusive: true,
        gst_applicable: true,
      },
      nowIso: '2026-12-10T08:05:00.000Z',
      generateId: nextId,
    });

    // 1. Issue $500 invoice, settle via 100% Credit Note, then void the Credit Note -> reverts to 'sent' + unpaid
    const inv1 = await issueDocumentForJob(executor, repos, {
      jobId: job.id,
      docType: 'invoice',
      nowIso: '2026-12-10T08:10:00.000Z',
      generateId: nextId,
    });
    const fullCn = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: inv1.document.id,
      reason: 'Issued credit in error',
      nowIso: '2026-12-10T08:15:00.000Z',
      generateId: nextId,
    });
    expect((await repos.documents.getById(inv1.document.id))?.status).toBe('paid');
    expect((await repos.jobs.getById(job.id))?.status).toBe('paid');

    await voidIssuedDocument(executor, repos, {
      documentId: fullCn.creditNote.id,
      reason: 'Voiding erroneous credit note',
      nowIso: '2026-12-10T08:20:00.000Z',
    });

    const revertedSent = (await repos.documents.getById(inv1.document.id))!;
    expect(revertedSent.status).toBe('sent');
    expect(revertedSent.paid_at).toBeNull();
    expect((await repos.jobs.getById(job.id))?.status).toBe('invoiced');

    const radarUnpaid = buildHomeRadarModel({
      jobs: [(await repos.jobs.getById(job.id))!],
      clients: [client],
      lineItemsByJobId: { [job.id]: await repos.lineItems.listByJobId(job.id) },
      documentsByJobId: { [job.id]: await repos.documents.listByJobId(job.id) },
      gstRegistered: true,
    });
    expect(radarUnpaid.unpaid).toHaveLength(1);
    expect(radarUnpaid.paid).toHaveLength(0);
    expect(radarUnpaid.totalUnpaidCents).toBe(50000);

    const revertedHtml = buildAtoDocumentHtml({
      profile,
      client,
      document: revertedSent,
      lines: await repos.lineItems.listByJobId(job.id),
      notes: null,
      approvedPhotos: [],
      creditedCents: 0,
    });
    expect(revertedHtml).not.toContain('PAID IN FULL');
    expect(revertedHtml).toContain('DUE');

    // 2. Record $150 deposit ('partial'), settle remaining $350 via Credit Note ('paid'), then void Credit Note -> reverts to 'partial'
    await recordDocumentPayment(executor, repos, {
      documentId: inv1.document.id,
      paymentCents: 15000,
      nowIso: '2026-12-10T09:00:00.000Z',
    });
    const balanceCn = await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: inv1.document.id,
      reason: 'Temporary credit adjustment',
      creditAmountCents: 35000,
      nowIso: '2026-12-10T09:05:00.000Z',
      generateId: nextId,
    });
    expect((await repos.documents.getById(inv1.document.id))?.status).toBe('paid');

    await voidIssuedDocument(executor, repos, {
      documentId: balanceCn.creditNote.id,
      reason: 'Revert credit adjustment',
      nowIso: '2026-12-10T09:10:00.000Z',
    });
    const revertedPartial = (await repos.documents.getById(inv1.document.id))!;
    expect(revertedPartial.status).toBe('partial');
    expect(revertedPartial.amount_paid_cents).toBe(15000);
    expect(revertedPartial.paid_at).toBeNull();
    expect((await repos.jobs.getById(job.id))?.status).toBe('invoiced');

    // Settle remaining $350 via final Credit Note and issue a replacement Invoice on the same job
    await issueCreditNoteForInvoice(executor, repos, {
      invoiceId: inv1.document.id,
      reason: 'Settle original invoice before re-billing',
      creditAmountCents: 35000,
      nowIso: '2026-12-10T09:15:00.000Z',
      generateId: nextId,
    });
    const replacementInv = await issueDocumentForJob(executor, repos, {
      jobId: job.id,
      docType: 'invoice',
      nowIso: '2026-12-10T09:20:00.000Z',
      generateId: nextId,
    });
    expect(replacementInv.document.status).toBe('sent');
    expect((await repos.jobs.getById(job.id))?.status).toBe('invoiced');

    // 3. Rotated iOS container UUID media paths resolve cleanly for overwritePhotoWithMarkup & removeSandboxedPhoto
    const currentDocPath = path.join(tempDir, 'new-container-docs');
    const jobsMediaDir = path.join(currentDocPath, 'docketpad_media', 'jobs');
    fs.mkdirSync(jobsMediaDir, { recursive: true });
    const realOldPhotoFile = path.join(jobsMediaDir, 'legacy_photo.jpg');
    const validMinimalJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xdb, 0x00, 0x43, 0x00,
      ...new Array(64).fill(0x10),
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9,
    ]);
    fs.writeFileSync(realOldPhotoFile, validMinimalJpeg);

    const staleContainerUri =
      'file:///var/mobile/Containers/Data/Application/OLD-UUID-1111/Documents/docketpad_media/jobs/legacy_photo.jpg';
    await repos.photos.create({
      id: 'photo-rotated-1',
      job_id: job.id,
      file_path: staleContainerUri,
      type: 'job_proof',
      include_on_pdf: true,
      caption: 'Before iOS update',
      created_at: '2026-12-10T08:00:00.000Z',
    });

    const newDocDirUri = `file://${currentDocPath}/`;
    const toFs = (u: string) => (u.startsWith('file://') ? u.slice(7) : u);
    const sandboxRuntime: PhotoSandboxRuntime = {
      documentDirectory: newDocDirUri,
      cacheDirectory: `file://${tempDir}/cache/`,
      generateId: nextId,
      async ensureDirectoryExists(dirUri: string) {
        fs.mkdirSync(toFs(dirUri), { recursive: true });
      },
      async manipulateToJpegBase64() {
        return {
          uri: `file://${tempDir}/cache/manip_tmp.jpg`,
          width: 400,
          height: 300,
          base64: validMinimalJpeg.toString('base64'),
        };
      },
      async writeBase64File(targetUri: string, base64: string) {
        fs.writeFileSync(toFs(targetUri), Buffer.from(base64, 'base64'));
      },
      async deleteFileIdempotent(uri: string) {
        if (fs.existsSync(toFs(uri))) {
          fs.unlinkSync(toFs(uri));
        }
      },
    };

    const markedUp = await overwritePhotoWithMarkup(repos, sandboxRuntime, {
      photoId: 'photo-rotated-1',
      flattenedUri: `file://${tempDir}/cache/flat.jpg`,
      nowIso: '2026-12-10T09:30:00.000Z',
    });
    expect(markedUp.file_path.startsWith(newDocDirUri)).toBe(true);
    expect(fs.existsSync(realOldPhotoFile)).toBe(false);
    expect(fs.existsSync(toFs(markedUp.file_path))).toBe(true);

    // Simulate another container rotation before deletion
    const secondPhotoFile = path.join(jobsMediaDir, 'legacy_photo_2.jpg');
    fs.writeFileSync(secondPhotoFile, validMinimalJpeg);
    await repos.photos.create({
      id: 'photo-rotated-2',
      job_id: job.id,
      file_path:
        'file:///var/mobile/Containers/Data/Application/OLD-UUID-2222/Documents/docketpad_media/jobs/legacy_photo_2.jpg',
      type: 'job_proof',
      include_on_pdf: true,
      caption: null,
      created_at: '2026-12-10T09:31:00.000Z',
    });
    await removeSandboxedPhoto(
      repos,
      sandboxRuntime,
      'photo-rotated-2',
      '2026-12-10T09:32:00.000Z'
    );
    expect(fs.existsSync(secondPhotoFile)).toBe(false);
    expect(await repos.photos.getById('photo-rotated-2')).toBeNull();
  });
});
