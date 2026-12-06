import { buildRawHexKeyPragma } from '../security/keyValidator';
import { logger } from '../security/logger';
import {
  LATEST_SCHEMA_VERSION,
  PRAGMA_CIPHER_VERSION,
  PRAGMA_FOREIGN_KEYS_ON,
  PRAGMA_GET_USER_VERSION,
  PRAGMA_JOURNAL_WAL,
  PRAGMA_SECURE_DELETE_ON,
  PRAGMA_TEMP_STORE_MEMORY,
  PRAGMA_TRUSTED_SCHEMA_OFF,
  PRAGMA_WAL_CHECKPOINT_TRUNCATE,
  SCHEMA_MIGRATIONS,
  SQL_VERIFY_KEY_INTEGRITY,
} from './schema';
import { DatabaseExecutor } from './types';

export class SqlCipherUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlCipherUnavailableError';
  }
}

export class DatabaseIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseIntegrityError';
  }
}

export class DatabaseMigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseMigrationError';
  }
}

interface CipherVersionRow {
  cipher_version?: string | null;
}

interface TableCountRow {
  table_count?: number;
}

interface UserVersionRow {
  user_version?: number;
}

async function safeCloseQuietly(executor: DatabaseExecutor): Promise<void> {
  try {
    await executor.closeAsync();
  } catch {
    // Ignore secondary close errors so the primary security/integrity error surfaces cleanly.
  }
}

/**
 * Verifies SQLCipher availability, unlocks the database using raw hex key syntax (no PBKDF2 lag),
 * verifies Page-1 HMAC/key integrity, configures hardened SQLite PRAGMAs, and runs atomic versioned migrations.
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
    await safeCloseQuietly(executor);
    throw new SqlCipherUnavailableError(
      'FATAL: SQLCipher is not active (PRAGMA cipher_version returned empty). Refusing to fall back to unencrypted SQLite.'
    );
  }

  // 2. Unlock database with validated 256-bit raw hex key (x'<64-char-hex>') to avoid PBKDF2 startup lag.
  const rawKeyPragma = buildRawHexKeyPragma(hexKey);
  await executor.execAsync(rawKeyPragma);

  // 3. Force immediate Page-1 decryption & HMAC verification before executing writes.
  try {
    await executor.getFirstAsync<TableCountRow>(SQL_VERIFY_KEY_INTEGRITY, []);
  } catch {
    await safeCloseQuietly(executor);
    throw new DatabaseIntegrityError(
      'FATAL: Failed to decrypt or verify SQLCipher database header (key mismatch or file corruption).'
    );
  }

  // 4. Configure hardened SQLite PRAGMAs (WAL, secure_delete, in-memory temp_store, untrusted schema, foreign keys).
  await executor.execAsync(PRAGMA_JOURNAL_WAL);
  await executor.execAsync(PRAGMA_SECURE_DELETE_ON);
  await executor.execAsync(PRAGMA_TEMP_STORE_MEMORY);
  await executor.execAsync(PRAGMA_TRUSTED_SCHEMA_OFF);
  await executor.execAsync(PRAGMA_FOREIGN_KEYS_ON);

  // 5. Run versioned schema migrations atomically via PRAGMA user_version.
  const userVersionRow = await executor.getFirstAsync<UserVersionRow>(
    PRAGMA_GET_USER_VERSION,
    []
  );
  const currentVersion = userVersionRow?.user_version ?? 0;

  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) {
    await safeCloseQuietly(executor);
    throw new DatabaseMigrationError('Invalid SQLite user_version encountered.');
  }

  if (currentVersion > LATEST_SCHEMA_VERSION) {
    await safeCloseQuietly(executor);
    throw new DatabaseMigrationError(
      `Database schema version (${String(currentVersion)}) is newer than supported app schema (${String(LATEST_SCHEMA_VERSION)}).`
    );
  }

  for (const migration of SCHEMA_MIGRATIONS) {
    if (migration.version > currentVersion) {
      await executor.withTransactionAsync(async (tx) => {
        for (const statement of migration.statements) {
          await tx.execAsync(statement);
        }
        await tx.execAsync(migration.setUserVersionSql);
      });
    }
  }

  logger.info('SQLCipher database initialized', {
    cipherVersion,
    schemaVersion: LATEST_SCHEMA_VERSION,
  });
  return cipherVersion;
}

/**
 * Flushes WAL frames into the main encrypted database file (where `secure_delete = ON` zeroes freed pages)
 * and truncates the `-wal` file to zero bytes. Safe to invoke on app backgrounding or shutdown.
 */
export async function checkpointDatabaseWal(
  executor: DatabaseExecutor
): Promise<void> {
  await executor.execAsync(PRAGMA_WAL_CHECKPOINT_TRUNCATE);
}
