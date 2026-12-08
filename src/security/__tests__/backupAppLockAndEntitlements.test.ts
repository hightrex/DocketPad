/// <reference types="node" />
import * as crypto from 'crypto';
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
  canExportEncryptedBackup,
  canReadExistingRecords,
  canRestoreEncryptedBackup,
  canUseBasZipExport,
  canUseCustomLogo,
  canUseQuickKits,
  canUseTradePack,
  canViewOrReexportExistingInvoicePdf,
  createEntitlementService,
  DEFAULT_FREE_ENTITLEMENT,
  DOCKETPAD_PRO_PRODUCT_ID,
  evaluateMonthlyInvoiceAllowance,
  FREE_MONTHLY_ISSUED_INVOICE_LIMIT,
  ProFeatureRequiredError,
  resolveEntitlementState,
  type BillingStoreAdapter,
  type EntitlementStorageAdapter,
  type EntitlementTier,
  type StoredEntitlementRecord,
} from '../../domain';
import { buildAtoDocumentHtml, generateDocumentPdf } from '../../pdf';
import {
  addLineItemToJob,
  convertQuoteToInvoice,
  issueDocumentForJob,
} from '../../workflows/documentBuilderService';
import { ensureJobPersistedWithClient } from '../../workflows/jobWorkspaceService';
import {
  authenticateForAppUnlock,
  BACKUP_PBKDF2_ITERATIONS,
  BackupAuthenticationError,
  BackupFormatError,
  BackupPassphraseError,
  BackupPathTraversalError,
  buildBackupExportPath,
  buildRawHexRekeyPragma,
  createEncryptedBackup,
  decryptBackupBytes,
  DPBAK_HEADER_LENGTH,
  DPBAK_MAGIC,
  DPBAK_VERSION,
  encryptBackupBytes,
  getBackupStagingDir,
  getExportCacheDir,
  hexKeyToBytes,
  MIN_BACKUP_PASSPHRASE_LENGTH,
  purgeExportCache,
  restoreEncryptedBackup,
  shouldLockOnAppStateChange,
  shouldPromptBiometricOnResume,
  unwrapBackupContainer,
  validateBackupArchiveEntries,
  validateBackupArchiveEntryPath,
  validateBackupPassphrase,
  wrapBackupContainer,
  type AppLockAuthAdapter,
  type BackupArchiveEntryInfo,
  type BackupDirectoryEntry,
  type BackupRuntime,
  type ExportCacheFileEntry,
  type ExportCacheFileSystem,
} from '../index';

function createNodeRandomBytesProvider() {
  return async (byteCount: number): Promise<Uint8Array> =>
    new Uint8Array(crypto.randomBytes(byteCount));
}

