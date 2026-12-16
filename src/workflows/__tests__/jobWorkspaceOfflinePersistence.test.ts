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
  formatCentsToDollars,
  isValidAustralianAbn,
  parseDollarsToCents,
  validateBusinessProfileInput,
  validateClientInput,
  validateJobNotes,
} from '../../domain';
import {
  base64ToBytes,
  bytesToBase64,
  containsExifOrGpsSegment,
  stripJpegMetadataBytes,
} from '../../media/jpegExifStripper';
import {
  computeArrowProps,
  computeCircleProps,
  isMeaningfulMarkupDrag,
  MARKUP_RED,
} from '../../media/markup';
import {
  assertPathInsideSandbox,
  MAX_SANDBOX_IMAGE_WIDTH,
  processAndSaveToSandbox,
  SANDBOX_JPEG_QUALITY,
  SandboxViolationError,
  type PhotoSandboxRuntime,
} from '../../media/photoSandbox';
import {
  syncAppSwitcherPrivacyGuard,
  type ScreenCaptureController,
} from '../../security';
import {
  addReceiptMarkupLineItem,
  attachSandboxedPhotoToJob,
  createInlineClientAndLinkToJob,
  ensureJobPersistedWithClient,
  FormValidationError,
  overwritePhotoWithMarkup,
  setPhotoIncludeOnPdf,
  skipOnboardingBusinessProfile,
} from '../jobWorkspaceService';

