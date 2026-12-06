import type { AndroidManifest, InfoPlist } from '@expo/config-plugins';

import {
  applyAndroidSecurityManifest,
  applyIosSecurityPlist,
} from '../../../plugins/withHardenedSecurity';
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

describe('Security Utilities: Key Validation, Lifecycle, Zero-PII Logger & Native Manifest Hardening', () => {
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

      let capturedBuf: Uint8Array | null = null;
      const rng = async (len: number): Promise<Uint8Array> => {
        rngCalls += 1;
        const arr = new Uint8Array(len);
        arr.fill(0xab);
        capturedBuf = arr;
        return arr;
      };

      const firstKey = await resolveOrCreateHexKey('master_key', store, rng);
      expect(firstKey).toBe('ab'.repeat(32));
      expect(rngCalls).toBe(1);
      // Verify raw RNG buffer was zeroized in memory immediately after hex encoding
      expect(capturedBuf).not.toBeNull();
      expect(Array.from(capturedBuf!).every((b) => b === 0)).toBe(true);

      const secondKey = await resolveOrCreateHexKey('master_key', store, rng);
      expect(secondKey).toBe(firstKey);
      expect(rngCalls).toBe(1);
    });

    it('rejects wrong byte lengths, all-zero CSPRNG output, non-hex characters, or injection attempts', () => {
      expect(() => bytesToHexKey(new Uint8Array(16))).toThrow();
      expect(() => bytesToHexKey(new Uint8Array(32))).toThrow(/all-zero/);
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

    it('rejects forbidden PII & credential context keys (ABN, TFN, client name, phone, bank BSB/account, PayID, PIN, passphrase, keys)', () => {
      const forbiddenKeys = [
        'abn',
        'tfn',
        'taxFileNumber',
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
        'pin',
        'passphrase',
        'password',
        'authToken',
        'notes',
        'description',
        'caption',
        'html',
        'sms',
        'void_reason',
        'filePath',
      ];

      for (const forbiddenKey of forbiddenKeys) {
        expect(() =>
          sanitizeLogContext({ [forbiddenKey]: 'sensitive-value' })
        ).toThrow(/Zero-PII Logger violation/);
      }
    });

    it('scrubs ABNs, spaced TFNs/bank accounts/cards, AU phones, BSBs, emails, and 64-char hex keys in __DEV__ mode', () => {
      globalWithDev.__DEV__ = true;
      const infoSpy = jest.spyOn(console, 'info').mockImplementation(() => undefined);

      const scrubbed = scrubPiiString(
        'ABN 51 824 753 556 TFN 123 456 789 Acc 1234 5678 phone 0412 345 678 BSB 062-000 pay@tradie.com.au'
      );

      expect(scrubbed).not.toContain('51 824 753 556');
      expect(scrubbed).not.toContain('123 456 789');
      expect(scrubbed).not.toContain('1234 5678');
      expect(scrubbed).not.toContain('0412 345 678');
      expect(scrubbed).not.toContain('062-000');
      expect(scrubbed).not.toContain('pay@tradie.com.au');
      expect(scrubbed).toContain(REDACTED_TOKEN);

      logger.info('Sync check for 0412 345 678', { jobCount: 3 });
      expect(infoSpy).toHaveBeenCalledWith(
        `[DocketPad] Sync check for ${REDACTED_TOKEN}`,
        { jobCount: 3 }
      );
    });
  });

  describe('Native OS Manifest & Transport Hardening Plugin', () => {
    it('disables iOS NSAllowsArbitraryLoads and USB file sharing, removing localhost exception in production', () => {
      const devPlist = applyIosSecurityPlist(
        {
          NSAppTransportSecurity: { NSAllowsArbitraryLoads: true },
        } as InfoPlist,
        { isProduction: false }
      );

      expect(devPlist.UIFileSharingEnabled).toBe(false);
      expect(devPlist.LSSupportsOpeningDocumentsInPlace).toBe(false);
      expect(devPlist.NSAppTransportSecurity).toEqual({
        NSAllowsArbitraryLoads: false,
        NSExceptionDomains: {
          localhost: { NSExceptionAllowsInsecureHTTPLoads: true },
        },
      });

      const prodPlist = applyIosSecurityPlist(
        {
          NSAppTransportSecurity: { NSAllowsArbitraryLoads: true },
        } as InfoPlist,
        { isProduction: true }
      );

      expect(prodPlist.NSAppTransportSecurity).toEqual({
        NSAllowsArbitraryLoads: false,
      });
    });

    it('enforces Android allowBackup=false & usesCleartextTraffic=false with tools:replace, and removes INTERNET in production', () => {
      const baseManifest: AndroidManifest = {
        manifest: {
          $: {
            'xmlns:android': 'http://schemas.android.com/apk/res/android',
            package: 'au.com.docketpad.app',
          },
          queries: [],
          'uses-permission': [
            { $: { 'android:name': 'android.permission.INTERNET' } },
            { $: { 'android:name': 'android.permission.VIBRATE' } },
          ],
          application: [
            {
              $: {
                'android:name': '.MainApplication',
                'android:allowBackup': 'true',
              },
            },
          ],
        },
      };

      const prodManifest = applyAndroidSecurityManifest(baseManifest, {
        isProduction: true,
      });

      const mainApp = prodManifest.manifest.application?.[0]?.$;
      expect(mainApp?.['android:allowBackup']).toBe('false');
      expect(mainApp?.['android:fullBackupContent']).toBe('false');
      expect(mainApp?.['android:usesCleartextTraffic']).toBe('false');
      expect(mainApp?.['tools:replace']).toContain('android:allowBackup');
      expect(mainApp?.['tools:replace']).toContain('android:fullBackupContent');
      expect(mainApp?.['tools:replace']).toContain('android:usesCleartextTraffic');

      const internetPerm = prodManifest.manifest['uses-permission']?.find(
        (p) => p.$['android:name'] === 'android.permission.INTERNET'
      );
      expect(internetPerm?.$['tools:node']).toBe('remove');
    });
  });
});
