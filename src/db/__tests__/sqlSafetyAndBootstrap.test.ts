/// <reference types="node" />
import * as fs from 'fs';
import * as path from 'path';

import {
  bootstrapEncryptedConnection,
  businessProfileQueries,
  clientQueries,
  createRepositories,
  DatabaseExecutor,
  documentQueries,
  jobQueries,
  lineItemQueries,
  ParameterizedQuery,
  photoQueries,
  PRAGMA_CIPHER_VERSION,
  PRAGMA_FOREIGN_KEYS_ON,
  PRAGMA_JOURNAL_WAL,
  PRAGMA_SECURE_DELETE_ON,
  quickKitQueries,
  SqlBindScalar,
  SqlCipherUnavailableError,
} from '../index';

const INJECTION_PAYLOAD = "O'Brien'; DROP TABLE clients;--";
const UNION_INJECTION_PAYLOAD = "' UNION SELECT * FROM business_profile WHERE '1'='1";
const HEX_INJECTION_PAYLOAD = "x'00'; ATTACH DATABASE '/tmp/pwn.db' AS pwn;--";

function assertSafeParameterizedQuery(
  query: ParameterizedQuery,
  expectedUntrustedPayloads: readonly string[]
): void {
  // 1. None of the untrusted SQL injection strings may ever appear in the SQL statement text.
  for (const payload of expectedUntrustedPayloads) {
    expect(query.sql).not.toContain(payload);
    expect(query.sql).not.toContain('DROP TABLE');
    expect(query.sql).not.toContain('ATTACH DATABASE');
  }

  // 2. Placeholder count (`?`) must strictly equal `params.length`.
  const questionMarks = (query.sql.match(/\?/g) ?? []).length;
  expect(questionMarks).toBe(query.params.length);
}