const TEST_HEX_KEY = 'a1'.repeat(32);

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
    async getFirstAsync<T>(sql: string, params: readonly SqlBindScalar[]): Promise<T | null> {
      if (sql === PRAGMA_CIPHER_VERSION) {
        return { cipher_version: '4.5.6 community' } as unknown as T;
      }
      const stmt = db.prepare(sql);
      const row = stmt.get(...(params as SQLInputValue[]));
      return (row as T | undefined) ?? null;
    },
    async getAllAsync<T>(sql: string, params: readonly SqlBindScalar[]): Promise<T[]> {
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

/**
 * Constructs a valid JPEG binary containing:
 * - SOI (0xFF 0xD8)
 * - APP0 JFIF (0xFF 0xE0)
 * - APP1 EXIF with embedded GPS coordinates ("Exif\0\0...GPSLatitude...31.9505S...115.8605E")
 * - COM comment (0xFF 0xFE)
 * - SOF0 (0xFF 0xC0) + SOS (0xFF 0xDA) + scan payload + EOI (0xFF 0xD9)
 */
function buildSyntheticJpegWithExifAndGps(): Uint8Array {
  const soi = [0xff, 0xd8];
  const app0 = [
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ];
  const exifAscii = Buffer.from(
    'Exif\0\0II*\0GPSLatitude:-31.9505,GPSLongitude:115.8605',
    'ascii'
  );
  const app1Len = exifAscii.length + 2;
  const app1 = [
    0xff,
    0xe1,
    (app1Len >> 8) & 0xff,
    app1Len & 0xff,
    ...exifAscii,
  ];

  const commentAscii = Buffer.from('CameraRoll-PrivateLeakCheck', 'ascii');
  const comLen = commentAscii.length + 2;
  const com = [0xff, 0xfe, (comLen >> 8) & 0xff, comLen & 0xff, ...commentAscii];

  const sof0 = [
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
  ];
  const sosAndEoi = [0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb, 0xff, 0xd9];

  return new Uint8Array([...soi, ...app0, ...app1, ...com, ...sof0, ...sosAndEoi]);
}

function createDiskSandboxRuntime(rootDir: string): {
  runtime: PhotoSandboxRuntime;
  recordedCompressArgs: Array<{ resizeWidth: number | undefined; quality: number }>;
  deletedPaths: string[];
} {
  const docDir = path.join(rootDir, 'documents') + path.sep;
  const cacheDir = path.join(rootDir, 'cache') + path.sep;
  fs.mkdirSync(docDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  let idSeq = 0;
  const recordedCompressArgs: Array<{ resizeWidth: number | undefined; quality: number }> = [];
  const deletedPaths: string[] = [];

  const runtime: PhotoSandboxRuntime = {
    documentDirectory: docDir,
    cacheDirectory: cacheDir,
    generateId(): string {
      idSeq += 1;
      return `media-${idSeq}`;
    },
    async ensureDirectoryExists(dirUri: string): Promise<void> {
      fs.mkdirSync(dirUri, { recursive: true });
    },
    async manipulateToJpegBase64(
      sourceUri: string,
      resizeWidth: number | undefined,
      compressQuality: number
    ) {
      recordedCompressArgs.push({ resizeWidth, quality: compressQuality });
      const raw = fs.readFileSync(sourceUri);
      const tempOut = path.join(cacheDir, `manip-${recordedCompressArgs.length}.jpg`);
      fs.writeFileSync(tempOut, raw);
      const effectiveWidth =
        resizeWidth !== undefined ? Math.min(resizeWidth, MAX_SANDBOX_IMAGE_WIDTH) : 1200;
      return {
        uri: tempOut,
        width: effectiveWidth,
        height: 900,
        base64: bytesToBase64(new Uint8Array(raw)),
      };
    },
    async writeBase64File(targetUri: string, base64: string): Promise<void> {
      fs.writeFileSync(targetUri, base64ToBytes(base64));
    },
    async deleteFileIdempotent(uri: string): Promise<void> {
      deletedPaths.push(uri);
      fs.rmSync(uri, { force: true });
    },
  };

  return { runtime, recordedCompressArgs, deletedPaths };
}

describe('DocketPad Core Field UI Workflows & Offline SQLite Persistence', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docketpad-phase2-'));
    dbPath = path.join(tempDir, 'docketpad-test.db');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('enforces App-Switcher Privacy Guard on iOS and Android when biometric_lock_enabled changes', async () => {
    const calls: string[] = [];

    const sdk53Controller: ScreenCaptureController = {
      async enableAppSwitcherProtectionAsync(intensity?: number) {
        calls.push(`ios:enable:${String(intensity)}`);
      },
      async disableAppSwitcherProtectionAsync() {
        calls.push('ios:disable');
      },
      async preventScreenCaptureAsync() {
        calls.push('prevent');
      },
      async allowScreenCaptureAsync() {
        calls.push('allow');
      },
    };

    await syncAppSwitcherPrivacyGuard(true, 'ios', sdk53Controller);
    await syncAppSwitcherPrivacyGuard(false, 'ios', sdk53Controller);
    await syncAppSwitcherPrivacyGuard(true, 'android', sdk53Controller);
    await syncAppSwitcherPrivacyGuard(false, 'android', sdk53Controller);

    expect(calls).toEqual([
      'ios:enable:0.8',
      'ios:disable',
      'prevent',
      'allow',
    ]);

    // SDK 52 fallback when enableAppSwitcherProtectionAsync is absent
    const sdk52Calls: string[] = [];
    const sdk52Controller: ScreenCaptureController = {
      async preventScreenCaptureAsync() {
        sdk52Calls.push('prevent');
      },
      async allowScreenCaptureAsync() {
        sdk52Calls.push('allow');
      },
    };
    await syncAppSwitcherPrivacyGuard(true, 'ios', sdk52Controller);
    await syncAppSwitcherPrivacyGuard(false, 'ios', sdk52Controller);
    expect(sdk52Calls).toEqual(['prevent', 'allow']);
  });

  it('validates onboarding, client, notes, and integer-cent currency inputs with strict max lengths', () => {
    const badProfile = validateBusinessProfileInput({
      name: 'x'.repeat(101),
      abn: '1234',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC12345',
      payid: 'not-a-payid',
      bsb: '062000',
      acc: '',
      biometric_lock_enabled: true,
    });
    expect(badProfile.ok).toBe(false);
    if (!badProfile.ok) {
      expect(badProfile.errors.name).toBeDefined();
      expect(badProfile.errors.abn).toBeDefined();
      expect(badProfile.errors.payid).toBeDefined();
      expect(badProfile.errors.acc).toBeDefined();
    }

    const goodProfile = validateBusinessProfileInput({
      name: '  Perth Sparky Co  ',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC99881',
      payid: '0412 345 678',
      bsb: '062000',
      acc: '12345678',
      biometric_lock_enabled: true,
    });
    expect(goodProfile.ok).toBe(true);
    if (goodProfile.ok) {
      expect(goodProfile.value.abn).toBe('51824753556');
      expect(goodProfile.value.bsb).toBe('062-000');
      expect(goodProfile.value.biometric_lock_enabled).toBe(true);
    }

    const badClient = validateClientInput({
      name: '   ',
      phone: '12',
      address: 'a'.repeat(201),
      abn: '999',
    });
    expect(badClient.ok).toBe(false);

    expect(validateJobNotes('n'.repeat(4001)).ok).toBe(false);
    expect(parseDollarsToCents('129.95')).toBe(12995);
    expect(parseDollarsToCents('19.99')).toBe(1999);
    expect(parseDollarsToCents('0.00')).toBe(0);
    expect(parseDollarsToCents('-10')).toBeNull();
    // Regression: reject comma decimal typos ("12,50") instead of silently overcharging 100x ($1,250.00)
    expect(parseDollarsToCents('12,50')).toBeNull();
    expect(parseDollarsToCents('1,200.00')).toBeNull();
    expect(formatCentsToDollars(123456)).toBe('$1,234.56');

    // Regression: ATO Modulus-89 ABN checksum validation
    expect(isValidAustralianAbn('51 824 753 556')).toBe(true);
    expect(isValidAustralianAbn('51 824 753 557')).toBe(false);
    expect(isValidAustralianAbn('12 345 678 901')).toBe(false);
  });

  it('persists onboarding, job, EXIF-stripped sandbox photos, red markup, private receipts, and marked-up parts across SQLite close & reopen', async () => {
    const exec1 = createNodeSqliteExecutor(dbPath);
    await bootstrapEncryptedConnection(exec1, TEST_HEX_KEY);
    const repos1 = createRepositories(exec1);

    // 1. Skippable zero-login onboarding persists default profile
    const skipped = await skipOnboardingBusinessProfile(repos1);
    expect(skipped.trade_pack).toBe('general');

    // Update profile to GST-registered mechanic with privacy guard ON
    const profileInput = validateBusinessProfileInput({
      name: 'Outback Diesel & Rigging',
      abn: '51 824 753 556',
      gst_registered: true,
      trade_pack: 'mechanic',
      licence_no: 'MRB7742',
      payid: 'pay@outbackdiesel.com.au',
      bsb: '062-000',
      acc: '87654321',
      biometric_lock_enabled: true,
    });
    expect(profileInput.ok).toBe(true);
    if (profileInput.ok) {
      await repos1.businessProfile.upsert(profileInput.value);
    }

    // 2. Create inline Client + Job + Dictated Notes
    let seq = 0;
    const nextId = () => {
      seq += 1;
      return `id-${seq}`;
    };

    const { job, client } = await ensureJobPersistedWithClient(exec1, repos1, {
      existingJobId: null,
      newClient: {
        name: "Bazza's Earthmoving",
        phone: '0412 345 678',
        address: 'Lot 4 Great Eastern Hwy, Kalgoorlie',
        abn: '51 824 753 556',
      },
      notes: 'Replaced blown turbo hose & pressure tested intercooler.',
      status: 'active',
      nowIso: '2026-12-06T09:00:00.000Z',
      generateId: nextId,
    });

    // 3. Sandboxed Photo Capture with real EXIF + GPS + oversize width (>1600px)
    const { runtime, recordedCompressArgs } = createDiskSandboxRuntime(tempDir);
    const cachePhotoPath = path.join(runtime.cacheDirectory!, 'camera-capture.jpg');
    const exifJpeg = buildSyntheticJpegWithExifAndGps();
    expect(containsExifOrGpsSegment(exifJpeg)).toBe(true);
    fs.writeFileSync(cachePhotoPath, exifJpeg);

    // Verify sandbox containment rejects outside paths
    expect(() =>
      assertPathInsideSandbox('/tmp/public-camera-roll/leak.jpg', runtime.documentDirectory)
    ).toThrow(SandboxViolationError);

    const jobPhoto = await attachSandboxedPhotoToJob(repos1, runtime, {
      jobId: job.id,
      source: { uri: cachePhotoPath, width: 4032, height: 3024 },
      type: 'job_proof',
      includeOnPdf: true,
      nowIso: '2026-12-06T09:05:00.000Z',
    });

    // Verify compressed <=1600px @ 0.75, stored inside private sandbox, cache source deleted, EXIF/GPS gone
    expect(recordedCompressArgs[0]).toEqual({
      resizeWidth: MAX_SANDBOX_IMAGE_WIDTH,
      quality: SANDBOX_JPEG_QUALITY,
    });
    expect(jobPhoto.file_path.startsWith(runtime.documentDirectory!)).toBe(true);
    expect(fs.existsSync(cachePhotoPath)).toBe(false);

    const diskPhotoBytes = new Uint8Array(fs.readFileSync(jobPhoto.file_path));
    expect(containsExifOrGpsSegment(diskPhotoBytes)).toBe(false);
    expect(Buffer.from(diskPhotoBytes).toString('ascii')).not.toContain('GPSLatitude');
    expect(Buffer.from(diskPhotoBytes).toString('ascii')).not.toContain('CameraRoll');

    // Verify finger-draw markup geometry & overwrite flow
    expect(isMeaningfulMarkupDrag(10, 10, 80, 90)).toBe(true);
    expect(isMeaningfulMarkupDrag(10, 10, 12, 12)).toBe(false);
    const circle = computeCircleProps({
      id: 'c1',
      tool: 'circle',
      startX: 100,
      startY: 100,
      endX: 140,
      endY: 130,
      color: MARKUP_RED,
      strokeWidth: 4,
    });
    expect(circle.r).toBe(50);
    const arrow = computeArrowProps({
      id: 'a1',
      tool: 'arrow',
      startX: 20,
      startY: 20,
      endX: 120,
      endY: 20,
      color: MARKUP_RED,
      strokeWidth: 4,
    });
    expect(arrow.headPolygonPoints).toContain('120,20');

    const markupTmpUri = path.join(runtime.cacheDirectory!, 'marked-up-viewshot.jpg');
    fs.writeFileSync(markupTmpUri, buildSyntheticJpegWithExifAndGps());
    const markedPhoto = await overwritePhotoWithMarkup(repos1, runtime, {
      photoId: jobPhoto.id,
      flattenedUri: markupTmpUri,
      nowIso: '2026-12-06T09:10:00.000Z',
    });
    expect(fs.existsSync(jobPhoto.file_path)).toBe(false);
    expect(fs.existsSync(markedPhoto.file_path)).toBe(true);
    expect(
      containsExifOrGpsSegment(new Uint8Array(fs.readFileSync(markedPhoto.file_path)))
    ).toBe(false);

    // Toggle Include on PDF off & back on
    const toggledOff = await setPhotoIncludeOnPdf(repos1, markedPhoto.id, false);
    expect(toggledOff.include_on_pdf).toBe(false);
    const toggledOn = await setPhotoIncludeOnPdf(repos1, markedPhoto.id, true);
    expect(toggledOn.include_on_pdf).toBe(true);

    // 4. Snap Private Supplier Receipt (`type = 'receipt'`) & apply +20%, +25%, +30% markup
    const receiptCacheUri = path.join(runtime.cacheDirectory!, 'bursons-receipt.jpg');
    fs.writeFileSync(receiptCacheUri, exifJpeg);
    const receiptPhoto = await attachSandboxedPhotoToJob(repos1, runtime, {
      jobId: job.id,
      source: { uri: receiptCacheUri, width: 2400, height: 1800 },
      type: 'receipt',
      includeOnPdf: true, // Caller attempt must be overridden to false
      nowIso: '2026-12-06T09:15:00.000Z',
    });
    expect(receiptPhoto.type).toBe('receipt');
    expect(receiptPhoto.include_on_pdf).toBe(false);
    await expect(
      setPhotoIncludeOnPdf(repos1, receiptPhoto.id, true)
    ).rejects.toThrow(/strictly private/i);

    const part20 = await addReceiptMarkupLineItem(exec1, repos1, {
      jobId: job.id,
      costInput: '100.00',
      descriptionInput: 'Silicone Turbo Hose',
      markupPct: 20,
      isTaxInclusive: true,
      gstRegistered: true,
      nowIso: '2026-12-06T09:16:00.000Z',
      generateId: nextId,
    });
    expect(part20.cost_price_cents).toBe(10000);
    expect(part20.unit_price_cents).toBe(12000);

    const part25 = await addReceiptMarkupLineItem(exec1, repos1, {
      jobId: job.id,
      costInput: '80.00',
      descriptionInput: 'Stainless T-Bolt Clamps',
      markupPct: 25,
      isTaxInclusive: true,
      gstRegistered: true,
      nowIso: '2026-12-06T09:17:00.000Z',
      generateId: nextId,
    });
    expect(part25.unit_price_cents).toBe(10000);

    const part30 = await addReceiptMarkupLineItem(exec1, repos1, {
      jobId: job.id,
      costInput: '50.00',
      descriptionInput: '',
      markupPct: 30,
      isTaxInclusive: true,
      gstRegistered: true,
      nowIso: '2026-12-06T09:18:00.000Z',
      generateId: nextId,
    });
    expect(part30.unit_price_cents).toBe(6500);
    expect(part30.description).toBe('Supplier Parts (Receipt)');

    // Reject invalid cost input cleanly
    await expect(
      addReceiptMarkupLineItem(exec1, repos1, {
        jobId: job.id,
        costInput: '0.00',
        descriptionInput: 'Bad Part',
        markupPct: 20,
        isTaxInclusive: true,
        gstRegistered: true,
        nowIso: '2026-12-06T09:19:00.000Z',
        generateId: nextId,
      })
    ).rejects.toThrow(FormValidationError);

    // Also verify processAndSaveToSandbox rejects missing documentDirectory
    await expect(
      processAndSaveToSandbox(
        { uri: receiptCacheUri },
        { type: 'job_proof' },
        { ...runtime, documentDirectory: null }
      )
    ).rejects.toThrow(SandboxViolationError);

    await exec1.closeAsync();

    // 5. Reopen fresh SQLite connection to prove full disk persistence
    const exec2 = createNodeSqliteExecutor(dbPath);
    await bootstrapEncryptedConnection(exec2, TEST_HEX_KEY);
    const repos2 = createRepositories(exec2);

    const reloadedProfile = await repos2.businessProfile.get();
    expect(reloadedProfile?.name).toBe('Outback Diesel & Rigging');
    expect(reloadedProfile?.biometric_lock_enabled).toBe(true);

    const reloadedClient = await repos2.clients.getById(client.id);
    expect(reloadedClient?.name).toBe("Bazza's Earthmoving");

    const reloadedJob = await repos2.jobs.getById(job.id);
    expect(reloadedJob?.notes).toBe(
      'Replaced blown turbo hose & pressure tested intercooler.'
    );

    const reloadedPhotos = await repos2.photos.listByJobId(job.id);
    expect(reloadedPhotos).toHaveLength(2);
    const proof = reloadedPhotos.find((p) => p.type === 'job_proof');
    const receipt = reloadedPhotos.find((p) => p.type === 'receipt');
    expect(proof?.include_on_pdf).toBe(true);
    expect(receipt?.include_on_pdf).toBe(false);

    const reloadedItems = await repos2.lineItems.listByJobId(job.id);
    expect(reloadedItems).toHaveLength(3);
    expect(
      reloadedItems.reduce((sum, item) => sum + item.unit_price_cents, 0)
    ).toBe(28500);

    // 6. Verify Home 3-Tab Radar model with Active, Quoted, and Unpaid (overdue badge)
    await repos2.jobs.update(job.id, {
      status: 'invoiced',
      updated_at: '2026-12-01T09:00:00.000Z',
    });
    const updatedJob = (await repos2.jobs.getById(job.id))!;
    const radar = buildHomeRadarModel({
      jobs: [updatedJob],
      clients: [reloadedClient!],
      lineItemsByJobId: { [updatedJob.id]: reloadedItems },
      documentsByJobId: {
        [updatedJob.id]: [
          {
            id: 'doc-1',
            job_id: updatedJob.id,
            doc_type: 'invoice',
            doc_number: 'INV-0001',
            status: 'sent',
            subtotal_cents: 25909,
            gst_cents: 2591,
            total_cents: 28500,
            amount_paid_cents: 0,
            signature_path: null,
            issued_at: '2026-12-01T00:00:00.000Z',
            paid_at: null,
            related_document_id: null,
            lines_snapshot_json: null,
            void_reason: null,
            voided_at: null,
          },
        ],
      },
      gstRegistered: true,
      nowMs: Date.parse('2026-12-06T12:00:00.000Z'),
    });

    expect(radar.totalUnpaidCents).toBe(28500);
    expect(radar.unpaid).toHaveLength(1);
    expect(radar.unpaid[0]?.overdueDays).toBe(5);
    expect(radar.unpaid[0]?.docNumber).toBe('INV-0001');

    // Regression: settled ('paid') invoice on a job with status='invoiced' must NOT double-count as unpaid
    const settledRadar = buildHomeRadarModel({
      jobs: [updatedJob],
      clients: [reloadedClient!],
      lineItemsByJobId: { [updatedJob.id]: reloadedItems },
      documentsByJobId: {
        [updatedJob.id]: [
          {
            id: 'doc-1',
            job_id: updatedJob.id,
            doc_type: 'invoice',
            doc_number: 'INV-0001',
            status: 'paid',
            subtotal_cents: 25909,
            gst_cents: 2591,
            total_cents: 28500,
            amount_paid_cents: 28500,
            signature_path: null,
            issued_at: '2026-12-01T00:00:00.000Z',
            paid_at: '2026-12-05T00:00:00.000Z',
            related_document_id: null,
            lines_snapshot_json: null,
            void_reason: null,
            voided_at: null,
          },
        ],
      },
      gstRegistered: true,
      nowMs: Date.parse('2026-12-06T12:00:00.000Z'),
    });
    expect(settledRadar.totalUnpaidCents).toBe(0);
    expect(settledRadar.unpaid).toHaveLength(0);

    // Regression: atomic inline client creation & relink on existing job creates zero phantom jobs
    const newLinkedClient = await createInlineClientAndLinkToJob(exec2, repos2, {
      jobId: updatedJob.id,
      newClient: {
        name: 'Kalgoorlie Crane Hire',
        phone: '0499 888 777',
        address: '88 Boulder Rd',
        abn: '51 824 753 556',
      },
      nowIso: '2026-12-06T12:05:00.000Z',
      generateId: () => 'client-relinked-1',
    });
    const relinkedJob = await repos2.jobs.getById(updatedJob.id);
    expect(relinkedJob?.client_id).toBe(newLinkedClient.id);
    const activeJobsCount = (await repos2.jobs.listByStatus('active')).length;
    expect(activeJobsCount).toBe(0);

    // Regression: rollback newly written sandbox photo file when SQLite foreign-key insert fails
    const orphanCacheUri = path.join(runtime.cacheDirectory!, 'orphan-check.jpg');
    fs.writeFileSync(orphanCacheUri, exifJpeg);
    const docMediaJobsDir = path.join(runtime.documentDirectory!, 'docketpad_media', 'jobs');
    const filesBeforeFailure = fs.readdirSync(docMediaJobsDir);
    await expect(
      attachSandboxedPhotoToJob(repos2, runtime, {
        jobId: 'non-existent-job-fk',
        source: { uri: orphanCacheUri, width: 1200, height: 900 },
        type: 'job_proof',
        nowIso: '2026-12-06T12:10:00.000Z',
      })
    ).rejects.toThrow();
    const filesAfterFailure = fs.readdirSync(docMediaJobsDir);
    expect(filesAfterFailure).toEqual(filesBeforeFailure);

    await exec2.closeAsync();
  });

  it('strips mid-stream APP1 EXIF/GPS between progressive JPEG scans and truncates post-EOI Motion Photo trailers', () => {
    const soi = [0xff, 0xd8];
    const sof2 = [
      0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
    ];
    // Scan 1 with byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0 inside entropy stream
    const sos1 = [
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00,
      0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56,
    ];
    // Mid-stream APP1 EXIF/GPS hidden between progressive scans!
    const midStreamExifPayload = Buffer.from('Exif\0\0HiddenInterScanGPS:-33.8688,151.2093', 'ascii');
    const midLen = midStreamExifPayload.length + 2;
    const midStreamApp1 = [
      0xff, 0xe1, (midLen >> 8) & 0xff, midLen & 0xff, ...midStreamExifPayload,
    ];
    // Scan 2 followed by EOI (0xFF 0xD9) + appended Motion Photo GPS trailer after EOI
    const sos2AndEoi = [
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x01, 0x3f, 0x00,
      0x78, 0x9a,
      0xff, 0xd9,
    ];
    const postEoiTrailer = Buffer.from('MotionPhotoTrailerGPS:LeakDataAfterEOI', 'ascii');

    const progressiveJpeg = new Uint8Array([
      ...soi,
      ...sof2,
      ...sos1,
      ...midStreamApp1,
      ...sos2AndEoi,
      ...postEoiTrailer,
    ]);

    expect(containsExifOrGpsSegment(progressiveJpeg)).toBe(true);

    const stripped = stripJpegMetadataBytes(progressiveJpeg);
    expect(containsExifOrGpsSegment(stripped)).toBe(false);

    const asciiView = Buffer.from(stripped).toString('ascii');
    expect(asciiView).not.toContain('HiddenInterScanGPS');
    expect(asciiView).not.toContain('MotionPhotoTrailerGPS');
    // Ends cleanly with EOI (0xFF 0xD9) and preserves byte-stuffed 0xFF 0x00 scan data
    expect(stripped[stripped.length - 2]).toBe(0xff);
    expect(stripped[stripped.length - 1]).toBe(0xd9);
    expect(Buffer.from(stripped).includes(Buffer.from([0x12, 0xff, 0x00, 0x34]))).toBe(true);
  });

  it('preserves APP2 (ICC color profile) and APP14 (Adobe color transform) while stripping APP1 EXIF/GPS', () => {
    const soi = [0xff, 0xd8];
    const app1Exif = [0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
    const app2Icc = [0xff, 0xe2, 0x00, 0x06, 0x49, 0x43, 0x43, 0x00];
    const app14Adobe = [0xff, 0xee, 0x00, 0x05, 0x41, 0x64, 0x6f];
    const eoi = [0xff, 0xd9];

    const jpeg = new Uint8Array([
      ...soi,
      ...app1Exif,
      ...app2Icc,
      ...app14Adobe,
      ...eoi,
    ]);
    expect(containsExifOrGpsSegment(jpeg)).toBe(true);

    const stripped = stripJpegMetadataBytes(jpeg);
    expect(containsExifOrGpsSegment(stripped)).toBe(false);
    expect(Buffer.from(stripped).includes(Buffer.from(app2Icc))).toBe(true);
    expect(Buffer.from(stripped).includes(Buffer.from(app14Adobe))).toBe(true);
    expect(Buffer.from(stripped).includes(Buffer.from(app1Exif))).toBe(false);
  });

  it('requires an 11-digit ABN when gst_registered is true (Bug 6) and converts Ex-GST receipt cost to Inc-GST for BAS tracking (Bug 5)', async () => {
    const missingAbnResult = validateBusinessProfileInput({
      name: 'GST Sparky Pty Ltd',
      abn: '',
      gst_registered: true,
      trade_pack: 'sparky',
      licence_no: 'EC-123',
      payid: '',
      bsb: '',
      acc: '',
      biometric_lock_enabled: false,
    });
    expect(missingAbnResult.ok).toBe(false);
    if (!missingAbnResult.ok) {
      expect(missingAbnResult.errors.abn).toBeDefined();
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docketpad-exgst-'));
    const exec2 = createNodeSqliteExecutor(path.join(tempDir, 'docketpad.db'));
    await bootstrapEncryptedConnection(exec2, TEST_HEX_KEY);

    const repos = createRepositories(exec2);
    const { job } = await ensureJobPersistedWithClient(exec2, repos, {
      existingJobId: null,
      newClient: {
        name: 'Ex-GST Receipt Client',
        phone: '',
        address: '',
        abn: '',
      },
      nowIso: '2026-12-10T01:00:00.000Z',
      generateId: () => 'job-exgst-1',
    });

    const exGstItem = await addReceiptMarkupLineItem(exec2, repos, {
      jobId: job.id,
      costInput: '100.00',
      descriptionInput: 'Ex-GST Wholesale Part',
      markupPct: 20,
      isTaxInclusive: false,
      gstRegistered: true,
      nowIso: '2026-12-10T01:05:00.000Z',
      generateId: () => 'li-exgst-1',
    });
    expect(exGstItem.unit_price_cents).toBe(12000);
    // Stored cost_price_cents is normalised to Inc-GST ($110.00) so BAS extracts $10.00 GST paid
    expect(exGstItem.cost_price_cents).toBe(11000);
    await exec2.closeAsync();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
});
