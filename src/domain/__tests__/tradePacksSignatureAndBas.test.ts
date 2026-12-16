/// <reference types="node" />
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import * as os from 'os';
import * as path from 'path';

import {
  bootstrapEncryptedConnection,
  createRepositories,
  PRAGMA_CIPHER_VERSION,
  seedDevDataIfEmpty,
  type BusinessProfile,
  type Client,
  type DatabaseExecutor,
  type DocumentRecord,
  type Job,
  type LineItem,
  type Photo,
  type SqlBindScalar,
} from '../../db';
import { SandboxViolationError } from '../../media/photoSandbox';
import {
  attemptBiometricKioskExit,
  buildSvgPathFromPoints,
  hasMeaningfulSignature,
  isKioskHoldComplete,
  KIOSK_HOLD_EXIT_MS,
  saveSignaturePngToSandbox,
  type SignatureSandboxRuntime,
} from '../../media/signatureSandbox';
import {
  buildAtoDocumentHtml,
  generateDocumentPdf,
  loadSandboxedSignatureDataUri,
  PDF_STRICT_CSP,
  PdfReceiptExclusionError,
  type PdfGeneratorRuntime,
} from '../../pdf';
import {
  getExportCacheDir,
  purgeExportCache,
  resetShareHandoffState,
  type ExportCacheFileSystem,
} from '../../security';
import {
  buildBasExportZip,
  buildBasInvoicePdfFilename,
  buildBasSummaryCsv,
  buildRiggerShiftLineCandidates,
  calculateRiggerShiftBreakdown,
  exportBasZipForRepositories,
  getCurrentAustralianQuarter,
  parseJobTradeMeta,
  resolveAustralianQuarter,
  sanitizeCsvCell,
  sanitizeFilename,
  serializeJobTradeMeta,
  validateMechanicAuthorisationInput,
  validateSparkyComplianceInput,
  type BasZipExportRuntime,
} from '../index';

// Valid minimal 1x1 transparent PNG bytes
const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function createRealExportCacheFs(cacheDirUri: string): ExportCacheFileSystem {
  const toFsPath = (uri: string) =>
    uri.startsWith('file://') ? uri.slice('file://'.length) : uri;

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
      return fs.readdirSync(p).map((name) => {
        const full = path.join(p, name);
        const stat = fs.statSync(full);
        return {
          name,
          uri: `${normDir}${name}`,
          modificationTimeMs: stat.mtimeMs,
          isDirectory: stat.isDirectory(),
        };
      });
    },
    async deleteFileIdempotent(uri: string): Promise<void> {
      const p = toFsPath(uri);
      if (fs.existsSync(p)) {
        fs.rmSync(p, { recursive: true, force: true });
      }
    },
  };
}

function makeProfile(overrides: Partial<BusinessProfile> = {}): BusinessProfile {
  return {
    name: 'Red Dust Trade Services Pty Ltd',
    abn: '51824753556',
    gst_registered: true,
    trade_pack: 'general',
    licence_no: 'LIC-7788',
    payid: 'accounts@reddust.com.au',
    bsb: '062-000',
    acc: '10203040',
    logo_path: null,
    next_invoice_num: 10,
    default_markup_pct: 20,
    biometric_lock_enabled: false,
    ...overrides,
  };
}

function makeClient(overrides: Partial<Client> = {}): Client {
  return {
    id: 'client-1',
    name: 'Pilbara Fleet & Plant Pty Ltd',
    phone: '0412 345 678',
    email: 'ap@pilbarafleet.com.au',
    abn: '53004085616',
    address: '88 Wedgefield Rd, Port Hedland WA 6721',
    ...overrides,
  };
}

function makeLine(overrides: Partial<LineItem> = {}): LineItem {
  return {
    id: 'li-1',
    job_id: 'job-1',
    type: 'labour',
    description: 'Trade Labour',
    qty: 2,
    unit_price_cents: 11000,
    is_tax_inclusive: true,
    gst_applicable: true,
    cost_price_cents: null,
    ...overrides,
  };
}