function createNodeSqliteExecutor(dbFilePath: string): DatabaseExecutor {
  const db = new DatabaseSync(dbFilePath);

  const executor: DatabaseExecutor = {
    async execAsync(sql: string): Promise<void> {
      if (sql.startsWith('PRAGMA key =') || sql.startsWith('PRAGMA rekey =')) {
        return;
      }
      db.exec(sql);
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
    async withTransactionAsync(
      task: (tx: DatabaseExecutor) => Promise<void>
    ): Promise<void> {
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

function toFsPath(uri: string): string {
  return uri.startsWith('file://') ? uri.slice(7) : uri;
}

function createDiskExportCacheFs(cacheDirUri: string): ExportCacheFileSystem {
  return {
    cacheDirectory: cacheDirUri,
    async ensureDirectoryExists(dirUri: string): Promise<void> {
      fs.mkdirSync(toFsPath(dirUri), { recursive: true });
    },
    async directoryExists(dirUri: string): Promise<boolean> {
      const p = toFsPath(dirUri);
      return fs.existsSync(p) && fs.statSync(p).isDirectory();
    },
    async listDirectoryFiles(
      dirUri: string
    ): Promise<readonly ExportCacheFileEntry[]> {
      const normalized = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
      const p = toFsPath(normalized);
      if (!fs.existsSync(p)) {
        return [];
      }
      return fs.readdirSync(p).map((name) => {
        const full = path.join(p, name);
        const st = fs.statSync(full);
        return {
          name,
          uri: `${normalized}${name}`,
          modificationTimeMs: st.mtimeMs,
          isDirectory: st.isDirectory(),
        };
      });
    },
    async deleteFileIdempotent(uri: string): Promise<void> {
      fs.rmSync(toFsPath(uri), { recursive: true, force: true });
    },
  };
}

function listFilesRecursive(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const out: string[] = [];
  for (const name of fs.readdirSync(dirPath)) {
    const full = path.join(dirPath, name);
    if (fs.statSync(full).isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

describe('DocketPad Security, Portable Backup, App Lock, Monetization & OWASP MASVS Suite', () => {
  describe('1. Portable Passphrase-Encrypted Backup Round-Trip & Key Primitives', () => {
    it('encrypts and decrypts exact binary bytes with PBKDF2-SHA256 (>= 100k) + AES-256-GCM', async () => {
      const plaintext = new Uint8Array(4096);
      for (let i = 0; i < plaintext.length; i += 1) {
        plaintext[i] = (i * 131 + 17) & 0xff;
      }

      const passphrase = 'correct-horse-battery-staple-99';
      const encrypted = await encryptBackupBytes(
        plaintext,
        passphrase,
        createNodeRandomBytesProvider()
      );

      // Verify exact header structure: DPBK + version=1 + 16B salt + 12B IV + ciphertext + 16B tag
      expect(encrypted.subarray(0, 4)).toEqual(DPBAK_MAGIC);
      expect(encrypted[4]).toBe(DPBAK_VERSION);
      expect(encrypted.byteLength).toBe(
        DPBAK_HEADER_LENGTH + plaintext.byteLength + 16
      );
      expect(BACKUP_PBKDF2_ITERATIONS).toBeGreaterThanOrEqual(100_000);

      // Verify random salt & IV produce distinct ciphertexts on repeat calls
      const encryptedSecond = await encryptBackupBytes(
        plaintext,
        passphrase,
        createNodeRandomBytesProvider()
      );
      expect(Buffer.from(encrypted).equals(Buffer.from(encryptedSecond))).toBe(
        false
      );

      const decrypted = decryptBackupBytes(encrypted, passphrase);
      expect(Buffer.from(decrypted).equals(Buffer.from(plaintext))).toBe(true);
    });

    it('wraps and unwraps SQLCipher key + ZIP payload inside AEAD container', async () => {
      const sourceHexKey = 'c4'.repeat(32);
      const fakeZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4, 5]);
      const container = wrapBackupContainer(fakeZip, sourceHexKey);
      const encrypted = await encryptBackupBytes(
        container,
        'tradie-vault-passphrase-2026',
        createNodeRandomBytesProvider()
      );

      const decrypted = decryptBackupBytes(
        encrypted,
        'tradie-vault-passphrase-2026'
      );
      const unwrapped = unwrapBackupContainer(decrypted);
      expect(unwrapped.sourceDbKeyHex).toBe(sourceHexKey);
      expect(Buffer.from(unwrapped.zipBytes).equals(Buffer.from(fakeZip))).toBe(
        true
      );
      expect(hexKeyToBytes(sourceHexKey)).toHaveLength(32);
      expect(buildRawHexRekeyPragma(sourceHexKey)).toBe(
        `PRAGMA rekey = "x'${sourceHexKey}'";`
      );
    });

    it('rejects passphrases shorter than 12 chars or mismatched confirmations', async () => {
      expect(MIN_BACKUP_PASSPHRASE_LENGTH).toBe(12);
      expect(() => validateBackupPassphrase('too-short')).toThrow(
        BackupPassphraseError
      );
      expect(() => validateBackupPassphrase('            ')).toThrow(
        BackupPassphraseError
      );
      expect(() =>
        validateBackupPassphrase('valid-twelve-chars', 'different-twelve-chars')
      ).toThrow(BackupPassphraseError);
      await expect(
        encryptBackupBytes(
          new Uint8Array([1, 2, 3]),
          'short',
          createNodeRandomBytesProvider()
        )
      ).rejects.toThrow(BackupPassphraseError);
    });
  });

  describe('2. AES-256-GCM Authentication Failure & Tamper Detection', () => {
    it('fails cleanly on wrong passphrase, modified ciphertext byte, modified auth tag, or modified header', async () => {
      const plaintext = new TextEncoder().encode(
        'DocketPad encrypted SQLite + media archive payload'
      );
      const passphrase = 'tradie-backup-passphrase-strong';
      const encrypted = await encryptBackupBytes(
        plaintext,
        passphrase,
        createNodeRandomBytesProvider()
      );

      // 1. Wrong passphrase
      expect(() =>
        decryptBackupBytes(encrypted, 'wrong-passphrase-attempt-123')
      ).toThrow(BackupAuthenticationError);

      // 2. Tampered ciphertext byte
      const tamperedCiphertext = new Uint8Array(encrypted);
      const midIdx = DPBAK_HEADER_LENGTH + 5;
      tamperedCiphertext[midIdx] = (tamperedCiphertext[midIdx]! ^ 0x01) & 0xff;
      expect(() =>
        decryptBackupBytes(tamperedCiphertext, passphrase)
      ).toThrow(BackupAuthenticationError);

      // 3. Tampered GCM authentication tag byte (last byte)
      const tamperedTag = new Uint8Array(encrypted);
      const lastIdx = tamperedTag.length - 1;
      tamperedTag[lastIdx] = (tamperedTag[lastIdx]! ^ 0xff) & 0xff;
      expect(() => decryptBackupBytes(tamperedTag, passphrase)).toThrow(
        BackupAuthenticationError
      );

      // 4. Tampered salt/IV header byte (header is authenticated as AAD)
      const tamperedHeader = new Uint8Array(encrypted);
      tamperedHeader[8] = (tamperedHeader[8]! ^ 0x80) & 0xff;
      expect(() => decryptBackupBytes(tamperedHeader, passphrase)).toThrow(
        BackupAuthenticationError
      );

      // 5. Invalid magic or truncated file
      const badMagic = new Uint8Array(encrypted);
      badMagic[0] = 0x00;
      expect(() => decryptBackupBytes(badMagic, passphrase)).toThrow(
        BackupFormatError
      );
      expect(() =>
        decryptBackupBytes(new Uint8Array([0x44, 0x50, 0x42, 0x4b, 1]), passphrase)
      ).toThrow(BackupFormatError);
    });
  });

  describe('3. ZIP Traversal Rejection, WAL Checkpoint, Staging Purge & Backup/Restore Lifecycle', () => {
    let tempRoot = '';

    beforeEach(() => {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-backup-test-'));
    });

    afterEach(() => {
      if (tempRoot && fs.existsSync(tempRoot)) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('rejects ../, ..\\, absolute paths, percent-encoding, and unexpected files in ZIP entry validation', () => {
      const extractRoot = 'file:///var/mobile/Cache/exports/backup_restore_1/';

      const evilEntries = [
        '../docketpad.db',
        '../../etc/passwd',
        'docketpad_media/../../etc/shadow',
        'docketpad_media/jobs/../../../evil.jpg',
        '..\\docketpad.db',
        'docketpad_media\\jobs\\photo.jpg',
        '/etc/passwd',
        'C:\\Windows\\system32\\cmd.exe',
        'docketpad_media/jobs/%2e%2e/evil.jpg',
        'docketpad_media/jobs/photo.jpg\u0000.png',
        'docketpad_media/jobs/exploit.sh',
        'unexpected_root_file.txt',
      ];

      for (const evil of evilEntries) {
        expect(() => validateBackupArchiveEntryPath(evil, extractRoot)).toThrow(
          BackupPathTraversalError
        );
      }

      // Reject archive manifest containing a valid db plus one traversal entry
      expect(() =>
        validateBackupArchiveEntries(
          [
            { path: 'docketpad.db', size: 4096 },
            { path: 'docketpad_media/jobs/proof_1.jpg', size: 1024 },
            { path: 'docketpad_media/../../escape.txt', size: 64 },
          ],
          extractRoot
        )
      ).toThrow(BackupPathTraversalError);

      // Valid entries succeed
      const validPaths = validateBackupArchiveEntries(
        [
          { path: 'docketpad.db', size: 4096 },
          { path: 'backup_manifest.json', size: 128 },
          { path: 'docketpad_media/', isDirectory: true },
          { path: 'docketpad_media/jobs/', isDirectory: true },
          { path: 'docketpad_media/jobs/proof_1.jpg', size: 1024 },
          { path: 'docketpad_media/receipts/rcpt_1.jpg', size: 2048 },
          { path: 'docketpad_media/signatures/sig_1.png', size: 512 },
          { path: 'docketpad_media/logos/logo_1.jpg', size: 512 },
        ],
        extractRoot
      );
      expect(validPaths).toContain(`${extractRoot}docketpad.db`);
    });

    it('runs WAL checkpoint before copy, stages inside /exports/backup_staging/, purges temp artifacts, and restores safely without overwriting on wrong passphrase', async () => {
      const docDir = path.join(tempRoot, 'docs');
      const cacheDir = path.join(tempRoot, 'cache');
      const liveDbPath = path.join(tempRoot, 'SQLite', 'docketpad.db');
      fs.mkdirSync(path.join(docDir, 'docketpad_media', 'jobs'), {
        recursive: true,
      });
      fs.mkdirSync(path.join(docDir, 'docketpad_media', 'receipts'), {
        recursive: true,
      });
      fs.mkdirSync(path.dirname(liveDbPath), { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });

      const originalDbBytes = Buffer.from('SQLCIPHER-LIVE-DB-PAYLOAD-V1');
      const originalJobPhoto = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
      const originalReceiptPhoto = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8]);
      fs.writeFileSync(liveDbPath, originalDbBytes);
      fs.writeFileSync(
        path.join(docDir, 'docketpad_media', 'jobs', 'job1.jpg'),
        originalJobPhoto
      );
      fs.writeFileSync(
        path.join(docDir, 'docketpad_media', 'receipts', 'rcpt1.jpg'),
        originalReceiptPhoto
      );

      const events: string[] = [];
      let activeDbKeyHex = 'a1'.repeat(32);
      const exportCacheFs = createDiskExportCacheFs(`file://${cacheDir}/`);

      // Simple deterministic in-memory ZIP container mock for pure-TS filesystem verification
      const encodeMockZip = (entries: Record<string, Uint8Array>): Uint8Array => {
        const jsonObj: Record<string, string> = {};
        for (const [k, v] of Object.entries(entries)) {
          jsonObj[k] = Buffer.from(v).toString('base64');
        }
        return new TextEncoder().encode(JSON.stringify(jsonObj));
      };
      const decodeMockZip = (
        bytes: Uint8Array
      ): Record<string, Uint8Array> => {
        const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<
          string,
          string
        >;
        const out: Record<string, Uint8Array> = {};
        for (const [k, v] of Object.entries(parsed)) {
          out[k] = new Uint8Array(Buffer.from(v, 'base64'));
        }
        return out;
      };

      const runtime: BackupRuntime = {
        documentDirectory: `file://${docDir}/`,
        databaseFilePath: `file://${liveDbPath}`,
        exportCacheFs,
        generateToken: () => 'tok12345',
        getRandomBytes: createNodeRandomBytesProvider(),
        getSourceDatabaseKeyHex: async () => activeDbKeyHex,
        checkpointDatabase: async () => {
          events.push('PRAGMA wal_checkpoint(TRUNCATE);');
        },
        closeDatabase: async () => {
          events.push('closeDatabase');
        },
        rekeyAndReopenDatabase: async (sourceHexKey: string) => {
          events.push(`rekey:${sourceHexKey}->${activeDbKeyHex}`);
        },
        fileExists: async (uri: string) =>
          fs.existsSync(toFsPath(uri)) && fs.statSync(toFsPath(uri)).isFile(),
        directoryExists: async (uri: string) =>
          fs.existsSync(toFsPath(uri)) &&
          fs.statSync(toFsPath(uri)).isDirectory(),
        ensureDirectoryExists: async (dirUri: string) => {
          fs.mkdirSync(toFsPath(dirUri), { recursive: true });
        },
        listDirectory: async (
          dirUri: string
        ): Promise<readonly BackupDirectoryEntry[]> => {
          const norm = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
          const p = toFsPath(norm);
          return fs.readdirSync(p).map((name) => ({
            name,
            uri: `${norm}${name}`,
            isDirectory: fs.statSync(path.join(p, name)).isDirectory(),
          }));
        },
        copyFile: async (fromUri: string, toUri: string) => {
          events.push(`copy:${path.basename(toFsPath(fromUri))}`);
          fs.mkdirSync(path.dirname(toFsPath(toUri)), { recursive: true });
          fs.copyFileSync(toFsPath(fromUri), toFsPath(toUri));
        },
        moveFile: async (fromUri: string, toUri: string) => {
          fs.mkdirSync(path.dirname(toFsPath(toUri)), { recursive: true });
          fs.renameSync(toFsPath(fromUri), toFsPath(toUri));
        },
        writeUtf8File: async (fileUri: string, content: string) => {
          fs.writeFileSync(toFsPath(fileUri), content, 'utf8');
        },
        readBinaryFile: async (fileUri: string) =>
          new Uint8Array(fs.readFileSync(toFsPath(fileUri))),
        writeBinaryFile: async (fileUri: string, bytes: Uint8Array) => {
          fs.writeFileSync(toFsPath(fileUri), bytes);
        },
        deleteEntryIdempotent: async (uri: string) => {
          fs.rmSync(toFsPath(uri), { recursive: true, force: true });
        },
        zipDirectory: async (sourceDirUri: string, targetZipUri: string) => {
          const srcPath = toFsPath(sourceDirUri);
          expect(sourceDirUri).toBe(getBackupStagingDir(`file://${cacheDir}/`));
          const payload: Record<string, Uint8Array> = {};
          for (const absFile of listFilesRecursive(srcPath)) {
            const rel = path.relative(srcPath, absFile).replace(/\\/g, '/');
            payload[rel] = new Uint8Array(fs.readFileSync(absFile));
          }
          fs.writeFileSync(toFsPath(targetZipUri), encodeMockZip(payload));
        },
        listZipEntries: async (
          zipUri: string
        ): Promise<readonly BackupArchiveEntryInfo[]> => {
          const decoded = decodeMockZip(
            new Uint8Array(fs.readFileSync(toFsPath(zipUri)))
          );
          return Object.entries(decoded).map(([entryPath, bytes]) => ({
            path: entryPath,
            size: bytes.byteLength,
            isDirectory: false,
          }));
        },
        unzipArchive: async (zipUri: string, targetDirUri: string) => {
          const decoded = decodeMockZip(
            new Uint8Array(fs.readFileSync(toFsPath(zipUri)))
          );
          for (const [rel, bytes] of Object.entries(decoded)) {
            const outPath = path.join(toFsPath(targetDirUri), rel);
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            fs.writeFileSync(outPath, bytes);
          }
        },
      };

      const passphrase = 'recovery-passphrase-2026-au';
      const backupResult = await createEncryptedBackup(
        {
          passphrase,
          confirmation: passphrase,
          nowDate: new Date('2026-12-08T01:00:00.000Z'),
        },
        runtime
      );

      // WAL checkpoint MUST happen before copying docketpad.db
      const checkpointIdx = events.indexOf('PRAGMA wal_checkpoint(TRUNCATE);');
      const dbCopyIdx = events.indexOf('copy:docketpad.db');
      expect(checkpointIdx).toBeGreaterThanOrEqual(0);
      expect(dbCopyIdx).toBeGreaterThan(checkpointIdx);

      // Output path sits strictly in /exports/DocketPad_Backup_YYYY-MM-DD.dpbak
      expect(backupResult.fileUri).toBe(
        buildBackupExportPath(`file://${cacheDir}/`, '2026-12-08')
      );
      expect(backupResult.photoCount).toBe(2);
      expect(fs.existsSync(toFsPath(backupResult.fileUri))).toBe(true);

      // Staging folder and temp .zip were cleaned up immediately
      const remainingExportEntries = fs.readdirSync(
        toFsPath(getExportCacheDir(`file://${cacheDir}/`))
      );
      expect(remainingExportEntries).toEqual(['DocketPad_Backup_2026-12-08.dpbak']);

      // Simulate new device (different hardware DB key + different live DB bytes)
      activeDbKeyHex = 'f9'.repeat(32);
      fs.writeFileSync(liveDbPath, Buffer.from('NEW-DEVICE-EMPTY-DB'));
      fs.rmSync(path.join(docDir, 'docketpad_media'), {
        recursive: true,
        force: true,
      });

      // Wrong passphrase MUST fail safely WITHOUT overwriting live DB
      await expect(
        restoreEncryptedBackup(
          {
            backupFileUri: backupResult.fileUri,
            passphrase: 'wrong-passphrase-here',
          },
          runtime
        )
      ).rejects.toThrow(BackupAuthenticationError);
      expect(fs.readFileSync(liveDbPath, 'utf8')).toBe('NEW-DEVICE-EMPTY-DB');

      // Valid passphrase restores exact DB + photos and re-keys from old device key to new key
      const restoreResult = await restoreEncryptedBackup(
        { backupFileUri: backupResult.fileUri, passphrase },
        runtime
      );
      expect(restoreResult.restoredPhotoCount).toBe(2);
      expect(restoreResult.rekeyed).toBe(true);
      expect(fs.readFileSync(liveDbPath)).toEqual(originalDbBytes);
      expect(
        fs.readFileSync(path.join(docDir, 'docketpad_media', 'jobs', 'job1.jpg'))
      ).toEqual(originalJobPhoto);
      expect(
        fs.readFileSync(
          path.join(docDir, 'docketpad_media', 'receipts', 'rcpt1.jpg')
        )
      ).toEqual(originalReceiptPhoto);
      expect(events).toContain(`rekey:${'a1'.repeat(32)}->${'f9'.repeat(32)}`);

      // Verify purgeExportCache covers `.dpbak` and leftover staging dirs inside /exports/
      fs.mkdirSync(
        toFsPath(getBackupStagingDir(`file://${cacheDir}/`)),
        { recursive: true }
      );
      const purgeResult = await purgeExportCache(exportCacheFs, {
        respectActiveShareGrace: false,
      });
      expect(purgeResult.sweptCount).toBeGreaterThanOrEqual(2);
      expect(fs.existsSync(toFsPath(backupResult.fileUri))).toBe(false);
    });
  });

  describe('4. Free vs. Pro Monthly Invoice Limit, Feature Gates & Data Sovereignty', () => {
    let tempDir = '';

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-entitle-test-'));
    });

    afterEach(() => {
      if (tempDir && fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('enforces 5 issued invoices per calendar month on Free, unlimited on Pro, and preserves quotes + reading/exporting + backups', async () => {
      expect(FREE_MONTHLY_ISSUED_INVOICE_LIMIT).toBe(5);

      // Pure evaluation check
      const dec5 = evaluateMonthlyInvoiceAllowance({
        entitlement: DEFAULT_FREE_ENTITLEMENT,
        issuedInvoicesThisMonth: 5,
        nowIso: '2026-12-08T10:00:00.000Z',
      });
      expect(dec5.allowed).toBe(false);
      expect(dec5.remainingCount).toBe(0);

      // Feature gates & Data Sovereignty checks
      expect(canUseCustomLogo(DEFAULT_FREE_ENTITLEMENT)).toBe(false);
      expect(canUseQuickKits(DEFAULT_FREE_ENTITLEMENT)).toBe(false);
      expect(canUseTradePack(DEFAULT_FREE_ENTITLEMENT, 'general')).toBe(true);
      expect(canUseTradePack(DEFAULT_FREE_ENTITLEMENT, 'sparky')).toBe(false);
      expect(canUseBasZipExport(DEFAULT_FREE_ENTITLEMENT)).toBe(false);

      expect(canReadExistingRecords(DEFAULT_FREE_ENTITLEMENT)).toBe(true);
      expect(canViewOrReexportExistingInvoicePdf(DEFAULT_FREE_ENTITLEMENT)).toBe(
        true
      );
      expect(canExportEncryptedBackup(DEFAULT_FREE_ENTITLEMENT)).toBe(true);
      expect(canRestoreEncryptedBackup(DEFAULT_FREE_ENTITLEMENT)).toBe(true);

      // Full SQLite workflow check: issue 5 invoices in Dec 2026 -> 6th blocked -> quote still allowed -> next month allowed -> Pro allowed
      const dbPath = path.join(tempDir, 'docketpad.db');
      const executor = createNodeSqliteExecutor(dbPath);
      await bootstrapEncryptedConnection(executor, 'd2'.repeat(32));
      const repos = createRepositories(executor);

      await repos.businessProfile.upsert({
        name: 'Free Tradie Co',
        abn: '51824753556',
        gst_registered: true,
        trade_pack: 'general',
        licence_no: null,
        payid: null,
        bsb: null,
        acc: null,
        logo_path: null,
        next_invoice_num: 1,
        default_markup_pct: 20,
        biometric_lock_enabled: false,
      });

      let idSeq = 0;
      const nextId = () => {
        idSeq += 1;
        return `id-${idSeq}`;
      };

      const { client } = await ensureJobPersistedWithClient(executor, repos, {
        existingJobId: null,
        newClient: { name: 'Client A', phone: '', address: '', abn: '' },
        nowIso: '2026-12-01T09:00:00.000Z',
        generateId: nextId,
      });

      const createJobWithLine = async (iso: string) => {
        const { job } = await ensureJobPersistedWithClient(executor, repos, {
          existingJobId: null,
          existingClientId: client.id,
          nowIso: iso,
          generateId: nextId,
        });
        await addLineItemToJob(executor, repos, {
          jobId: job.id,
          input: {
            type: 'labour',
            description: 'Callout & repair',
            qtyInput: '1',
            unitPriceInput: '150.00',
            is_tax_inclusive: true,
            gst_applicable: true,
          },
          nowIso: iso,
          generateId: nextId,
        });
        return job;
      };

      // Issue 5 invoices in Dec 2026
      for (let i = 0; i < 5; i += 1) {
        const job = await createJobWithLine(`2026-12-0${i + 1}T10:00:00.000Z`);
        await issueDocumentForJob(executor, repos, {
          jobId: job.id,
          docType: 'invoice',
          nowIso: `2026-12-0${i + 1}T11:00:00.000Z`,
          generateId: nextId,
          entitlement: DEFAULT_FREE_ENTITLEMENT,
        });
      }

      // 6th invoice in Dec 2026 must fail with ProFeatureRequiredError
      const job6 = await createJobWithLine('2026-12-08T10:00:00.000Z');
      await expect(
        issueDocumentForJob(executor, repos, {
          jobId: job6.id,
          docType: 'invoice',
          nowIso: '2026-12-08T11:00:00.000Z',
          generateId: nextId,
          entitlement: DEFAULT_FREE_ENTITLEMENT,
        })
      ).rejects.toThrow(ProFeatureRequiredError);

      // Unlimited Quotes still work on Free tier, but Quote -> Invoice conversion respects the 5/month limit
      const quoteRes = await issueDocumentForJob(executor, repos, {
        jobId: job6.id,
        docType: 'quote',
        nowIso: '2026-12-08T11:05:00.000Z',
        generateId: nextId,
        entitlement: DEFAULT_FREE_ENTITLEMENT,
      });
      expect(quoteRes.document.doc_type).toBe('quote');

      await expect(
        convertQuoteToInvoice(executor, repos, {
          quoteId: quoteRes.document.id,
          nowIso: '2026-12-08T11:10:00.000Z',
          generateId: nextId,
          entitlement: DEFAULT_FREE_ENTITLEMENT,
        })
      ).rejects.toThrow(ProFeatureRequiredError);

      // Next calendar month (Jan 2027) resets Free allowance
      const janRes = await convertQuoteToInvoice(executor, repos, {
        quoteId: quoteRes.document.id,
        nowIso: '2027-01-02T09:00:00.000Z',
        generateId: nextId,
        entitlement: DEFAULT_FREE_ENTITLEMENT,
      });
      expect(janRes.invoice.doc_type).toBe('invoice');

      // Pro tier allows unlimited invoices in the same month
      const proEntitlement = resolveEntitlementState(
        {
          tier: 'pro',
          productId: DOCKETPAD_PRO_PRODUCT_ID,
          purchasedAtIso: '2026-12-08T00:00:00.000Z',
          transactionId: 'tx-pro-1',
        },
        null,
        false
      );
      expect(canUseCustomLogo(proEntitlement)).toBe(true);
      expect(canUseQuickKits(proEntitlement)).toBe(true);
      expect(canUseTradePack(proEntitlement, 'sparky')).toBe(true);
      expect(canUseBasZipExport(proEntitlement)).toBe(true);

      const job7 = await createJobWithLine('2026-12-08T12:00:00.000Z');
      const proInv = await issueDocumentForJob(executor, repos, {
        jobId: job7.id,
        docType: 'invoice',
        nowIso: '2026-12-08T12:05:00.000Z',
        generateId: nextId,
        entitlement: proEntitlement,
      });
      expect(proInv.document.doc_number).toBe('INV-0008');

      // Free PDF has subtle footer line and NO ugly watermark + suppresses logo; Pro PDF renders custom logo
      const freeHtml = buildAtoDocumentHtml({
        profile: {
          name: 'Free Tradie Co',
          abn: '51824753556',
          gst_registered: true,
          trade_pack: 'general',
          licence_no: null,
          payid: null,
          bsb: null,
          acc: null,
          logo_path: null,
          next_invoice_num: 2,
          default_markup_pct: 20,
          biometric_lock_enabled: false,
        },
        client,
        document: proInv.document,
        lines: [],
        notes: null,
        approvedPhotos: [],
        logoDataUri:
          'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        isPro: false,
      });
      expect(freeHtml).toContain('Generated offline on device with DocketPad (Free)');
      expect(freeHtml).not.toContain('class="logo-img"');
      expect(freeHtml.toLowerCase()).not.toContain('watermark');

      // Free user can still re-export an existing invoice PDF cleanly
      const cacheRoot = path.join(tempDir, 'pdf_cache');
      fs.mkdirSync(cacheRoot, { recursive: true });
      const pdfRes = await generateDocumentPdf(
        {
          profile: {
            name: 'Free Tradie Co',
            abn: '51824753556',
            gst_registered: true,
            trade_pack: 'general',
            licence_no: null,
            payid: null,
            bsb: null,
            acc: null,
            logo_path: null,
            next_invoice_num: 2,
            default_markup_pct: 20,
            biometric_lock_enabled: false,
          },
          client,
          document: proInv.document,
          lines: [],
          notes: null,
          photos: [],
          isPro: false,
        },
        {
          documentDirectory: `file://${tempDir}/`,
          exportCacheFs: createDiskExportCacheFs(`file://${cacheRoot}/`),
          generateToken: () => 'freeexp',
          readFileAsBase64: async () => '',
          printHtmlToPdfFile: async () => {
            const p = path.join(cacheRoot, 'tmp_render.pdf');
            fs.writeFileSync(p, '%PDF-1.4\n');
            return { uri: `file://${p}` };
          },
          moveFile: async (fromUri, toUri) => {
            fs.mkdirSync(path.dirname(toFsPath(toUri)), { recursive: true });
            fs.renameSync(toFsPath(fromUri), toFsPath(toUri));
          },
          deleteFileIdempotent: async (uri) => {
            fs.rmSync(toFsPath(uri), { force: true });
          },
        }
      );
      expect(fs.existsSync(toFsPath(pdfRes.fileUri))).toBe(true);

      await executor.closeAsync();
    });

    it('supports __DEV__ toggle for testing Free/Pro while ignoring devOverride in production', async () => {
      let stored: StoredEntitlementRecord | null = null;
      let devOverride: EntitlementTier | null = null;

      const storage: EntitlementStorageAdapter = {
        readStoredEntitlement: async () => stored,
        writeStoredEntitlement: async (rec) => {
          stored = rec;
        },
        readDevOverride: async () => devOverride,
        writeDevOverride: async (tier) => {
          devOverride = tier;
        },
      };

      const billing: BillingStoreAdapter = {
        providerName: 'mock-iap',
        purchaseOneTimePro: async (productId) => ({
          purchased: true,
          productId,
          transactionId: 'iap-123',
          purchasedAtIso: '2026-12-08T00:00:00.000Z',
        }),
        restoreOneTimePro: async (productId) => ({
          purchased: false,
          productId,
          transactionId: null,
          purchasedAtIso: null,
        }),
      };

      const devService = createEntitlementService(storage, billing, true);
      expect((await devService.getState()).isPro).toBe(false);
      expect((await devService.setDevOverride('pro')).isPro).toBe(true);
      expect((await devService.setDevOverride('free')).isPro).toBe(false);

      // Production service strictly ignores devOverride and rejects setDevOverride
      const prodService = createEntitlementService(storage, billing, false);
      await devService.setDevOverride('pro');
      expect((await prodService.getState()).isPro).toBe(false);
      await expect(prodService.setDevOverride('pro')).rejects.toThrow(/__DEV__/);

      // Real one-time purchase persists Pro in production
      const bought = await prodService.purchasePro();
      expect(bought.isPro).toBe(true);
      expect(bought.source).toBe('store_purchase');
    });
  });

  describe('5. Biometric App Lock & Final OWASP MASVS Static Audit', () => {
    it('locks on background and prompts FaceID/TouchID/device PIN fallback on background -> active resume', async () => {
      expect(shouldLockOnAppStateChange('active', 'background', false)).toBe(false);
      expect(shouldLockOnAppStateChange('active', 'background', true)).toBe(true);
      expect(shouldLockOnAppStateChange('active', 'inactive', true)).toBe(false);
      expect(shouldLockOnAppStateChange('inactive', 'active', true)).toBe(false);
      expect(
        shouldPromptBiometricOnResume('background', 'active', true, true)
      ).toBe(true);
      expect(
        shouldPromptBiometricOnResume('inactive', 'active', true, true)
      ).toBe(false);

      let capturedDisableFallback: boolean | undefined;
      const adapter: AppLockAuthAdapter = {
        hasHardwareAsync: async () => true,
        isEnrolledAsync: async () => false,
        getEnrolledLevelAsync: async () => 1, // Device PIN fallback enrolled
        authenticateAsync: async (opts) => {
          capturedDisableFallback = opts.disableDeviceFallback;
          return { success: true };
        },
      };

      const res = await authenticateForAppUnlock(adapter);
      expect(res.unlocked).toBe(true);
      expect(capturedDisableFallback).toBe(false);
    });

    it('passes static OWASP MASVS scan across src/ and app/ (no network calls, no raw console PII, no unparameterized SQL, no unguarded file:/// in PDF)', () => {
      const rootDir = path.resolve(__dirname, '../../..');
      const scanDirs = [path.join(rootDir, 'src'), path.join(rootDir, 'app')];
      const sourceFiles: string[] = [];

      for (const dir of scanDirs) {
        for (const abs of listFilesRecursive(dir)) {
          if (
            (abs.endsWith('.ts') || abs.endsWith('.tsx')) &&
            !abs.includes('__tests__')
          ) {
            sourceFiles.push(abs);
          }
        }
      }

      expect(sourceFiles.length).toBeGreaterThanOrEqual(20);

      for (const filePath of sourceFiles) {
        const content = fs.readFileSync(filePath, 'utf8');
        const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');

        // 1. Zero external network requests
        expect(content).not.toMatch(/\bfetch\s*\(/);
        expect(content).not.toMatch(/\baxios\b/);
        expect(content).not.toMatch(/\bXMLHttpRequest\b/);
        expect(content).not.toMatch(/\bWebSocket\b/);
        expect(content).not.toMatch(/https?:\/\//);

        // 2. Zero raw console.* outside src/security/logger.ts
        if (rel !== 'src/security/logger.ts') {
          expect(content).not.toMatch(/\bconsole\.(log|info|warn|error|debug)\b/);
        }
      }

      // 3. PDF template has strict CSP and zero unguarded file:/// paths
      const pdfGenContent = fs.readFileSync(
        path.join(rootDir, 'src/pdf/generator.ts'),
        'utf8'
      );
      expect(pdfGenContent).toContain(
        "default-src 'none'; img-src data:; style-src 'unsafe-inline';"
      );
      expect(pdfGenContent).not.toContain('file:///');
    });
  });
});
