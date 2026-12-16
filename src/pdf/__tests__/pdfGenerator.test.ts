/// <reference types="node" />
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { BusinessProfile, Client, LineItem, Photo } from '../../db';
import {
  assertPathInsideSandbox,
  SandboxViolationError,
} from '../../media/photoSandbox';
import {
  assertPathInsideExportCache,
  BACKGROUND_SHARE_GRACE_MS,
  buildExportPdfPath,
  getExportCacheDir,
  markShareHandoffStarted,
  purgeExportCache,
  registerActiveExportStagingDir,
  resetShareHandoffState,
  unregisterActiveExportStagingDir,
  type ExportCacheFileSystem,
} from '../../security';
import {
  assertPhotoAllowedOnPdf,
  buildAtoDocumentHtml,
  escapeHtml,
  escapeHtmlMultiline,
  generateDocumentPdf,
  isPhotoAllowedOnPdf,
  PDF_STRICT_CSP,
  PdfReceiptExclusionError,
  type PdfGeneratorRuntime,
} from '../index';

function createRealDiskExportCacheFs(cacheDirUri: string): ExportCacheFileSystem {
  const toFsPath = (uri: string) =>
    uri.startsWith('file://')
      ? decodeURIComponent(uri.slice('file://'.length))
      : uri;

  return {
    cacheDirectory: cacheDirUri,
    async ensureDirectoryExists(dirUri: string): Promise<void> {
      fs.mkdirSync(toFsPath(dirUri), { recursive: true });
    },
    async directoryExists(dirUri: string): Promise<boolean> {
      const p = toFsPath(dirUri);
      return fs.existsSync(p) && fs.statSync(p).isDirectory();
    },
    async listDirectoryFiles(dirUri: string) {
      const p = toFsPath(dirUri);
      if (!fs.existsSync(p)) {
        return [];
      }
      const normDir = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
      const names = fs.readdirSync(p);
      return names
        .map((name) => {
          const full = path.join(p, name);
          const stat = fs.statSync(full);
          if (!stat.isFile()) {
            return null;
          }
          return {
            name,
            uri: `${normDir}${name}`,
            modificationTimeMs: stat.mtimeMs,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
    },
    async deleteFileIdempotent(uri: string): Promise<void> {
      const p = toFsPath(uri);
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    },
  };
}

function makeBaseProfile(overrides: Partial<BusinessProfile> = {}): BusinessProfile {
  return {
    name: 'Outback Sparky Pty Ltd',
    abn: '51824753556',
    gst_registered: true,
    trade_pack: 'sparky',
    licence_no: 'EC-99881',
    payid: 'accounts@outbacksparky.com.au',
    bsb: '066-100',
    acc: '10445566',
    logo_path: null,
    next_invoice_num: 12,
    default_markup_pct: 25,
    biometric_lock_enabled: false,
    ...overrides,
  };
}

function makeBaseClient(overrides: Partial<Client> = {}): Client {
  return {
    id: 'client-1',
    name: "Jimbo's Civil Pty Ltd",
    phone: '0412 345 678',
    email: 'jimbo@civil.com.au',
    abn: '51824753556',
    address: '14 Industrial Dr, Welshpool WA 6106',
    ...overrides,
  };
}

function makeLineItem(overrides: Partial<LineItem> = {}): LineItem {
  return {
    id: 'li-1',
    job_id: 'job-1',
    type: 'labour',
    description: 'Main Switchboard Replacement',
    qty: 2,
    unit_price_cents: 15000,
    is_tax_inclusive: true,
    gst_applicable: true,
    cost_price_cents: null,
    ...overrides,
  };
}

describe('Zero-Trust On-Device ATO PDF Engine & Export Cache Purge', () => {
  let tempRoot: string;
  let docDirUri: string;
  let cacheDirUri: string;

  beforeEach(() => {
    resetShareHandoffState();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docketpad-pdf-test-'));
    const docDirPath = path.join(tempRoot, 'documents');
    const cacheDirPath = path.join(tempRoot, 'cache');
    fs.mkdirSync(path.join(docDirPath, 'docketpad_media', 'jobs'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(docDirPath, 'docketpad_media', 'receipts'), {
      recursive: true,
    });
    fs.mkdirSync(cacheDirPath, { recursive: true });
    docDirUri = `file://${docDirPath}/`;
    cacheDirUri = `file://${cacheDirPath}/`;
  });

  afterEach(() => {
    resetShareHandoffState();
    jest.restoreAllMocks();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe('1. Zero-Trust escapeHtml() & CSP Injection Hardening', () => {
    it('neutralizes <script>, <img src="file:///...">, quotes, backticks, and HTML tags', () => {
      const payload =
        `<script>alert('xss')</script><img src="file:///etc/passwd" onerror="fetch('https://evil.test')">&\`"`;
      const escaped = escapeHtml(payload);

      expect(escaped).not.toContain('<script>');
      expect(escaped).not.toContain('<img');
      expect(escaped).not.toContain('>');
      expect(escaped).not.toContain('"');
      expect(escaped).not.toContain("'");
      expect(escaped).not.toContain('`');
      expect(escaped).toBe(
        '&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;&lt;img src=&quot;file:///etc/passwd&quot; onerror=&quot;fetch(&#39;https://evil.test&#39;)&quot;&gt;&amp;&#96;&quot;'
      );

      const multiline = escapeHtmlMultiline('Line 1\n<script>bad</script>');
      expect(multiline).toBe('Line 1<br />&lt;script&gt;bad&lt;/script&gt;');

      // Strips Unicode RLO/bidi-override visual spoofing & control characters
      expect(escapeHtml('Acc \u202E87654321\u202C\u0007')).toBe('Acc 87654321');
    });

    it('escapes EVERY user-entered field in PDF HTML and enforces strict CSP with zero external URLs', () => {
      const xssScript = `<script>alert("owned")</script>`;
      const fileProbeImg = `<img src="file:///etc/shadow" />`;
      const svgOnload = `<svg onload='alert(1)'>`;

      const html = buildAtoDocumentHtml({
        profile: makeBaseProfile({
          name: `Bob's ${xssScript}`,
          licence_no: `LIC-${fileProbeImg}`,
          payid: `pay${svgOnload}@test.au`,
          bsb: `062-${xssScript}`,
          acc: `123456${fileProbeImg}`,
        }),
        client: makeBaseClient({
          name: `Client ${fileProbeImg}`,
          phone: `0400${xssScript}`,
          email: `a@b.com${svgOnload}`,
          address: `10 Road <iframe src="https://evil.example">`,
        }),
        document: {
          doc_type: 'invoice',
          doc_number: `INV-${xssScript}`,
          status: 'void',
          amount_paid_cents: 5000,
          issued_at: '2026-12-06T10:00:00.000Z',
          paid_at: null,
          void_reason: `Reason ${fileProbeImg}`,
        },
        lines: [
          makeLineItem({
            description: `Switch ${xssScript} & ${fileProbeImg}`,
          }),
        ],
        notes: `Notes line 1\n${fileProbeImg}\n${xssScript}`,
        approvedPhotos: [
          {
            id: 'p1',
            dataUri: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
            caption: `Before ${fileProbeImg} ${xssScript}`,
          },
        ],
      });

      expect(html).toContain(
        `<meta http-equiv="Content-Security-Policy" content="${PDF_STRICT_CSP}" />`
      );
      expect(html).not.toContain('<script');
      expect(html).not.toContain('<img src="file://');
      expect(html).not.toContain('<svg');
      expect(html).not.toContain('<iframe');
      expect(html).not.toContain('src="http://');
      expect(html).not.toContain('src="https://');
      expect(html).toContain('&lt;script&gt;alert(&quot;owned&quot;)&lt;/script&gt;');
      expect(html).toContain('&lt;img src=&quot;file:///etc/shadow&quot; /&gt;');
      expect(html).toContain('&lt;iframe src=&quot;https://evil.example&quot;&gt;');
      expect(html).toContain('VOID DOCUMENT');

      // Clean template itself has zero http://, https://, file://, <link, <script, or @import
      const cleanHtml = buildAtoDocumentHtml({
        profile: makeBaseProfile(),
        client: makeBaseClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0001',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-06T10:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        lines: [makeLineItem()],
        notes: 'Standard install',
        approvedPhotos: [],
      });
      expect(cleanHtml).not.toContain('http://');
      expect(cleanHtml).not.toContain('https://');
      expect(cleanHtml).not.toContain('file://');
      expect(cleanHtml).not.toContain('<link');
      expect(cleanHtml).not.toContain('<script');
      expect(cleanHtml).not.toContain('@import');
    });

    it('rejects non-data image URIs in buildAtoDocumentHtml under strict CSP', () => {
      expect(() =>
        buildAtoDocumentHtml({
          profile: makeBaseProfile(),
          client: makeBaseClient(),
          document: {
            doc_type: 'invoice',
            doc_number: 'INV-0001',
            status: 'sent',
            amount_paid_cents: 0,
            issued_at: '2026-12-06T10:00:00.000Z',
            paid_at: null,
            void_reason: null,
          },
          lines: [makeLineItem()],
          notes: null,
          approvedPhotos: [
            {
              id: 'bad-photo',
              dataUri: 'file:///etc/passwd',
              caption: 'Bad',
            },
          ],
        })
      ).toThrow(SandboxViolationError);
    });
  });

  describe('2. Hard Receipt Exclusion Gate & Sandbox Enforcement', () => {
    it('rejects type === "receipt", include_on_pdf === false, and paths outside sandbox', () => {
      const validJobProofPath = `${docDirUri}docketpad_media/jobs/proof1.jpg`;

      const receiptPhoto: Photo = {
        id: 'ph-receipt',
        job_id: 'job-1',
        file_path: validJobProofPath,
        type: 'receipt',
        include_on_pdf: true, // Even if somehow flagged true, MUST still be rejected!
        caption: 'Bunnings Receipt',
        created_at: '2026-12-06T00:00:00.000Z',
      };
      expect(() =>
        assertPhotoAllowedOnPdf(receiptPhoto, docDirUri)
      ).toThrow(PdfReceiptExclusionError);
      expect(isPhotoAllowedOnPdf(receiptPhoto, docDirUri)).toEqual({
        allowed: false,
        reason: 'receipt',
      });

      const unapprovedJobProof: Photo = {
        id: 'ph-unapproved',
        job_id: 'job-1',
        file_path: validJobProofPath,
        type: 'job_proof',
        include_on_pdf: false,
        caption: 'Internal Shot',
        created_at: '2026-12-06T00:00:00.000Z',
      };
      expect(() =>
        assertPhotoAllowedOnPdf(unapprovedJobProof, docDirUri)
      ).toThrow(PdfReceiptExclusionError);
      expect(isPhotoAllowedOnPdf(unapprovedJobProof, docDirUri)).toEqual({
        allowed: false,
        reason: 'not_included',
      });

      const outsidePaths = [
        'file:///etc/passwd',
        `${docDirUri}../secret.jpg`,
        `${docDirUri}%2e%2e/secret.jpg`,
        `${docDirUri}%252e%252e/secret.jpg`,
        `${docDirUri}docketpad_media/jobs/proof.jpg?leak=1`,
        `${docDirUri}SQLite/docketpad.db`,
        `${docDirUri}docketpad_media/jobs/not_an_image.sqlite`,
        'file:///var/mobile/DCIM/IMG_0001.jpg',
        `${docDirUri}docketpad_media/jobs/bad\\path.jpg`,
      ];

      for (const badPath of outsidePaths) {
        const badPhoto: Photo = {
          id: 'ph-outside',
          job_id: 'job-1',
          file_path: badPath,
          type: 'job_proof',
          include_on_pdf: true,
          caption: 'Escape',
          created_at: '2026-12-06T00:00:00.000Z',
        };
        expect(() => assertPhotoAllowedOnPdf(badPhoto, docDirUri)).toThrow(
          SandboxViolationError
        );
        expect(isPhotoAllowedOnPdf(badPhoto, docDirUri)).toEqual({
          allowed: false,
          reason: 'outside_sandbox',
        });
      }

      // Defense-in-depth: job_proof pointing inside /receipts/ is also blocked
      const disguisedReceipt: Photo = {
        id: 'ph-disguised',
        job_id: 'job-1',
        file_path: `${docDirUri}docketpad_media/receipts/r1.jpg`,
        type: 'job_proof',
        include_on_pdf: true,
        caption: 'Disguised',
        created_at: '2026-12-06T00:00:00.000Z',
      };
      expect(() =>
        assertPhotoAllowedOnPdf(disguisedReceipt, docDirUri)
      ).toThrow(PdfReceiptExclusionError);

      // Valid sandboxed job_proof with include_on_pdf === true passes
      const approvedPhoto: Photo = {
        id: 'ph-ok',
        job_id: 'job-1',
        file_path: validJobProofPath,
        type: 'job_proof',
        include_on_pdf: true,
        caption: 'Before',
        created_at: '2026-12-06T00:00:00.000Z',
      };
      expect(() =>
        assertPhotoAllowedOnPdf(approvedPhoto, docDirUri)
      ).not.toThrow();
      expect(isPhotoAllowedOnPdf(approvedPhoto, docDirUri)).toEqual({
        allowed: true,
      });
    });

    it('never reads receipt or unapproved photos from disk during PDF generation', async () => {
      const readCalls: string[] = [];
      const approvedPath = `${docDirUri}docketpad_media/jobs/approved.jpg`;
      const unapprovedPath = `${docDirUri}docketpad_media/jobs/unapproved.jpg`;
      const receiptPath = `${docDirUri}docketpad_media/receipts/receipt.jpg`;

      const toFs = (u: string) => u.slice('file://'.length);
      fs.writeFileSync(toFs(approvedPath), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(toFs(unapprovedPath), Buffer.from('UNAPPROVED'));
      fs.writeFileSync(toFs(receiptPath), Buffer.from('SECRET_RECEIPT'));

      const exportFs = createRealDiskExportCacheFs(cacheDirUri);
      const runtime: PdfGeneratorRuntime = {
        documentDirectory: docDirUri,
        exportCacheFs: exportFs,
        generateToken: () => 'tok123',
        async readFileAsBase64(uri: string): Promise<string> {
          readCalls.push(uri);
          return fs.readFileSync(toFs(uri)).toString('base64');
        },
        async printHtmlToPdfFile(html: string) {
          const tempPrinted = path.join(tempRoot, 'printed_temp.pdf');
          fs.writeFileSync(tempPrinted, `%PDF-1.4\n<!-- ${html.length} -->`);
          return { uri: `file://${tempPrinted}` };
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteFileIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.unlinkSync(toFs(uri));
          }
        },
      };

      const result = await generateDocumentPdf(
        {
          profile: makeBaseProfile(),
          client: makeBaseClient(),
          document: {
            doc_type: 'invoice',
            doc_number: 'INV-0042',
            status: 'sent',
            amount_paid_cents: 0,
            signature_path: null,
            issued_at: '2026-12-06T09:00:00.000Z',
            paid_at: null,
            void_reason: null,
          },
          lines: [makeLineItem()],
          notes: 'Checked main breaker',
          photos: [
            {
              id: 'p-ok',
              job_id: 'job-1',
              file_path: approvedPath,
              type: 'job_proof',
              include_on_pdf: true,
              caption: 'New Switchboard',
              created_at: '2026-12-06T08:00:00.000Z',
            },
            {
              id: 'p-skip',
              job_id: 'job-1',
              file_path: unapprovedPath,
              type: 'job_proof',
              include_on_pdf: false,
              caption: 'Hidden',
              created_at: '2026-12-06T08:01:00.000Z',
            },
            {
              id: 'p-rec',
              job_id: 'job-1',
              file_path: receiptPath,
              type: 'receipt',
              include_on_pdf: true,
              caption: 'Wholesale Receipt',
              created_at: '2026-12-06T08:02:00.000Z',
            },
          ],
        },
        runtime
      );

      expect(result.approvedPhotoCount).toBe(1);
      expect(result.rejectedPhotoCount).toBe(2);
      expect(readCalls).toEqual([approvedPath]);
      expect(result.html).toContain('New Switchboard');
      expect(result.html).not.toContain('Wholesale Receipt');
      expect(result.html).not.toContain('Hidden');
    });
  });

  describe('3. Offline PDF Generation (Zero Internet) & ATO Layout Completeness', () => {
    it('generates an A4 PDF 100% offline with base64 logo, signature, 2-up photo grid, PayID/BSB, and balance due', async () => {
      // Simulate complete offline environment: any network fetch throws immediately.
      (globalThis as { fetch?: unknown }).fetch = () => {
        throw new Error('OFFLINE_MODE_NO_NETWORK_ALLOWED');
      };

      const toFs = (u: string) => u.slice('file://'.length);
      const logoPath = `${docDirUri}docketpad_media/logo.png`;
      const sigPath = `${docDirUri}docketpad_media/sig.png`;
      const beforePath = `${docDirUri}docketpad_media/jobs/before.jpg`;
      const afterPath = `${docDirUri}docketpad_media/jobs/after.jpg`;

      fs.writeFileSync(toFs(logoPath), Buffer.from('PNG_LOGO'));
      fs.writeFileSync(toFs(sigPath), Buffer.from('PNG_SIG'));
      fs.writeFileSync(toFs(beforePath), Buffer.from('JPG_BEFORE'));
      fs.writeFileSync(toFs(afterPath), Buffer.from('JPG_AFTER'));

      const exportFs = createRealDiskExportCacheFs(cacheDirUri);
      const runtime: PdfGeneratorRuntime = {
        documentDirectory: docDirUri,
        exportCacheFs: exportFs,
        generateToken: () => 'offline01',
        async readFileAsBase64(uri: string) {
          return fs.readFileSync(toFs(uri)).toString('base64');
        },
        async printHtmlToPdfFile(html: string) {
          const tmp = path.join(tempRoot, 'expo_print_tmp.pdf');
          fs.writeFileSync(tmp, `%PDF-1.4\n${html}`);
          return { uri: `file://${tmp}` };
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteFileIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.unlinkSync(toFs(uri));
          }
        },
      };

      const result = await generateDocumentPdf(
        {
          profile: makeBaseProfile({
            gst_registered: true,
            logo_path: logoPath,
          }),
          client: makeBaseClient(),
          document: {
            doc_type: 'invoice',
            doc_number: 'INV-0099',
            status: 'partial',
            amount_paid_cents: 10000,
            signature_path: sigPath,
            issued_at: '2026-12-06T10:00:00.000Z',
            paid_at: null,
            void_reason: null,
          },
          lines: [
            makeLineItem({
              qty: 2,
              unit_price_cents: 15000,
              is_tax_inclusive: true,
              gst_applicable: true,
            }),
          ],
          notes: 'Replaced 3-phase main switch',
          photos: [
            {
              id: 'b1',
              job_id: 'job-1',
              file_path: beforePath,
              type: 'job_proof',
              include_on_pdf: true,
              caption: 'Before',
              created_at: '2026-12-06T09:00:00.000Z',
            },
            {
              id: 'a1',
              job_id: 'job-1',
              file_path: afterPath,
              type: 'job_proof',
              include_on_pdf: true,
              caption: 'After',
              created_at: '2026-12-06T09:30:00.000Z',
            },
          ],
        },
        runtime
      );

      // Written strictly to <cacheDirectory>/exports/ and still exists after generation
      expect(result.fileUri.startsWith(getExportCacheDir(cacheDirUri))).toBe(true);
      expect(fs.existsSync(toFs(result.fileUri))).toBe(true);
      expect(result.approvedPhotoCount).toBe(2);

      // ATO & Layout assertions
      expect(result.html).toContain('TAX INVOICE');
      expect(result.html).toContain('#INV-0099');
      expect(result.html).toContain('51 824 753 556');
      expect(result.html).toContain('EC-99881');
      expect(result.html).toContain('accounts@outbacksparky.com.au');
      expect(result.html).toContain('066-100');
      expect(result.html).toContain('10445566');
      expect(result.html).toContain('Amount Paid');
      expect(result.html).toContain('$100.00');
      expect(result.html).toContain('BALANCE DUE');
      expect(result.html).toContain('$200.00');
      expect(result.html).toContain('data:image/png;base64,');
      expect(result.html).toContain('data:image/jpeg;base64,');
      expect(result.html).toContain('BEFORE &amp; AFTER PHOTO PROOF');

      // Non-GST-registered business outputs INVOICE (never TAX INVOICE)
      const nonGstHtml = buildAtoDocumentHtml({
        profile: makeBaseProfile({ gst_registered: false }),
        client: makeBaseClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0100',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-06T10:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        lines: [makeLineItem()],
        notes: null,
        approvedPhotos: [],
      });
      expect(nonGstHtml).toContain('>INVOICE<');
      expect(nonGstHtml).not.toContain('TAX INVOICE');
      expect(nonGstHtml).toContain('$0.00');

      // Frozen tax-regime check: an issued GST Tax Invoice preserves TAX INVOICE & frozen totals
      // even if BusinessProfile.gst_registered is toggled OFF months later.
      const historicalTaxInvoiceHtml = buildAtoDocumentHtml({
        profile: makeBaseProfile({ gst_registered: false }),
        client: makeBaseClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0055',
          status: 'partial',
          subtotal_cents: 27273,
          gst_cents: 2727,
          total_cents: 30000,
          amount_paid_cents: 10000,
          issued_at: '2026-06-01T10:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        creditedCents: 5000,
        lines: [makeLineItem()],
        notes: null,
        approvedPhotos: [],
      });
      expect(historicalTaxInvoiceHtml).toContain('>TAX INVOICE<');
      expect(historicalTaxInvoiceHtml).toContain('$27.27');
      expect(historicalTaxInvoiceHtml).toContain('Credited');
      expect(historicalTaxInvoiceHtml).toContain('-$50.00');
      expect(historicalTaxInvoiceHtml).toContain('$150.00'); // $300 - $100 paid - $50 credited = $150 balance due
    });
  });

  describe('4. Temp Export Cache Auto-Purge (/exports/)', () => {
    it('sweeps stale PDFs on cold launch and pre-export, while respecting active share grace on background', async () => {
      const exportFs = createRealDiskExportCacheFs(cacheDirUri);
      const exportsDir = getExportCacheDir(cacheDirUri);
      await exportFs.ensureDirectoryExists(exportsDir);
      const toFs = (u: string) => u.slice('file://'.length);

      const stalePdf = buildExportPdfPath(cacheDirUri, 'INV-0001', 'stale01');
      const freshPdf = buildExportPdfPath(cacheDirUri, 'INV-0002', 'fresh02');
      fs.writeFileSync(toFs(stalePdf), '%PDF-1.4 stale');
      fs.writeFileSync(toFs(freshPdf), '%PDF-1.4 fresh');

      const nowMs = Date.now();
      // Set stalePdf mtime to 2 minutes ago
      const staleSec = (nowMs - 120_000) / 1000;
      fs.utimesSync(toFs(stalePdf), staleSec, staleSec);
      const freshSec = (nowMs - 5_000) / 1000;
      fs.utimesSync(toFs(freshPdf), freshSec, freshSec);

      // Background sweep right after Sharing.shareAsync() starts keeps freshPdf (< 60s)
      // so Android WhatsApp/Gmail can read it, while still purging stalePdf!
      markShareHandoffStarted(nowMs - 2_000);
      const bgRes = await purgeExportCache(exportFs, {
        nowMs,
        respectActiveShareGrace: true,
      });
      expect(bgRes.sweptCount).toBe(1);
      expect(fs.existsSync(toFs(stalePdf))).toBe(false);
      expect(fs.existsSync(toFs(freshPdf))).toBe(true);

      // Once grace window expires or on cold app launch / pre-export, freshPdf and orphaned Print/*.pdf are purged
      const printScratchDir = `${cacheDirUri}Print/`;
      await exportFs.ensureDirectoryExists(printScratchDir);
      const orphanPrintPdf = `${printScratchDir}orphan_expo_print.pdf`;
      fs.writeFileSync(toFs(orphanPrintPdf), '%PDF-1.4 orphan');

      const coldRes = await purgeExportCache(exportFs, {
        nowMs: nowMs + BACKGROUND_SHARE_GRACE_MS + 1000,
        respectActiveShareGrace: false,
      });
      expect(coldRes.sweptCount).toBe(2);
      expect(fs.existsSync(toFs(freshPdf))).toBe(false);
      expect(fs.existsSync(toFs(orphanPrintPdf))).toBe(false);
    });

    it('rejects export paths escaping /exports/', () => {
      expect(() =>
        assertPathInsideExportCache(
          `${cacheDirUri}exports/../other.pdf`,
          cacheDirUri
        )
      ).toThrow(SandboxViolationError);
      expect(() =>
        assertPathInsideExportCache(`${cacheDirUri}outside.pdf`, cacheDirUri)
      ).toThrow(SandboxViolationError);
    });

    it('skips active registered BAS staging folders and unrelated directories, while sweeping orphaned BAS staging folders', async () => {
      const deletedUris: string[] = [];
      const mockFs: ExportCacheFileSystem = {
        cacheDirectory: cacheDirUri,
        ensureDirectoryExists: async () => undefined,
        directoryExists: async () => true,
        listDirectoryFiles: async (dirUri) => [
          {
            name: 'docketpad_bas_stage_xyz',
            uri: `${dirUri}docketpad_bas_stage_xyz/`,
            isDirectory: true,
            modificationTimeMs: Date.now() - 120_000,
          },
          {
            name: 'unrelated_folder',
            uri: `${dirUri}unrelated_folder/`,
            isDirectory: true,
            modificationTimeMs: Date.now() - 120_000,
          },
        ],
        deleteFileIdempotent: async (uri) => {
          deletedUris.push(uri);
        },
      };

      // 1. While registered as active in-flight, docketpad_bas_stage_xyz is skipped
      registerActiveExportStagingDir('docketpad_bas_stage_xyz');
      try {
        const activeRes = await purgeExportCache(mockFs, {
          minAgeMs: 0,
          respectActiveShareGrace: false,
        });
        expect(activeRes.sweptCount).toBe(0);
        expect(activeRes.skippedCount).toBe(4);
        expect(activeRes.failedCount).toBe(0);
        expect(deletedUris).toHaveLength(0);
      } finally {
        unregisterActiveExportStagingDir('docketpad_bas_stage_xyz');
      }

      // 2. Once unregistered (or orphaned after a crash), docketpad_bas_stage_xyz is swept while unrelated_folder stays untouched
      const orphanRes = await purgeExportCache(mockFs, {
        minAgeMs: 0,
        respectActiveShareGrace: false,
      });
      expect(orphanRes.sweptCount).toBe(2);
      expect(orphanRes.skippedCount).toBe(2);
      expect(orphanRes.failedCount).toBe(0);
      expect(deletedUris.every((u) => u.includes('docketpad_bas_stage_xyz'))).toBe(
        true
      );
    });

    it('preserves non-GST INVOICE title when historical doc has gst_registered=false even if profile later registers for GST (#5), isolates quote signatures (#9), and allows %20/%40 OS container paths (#6)', async () => {
      const toFs = (u: string) =>
        u.startsWith('file://') ? decodeURIComponent(u.slice('file://'.length)) : u;

      const encodedRoot = path.join(tempRoot, 'User Space %40Scope');
      const encodedDocDir = `file://${path.join(tempRoot, 'User%20Space%20%40Scope', 'documents')}/`;
      const encodedCacheDir = `file://${path.join(tempRoot, 'User%20Space%20%40Scope', 'cache')}/`;
      void encodedRoot;
      fs.mkdirSync(`${toFs(encodedDocDir)}docketpad_media/signatures`, { recursive: true });
      fs.mkdirSync(toFs(encodedCacheDir), { recursive: true });

      const sigUri = `${encodedDocDir}docketpad_media/signatures/quote_sig.png`;
      fs.writeFileSync(
        toFs(sigUri),
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          'base64'
        )
      );

      // #6: Percent-encoded OS container root succeeds while relative `%` traversal still throws
      expect(() => assertPathInsideSandbox(sigUri, encodedDocDir)).not.toThrow();
      expect(() =>
        assertPathInsideSandbox(`${encodedDocDir}docketpad_media/bad%2f.jpg`, encodedDocDir)
      ).toThrow(SandboxViolationError);
      expect(getExportCacheDir(encodedCacheDir)).toBe(`${encodedCacheDir}exports/`);
      const exportPdf = buildExportPdfPath(encodedCacheDir, 'INV-0009', 'tok1');
      expect(() => assertPathInsideExportCache(exportPdf, encodedCacheDir)).not.toThrow();
      expect(() =>
        assertPathInsideExportCache(`${encodedCacheDir}exports/bad%2f.pdf`, encodedCacheDir)
      ).toThrow(SandboxViolationError);

      const exportFs = createRealDiskExportCacheFs(encodedCacheDir);
      const pdfRuntime: PdfGeneratorRuntime = {
        documentDirectory: encodedDocDir,
        exportCacheFs: exportFs,
        generateToken: () => 'reg569',
        async readFileAsBase64(uri: string) {
          return fs.readFileSync(toFs(uri)).toString('base64');
        },
        async printHtmlToPdfFile(html: string) {
          const tmp = path.join(tempRoot, `out_${Math.random().toString(36).slice(2)}.pdf`);
          fs.writeFileSync(tmp, html);
          return { uri: `file://${tmp}` };
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteFileIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.unlinkSync(toFs(uri));
          }
        },
      };

      // #5 & #9: Historical non-GST invoice with gst_applicable:false lines + quote_approval in tradeMetaJson
      const result = await generateDocumentPdf(
        {
          profile: makeBaseProfile({ gst_registered: true }),
          client: makeBaseClient(),
          document: {
            doc_type: 'invoice',
            doc_number: 'INV-0009',
            status: 'sent',
            subtotal_cents: 50000,
            gst_cents: 0,
            total_cents: 50000,
            amount_paid_cents: 0,
            signature_path: null,
            issued_at: '2026-12-06T10:00:00.000Z',
            paid_at: null,
            void_reason: null,
            gst_registered: false,
          },
          lines: [
            makeLineItem({
              unit_price_cents: 25000,
              is_tax_inclusive: false,
              gst_applicable: false,
            }),
          ],
          notes: 'Pre-GST registration work',
          photos: [],
          tradeMetaJson: JSON.stringify({
            quote_approval: {
              signer_name: 'Quote Signer',
              signature_path: sigUri,
              signed_at: '2026-12-05T10:00:00.000Z',
            },
          }),
        },
        pdfRuntime
      );

      expect(result.totals.documentTitle).toBe('INVOICE');
      expect(result.html).toContain('Not Registered for GST');
      expect(result.html).not.toContain('TAX INVOICE');
      expect(result.html).not.toContain('CUSTOMER ACCEPTANCE / SIGN-OFF');
      expect(result.html).not.toContain('Quote Signer');
      // 3. Bug 9: Does not print mismatched quote_approval signer name/timestamp when document.signature_path differs
      const mismatchedSigHtml = buildAtoDocumentHtml({
        profile: makeBaseProfile({ gst_registered: true }),
        client: makeBaseClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-9002',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-06T00:00:00.000Z',
          paid_at: null,
          void_reason: null,
          signature_path: 'file:///sandbox/docketpad_media/signatures/frozen_sig.png',
          gst_registered: true,
        },
        lines: [makeLineItem()],
        notes: null,
        approvedPhotos: [],
        signatureDataUri: `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`,
        tradeMeta: {
          quote_approval: {
            signer_name: 'Different Signer',
            signature_path: 'file:///sandbox/docketpad_media/signatures/newer_quote_sig.png',
            signed_at: '2026-12-10T00:00:00.000Z',
          },
        },
      });
      expect(mismatchedSigHtml).not.toContain('Different Signer');
    });
  });
});
