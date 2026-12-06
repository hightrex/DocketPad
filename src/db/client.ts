import * as SQLite from 'expo-sqlite';

import { getOrCreateDatabaseKey } from '../security/dbKey';
import { bootstrapEncryptedConnection } from './bootstrap';
import { createRepositories, DocketPadRepositories } from './repositories';
import { DatabaseExecutor, SqlBindScalar, SqlRunSummary } from './types';

const DATABASE_FILENAME = 'docketpad.db';

function createExpoSqliteAdapter(rawDb: SQLite.SQLiteDatabase): DatabaseExecutor {
  return {
    async execAsync(sql: string): Promise<void> {
      await rawDb.execAsync(sql);
    },
    async runAsync(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<SqlRunSummary> {
      const result = await rawDb.runAsync(sql, [...params]);
      return {
        changes: result.changes,
        lastInsertRowId: result.lastInsertRowId,
      };
    },
    async getFirstAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T | null> {
      return rawDb.getFirstAsync<T>(sql, [...params]);
    },
    async getAllAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T[]> {
      return rawDb.getAllAsync<T>(sql, [...params]);
    },
    async closeAsync(): Promise<void> {
      await rawDb.closeAsync();
    },
  };
}

export interface EncryptedDatabaseHandle {
  readonly executor: DatabaseExecutor;
  readonly repositories: DocketPadRepositories;
  readonly cipherVersion: string;
}

let activeHandlePromise: Promise<EncryptedDatabaseHandle> | null = null;

/**
 * Opens and initializes the SQLCipher-encrypted DocketPad database singleton.
 * - Verifies `PRAGMA cipher_version;` is non-empty before reading/writing pages (throws fatal error otherwise).
 * - Unlocks using the hardware-backed 64-char raw hex key (`PRAGMA key = "x'...'";`).
 * - Enables `journal_mode = WAL`, `secure_delete = ON`, and `foreign_keys = ON`.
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
      };
    } catch (err) {
      activeHandlePromise = null;
      throw err;
    }
  })();

  return activeHandlePromise;
}

/**
 * Closes the active database connection and resets the singleton handle.
 */
export async function closeEncryptedDatabase(): Promise<void> {
  if (activeHandlePromise === null) {
    return;
  }
  const handle = await activeHandlePromise;
  activeHandlePromise = null;
  await handle.executor.closeAsync();
}
