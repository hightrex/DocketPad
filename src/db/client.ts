import * as SQLite from 'expo-sqlite';

import { getOrCreateDatabaseKey } from '../security/dbKey';
import { bootstrapEncryptedConnection, checkpointDatabaseWal } from './bootstrap';
import { createRepositories, DocketPadRepositories } from './repositories';
import { wrapExecutorWithSerialization } from './serialization';
import { DatabaseExecutor, SqlBindScalar, SqlRunSummary } from './types';

const DATABASE_FILENAME = 'docketpad.db';

interface SqliteConnectionLike {
  execAsync(source: string): Promise<void>;
  runAsync(
    source: string,
    params: SQLite.SQLiteBindParams
  ): Promise<SQLite.SQLiteRunResult>;
  getFirstAsync<T>(
    source: string,
    params: SQLite.SQLiteBindParams
  ): Promise<T | null>;
  getAllAsync<T>(
    source: string,
    params: SQLite.SQLiteBindParams
  ): Promise<T[]>;
}

function createScopedAdapter(
  conn: SqliteConnectionLike,
  rootDb: SQLite.SQLiteDatabase,
  insideTransaction: boolean
): DatabaseExecutor {
  return {
    async execAsync(sql: string): Promise<void> {
      await conn.execAsync(sql);
    },
    async runAsync(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<SqlRunSummary> {
      const result = await conn.runAsync(sql, [...params]);
      return {
        changes: result.changes,
        lastInsertRowId: result.lastInsertRowId,
      };
    },
    async getFirstAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T | null> {
      return conn.getFirstAsync<T>(sql, [...params]);
    },
    async getAllAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T[]> {
      return conn.getAllAsync<T>(sql, [...params]);
    },
    async withTransactionAsync(
      task: (tx: DatabaseExecutor) => Promise<void>
    ): Promise<void> {
      if (insideTransaction) {
        await task(createScopedAdapter(conn, rootDb, true));
        return;
      }
      // Run on the already-keyed rootDb connection instead of withExclusiveTransactionAsync,
      // which opens a new unkeyed SQLCipher connection and fails with "file is not a database".
      await rootDb.withTransactionAsync(async () => {
        const txExecutor = createScopedAdapter(rootDb, rootDb, true);
        await task(txExecutor);
      });
    },
    async closeAsync(): Promise<void> {
      await rootDb.closeAsync();
    },
  };
}

function createExpoSqliteAdapter(rawDb: SQLite.SQLiteDatabase): DatabaseExecutor {
  return wrapExecutorWithSerialization(createScopedAdapter(rawDb, rawDb, false));
}

export interface EncryptedDatabaseHandle {
  readonly executor: DatabaseExecutor;
  readonly repositories: DocketPadRepositories;
  readonly cipherVersion: string;
  checkpointAsync(): Promise<void>;
}

let activeHandlePromise: Promise<EncryptedDatabaseHandle> | null = null;

/**
 * Opens and initializes the SQLCipher-encrypted DocketPad database singleton.
 * - Verifies `PRAGMA cipher_version;` is non-empty before reading/writing pages (throws fatal error otherwise).
 * - Unlocks using the hardware-backed 64-char raw hex key (`PRAGMA key = "x'...'";`) and verifies Page-1 HMAC.
 * - Enables `journal_mode = WAL`, `secure_delete = ON`, `temp_store = MEMORY`, `trusted_schema = OFF`, and `foreign_keys = ON`.
 * - Applies atomic versioned migrations via `PRAGMA user_version`.
 */
export async function getEncryptedDatabase(): Promise<EncryptedDatabaseHandle> {
  if (activeHandlePromise !== null) {
    return activeHandlePromise;
  }

  activeHandlePromise = (async (): Promise<EncryptedDatabaseHandle> => {
    try {
      const hexKey = await getOrCreateDatabaseKey();
      const rawDb = await SQLite.openDatabaseAsync(DATABASE_FILENAME);
      const executor = createExpoSqliteAdapter(rawDb);
      const cipherVersion = await bootstrapEncryptedConnection(executor, hexKey);
      const repositories = createRepositories(executor);

      return {
        executor,
        repositories,
        cipherVersion,
        async checkpointAsync(): Promise<void> {
          await checkpointDatabaseWal(executor);
        },
      };
    } catch (err) {
      activeHandlePromise = null;
      throw err;
    }
  })();

  return activeHandlePromise;
}

/**
 * Flushes and truncates the active WAL file if the database is open.
 * Recommended to invoke when the app transitions to background.
 */
export async function checkpointEncryptedDatabase(): Promise<void> {
  if (activeHandlePromise === null) {
    return;
  }
  const handle = await activeHandlePromise;
  await handle.checkpointAsync();
}

/**
 * Checkpoints/truncates the WAL file, closes the active database connection, and resets the singleton handle.
 */
export async function closeEncryptedDatabase(): Promise<void> {
  if (activeHandlePromise === null) {
    return;
  }
  const handle = await activeHandlePromise;
  activeHandlePromise = null;
  try {
    await handle.checkpointAsync();
  } catch {
    // Proceed to close connection even if checkpoint encounters a busy reader.
  }
  await handle.executor.closeAsync();
}