describe('Modular Trade Packs, On-Glass Signature Kiosk & Formula-Safe BAS ZIP Export', () => {
  let tempRoot: string;
  let docDirUri: string;
  let cacheDirUri: string;

  beforeEach(() => {
    resetShareHandoffState();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'docketpad-phase3-test-'));
    const docPath = path.join(tempRoot, 'documents');
    const cachePath = path.join(tempRoot, 'cache');
    fs.mkdirSync(path.join(docPath, 'docketpad_media', 'jobs'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(docPath, 'docketpad_media', 'receipts'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(docPath, 'docketpad_media', 'signatures'), {
      recursive: true,
    });
    fs.mkdirSync(cachePath, { recursive: true });
    docDirUri = `file://${docPath}/`;
    cacheDirUri = `file://${cachePath}/`;
  });

  afterEach(() => {
    resetShareHandoffState();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  describe('1. CSV Formula-Injection Neutralization (`sanitizeCsvCell`)', () => {
    it("neutralizes =cmd|'/C calc'!A0, +SUM(...), -1+1, @SUM(...), tab, CR, and quotes/commas", () => {
      expect(sanitizeCsvCell("=cmd|'/C calc'!A0")).toBe("'=cmd|'/C calc'!A0");
      expect(sanitizeCsvCell('+SUM(A1:A10)')).toBe("'+SUM(A1:A10)");
      expect(sanitizeCsvCell('-1+1')).toBe("'-1+1");
      expect(sanitizeCsvCell('@SUM(1+1)*cmd|\' /C calc\'!A0')).toBe(
        "'@SUM(1+1)*cmd|' /C calc'!A0"
      );
      expect(sanitizeCsvCell('\t=1+1')).toBe("'\t=1+1");

      // Carriage return both prefixes `'` AND wraps in RFC 4180 double quotes
      expect(sanitizeCsvCell('\r=1+1')).toBe('"\'\r=1+1"');

      // Formula with quotes and commas is both prefixed with `'` and RFC 4180 quote-escaped
      expect(sanitizeCsvCell('=HYPERLINK("http://evil.example","Click")')).toBe(
        '"\'=HYPERLINK(""http://evil.example"",""Click"")"'
      );

      // Leading-whitespace formula bypass attempt is also neutralized
      expect(sanitizeCsvCell('  =SUM(B2:B9)')).toBe("'  =SUM(B2:B9)");

      // Normal business names with commas & quotes escape cleanly without spurious apostrophes
      expect(sanitizeCsvCell('O\'Connor, "Bayside" Pty Ltd')).toBe(
        '"O\'Connor, ""Bayside"" Pty Ltd"'
      );
      expect(sanitizeCsvCell('1250.50')).toBe('1250.50');
      expect(sanitizeCsvCell(null)).toBe('');
      expect(sanitizeCsvCell(undefined)).toBe('');
    });
  });

  describe('2. Path-Traversal & OS Filename Sanitization (`sanitizeFilename`)', () => {
    it('strips ../, ..\\, path separators, null bytes, and unsafe OS symbols', () => {
      const traversalUnix = sanitizeFilename('../../../etc/passwd');
      expect(traversalUnix).not.toContain('..');
      expect(traversalUnix).not.toContain('/');
      expect(traversalUnix).not.toContain('\\');
      expect(traversalUnix).toBe('etc_passwd');

      const traversalWin = sanitizeFilename('..\\..\\Windows\\System32\\calc.exe');
      expect(traversalWin).not.toContain('..');
      expect(traversalWin).not.toContain('\\');
      expect(traversalWin).not.toContain('/');
      expect(traversalWin).toBe('Windows_System32_calc.exe');

      const nullAndSymbols = sanitizeFilename(
        'Evil\u0000Client<>:"/\\|?*Name'
      );
      expect(nullAndSymbols).not.toContain('\u0000');
      expect(nullAndSymbols).not.toMatch(/[\\/<>:"|?*]/);
      expect(nullAndSymbols).toBe('EvilClient_Name');

      // Pure traversal falls back safely
      expect(sanitizeFilename('../../../', 'SafeClient')).toBe('SafeClient');

      // Windows reserved device name is neutralized
      expect(sanitizeFilename('CON')).toBe('_CON');

      // Invoice PDF naming helper strips traversal from both doc number and client name
      const invPdfName = buildBasInvoicePdfFilename(
        'INV-../1002',
        '../../Bad\\Client/Pty Ltd',
        '2026-11-15T08:30:00.000Z'
      );
      expect(invPdfName).toBe('INV-1002_Bad_Client_Pty_Ltd_2026-11-15.pdf');
      expect(invPdfName).not.toContain('..');
      expect(invPdfName).not.toContain('/');
      expect(invPdfName).not.toContain('\\');
    });
  });

  describe('3. Modular Trade Packs Domain, HTML Escaping in PDF & Sandbox Signature Verification', () => {
    it('validates Mechanic, Sparky, and Rigger integer-cent shift calculations and round-trips trade_meta_json', () => {
      const authRes = validateMechanicAuthorisationInput({
        id: 'auth-1',
        description: 'Replace upper control arm bushes',
        priceDollarsInput: '245.50',
        approvedMethod: 'SMS',
        approvedAtIso: '2026-12-07T01:30:00.000Z',
      });
      expect(authRes.ok).toBe(true);
      if (authRes.ok) {
        expect(authRes.value.price_cents).toBe(24550);
      }

      const sparkyRes = validateSparkyComplianceInput({
        id: 'spk-1',
        switchboardCircuitId: 'MSB-1 / RCBO C3',
        insulationResistanceMohm: '>200',
        earthContinuityOhm: '0.24',
        rcdTripTimeMs: '17',
        recordedAtIso: '2026-12-07T02:00:00.000Z',
      });
      expect(sparkyRes.ok).toBe(true);

      const shiftBreakdown = calculateRiggerShiftBreakdown({
        rate_mode: 'hourly',
        base_rate_cents: 11500, // $115.00/hr
        ordinary_qty: 8, // $920.00
        overtime_1_5x_qty: 2, // 2 * $172.50 = $345.00
        overtime_2x_qty: 1.5, // 1.5 * $230.00 = $345.00
        allowances_cents: 6500, // $65.00
        allowance_label: 'Travel & Crib Allowance',
      });
      expect(shiftBreakdown.ordinary_total_cents).toBe(92000);
      expect(shiftBreakdown.overtime_1_5x_unit_cents).toBe(17250);
      expect(shiftBreakdown.overtime_1_5x_total_cents).toBe(34500);
      expect(shiftBreakdown.overtime_2x_unit_cents).toBe(23000);
      expect(shiftBreakdown.overtime_2x_total_cents).toBe(34500);
      expect(shiftBreakdown.shift_total_cents).toBe(167500); // $1,675.00

      const candidates = buildRiggerShiftLineCandidates(
        {
          rate_mode: 'hourly',
          base_rate_cents: 11500,
          ordinary_qty: 8,
          overtime_1_5x_qty: 2,
          overtime_2x_qty: 1,
          allowances_cents: 6500,
          allowance_label: 'Travel & Crib',
        },
        '25T Franna'
      );
      expect(candidates).toHaveLength(4);

      const json = serializeJobTradeMeta({
        mechanic: {
          rego: '1ABC999',
          make_model: 'Toyota LandCruiser 79',
          odometer_in: '88100',
          odometer_out: '88115',
          advisory_notes: 'Rear tyres at 25%',
          additional_work: authRes.ok ? [authRes.value] : [],
        },
      });
      const parsed = parseJobTradeMeta(json);
      expect(parsed.mechanic?.rego).toBe('1ABC999');
      expect(parsed.mechanic?.additional_work[0]?.price_cents).toBe(24550);
    });

    it('HTML-escapes EVERY Mechanic, Sparky, and Rigger Trade Pack field in PDF generation', () => {
      const xss = `<script>alert('xss')</script>`;
      const imgProbe = `<img src="file:///etc/passwd" onerror="alert(1)">`;

      // A) Mechanic PDF HTML escaping
      const mechHtml = buildAtoDocumentHtml({
        profile: makeProfile({ trade_pack: 'mechanic' }),
        client: makeClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0201',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-07T02:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        lines: [makeLine()],
        notes: 'Logbook service',
        approvedPhotos: [],
        tradeMeta: {
          mechanic: {
            rego: `REG${xss}`,
            make_model: `Hilux ${imgProbe}`,
            odometer_in: `100${xss}`,
            odometer_out: `200${imgProbe}`,
            advisory_notes: `Deferred brake rotor\n${xss}\n${imgProbe}`,
            additional_work: [
              {
                id: 'a1',
                description: `Wiper blades ${xss}`,
                price_cents: 4500,
                approved_method: `SMS ${imgProbe}`,
                approved_at: `2026-12-07 ${xss}`,
              },
            ],
          },
        },
      });

      expect(mechHtml).toContain(PDF_STRICT_CSP);
      expect(mechHtml).toContain('VEHICLE DETAILS (MECHANIC)');
      expect(mechHtml).toContain('ADVISORY / DEFERRED WORK NOTES');
      expect(mechHtml).toContain('ADDITIONAL WORK AUTHORISATION LOG');
      expect(mechHtml).not.toContain('<script');
      expect(mechHtml).not.toContain('<img src="file://');
      expect(mechHtml).toContain('&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;');
      expect(mechHtml).toContain('&lt;img src=&quot;file:///etc/passwd&quot;');

      // B) Sparky PDF HTML escaping + optional include_on_pdf toggle
      const sparkyMeta = {
        sparky: {
          switchboard_circuit_id: `MSB ${xss}`,
          insulation_resistance_mohm: `>200 ${imgProbe}`,
          earth_continuity_ohm: `0.25 ${xss}`,
          rcd_trip_time_ms: `18 ${imgProbe}`,
          include_on_pdf: true,
          compliance_log: [
            {
              id: 'c2',
              switchboard_circuit_id: `Sub-Board ${imgProbe}`,
              insulation_resistance_mohm: `150 ${xss}`,
              earth_continuity_ohm: '0.31',
              rcd_trip_time_ms: '19',
              recorded_at: '2026-12-07T01:00:00.000Z',
            },
          ],
        },
      };

      const sparkyHtml = buildAtoDocumentHtml({
        profile: makeProfile({ trade_pack: 'sparky' }),
        client: makeClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0202',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-07T02:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        lines: [makeLine()],
        notes: null,
        approvedPhotos: [],
        tradeMeta: sparkyMeta,
      });

      expect(sparkyHtml).toContain('ELECTRICAL COMPLIANCE TEST READINGS');
      expect(sparkyHtml).not.toContain('<script');
      expect(sparkyHtml).not.toContain('<img src="file://');
      expect(sparkyHtml).toContain('MSB &lt;script&gt;');

      // When include_on_pdf === false, Sparky readings stay in job log only
      const sparkyHiddenHtml = buildAtoDocumentHtml({
        profile: makeProfile({ trade_pack: 'sparky' }),
        client: makeClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0202',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-07T02:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        lines: [makeLine()],
        notes: null,
        approvedPhotos: [],
        tradeMeta: {
          sparky: {
            ...sparkyMeta.sparky,
            include_on_pdf: false,
          },
        },
      });
      expect(sparkyHiddenHtml).not.toContain(
        'ELECTRICAL COMPLIANCE TEST READINGS'
      );

      // C) Rigger / Plant PDF HTML escaping (PO header + Shift breakdown + Page 2 Supervisor Timesheet)
      const riggerHtml = buildAtoDocumentHtml({
        profile: makeProfile({ trade_pack: 'rigger' }),
        client: makeClient(),
        document: {
          doc_type: 'invoice',
          doc_number: 'INV-0203',
          status: 'sent',
          amount_paid_cents: 0,
          issued_at: '2026-12-07T02:00:00.000Z',
          paid_at: null,
          void_reason: null,
        },
        lines: [makeLine()],
        notes: 'Structural steel lift',
        approvedPhotos: [],
        supervisorSignatureDataUri: `data:image/png;base64,${VALID_1X1_PNG_BASE64}`,
        tradeMeta: {
          rigger: {
            po_number: `PO-991 ${xss}`,
            site_ref: `Berth 2 ${imgProbe}`,
            shift: {
              rate_mode: 'day',
              base_rate_cents: 120000,
              ordinary_qty: 1,
              overtime_1_5x_qty: 0.5,
              overtime_2x_qty: 0,
              allowances_cents: 8000,
              allowance_label: `LAFHA ${xss}`,
            },
            include_timesheet_page: true,
            supervisor_name: `Mick ${xss}`,
            supervisor_role: `Superintendent ${imgProbe}`,
            equipment_unit: `50T Slew Crane ${xss}`,
            shift_start: `06:00 ${xss}`,
            shift_finish: `18:00 ${imgProbe}`,
            supervisor_signature_path: null,
            supervisor_signed_at: '2026-12-07T08:00:00.000Z',
          },
        },
      });

      expect(riggerHtml).toContain('PO NUMBER:');
      expect(riggerHtml).toContain('SUPERVISOR TIMESHEET');
      expect(riggerHtml).toContain('page-break-before: always');
      expect(riggerHtml).toContain(`data:image/png;base64,${VALID_1X1_PNG_BASE64}`);
      expect(riggerHtml).not.toContain('<script');
      expect(riggerHtml).not.toContain('<img src="file://');
      expect(riggerHtml).toContain('PO-991 &lt;script&gt;');
      expect(riggerHtml).toContain('Mick &lt;script&gt;');
    });

    it('enforces assertPathInsideSandbox() on signature PNGs and verifies Kiosk 2s hold & biometric exit rules', async () => {
      const toFs = (u: string) => u.slice('file://'.length);

      const sigSandboxRuntime: SignatureSandboxRuntime = {
        documentDirectory: docDirUri,
        generateId: () => 'kiosksig01',
        async ensureDirectoryExists(dirUri: string) {
          fs.mkdirSync(toFs(dirUri), { recursive: true });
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

      const savedSig = await saveSignaturePngToSandbox(
        VALID_1X1_PNG_BASE64,
        sigSandboxRuntime,
        '2026-12-07T03:15:00.000Z'
      );
      expect(savedSig.signaturePath.startsWith(`${docDirUri}docketpad_media/signatures/`)).toBe(true);
      expect(savedSig.signaturePath.endsWith('.png')).toBe(true);
      expect(savedSig.signedAtIso).toBe('2026-12-07T03:15:00.000Z');
      expect(fs.existsSync(toFs(savedSig.signaturePath))).toBe(true);

      // Non-PNG payload is rejected by saveSignaturePngToSandbox
      await expect(
        saveSignaturePngToSandbox(
          Buffer.from('NOT_A_PNG_FILE').toString('base64'),
          sigSandboxRuntime
        )
      ).rejects.toThrow(/valid PNG/);

      const readBase64 = async (u: string) =>
        fs.readFileSync(toFs(u)).toString('base64');

      // Valid sandboxed PNG loads as `data:image/png;base64,...`
      const sigDataUri = await loadSandboxedSignatureDataUri(
        savedSig.signaturePath,
        docDirUri,
        readBase64
      );
      expect(sigDataUri).toBe(`data:image/png;base64,${VALID_1X1_PNG_BASE64}`);

      // Outside-sandbox, traversal, SQLite, receipt, and non-PNG signature paths are strictly rejected
      const badSigPaths = [
        'file:///etc/passwd.png',
        `${docDirUri}../outside_sig.png`,
        `${docDirUri}SQLite/docketpad.db`,
        `${docDirUri}docketpad_media/signatures/not_png.jpg`,
      ];
      for (const badPath of badSigPaths) {
        await expect(
          loadSandboxedSignatureDataUri(badPath, docDirUri, readBase64)
        ).rejects.toThrow(SandboxViolationError);
      }

      await expect(
        loadSandboxedSignatureDataUri(
          `${docDirUri}docketpad_media/receipts/secret.png`,
          docDirUri,
          readBase64
        )
      ).rejects.toThrow(PdfReceiptExclusionError);

      // Also verify generateDocumentPdf rejects tampered supervisor_signature_path outside sandbox
      const exportFs = createRealExportCacheFs(cacheDirUri);
      const pdfRuntime: PdfGeneratorRuntime = {
        documentDirectory: docDirUri,
        exportCacheFs: exportFs,
        generateToken: () => 'sigtest1',
        readFileAsBase64: readBase64,
        async printHtmlToPdfFile(html: string) {
          const tmp = path.join(tempRoot, 'tmp_sig.pdf');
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

      await expect(
        generateDocumentPdf(
          {
            profile: makeProfile({ trade_pack: 'rigger' }),
            client: makeClient(),
            document: {
              doc_type: 'quote',
              doc_number: 'QT-0010',
              status: 'sent',
              amount_paid_cents: 0,
              signature_path: 'file:///var/tmp/evil.png',
              issued_at: '2026-12-07T03:20:00.000Z',
              paid_at: null,
              void_reason: null,
            },
            lines: [makeLine()],
            notes: null,
            photos: [],
          },
          pdfRuntime
        )
      ).rejects.toThrow(SandboxViolationError);

      // Signature stroke geometry & 2-second hold-to-exit / biometric exit rules
      expect(hasMeaningfulSignature([{ id: 'tap', points: [{ x: 10, y: 10 }] }])).toBe(false);
      expect(
        hasMeaningfulSignature([
          {
            id: 'real',
            points: [
              { x: 10, y: 10 },
              { x: 45, y: 20 },
            ],
          },
        ])
      ).toBe(true);
      expect(buildSvgPathFromPoints([{ x: 10, y: 20 }, { x: 30, y: 40 }])).toBe(
        'M 10 20 L 30 40'
      );

      expect(isKioskHoldComplete(1000, 1000 + KIOSK_HOLD_EXIT_MS - 1)).toBe(false);
      expect(isKioskHoldComplete(1000, 1000 + KIOSK_HOLD_EXIT_MS)).toBe(true);

      // When biometric_lock_enabled is ON and biometrics are enrolled, failed auth CANNOT fall back to 2s hold
      const failedBio = await attemptBiometricKioskExit(true, {
        isAvailableAsync: async () => true,
        authenticateAsync: async () => false,
      });
      expect(failedBio).toEqual({
        unlocked: false,
        fallbackToHoldAllowed: false,
      });

      const passedBio = await attemptBiometricKioskExit(true, {
        isAvailableAsync: async () => true,
        authenticateAsync: async () => true,
      });
      expect(passedBio.unlocked).toBe(true);
    });
  });

  describe('4. Quarterly BAS ZIP Export, Accurate CSV Totals & Cache Purge', () => {
    it('resolves Australian Financial Year quarters accurately (e.g. Q1..Q4 FY27)', () => {
      expect(resolveAustralianQuarter(1, 2027)).toMatchObject({
        label: 'Q1 FY27',
        startDate: '2026-07-01',
        endDate: '2026-09-30',
      });
      expect(resolveAustralianQuarter(2, 2027)).toMatchObject({
        label: 'Q2 FY27',
        startDate: '2026-10-01',
        endDate: '2026-12-31',
      });
      expect(resolveAustralianQuarter(3, 2027)).toMatchObject({
        label: 'Q3 FY27',
        startDate: '2027-01-01',
        endDate: '2027-03-31',
      });
      expect(resolveAustralianQuarter(4, 2027)).toMatchObject({
        label: 'Q4 FY27',
        startDate: '2027-04-01',
        endDate: '2027-06-30',
      });
      expect(
        getCurrentAustralianQuarter(Date.parse('2026-12-07T02:00:00.000Z')).label
      ).toBe('Q2 FY27');
    });

    it('builds DocketPad_BAS_[Period].zip inside /exports/, verifies receipt sandbox paths, unzips cleanly with accurate CSV totals, and sweeps via purgeExportCache', async () => {
      const toFs = (u: string) =>
        u.startsWith('file://') ? u.slice('file://'.length) : u;

      const receiptPath = `${docDirUri}docketpad_media/receipts/rec_bunnings.jpg`;
      const jobProofPath = `${docDirUri}docketpad_media/jobs/proof_switchboard.jpg`;
      fs.writeFileSync(toFs(receiptPath), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      fs.writeFileSync(toFs(jobProofPath), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

      const exportFs = createRealExportCacheFs(cacheDirUri);
      const pdfRuntime: PdfGeneratorRuntime = {
        documentDirectory: docDirUri,
        exportCacheFs: exportFs,
        generateToken: () => 'bastok01',
        async readFileAsBase64(uri: string) {
          return fs.readFileSync(toFs(uri)).toString('base64');
        },
        async printHtmlToPdfFile(html: string) {
          const tmpPdf = path.join(
            tempRoot,
            `print_${Math.random().toString(36).slice(2)}.pdf`
          );
          fs.writeFileSync(tmpPdf, `%PDF-1.4\n${html}\n%%EOF`);
          return { uri: `file://${tmpPdf}` };
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteFileIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.rmSync(toFs(uri), { recursive: true, force: true });
          }
        },
      };

      const basRuntime: BasZipExportRuntime = {
        pdfRuntime,
        async ensureDirectoryExists(dirUri: string) {
          fs.mkdirSync(toFs(dirUri), { recursive: true });
        },
        async writeUtf8File(fileUri: string, content: string) {
          fs.writeFileSync(toFs(fileUri), content, 'utf8');
        },
        async copyFile(fromUri: string, toUri: string) {
          fs.copyFileSync(toFs(fromUri), toFs(toUri));
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteEntryIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.rmSync(toFs(uri), { recursive: true, force: true });
          }
        },
        async zipDirectory(sourceDirUri: string, targetZipUri: string) {
          execFileSync('python3', [
            '-c',
            `import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        rel_root = os.path.relpath(root, src)
        if rel_root != '.' and not files and not dirs:
            zf.writestr(rel_root.rstrip('/') + '/', '')
        for f in files:
            full = os.path.join(root, f)
            arc = os.path.relpath(full, src)
            zf.write(full, arc)
`,
            toFs(sourceDirUri),
            toFs(targetZipUri),
          ]);
        },
      };

      const formulaClient: Client = makeClient({
        id: 'c-formula',
        name: "=cmd|'/C calc'!A0 Civil",
      });

      const job1: Job = {
        id: 'job-q2-1',
        client_id: formulaClient.id,
        status: 'paid',
        trade_meta_json: null,
        notes: 'Installed sub-board',
        created_at: '2026-11-10T01:00:00.000Z',
        updated_at: '2026-11-10T05:00:00.000Z',
      };

      // Invoice: $1,100.00 inc GST (Subtotal $1,000.00 + GST $100.00)
      // Supplier Expense on job: $220.00 inc GST (Cost $220.00 inc GST -> GST Paid = $20.00)
      const job1Items: readonly LineItem[] = [
        {
          id: 'li-q2-1',
          job_id: job1.id,
          type: 'part',
          description: ' Enclosure & Breakers',
          qty: 1,
          unit_price_cents: 110000,
          is_tax_inclusive: true,
          gst_applicable: true,
          cost_price_cents: 22000,
        },
      ];

      const invDoc: DocumentRecord = {
        id: 'doc-q2-inv1',
        job_id: job1.id,
        doc_type: 'invoice',
        doc_number: 'INV-1001',
        status: 'paid',
        subtotal_cents: 100000,
        gst_cents: 10000,
        total_cents: 110000,
        amount_paid_cents: 110000,
        signature_path: null,
        issued_at: '2026-11-12T04:00:00.000Z',
        paid_at: '2026-11-14T04:00:00.000Z',
        related_document_id: null,
        lines_snapshot_json: JSON.stringify(job1Items),
        void_reason: null,
        voided_at: null,
      };

      const q2 = resolveAustralianQuarter(2, 2027);
      const result = await buildBasExportZip(
        {
          period: {
            periodLabel: q2.label,
            startDate: q2.startDate,
            endDate: q2.endDate,
          },
          profile: makeProfile({ gst_registered: true }),
          clients: [formulaClient],
          jobs: [job1],
          lineItemsByJobId: { [job1.id]: job1Items },
          documentsByJobId: { [job1.id]: [invDoc] },
          photosByJobId: {
            [job1.id]: [
              {
                id: 'ph-rec-1',
                job_id: job1.id,
                file_path: receiptPath,
                type: 'receipt',
                include_on_pdf: false,
                caption: 'Wholesale receipt',
                created_at: '2026-11-11T02:00:00.000Z',
              },
              {
                id: 'ph-proof-1',
                job_id: job1.id,
                file_path: jobProofPath,
                type: 'job_proof',
                include_on_pdf: true,
                caption: 'Completed sub-board',
                created_at: '2026-11-11T03:00:00.000Z',
              },
            ],
          },
        },
        basRuntime
      );

      expect(result.zipFilename).toBe('DocketPad_BAS_Q2_FY27.zip');
      expect(result.zipUri.startsWith(getExportCacheDir(cacheDirUri))).toBe(true);
      expect(result.invoicePdfCount).toBe(1);
      expect(result.receiptPhotoCount).toBe(1);
      expect(result.summary.totalGrossCents).toBe(110000);
      expect(result.summary.totalGstCollectedCents).toBe(10000);
      expect(result.summary.totalExpensesCents).toBe(22000);
      expect(result.summary.totalGstPaidCents).toBe(2000);

      // Staging directory inside /exports/ was removed after zipping
      const exportsEntries = fs.readdirSync(toFs(getExportCacheDir(cacheDirUri)));
      expect(exportsEntries).toEqual(['DocketPad_BAS_Q2_FY27.zip']);

      // Unzip archive into fresh directory and verify CSV + /Invoices/ + /Receipts/
      const extractDir = path.join(tempRoot, 'unzipped_verify');
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync('python3', [
        '-c',
        'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
        toFs(result.zipUri),
        extractDir,
      ]);

      const extractedCsv = fs.readFileSync(
        path.join(extractDir, 'BAS_Summary.csv'),
        'utf8'
      );
      expect(extractedCsv).toContain(
        'Invoice #,Date,Client,Status,Gross,GST Collected,Expenses,GST Paid'
      );
      // Formula-injected client name starts with single quote `'`
      expect(extractedCsv).toContain("'=cmd|'/C calc'!A0 Civil");
      expect(extractedCsv).toContain('1100.00,100.00,220.00,20.00');
      expect(extractedCsv).toContain('TOTAL,,,,1100.00,100.00,220.00,20.00');

      const extractedInvoices = fs.readdirSync(path.join(extractDir, 'Invoices'));
      expect(extractedInvoices).toHaveLength(1);
      expect(extractedInvoices[0]).toMatch(/^INV-1001_.*_2026-11-12\.pdf$/);
      const pdfBytes = fs.readFileSync(
        path.join(extractDir, 'Invoices', extractedInvoices[0]!),
        'utf8'
      );
      expect(pdfBytes.startsWith('%PDF-1.4')).toBe(true);
      // Customer PDF inside /Invoices/ NEVER embeds the supplier receipt
      expect(pdfBytes).not.toContain('Wholesale receipt');

      const extractedReceipts = fs.readdirSync(path.join(extractDir, 'Receipts'));
      expect(extractedReceipts).toHaveLength(1);
      expect(extractedReceipts[0]).toMatch(/^Receipt_2026-11-11_.*\.jpg$/);

      // Verify purgeExportCache sweeps stale BAS .zip files on cold launch / background
      const sweepRes = await purgeExportCache(exportFs, {
        minAgeMs: 0,
        respectActiveShareGrace: false,
      });
      expect(sweepRes.sweptCount).toBe(1);
      expect(fs.existsSync(toFs(result.zipUri))).toBe(false);

      // Verify tampered receipt path outside sandbox throws SandboxViolationError
      await expect(
        buildBasExportZip(
          {
            period: {
              periodLabel: q2.label,
              startDate: q2.startDate,
              endDate: q2.endDate,
            },
            profile: makeProfile(),
            clients: [formulaClient],
            jobs: [job1],
            lineItemsByJobId: { [job1.id]: job1Items },
            documentsByJobId: { [job1.id]: [invDoc] },
            photosByJobId: {
              [job1.id]: [
                {
                  id: 'bad-rec',
                  job_id: job1.id,
                  file_path: 'file:///etc/passwd',
                  type: 'receipt',
                  include_on_pdf: false,
                  caption: null,
                  created_at: '2026-11-11T02:00:00.000Z',
                },
              ],
            },
          },
          basRuntime
        )
      ).rejects.toThrow(SandboxViolationError);

      // Direct pure check on buildBasSummaryCsv with voided invoice & credit note
      const csvWithVoid = buildBasSummaryCsv({
        period: {
          periodLabel: q2.label,
          startDate: q2.startDate,
          endDate: q2.endDate,
        },
        profile: makeProfile({ gst_registered: true }),
        clients: [formulaClient],
        jobs: [job1],
        lineItemsByJobId: { [job1.id]: job1Items },
        documentsByJobId: {
          [job1.id]: [
            { ...invDoc, status: 'void', void_reason: 'Test void' },
          ],
        },
        photosByJobId: {},
      });
      expect(csvWithVoid.totalGrossCents).toBe(0);

      // End-to-end SQLite -> Repositories -> exportBasZipForRepositories -> unzip verification
      const sqlitePath = path.join(tempRoot, 'bas_e2e.db');
      const rawDb = new DatabaseSync(sqlitePath);
      const dbExec: DatabaseExecutor = {
        async execAsync(sql: string) {
          if (!sql.startsWith('PRAGMA key =')) {
            rawDb.exec(sql);
          }
        },
        async runAsync(sql: string, params: readonly SqlBindScalar[]) {
          const info = rawDb.prepare(sql).run(...(params as SQLInputValue[]));
          return {
            changes: Number(info.changes),
            lastInsertRowId: Number(info.lastInsertRowid),
          };
        },
        async getFirstAsync<T>(sql: string, params: readonly SqlBindScalar[]) {
          if (sql === PRAGMA_CIPHER_VERSION) {
            return { cipher_version: '4.5.6 community' } as unknown as T;
          }
          return (
            (rawDb.prepare(sql).get(...(params as SQLInputValue[])) as
              | T
              | undefined) ?? null
          );
        },
        async getAllAsync<T>(sql: string, params: readonly SqlBindScalar[]) {
          return rawDb.prepare(sql).all(...(params as SQLInputValue[])) as T[];
        },
        async withTransactionAsync(task) {
          rawDb.exec('BEGIN IMMEDIATE;');
          try {
            await task(dbExec);
            rawDb.exec('COMMIT');
          } catch (e) {
            rawDb.exec('ROLLBACK');
            throw e;
          }
        },
        async closeAsync() {
          rawDb.close();
        },
      };

      await bootstrapEncryptedConnection(dbExec, 'c3'.repeat(32));
      const repos = createRepositories(dbExec);
      const refNowMs = Date.parse('2026-12-07T02:00:00.000Z');
      await seedDevDataIfEmpty(dbExec, repos, refNowMs);
      await repos.photos.create({
        id: 'seed-rec-verify',
        job_id: 'job-seed-4',
        file_path: receiptPath,
        type: 'receipt',
        include_on_pdf: false,
        caption: 'Supplier LED Receipt',
        created_at: '2026-11-28T02:00:00.000Z',
      });

      const e2eBas = await exportBasZipForRepositories(
        repos,
        {
          periodLabel: q2.label,
          startDate: q2.startDate,
          endDate: q2.endDate,
        },
        basRuntime,
        '2026-12-07T02:00:00.000Z'
      );
      await dbExec.closeAsync();

      // Seeded Q2 FY27 invoices:
      // - INV-1002: 12*$95 + 4*$140 = $1,700.00 Ex GST -> $1,870.00 Gross, $170.00 GST Collected; Expense 12*$72 Ex GST = $950.40 inc GST, $86.40 GST Paid
      // - INV-1003: $390 + 4*$135 = $930.00 Ex GST -> $1,023.00 Gross, $93.00 GST Collected; Expense $305 Ex GST = $335.50 inc GST, $30.50 GST Paid
      // Plus un-invoiced active/quoted jobs in Q2 with supplier costs:
      // - job-seed-1: $380 Ex GST -> $418.00 inc GST, $38.00 GST Paid
      // - job-seed-2: $59 Ex GST -> $64.90 inc GST, $5.90 GST Paid
      // - job-seed-3: $510 + 4*$32 = $638 Ex GST -> $701.80 inc GST, $63.80 GST Paid
      expect(e2eBas.invoicePdfCount).toBe(2);
      expect(e2eBas.receiptPhotoCount).toBe(1);
      expect(e2eBas.summary.totalGrossCents).toBe(187000 + 102300); // $2,893.00
      expect(e2eBas.summary.totalGstCollectedCents).toBe(17000 + 9300); // $263.00
    });

    it('prevents double-claiming expenses (#2), handles cross-quarter credit notes (#3), uses local dates (#4), and keeps receipt expenses invariant (#10)', async () => {
      const toFs = (u: string) =>
        u.startsWith('file://') ? u.slice('file://'.length) : u;
      const exportFs = createRealExportCacheFs(cacheDirUri);
      const pdfRuntime: PdfGeneratorRuntime = {
        documentDirectory: docDirUri,
        exportCacheFs: exportFs,
        generateToken: () => 'basreg01',
        async readFileAsBase64(uri: string) {
          return fs.readFileSync(toFs(uri)).toString('base64');
        },
        async printHtmlToPdfFile(html: string) {
          const tmpPdf = path.join(
            tempRoot,
            `print_${Math.random().toString(36).slice(2)}.pdf`
          );
          fs.writeFileSync(tmpPdf, `%PDF-1.4\n${html}\n%%EOF`);
          return { uri: `file://${tmpPdf}` };
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteFileIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.rmSync(toFs(uri), { recursive: true, force: true });
          }
        },
      };
      const basRuntime: BasZipExportRuntime = {
        pdfRuntime,
        async ensureDirectoryExists(dirUri: string) {
          fs.mkdirSync(toFs(dirUri), { recursive: true });
        },
        async writeUtf8File(fileUri: string, content: string) {
          fs.writeFileSync(toFs(fileUri), content, 'utf8');
        },
        async copyFile(fromUri: string, toUri: string) {
          fs.copyFileSync(toFs(fromUri), toFs(toUri));
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteEntryIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.rmSync(toFs(uri), { recursive: true, force: true });
          }
        },
        async zipDirectory(sourceDirUri: string, targetZipUri: string) {
          execFileSync('python3', [
            '-c',
            `import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        for f in files:
            full = os.path.join(root, f)
            arc = os.path.relpath(full, src)
            zf.write(full, arc)
`,
            toFs(sourceDirUri),
            toFs(targetZipUri),
          ]);
        },
      };

      const client = makeClient();
      const q1 = resolveAustralianQuarter(1, 2027); // 2026-07-01 .. 2026-09-30
      const q2 = resolveAustralianQuarter(2, 2027); // 2026-10-01 .. 2026-12-31

      // #4: Local morning timestamp on 1 Oct 2026 07:30 local time belongs to Q2 FY27 and formats as 2026-10-01
      const localOct1MorningIso = new Date(2026, 9, 1, 7, 30, 0).toISOString();
      expect(getCurrentAustralianQuarter(Date.parse(localOct1MorningIso)).label).toBe('Q2 FY27');
      expect(buildBasInvoicePdfFilename('INV-2001', client.name, localOct1MorningIso)).toContain(
        '2026-10-01.pdf'
      );

      // #10: Line item with cost_price_cents=22000 remains $220.00 expense / $20.00 GST Paid
      // even when qty=3 and is_tax_inclusive=false on the billed line item!
      const q1Job: Job = {
        id: 'job-q1-inv',
        client_id: client.id,
        status: 'paid',
        trade_meta_json: null,
        notes: 'Q1 job paid in Q2',
        created_at: new Date(2026, 8, 10, 9, 0, 0).toISOString(),
        updated_at: new Date(2026, 9, 15, 10, 0, 0).toISOString(), // updated in Q2 when paid
      };
      const q1Items: readonly LineItem[] = [
        {
          id: 'li-q1-1',
          job_id: q1Job.id,
          type: 'part',
          description: 'Switchboard parts',
          qty: 3,
          unit_price_cents: 10000,
          is_tax_inclusive: false,
          gst_applicable: true,
          cost_price_cents: 22000,
        },
      ];
      const q1Inv: DocumentRecord = {
        id: 'doc-q1-inv',
        job_id: q1Job.id,
        doc_type: 'invoice',
        doc_number: 'INV-1501',
        status: 'paid',
        subtotal_cents: 30000,
        gst_cents: 3000,
        total_cents: 33000,
        amount_paid_cents: 33000,
        signature_path: null,
        issued_at: new Date(2026, 8, 15, 10, 0, 0).toISOString(), // 15 Sep 2026 (Q1)
        paid_at: new Date(2026, 9, 15, 10, 0, 0).toISOString(),
        related_document_id: null,
        lines_snapshot_json: JSON.stringify(q1Items),
        void_reason: null,
        voided_at: null,
        gst_registered: true,
      };
      // #3: Credit note issued in Q2 against the Q1 invoice
      const q2CreditNote: DocumentRecord = {
        id: 'doc-q2-cn',
        job_id: q1Job.id,
        doc_type: 'credit_note',
        doc_number: 'CN-1502',
        status: 'sent',
        subtotal_cents: 10000,
        gst_cents: 1000,
        total_cents: 11000,
        amount_paid_cents: 0,
        signature_path: null,
        issued_at: localOct1MorningIso, // 1 Oct 2026 07:30 local (Q2)
        paid_at: null,
        related_document_id: q1Inv.id,
        lines_snapshot_json: null,
        void_reason: 'Returned part in Q2',
        voided_at: null,
        gst_registered: true,
      };

      // Q1 BAS export: must NOT deduct Q2 credit note, and must compute $220.00 / $20.00 expense (#10)
      const q1Csv = buildBasSummaryCsv({
        period: { periodLabel: q1.label, startDate: q1.startDate, endDate: q1.endDate },
        profile: makeProfile({ gst_registered: true }),
        clients: [client],
        jobs: [q1Job],
        lineItemsByJobId: { [q1Job.id]: q1Items },
        documentsByJobId: { [q1Job.id]: [q1Inv, q2CreditNote] },
        photosByJobId: {},
      });
      expect(q1Csv.totalGrossCents).toBe(33000);
      expect(q1Csv.totalGstCollectedCents).toBe(3000);
      expect(q1Csv.totalExpensesCents).toBe(22000);
      expect(q1Csv.totalGstPaidCents).toBe(2000);

      // Q2 BAS export: must NOT double-claim Q1 job's expenses (#2), and MUST emit CN-1502 as negative row & PDF (#3)
      const q2Zip = await buildBasExportZip(
        {
          period: { periodLabel: q2.label, startDate: q2.startDate, endDate: q2.endDate },
          profile: makeProfile({ gst_registered: true }),
          clients: [client],
          jobs: [q1Job],
          lineItemsByJobId: { [q1Job.id]: q1Items },
          documentsByJobId: { [q1Job.id]: [q1Inv, q2CreditNote] },
          photosByJobId: {},
        },
        basRuntime
      );
      expect(q2Zip.summary.totalExpensesCents).toBe(0);
      expect(q2Zip.summary.totalGstPaidCents).toBe(0);
      expect(q2Zip.summary.totalGrossCents).toBe(-11000);
      expect(q2Zip.summary.totalGstCollectedCents).toBe(-1000);
      expect(q2Zip.summary.csvContent).toContain('CN-1502,2026-10-01');
      expect(q2Zip.summary.csvContent).toContain("CREDIT_NOTE,'-110.00,'-10.00,0.00,0.00");
      expect(q2Zip.invoicePdfCount).toBe(1);
    });

    it('resolves restored signature_path from a prior device container, computes qty & ex-GST supplier expenses, and never double-deducts credit notes on voided invoices', async () => {
      // Bug 2: Restored signature_path pointing to an old iOS container UUID still resolves inside current sandbox
      const sigFile = path.join(
        docDirUri.slice(7),
        'docketpad_media',
        'signatures',
        'sig_restored.png'
      );
      fs.writeFileSync(sigFile, Buffer.from(VALID_1X1_PNG_BASE64, 'base64'));
      const oldDeviceSigPath =
        'file:///var/mobile/Containers/Data/Application/OLD-UUID-1234/Documents/docketpad_media/signatures/sig_restored.png';
      const loadedSig = await loadSandboxedSignatureDataUri(
        oldDeviceSigPath,
        docDirUri,
        async (uri) =>
          fs.readFileSync(uri.slice(7)).toString('base64')
      );
      expect(loadedSig).toContain('data:image/png;base64,');

      // Bug 3 & Bug 5: Supplier expenses use frozen doc.gst_registered (even if profile.gst_registered later changes),
      // and credit notes linked to a voided invoice are not emitted as negative sales
      const q2 = resolveAustralianQuarter(2, 2027);
      const client = makeClient();
      const jobExp: Job = {
        id: 'job-exp',
        client_id: client.id,
        status: 'paid',
        trade_meta_json: null,
        notes: null,
        created_at: '2026-10-10T01:00:00.000Z',
        updated_at: '2026-10-10T02:00:00.000Z',
      };
      const expItems: readonly LineItem[] = [
        {
          id: 'li-exp-1',
          job_id: jobExp.id,
          type: 'part',
          description: 'LED Battens',
          qty: 1,
          unit_price_cents: 110000,
          is_tax_inclusive: true,
          gst_applicable: true,
          cost_price_cents: 22000,
        },
      ];
      const expInv: DocumentRecord = {
        id: 'doc-exp-inv',
        job_id: jobExp.id,
        doc_type: 'invoice',
        doc_number: 'INV-2001',
        status: 'paid',
        subtotal_cents: 100000,
        gst_cents: 10000,
        total_cents: 110000,
        amount_paid_cents: 110000,
        signature_path: null,
        issued_at: '2026-10-12T00:00:00.000Z',
        paid_at: '2026-10-12T05:00:00.000Z',
        related_document_id: null,
        lines_snapshot_json: JSON.stringify(expItems),
        void_reason: null,
        voided_at: null,
        gst_registered: true,
      };
      const voidInv: DocumentRecord = {
        id: 'doc-void-inv',
        job_id: jobExp.id,
        doc_type: 'invoice',
        doc_number: 'INV-2002',
        status: 'void',
        subtotal_cents: 10000,
        gst_cents: 1000,
        total_cents: 11000,
        amount_paid_cents: 0,
        signature_path: null,
        issued_at: '2026-10-15T00:00:00.000Z',
        paid_at: null,
        related_document_id: null,
        lines_snapshot_json: null,
        void_reason: 'Voided test',
        voided_at: '2026-10-16T00:00:00.000Z',
        gst_registered: true,
      };
      const orphanedCn: DocumentRecord = {
        id: 'doc-orphan-cn',
        job_id: jobExp.id,
        doc_type: 'credit_note',
        doc_number: 'CN-2003',
        status: 'sent',
        subtotal_cents: 10000,
        gst_cents: 1000,
        total_cents: 11000,
        amount_paid_cents: 0,
        signature_path: null,
        issued_at: '2026-10-17T00:00:00.000Z',
        paid_at: null,
        related_document_id: voidInv.id,
        lines_snapshot_json: null,
        void_reason: 'Legacy link',
        voided_at: null,
        gst_registered: true,
      };

      const csv = buildBasSummaryCsv({
        period: {
          periodLabel: q2.label,
          startDate: q2.startDate,
          endDate: q2.endDate,
        },
        profile: makeProfile({ gst_registered: false }),
        clients: [client],
        jobs: [jobExp],
        lineItemsByJobId: { [jobExp.id]: expItems },
        documentsByJobId: { [jobExp.id]: [expInv, voidInv, orphanedCn] },
        photosByJobId: {},
      });
      expect(csv.totalExpensesCents).toBe(22000);
      expect(csv.totalGstPaidCents).toBe(2000);
      expect(csv.totalGrossCents).toBe(110000);
      expect(csv.totalGstCollectedCents).toBe(10000);

      // Rotated iOS container UUID receipt path resolves cleanly in buildBasExportZip,
      // while traversal before /docketpad_media/ is still rejected, and orphaned docketpad_bas_stage_* dirs are swept
      const toFs = (u: string) =>
        u.startsWith('file://') ? u.slice('file://'.length) : u;
      const rotatedReceiptFile = path.join(
        toFs(docDirUri),
        'docketpad_media',
        'receipts',
        'rec_after_ios_update.jpg'
      );
      fs.writeFileSync(
        rotatedReceiptFile,
        Buffer.from([0xff, 0xd8, 0xff, 0xd9])
      );

      const exportFs = createRealExportCacheFs(cacheDirUri);
      const crashedBasStageDir = path.join(
        toFs(getExportCacheDir(cacheDirUri)),
        'docketpad_bas_stage_crashed99',
        'Receipts'
      );
      fs.mkdirSync(crashedBasStageDir, { recursive: true });
      fs.writeFileSync(
        path.join(crashedBasStageDir, 'leaked_receipt.jpg'),
        Buffer.from([0xff, 0xd8, 0xff, 0xd9])
      );

      const crashSweep = await purgeExportCache(exportFs, {
        minAgeMs: 0,
        respectActiveShareGrace: false,
      });
      expect(crashSweep.sweptCount).toBe(1);
      expect(
        fs.existsSync(
          path.join(
            toFs(getExportCacheDir(cacheDirUri)),
            'docketpad_bas_stage_crashed99'
          )
        )
      ).toBe(false);

      const pdfRuntime: PdfGeneratorRuntime = {
        documentDirectory: docDirUri,
        exportCacheFs: exportFs,
        generateToken: () => 'basrot01',
        async readFileAsBase64(uri: string) {
          return fs.readFileSync(toFs(uri)).toString('base64');
        },
        async printHtmlToPdfFile(html: string) {
          const tmpPdf = path.join(tempRoot, 'print_rot.pdf');
          fs.writeFileSync(tmpPdf, `%PDF-1.4\n${html}\n%%EOF`);
          return { uri: `file://${tmpPdf}` };
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteFileIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.rmSync(toFs(uri), { recursive: true, force: true });
          }
        },
      };
      const basRuntime: BasZipExportRuntime = {
        pdfRuntime,
        async ensureDirectoryExists(dirUri: string) {
          fs.mkdirSync(toFs(dirUri), { recursive: true });
        },
        async writeUtf8File(fileUri: string, content: string) {
          fs.writeFileSync(toFs(fileUri), content, 'utf8');
        },
        async copyFile(fromUri: string, toUri: string) {
          fs.copyFileSync(toFs(fromUri), toFs(toUri));
        },
        async moveFile(fromUri: string, toUri: string) {
          fs.renameSync(toFs(fromUri), toFs(toUri));
        },
        async deleteEntryIdempotent(uri: string) {
          if (fs.existsSync(toFs(uri))) {
            fs.rmSync(toFs(uri), { recursive: true, force: true });
          }
        },
        async zipDirectory(sourceDirUri: string, targetZipUri: string) {
          execFileSync('python3', [
            '-c',
            `import os, sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(src):
        for f in files:
            full = os.path.join(root, f)
            zf.write(full, os.path.relpath(full, src))
`,
            toFs(sourceDirUri),
            toFs(targetZipUri),
          ]);
        },
      };

      const rotatedZip = await buildBasExportZip(
        {
          period: {
            periodLabel: q2.label,
            startDate: q2.startDate,
            endDate: q2.endDate,
          },
          profile: makeProfile({ gst_registered: true }),
          clients: [client],
          jobs: [jobExp],
          lineItemsByJobId: { [jobExp.id]: expItems },
          documentsByJobId: { [jobExp.id]: [expInv] },
          photosByJobId: {
            [jobExp.id]: [
              {
                id: 'rec-rotated',
                job_id: jobExp.id,
                file_path:
                  'file:///var/mobile/Containers/Data/Application/OLD-UUID-1234/Documents/docketpad_media/receipts/rec_after_ios_update.jpg',
                type: 'receipt',
                include_on_pdf: false,
                caption: null,
                created_at: '2026-10-12T01:00:00.000Z',
              },
            ],
          },
        },
        basRuntime
      );
      expect(rotatedZip.receiptPhotoCount).toBe(1);

      // Traversal path containing /docketpad_media/ must still be rejected
      await expect(
        buildBasExportZip(
          {
            period: {
              periodLabel: q2.label,
              startDate: q2.startDate,
              endDate: q2.endDate,
            },
            profile: makeProfile({ gst_registered: true }),
            clients: [client],
            jobs: [jobExp],
            lineItemsByJobId: { [jobExp.id]: expItems },
            documentsByJobId: { [jobExp.id]: [expInv] },
            photosByJobId: {
              [jobExp.id]: [
                {
                  id: 'rec-traversal',
                  job_id: jobExp.id,
                  file_path:
                    'file:///var/tmp/../docketpad_media/receipts/rec_after_ios_update.jpg',
                  type: 'receipt',
                  include_on_pdf: false,
                  caption: null,
                  created_at: '2026-10-12T01:00:00.000Z',
                },
              ],
            },
          },
          basRuntime
        )
      ).rejects.toThrow(SandboxViolationError);

      // Bug 13: Credit notes linked to voided invoices are excluded from both BAS_Summary.csv and /Invoices/ PDFs
      const voidParentZip = await buildBasExportZip(
        {
          period: {
            periodLabel: q2.label,
            startDate: q2.startDate,
            endDate: q2.endDate,
          },
          profile: makeProfile({ gst_registered: true }),
          clients: [client],
          jobs: [jobExp],
          lineItemsByJobId: { [jobExp.id]: expItems },
          documentsByJobId: { [jobExp.id]: [voidInv, orphanedCn] },
          photosByJobId: {},
        },
        basRuntime
      );
      expect(voidParentZip.summary.totalGrossCents).toBe(0);
      expect(voidParentZip.invoicePdfCount).toBe(0);
    });
  });
});
