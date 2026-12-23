import {
  finish,
  requireOption,
  SqlStorageError,
  type Isolation,
  type SqlClient,
  type SqlConnection,
  type SqlDialect,
  type SqlFailure,
  type SqlPool,
  type Timeouts,
} from './contract.js';

export interface TransactionOptions {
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
  | { status: 'confirmed_abort' | 'unknown'; error: SqlStorageError };

export async function withTransaction<T>(
  pool: SqlPool,
  dialect: SqlDialect,
  options: TransactionOptions,
  work: (client: SqlClient) => Promise<T>,
): Promise<TransactionOutcome<T>> {
  const { isolation, readOnly = false, deadlineMs } = options;
  const timeouts = { ...options.timeouts };
  const { attempts, backoff, replay, on } = options.retry;
  const retryable = new Set(on);
  requireOption(replay === 'never' || replay === 'after-confirmed-abort');
  requireOption(dialect.isolationLevels.includes(isolation));
  requireOption(
    Number.isInteger(deadlineMs) && deadlineMs > 0 && deadlineMs <= 2147483647,
  );
  requireOption(Number.isSafeInteger(attempts) && attempts > 0);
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
  try {
    for (let attempt = 1; ; attempt++) {
      let client: SqlConnection | undefined;
      let started = false;
      let committing = false;
      let destroy = true;
      let restore: void | (() => Promise<void>) = undefined;
      let failure: SqlFailure;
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
        committing = true;
        await Promise.race([finish(client, 'COMMIT'), deadline]);
        destroy = false;
        return { status: 'committed', value };
      } catch (cause) {
        failure = dialect.classify(cause);
        const error =
          cause === expired ? expired : new SqlStorageError(failure, cause);
        if (committing || (client && cause === expired))
          return { status: 'unknown', error };
        if (client) {
          try {
            await Promise.race([finish(client, 'ROLLBACK'), deadline]);
            destroy = !started || failure === 'connection';
          } catch (rollback) {
            return {
              status: 'unknown',
              error: new SqlStorageError('connection', rollback, { cause }),
            };
          }
        }
        if (
          cause === expired ||
          attempt >= attempts ||
          !retryable.has(failure) ||
          (started && replay !== 'after-confirmed-abort')
        ) {
          return { status: 'confirmed_abort', error };
        }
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
      const delay = backoff(attempt);
      requireOption(Number.isFinite(delay) && delay >= 0);
      if (performance.now() + delay >= end)
        return { status: 'confirmed_abort', error: expired };
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  } finally {
    clearTimeout(timer!);
  }
}