describe('Parameterized SQL Query Builder Safety & SQLCipher Bootstrap', () => {
  describe('SQL Injection Resistance Across All 7 Tables', () => {
    it('isolates classic stacked/quote SQL injection payloads in clients queries', () => {
      const insertQ = clientQueries.insert({
        id: INJECTION_PAYLOAD,
        name: INJECTION_PAYLOAD,
        phone: UNION_INJECTION_PAYLOAD,
        email: HEX_INJECTION_PAYLOAD,
        abn: INJECTION_PAYLOAD,
        address: UNION_INJECTION_PAYLOAD,
      });
      assertSafeParameterizedQuery(insertQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
      ]);
      expect(insertQ.params).toEqual([
        INJECTION_PAYLOAD,
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
      ]);

      const searchQ = clientQueries.searchByName(`100%_wild\\${INJECTION_PAYLOAD}`);
      assertSafeParameterizedQuery(searchQ, [INJECTION_PAYLOAD]);
      expect(searchQ.params[0]).toBe(`%100\\%\\_wild\\\\${INJECTION_PAYLOAD}%`);

      const updateQ = clientQueries.update(INJECTION_PAYLOAD, {
        name: UNION_INJECTION_PAYLOAD,
        email: null,
      });
      assertSafeParameterizedQuery(updateQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
      ]);

      const getQ = clientQueries.getById(INJECTION_PAYLOAD);
      assertSafeParameterizedQuery(getQ, [INJECTION_PAYLOAD]);

      const deleteQ = clientQueries.deleteById(INJECTION_PAYLOAD);
      assertSafeParameterizedQuery(deleteQ, [INJECTION_PAYLOAD]);
    });

    it('isolates injection payloads across business_profile, jobs, line_items, photos, documents, and quick_kits', () => {
      const profileQ = businessProfileQueries.upsert({
        name: INJECTION_PAYLOAD,
        abn: UNION_INJECTION_PAYLOAD,
        gst_registered: true,
        trade_pack: 'sparky',
        licence_no: INJECTION_PAYLOAD,
        payid: HEX_INJECTION_PAYLOAD,
        bsb: INJECTION_PAYLOAD,
        acc: UNION_INJECTION_PAYLOAD,
        logo_path: INJECTION_PAYLOAD,
        next_invoice_num: 1001,
        default_markup_pct: 20,
        biometric_lock_enabled: true,
      });
      assertSafeParameterizedQuery(profileQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
      ]);

      const jobQ = jobQueries.insert({
        id: INJECTION_PAYLOAD,
        client_id: UNION_INJECTION_PAYLOAD,
        status: 'active',
        trade_meta_json: JSON.stringify({ note: INJECTION_PAYLOAD }),
        notes: HEX_INJECTION_PAYLOAD,
        created_at: '2026-12-05T00:00:00.000Z',
        updated_at: '2026-12-05T00:00:00.000Z',
      });
      assertSafeParameterizedQuery(jobQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
      ]);

      const lineItemQ = lineItemQueries.insert({
        id: INJECTION_PAYLOAD,
        job_id: UNION_INJECTION_PAYLOAD,
        type: 'labour',
        description: INJECTION_PAYLOAD,
        qty: 2.5,
        unit_price_cents: 12500,
        is_tax_inclusive: false,
        gst_applicable: true,
        cost_price_cents: 8000,
      });
      assertSafeParameterizedQuery(lineItemQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
      ]);

      const photoQ = photoQueries.insert({
        id: INJECTION_PAYLOAD,
        job_id: UNION_INJECTION_PAYLOAD,
        file_path: HEX_INJECTION_PAYLOAD,
        type: 'job_proof',
        include_on_pdf: true,
        caption: INJECTION_PAYLOAD,
        created_at: '2026-12-05T00:00:00.000Z',
      });
      assertSafeParameterizedQuery(photoQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
      ]);

      const docQ = documentQueries.insert({
        id: INJECTION_PAYLOAD,
        job_id: UNION_INJECTION_PAYLOAD,
        doc_type: 'invoice',
        doc_number: INJECTION_PAYLOAD,
        status: 'sent',
        subtotal_cents: 10000,
        gst_cents: 1000,
        total_cents: 11000,
        amount_paid_cents: 5000,
        signature_path: HEX_INJECTION_PAYLOAD,
        issued_at: '2026-12-05T00:00:00.000Z',
        paid_at: null,
      });
      assertSafeParameterizedQuery(docQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
      ]);

      const kitQ = quickKitQueries.insert({
        id: INJECTION_PAYLOAD,
        name: UNION_INJECTION_PAYLOAD,
        items_json: JSON.stringify([{ description: HEX_INJECTION_PAYLOAD }]),
      });
      assertSafeParameterizedQuery(kitQ, [
        INJECTION_PAYLOAD,
        UNION_INJECTION_PAYLOAD,
        HEX_INJECTION_PAYLOAD,
      ]);
    });

    it('enforces integer cents in query builders and rejects float dollars', () => {
      expect(() =>
        lineItemQueries.insert({
          id: 'li-1',
          job_id: 'job-1',
          type: 'part',
          description: 'Circuit breaker',
          qty: 1,
          unit_price_cents: 45.99,
          is_tax_inclusive: true,
          gst_applicable: true,
          cost_price_cents: 2000,
        })
      ).toThrow(TypeError);
    });

    it('contains zero template-literal SQL interpolation (${) or sqlcipher_export calls across /src/db production files', () => {
      const dbDir = path.resolve(__dirname, '..');
      const files = fs
        .readdirSync(dbDir)
        .filter((f) => f.endsWith('.ts'));

      expect(files.length).toBeGreaterThanOrEqual(5);

      for (const file of files) {
        const source = fs.readFileSync(path.join(dbDir, file), 'utf8');
        expect(source).not.toContain('sqlcipher_export');
      }

      // Specifically verify schema.ts and all SQL_* definitions in queryBuilders.ts have zero template interpolations.
      const schemaSource = fs.readFileSync(path.join(dbDir, 'schema.ts'), 'utf8');
      expect(schemaSource).not.toContain('${');

      const qbSource = fs.readFileSync(path.join(dbDir, 'queryBuilders.ts'), 'utf8');
      const sqlConstMatches = qbSource.match(/const SQL_[A-Z0-9_]+\s*=\s*`[\s\S]*?`;/g) ?? [];
      expect(sqlConstMatches.length).toBeGreaterThanOrEqual(25);
      for (const sqlConst of sqlConstMatches) {
        expect(sqlConst).not.toContain('${');
      }
    });
  });

  describe('Hardened SQLCipher Connection Bootstrap & Repositories', () => {
    const VALID_64_HEX_KEY =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    it('throws fatal SqlCipherUnavailableError and closes DB if PRAGMA cipher_version returns empty or null', async () => {
      let closed = false;
      const unencryptedMockExecutor: DatabaseExecutor = {
        execAsync: jest.fn(async () => undefined),
        runAsync: jest.fn(async () => ({ changes: 0, lastInsertRowId: 0 })),
        getFirstAsync: jest.fn(async () => null),
        getAllAsync: jest.fn(async () => []),
        closeAsync: jest.fn(async () => {
          closed = true;
        }),
      };

      await expect(
        bootstrapEncryptedConnection(unencryptedMockExecutor, VALID_64_HEX_KEY)
      ).rejects.toThrow(SqlCipherUnavailableError);

      expect(closed).toBe(true);
      expect(unencryptedMockExecutor.execAsync).not.toHaveBeenCalled();
    });

    it('verifies cipher_version first, unlocks with raw hex key x\'...\', and enables WAL + secure_delete', async () => {
      const callLog: string[] = [];

      const sqlCipherMockExecutor: DatabaseExecutor = {
        async execAsync(sql: string): Promise<void> {
          callLog.push(sql);
        },
        async runAsync(): Promise<{ changes: number; lastInsertRowId: number }> {
          return { changes: 1, lastInsertRowId: 1 };
        },
        async getFirstAsync<T>(sql: string): Promise<T | null> {
          callLog.push(sql);
          if (sql === PRAGMA_CIPHER_VERSION) {
            return { cipher_version: '4.5.6 community' } as unknown as T;
          }
          return null;
        },
        async getAllAsync<T>(): Promise<T[]> {
          return [];
        },
        async closeAsync(): Promise<void> {
          callLog.push('CLOSE');
        },
      };

      const version = await bootstrapEncryptedConnection(
        sqlCipherMockExecutor,
        VALID_64_HEX_KEY
      );

      expect(version).toBe('4.5.6 community');
      expect(callLog[0]).toBe(PRAGMA_CIPHER_VERSION);
      expect(callLog[1]).toBe(`PRAGMA key = "x'${VALID_64_HEX_KEY}'";`);
      expect(callLog[2]).toBe(PRAGMA_JOURNAL_WAL);
      expect(callLog[3]).toBe(PRAGMA_SECURE_DELETE_ON);
      expect(callLog[4]).toBe(PRAGMA_FOREIGN_KEYS_ON);
    });

    it('maps boolean <-> integer fields properly through typed repositories without string interpolation', async () => {
      const capturedRuns: Array<{ sql: string; params: readonly SqlBindScalar[] }> = [];

      const mockExecutor: DatabaseExecutor = {
        execAsync: async () => undefined,
        runAsync: async (sql, params) => {
          capturedRuns.push({ sql, params });
          return { changes: 1, lastInsertRowId: 1 };
        },
        getFirstAsync: async <T>() =>
          ({
            name: 'Apex Sparky Pty Ltd',
            abn: '51824753556',
            gst_registered: 1,
            trade_pack: 'sparky',
            licence_no: 'EC12345',
            payid: null,
            bsb: '062-000',
            acc: '12345678',
            logo_path: null,
            next_invoice_num: 42,
            default_markup_pct: 20,
            biometric_lock_enabled: 0,
          }) as unknown as T,
        getAllAsync: async () => [],
        closeAsync: async () => undefined,
      };

      const repos = createRepositories(mockExecutor);
      await repos.clients.create({
        id: 'client-1',
        name: INJECTION_PAYLOAD,
        phone: '0412345678',
        email: null,
        abn: null,
        address: null,
      });

      expect(capturedRuns).toHaveLength(1);
      expect(capturedRuns[0]?.sql).not.toContain(INJECTION_PAYLOAD);
      expect(capturedRuns[0]?.params[1]).toBe(INJECTION_PAYLOAD);

      const profile = await repos.businessProfile.get();
      expect(profile?.gst_registered).toBe(true);
      expect(profile?.biometric_lock_enabled).toBe(false);
    });
  });
});
