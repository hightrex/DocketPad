/**
 * Pure TypeScript async FIFO mutex & `DatabaseExecutor` serialization wrapper.
 * Ensures non-transactional queries, WAL checkpoints, and transactions on a shared
 * SQLite connection never interleave inside an active `BEGIN ... COMMIT` block.
 */

import type { DatabaseExecutor, SqlBindScalar, SqlRunSummary } from './types';

export function createOperationMutex(): <T>(fn: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = tail;
    let release!: () => void;
    tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
}

/**
 * Wraps a `DatabaseExecutor` so every root-level operation (`execAsync`, `runAsync`,
 * `getFirstAsync`, `getAllAsync`, `withTransactionAsync`, `closeAsync`) acquires the
 * shared FIFO mutex, while operations executed through the inner `tx` executor passed
 * to `withTransactionAsync` run directly without re-entering the mutex.
 */
export function wrapExecutorWithSerialization(
  raw: DatabaseExecutor
): DatabaseExecutor {
  const runSerialized = createOperationMutex();

  return {
    execAsync(sql: string): Promise<void> {
      return runSerialized(() => raw.execAsync(sql));
    },
    runAsync(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<SqlRunSummary> {
      return runSerialized(() => raw.runAsync(sql, params));
    },
    getFirstAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T | null> {
      return runSerialized(() => raw.getFirstAsync<T>(sql, params));
    },
    getAllAsync<T>(
      sql: string,
      params: readonly SqlBindScalar[]
    ): Promise<T[]> {
      return runSerialized(() => raw.getAllAsync<T>(sql, params));
    },
    withTransactionAsync(
      task: (tx: DatabaseExecutor) => Promise<void>
    ): Promise<void> {
      return runSerialized(() => raw.withTransactionAsync(task));
    },
    closeAsync(): Promise<void> {
      return runSerialized(() => raw.closeAsync());
    },
  };
}
