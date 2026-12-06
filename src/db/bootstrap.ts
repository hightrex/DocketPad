import { buildRawHexKeyPragma } from '../security/keyValidator';
import { logger } from '../security/logger';
import {
  PRAGMA_CIPHER_VERSION,
  PRAGMA_FOREIGN_KEYS_ON,
  PRAGMA_JOURNAL_WAL,
  PRAGMA_SECURE_DELETE_ON,
  SCHEMA_STATEMENTS,
} from './schema';
import { DatabaseExecutor } from './types';

export class SqlCipherUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlCipherUnavailableError';
  }
}

interface CipherVersionRow {
  cipher_version?: string | null;
}

/**
 * Verifies SQLCipher availability, unlocks the database using raw hex key syntax (no PBKDF2 lag),
 * enables WAL + secure_delete + foreign_keys, and runs idempotent table migrations.
 */
export async function bootstrapEncryptedConnection(
  executor: DatabaseExecutor,
  hexKey: string
): Promise<string> {
  // 1. Verify SQLCipher is active BEFORE touching any database pages.
  const versionRow = await executor.getFirstAsync<CipherVersionRow>(
    PRAGMA_CIPHER_VERSION,
    []
  );

  const cipherVersion = versionRow?.cipher_version?.trim() ?? '';
  if (cipherVersion.length === 0) {
    try {
      await executor.closeAsync();
    } catch {
      // Ignore secondary close errors so the fatal security error surfaces cleanly.
    }
    throw new SqlCipherUnavailableError(
      'FATAL: SQLCipher is not active (PRAGMA cipher_version returned empty). Refusing to fall back to unencrypted SQLite.'
    );
  }

  // 2. Unlock database with validated 256-bit raw hex key (x'<64-char-hex>') to avoid PBKDF2 startup lag.
  const rawKeyPragma = buildRawHexKeyPragma(hexKey);
  await executor.execAsync(rawKeyPragma);

  // 3. Immediately configure WAL journaling, secure_delete (overwrite freed pages), and foreign keys.
  await executor.execAsync(PRAGMA_JOURNAL_WAL);
  await executor.execAsync(PRAGMA_SECURE_DELETE_ON);
  await executor.execAsync(PRAGMA_FOREIGN_KEYS_ON);

  // 4. Initialize application schema.
  for (const statement of SCHEMA_STATEMENTS) {
    await executor.execAsync(statement);
  }

  logger.info('SQLCipher database initialized', { cipherVersion });
  return cipherVersion;
}
