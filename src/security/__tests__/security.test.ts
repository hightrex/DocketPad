import {
  assertValidHexKey,
  buildRawHexKeyPragma,
  bytesToHexKey,
  logger,
  REDACTED_TOKEN,
  resolveOrCreateHexKey,
  sanitizeLogContext,
  scrubPiiString,
} from '../index';

describe('Security Utilities: Key Validation, Lifecycle & Zero-PII Logger', () => {
  describe('256-bit Raw Hex Key Validator & First-Launch Provisioning', () => {
    it('encodes 32 random bytes into a strict 64-char hex key and builds raw key PRAGMA', () => {
      const bytes = new Uint8Array(32);
      for (let i = 0; i < 32; i += 1) {
        bytes[i] = i * 7;
      }
      const hex = bytesToHexKey(bytes);
      expect(hex).toHaveLength(64);
      expect(() => assertValidHexKey(hex)).not.toThrow();
      expect(buildRawHexKeyPragma(hex)).toBe(`PRAGMA key = "x'${hex}'";`);
    });

    it('generates and stores a 32-byte key on first launch and reuses it on subsequent launches', async () => {
      const memoryVault = new Map<string, string>();
      let rngCalls = 0;

      const store = {
        getItemAsync: async (k: string) => memoryVault.get(k) ?? null,
        setItemAsync: async (k: string, v: string) => {
          memoryVault.set(k, v);
        },
      };

      const rng = async (len: number): Promise<Uint8Array> => {
        rngCalls += 1;
        const arr = new Uint8Array(len);
        arr.fill(0xab);
        return arr;
      };

      const firstKey = await resolveOrCreateHexKey('master_key', store, rng);
      expect(firstKey).toBe('ab'.repeat(32));
      expect(rngCalls).toBe(1);

      const secondKey = await resolveOrCreateHexKey('master_key', store, rng);
      expect(secondKey).toBe(firstKey);
      expect(rngCalls).toBe(1);
    });

    it('rejects wrong byte lengths, non-hex characters, or injection attempts', () => {
      expect(() => bytesToHexKey(new Uint8Array(16))).toThrow();
      expect(() => assertValidHexKey('short')).toThrow();
      expect(() =>
        buildRawHexKeyPragma(
          "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde'"
        )
      ).toThrow();
    });
  });

  describe('Zero-PII Logger', () => {
    const globalWithDev = globalThis as { __DEV__?: boolean };
    const originalDev = globalWithDev.__DEV__;

    afterEach(() => {
      globalWithDev.__DEV__ = originalDev;
      jest.restoreAllMocks();
    });

    it('is completely silent when __DEV__ === false', () => {
      globalWithDev.__DEV__ = false;
      const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

      logger.info('Database opened', { rowCount: 5 });
      logger.warn('Slow query');
      logger.error('Disk full');

      expect(infoSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('rejects forbidden PII context keys (ABN, client name, phone, bank BSB/account, PayID, keys)', () => {
      const forbiddenKeys = [
        'abn',
        'name',
        'clientName',
        'client_name',
        'phone',
        'mobile',
        'email',
        'bsb',
        'acc',
        'accountNumber',
        'payid',
        'dbKey',
      ];

      for (const forbiddenKey of forbiddenKeys) {
        expect(() =>
          sanitizeLogContext({ [forbiddenKey]: 'sensitive-value' })
        ).toThrow(/Zero-PII Logger violation/);
      }
    });

    it('scrubs ABNs, AU phones, BSBs, bank accounts, emails, and 64-char hex keys in __DEV__ mode', () => {
      globalWithDev.__DEV__ = true;
      const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);

      const scrubbed = scrubPiiString(
        'ABN 51 824 753 556 phone 0412 345 678 BSB 062-000 Acc 12345678 pay@tradie.com.au'
      );

      expect(scrubbed).not.toContain('51 824 753 556');
      expect(scrubbed).not.toContain('0412 345 678');
      expect(scrubbed).not.toContain('062-000');
      expect(scrubbed).not.toContain('12345678');
      expect(scrubbed).not.toContain('pay@tradie.com.au');
      expect(scrubbed).toContain(REDACTED_TOKEN);

      logger.info('Sync check for 0412 345 678', { jobCount: 3 });
      expect(infoSpy).toHaveBeenCalledWith(
        `[DocketPad] Sync check for ${REDACTED_TOKEN}`,
        { jobCount: 3 }
      );
    });
  });
});
