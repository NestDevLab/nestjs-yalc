import type { SqlObserver } from './observer.js';
import { failureAction } from './failure.js';
import {
  endTransaction,
  CommitRolledBack,
  emit,
  requireOption,
  SqlStorageError,
  type Isolation,
  type SqlClient,
  type SqlConnection,
  type TransactionDialect,
  type SqlFailure,
  type SqlPool,
  type Timeouts,
} from './contract.js';

export interface TransactionOptions {
  observer?: SqlObserver;
  isolation: Isolation;
  readOnly?: boolean;
  timeouts: Timeouts;
  deadlineMs: number;
  retry: {
    on: readonly SqlFailure[];
    attempts: number;
    backoff: (attempt: number) => number;
    replay: 'never' | 'after-confirmed-abort';
  };
}
export type TransactionOutcome<T> =
  | { status: 'committed'; value: T }
  | { status: 'confirmed_abort'; error: SqlStorageError }
  | { status: 'unknown'; error: SqlStorageError };

export async function withTransaction<T>(
  pool: SqlPool,
  dialect: TransactionDialect,
  options: TransactionOptions,
  work: (client: SqlClient) => Promise<T>,
): Promise<TransactionOutcome<T>> {
  const { isolation, readOnly = false, deadlineMs } = options;
  const timeouts = { ...options.timeouts };
  const { attempts, backoff, replay, on } = options.retry;
  const retryable = new Set(on);
  requireOption(
    replay === 'never' || replay === 'after-confirmed-abort',
    'retry.replay',
  );
  requireOption(dialect.isolationLevels.includes(isolation), 'isolation');
  requireOption(
    Number.isInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 2147483647,
    'deadlineMs',
  );
  requireOption(
    Number.isSafeInteger(attempts) && attempts > 0,
    'retry.attempts',
  );
  dialect.validateTimeouts(timeouts);
  const end = performance.now() + deadlineMs;
  const expired = new SqlStorageError('deadline');
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(expired), deadlineMs);
  });
  const check = () => {
    if (performance.now() >= end) throw expired;
  };
  async function attemptOnce(
    attempt: number,
  ): Promise<TransactionOutcome<T> | undefined> {
    let client: SqlConnection | undefined;
    let started = false;
    let committing = false;
    let destroy = true;
    let restore: void | (() => Promise<void>) = undefined;
    try {
      check();
      const checkout = pool.connect();
      try {
        client = await Promise.race([checkout, deadline]);
      } catch (error) {
        if (error === expired)
          void checkout.then(
            (late) => late.release(true),
            () => {},
          );
        throw error;
      }
      await Promise.race([
        dialect.begin(client, { isolation, readOnly }),
        deadline,
      ]);
      restore = await Promise.race([
        dialect.applyTimeouts(client, timeouts),
        deadline,
      ]);
      check();
      if (client.isLost?.()) throw new SqlStorageError('connection');
      const connection = client;
      let active = true;
      const scoped: SqlClient = {
        async query(text, values) {
          if (!active) throw new SqlStorageError('connection');
          check();
          return connection.query(text, values);
        },
      };
      let value: T;
      try {
        started = true;
        value = await Promise.race([work(scoped), deadline]);
      } finally {
        active = false;
      }
      check();
      if (client.isLost?.()) throw new SqlStorageError('connection');
      committing = true;
      await Promise.race([endTransaction(client, 'COMMIT'), deadline]);
      destroy = false;
      return { status: 'committed', value };
    } catch (cause) {
      const lost = Boolean(client?.isLost?.());
      const failure = lost ? 'connection' : dialect.classify(cause);
      const error =
        cause === expired ? expired : new SqlStorageError(failure, cause);
      const action = failureAction({
        rolledBack: cause instanceof CommitRolledBack,
        committing,
        expired: cause === expired,
        // Setup can reject before the driver emits its disconnect event.
        lost: lost || (!started && failure === 'connection'),
        started,
        retryable: attempt < attempts && retryable.has(failure),
        replay,
      });
      if (action === 'confirmed_abort' || action === 'unknown')
        return { status: action, error };
      if (action === 'retry') return undefined;
      if (client) {
        try {
          await Promise.race([endTransaction(client, 'ROLLBACK'), deadline]);
          destroy = !started || failure === 'connection';
        } catch (rollback) {
          return {
            status: 'unknown',
            error: new SqlStorageError('connection', rollback, { cause }),
          };
        }
      }
      if (action === 'abort_after_rollback')
        return { status: 'confirmed_abort', error };
    } finally {
      if (!destroy && restore) {
        try {
          await Promise.race([restore(), deadline]);
        } catch {
          destroy = true;
        }
      }
      client?.release(destroy);
    }
    return undefined;
  }
  function report(outcome: TransactionOutcome<T>) {
    emit(options.observer, {
      kind: 'transaction_outcome',
      status: outcome.status,
    });
    return outcome;
  }
  try {
    for (let attempt = 1; ; attempt++) {
      const outcome = await attemptOnce(attempt);
      if (outcome) return report(outcome);
      const delay = backoff(attempt);
      requireOption(Number.isFinite(delay) && delay >= 0, 'retry.backoff');
      if (performance.now() + delay >= end)
        return report({ status: 'confirmed_abort', error: expired });
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  } finally {
    clearTimeout(timer!);
  }
}
