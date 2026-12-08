import * as SQLite from 'expo-sqlite';

import { parseJobTradeMeta, serializeJobTradeMeta } from '../domain/tradePacks';
import { getOrCreateDatabaseKey } from '../security/dbKey';
import { buildRawHexRekeyPragma } from '../security/keyValidator';
import { bootstrapEncryptedConnection, checkpointDatabaseWal } from './bootstrap';
import { createRepositories, DocketPadRepositories } from './repositories';
import { SQL_VERIFY_KEY_INTEGRITY } from './schema';
import { wrapExecutorWithSerialization } from './serialization';
import { DatabaseExecutor, SqlBindScalar, SqlRunSummary } from './types';

export const DATABASE_FILENAME = 'docketpad.db';
let resolvedDatabasePath: string | null = null;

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
      resolvedDatabasePath = rawDb.databasePath;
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

/**
 * Returns the live on-disk SQLite database path used by `expo-sqlite`.
 */
export function getEncryptedDatabasePath(): string {
  if (resolvedDatabasePath && resolvedDatabasePath.length > 0) {
    return resolvedDatabasePath;
  }
  const baseDir = String(SQLite.defaultDatabaseDirectory ?? '').replace(
    /\/+$/,
    ''
  );
  return baseDir.length > 0 ? `${baseDir}/${DATABASE_FILENAME}` : DATABASE_FILENAME;
}

function rebaseSandboxedMediaPath(
  storedPath: string | null | undefined,
  normalizedDocRoot: string
): string | null {
  if (!storedPath || storedPath.trim().length === 0) {
    return null;
  }
  const marker = '/docketpad_media/';
  const markerIdx = storedPath.indexOf(marker);
  if (markerIdx === -1) {
    return storedPath;
  }
  const relativePart = storedPath.slice(markerIdx + 1);
  if (
    relativePart.includes('..') ||
    relativePart.includes('\\') ||
    /[\u0000-\u001F\u007F]/.test(relativePart)
  ) {
    return storedPath;
  }
  return `${normalizedDocRoot}${relativePart}`;
}

async function rebaseRestoredMediaPaths(
  repos: DocketPadRepositories,
  documentDirectory: string
): Promise<void> {
  const normalizedDocRoot = documentDirectory.endsWith('/')
    ? documentDirectory
    : `${documentDirectory}/`;

  const profile = await repos.businessProfile.get();
  if (profile?.logo_path) {
    const rebasedLogo = rebaseSandboxedMediaPath(
      profile.logo_path,
      normalizedDocRoot
    );
    if (rebasedLogo && rebasedLogo !== profile.logo_path) {
      await repos.businessProfile.upsert({
        ...profile,
        logo_path: rebasedLogo,
      });
    }
  }

  const statuses = ['active', 'quoted', 'invoiced', 'paid', 'void'] as const;
  for (const status of statuses) {
    const jobs = await repos.jobs.listByStatus(status);
    for (const job of jobs) {
      const photos = await repos.photos.listByJobId(job.id);
      for (const photo of photos) {
        const rebased = rebaseSandboxedMediaPath(
          photo.file_path,
          normalizedDocRoot
        );
        if (rebased && rebased !== photo.file_path) {
          await repos.photos.update(photo.id, { file_path: rebased });
        }
      }

      if (job.trade_meta_json) {
        const meta = parseJobTradeMeta(job.trade_meta_json);
        let updatedMeta = meta;
        let metaChanged = false;
        if (meta.quote_approval?.signature_path) {
          const rebasedSig = rebaseSandboxedMediaPath(
            meta.quote_approval.signature_path,
            normalizedDocRoot
          );
          if (rebasedSig && rebasedSig !== meta.quote_approval.signature_path) {
            updatedMeta = {
              ...updatedMeta,
              quote_approval: {
                ...meta.quote_approval,
                signature_path: rebasedSig,
              },
            };
            metaChanged = true;
          }
        }
        if (meta.rigger?.supervisor_signature_path) {
          const rebasedSup = rebaseSandboxedMediaPath(
            meta.rigger.supervisor_signature_path,
            normalizedDocRoot
          );
          if (rebasedSup && rebasedSup !== meta.rigger.supervisor_signature_path) {
            updatedMeta = {
              ...updatedMeta,
              rigger: {
                ...meta.rigger,
                supervisor_signature_path: rebasedSup,
              },
            };
            metaChanged = true;
          }
        }
        if (metaChanged) {
          await repos.jobs.update(job.id, {
            trade_meta_json: serializeJobTradeMeta(updatedMeta),
            updated_at: job.updated_at,
          });
        }
      }

      const docs = await repos.documents.listByJobId(job.id);
      for (const doc of docs) {
        if (!doc.signature_path) {
          continue;
        }
        const rebasedDocSig = rebaseSandboxedMediaPath(
          doc.signature_path,
          normalizedDocRoot
        );
        if (rebasedDocSig && rebasedDocSig !== doc.signature_path) {
          try {
            await repos.documents.update(doc.id, {
              signature_path: rebasedDocSig,
            });
          } catch {
            // Issued/voided documents are frozen by ATO audit triggers; leave frozen column intact.
          }
        }
      }
    }
  }
}

/**
 * Unlocks a newly restored `docketpad.db` using `sourceHexKey`, re-keys it via `PRAGMA rekey`
 * to the device's `targetHexKey` (hardware SecureStore), rebases sandbox media paths to the new
 * device's `documentDirectory`, checkpoints WAL, and cleanly re-opens the singleton DB handle.
 */
export async function rekeyAndReopenRestoredDatabase(
  sourceHexKey: string,
  targetHexKey: string,
  documentDirectory: string | null
): Promise<EncryptedDatabaseHandle> {
  await closeEncryptedDatabase();

  const rawDb = await SQLite.openDatabaseAsync(DATABASE_FILENAME);
  resolvedDatabasePath = rawDb.databasePath;
  const executor = createExpoSqliteAdapter(rawDb);

  try {
    await bootstrapEncryptedConnection(executor, sourceHexKey);
    if (sourceHexKey.toLowerCase() !== targetHexKey.toLowerCase()) {
      await executor.execAsync(buildRawHexRekeyPragma(targetHexKey));
      await executor.getFirstAsync<{ table_count?: number }>(
        SQL_VERIFY_KEY_INTEGRITY,
        []
      );
    }

    if (documentDirectory && documentDirectory.trim().length > 0) {
      const repos = createRepositories(executor);
      await rebaseRestoredMediaPaths(repos, documentDirectory);
    }

    await checkpointDatabaseWal(executor);
  } finally {
    try {
      await executor.closeAsync();
    } catch {
      // Ignore secondary close failure.
    }
  }

  return getEncryptedDatabase();
}
