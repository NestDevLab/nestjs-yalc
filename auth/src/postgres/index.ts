import { performance } from 'node:perf_hooks';
import type { SessionStore, SessionEvent } from '../core/index.js';
import { AuthError, fail } from '../core/auth-errors.js';
import type { DirectoryStore, TransactionOutcome } from '../directory/index.js';
import { refuseAdmission } from '../directory/directory-errors.js';
import { transaction } from './transaction.js';
import { pruneBatch, type PruneResult } from './retention.js';
import {
  begin,
  checkout,
  configuration,
  finish,
  checkNamespace,
  requireStorage,
  type Client,
  type PostgresOptions,
  type Settings,
} from './schema.js';
export { migrateAuthPostgresStore } from './schema.js';
export type {
  AuthPostgresPool,
  PostgresLimits,
  PostgresOptions,
} from './schema.js';
export type { PruneResult } from './retention.js';

export interface AuthPostgresStore {
  readonly databaseId: string;
  sessions: SessionStore;
  directory: DirectoryStore;
  pendingSessionEvents(): Promise<SessionEvent[]>;
  acknowledgeSessionEvent(eventId: string): Promise<boolean>;
  confirmSettlement(commandId: string, reservationId: string): Promise<boolean>;
  prune(): Promise<PruneResult>;
  metrics(): { pruneFailures: number; lastBatch: PruneResult | null };
  close(): Promise<void>;
}
const unavailable = () => new AuthError('storage_unavailable');

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(unavailable()), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer!);
  }
}

// The immutable database UUID is checked on each checkout, independently
// of namespace policy. No hot-path query locks the namespace catalog.
async function execute<T>(
  settings: Settings,
  databaseId: string | undefined,
  work: (client: Client) => Promise<T>,
  authenticating = false,
): Promise<TransactionOutcome<T>> {
  const timeout = settings.limits.transactionTimeoutMs;
  for (let attempt = 0; ; attempt++) {
    const client = await checkout(settings.pool);
    let reusable = false;
    try {
      try {
        await begin(client, timeout, authenticating);
        if (databaseId !== undefined) {
          const check = await client.query(
            'SELECT database_id FROM yalc_auth.version WHERE version=1',
          );
          requireStorage(check.rows[0].database_id === databaseId);
        }
      } catch (error) {
        await finish(client, 'ROLLBACK');
        if (attempt < 2 && (error as { code?: string })?.code === '40001')
          continue;
        throw unavailable();
      }
      let value: T;
      try {
        value = await work(client);
      } catch {
        await finish(client, 'ROLLBACK');
        reusable = true;
        return { status: 'confirmed_abort' };
      }
      // Never replay the callback or classify a submitted COMMIT by error tag.
      await finish(client, 'COMMIT');
      reusable = true;
      return { status: 'committed', value };
    } finally {
      client.release(!reusable);
    }
  }
}

async function confirmed<T>(task: Promise<TransactionOutcome<T>>) {
  try {
    const outcome = await task;
    requireStorage(outcome.status === 'committed');
    return outcome.value;
  } catch {
    throw unavailable();
  }
}

export async function openAuthPostgresStore(
  input: PostgresOptions,
): Promise<AuthPostgresStore> {
  const settings = configuration(input);
  const { namespace, limits } = settings;
  const databaseId = await confirmed(
    execute(settings, undefined, (client) => checkNamespace(client, settings)),
  );
  const running = new Set<Promise<unknown>>();
  let closed = false;
  async function track<T>(start: () => Promise<T>) {
    if (closed) throw unavailable();
    if (running.size >= limits.maxQueueDepth) fail('storage_busy');
    const task = start();
    running.add(task);
    try {
      return await task;
    } finally {
      running.delete(task);
    }
  }
  function transact<T>(
    work: (ports: ReturnType<typeof transaction>) => Promise<T>,
    authenticating = false,
  ) {
    return track(() =>
      execute(
        settings,
        databaseId,
        async (client) => {
          const ports = transaction(client, settings, authenticating);
          const deadline = performance.now() + limits.transactionTimeoutMs;
          let value: T;
          try {
            value = structuredClone(
              await bounded(work(ports), limits.transactionTimeoutMs),
            );
          } finally {
            ports.stop();
          }
          await ports.prepare();
          requireStorage(performance.now() < deadline);
          return value;
        },
        authenticating,
      ).catch(() => ({ status: 'unknown' }) as const),
    );
  }
  function admin<T>(work: (client: Client) => Promise<T>) {
    return track(() => confirmed(execute(settings, databaseId, work)));
  }
  let pruneFailures = 0;
  let lastBatch: PruneResult | null = null;
  let pruning: Promise<PruneResult> | undefined;
  // Maintenance has its own single flight and cannot consume request slots.
  function prune(): Promise<PruneResult> {
    if (closed) return Promise.reject(unavailable());
    pruning ??= confirmed(
      execute(settings, databaseId, (client) => pruneBatch(client, settings)),
    )
      .then((result) => {
        lastBatch = { ...result };
        return result;
      })
      .catch((error) => {
        pruneFailures++;
        throw error;
      })
      .finally(() => {
        pruning = undefined;
      });
    return pruning;
  }
  const timer = setInterval(() => {
    void prune().catch(() => undefined);
  }, limits.pruneIntervalMs);
  timer.unref();
  return {
    databaseId,
    sessions: {
      async transaction(work, mode) {
        let failure: { error: unknown } | undefined;
        const outcome = await transact(async (ports) => {
          try {
            return await work(ports.sessions);
          } catch (error) {
            failure = { error };
            throw error;
          }
        }, mode === 'authenticate');
        if (outcome.status === 'committed') return outcome.value;
        if (outcome.status === 'confirmed_abort' && failure)
          throw failure.error;
        throw unavailable();
      },
    },
    directory: {
      uncertaintyScope: 'account',
      replayWindowMs: limits.replayWindowMs,
      async transaction(ns, work) {
        if (ns !== namespace) return { status: 'confirmed_abort' };
        if (!closed && running.size >= limits.maxQueueDepth)
          refuseAdmission(work);
        return transact((ports) => work(ports.directory));
      },
    },
    pendingSessionEvents: () =>
      admin(async (client) => {
        const { rows } = await client.query(
          `SELECT event_id,namespace,kind,at,session_id,revision,reason
        FROM yalc_auth.auth_session_outbox WHERE namespace=$1 AND NOT acknowledged
        ORDER BY at,event_id LIMIT $2`,
          [namespace, limits.pruneBatchSize],
        );
        return rows.map((row) => ({
          namespace,
          eventId: row.event_id as string,
          kind: row.kind as SessionEvent['kind'],
          at: Number(row.at),
          sessionId: row.session_id as string,
          revision: Number(row.revision),
          reason: row.reason as string,
        }));
      }),
    acknowledgeSessionEvent: (eventId) =>
      admin(
        async (client) =>
          (
            await client.query(
              'UPDATE yalc_auth.auth_session_outbox SET acknowledged=true WHERE namespace=$1 AND event_id=$2',
              [namespace, eventId],
            )
          ).rowCount === 1,
      ),
    confirmSettlement: (commandId, reservationId) =>
      admin(
        async (client) =>
          (
            await client.query(
              'UPDATE yalc_auth.commands SET settled=true WHERE namespace=$1 AND command_id=$2 AND reservation_id=$3',
              [namespace, commandId, reservationId],
            )
          ).rowCount === 1,
      ),
    prune,
    metrics: () => ({ pruneFailures, lastBatch: structuredClone(lastBatch) }),
    async close() {
      closed = true;
      clearInterval(timer);
      await Promise.allSettled([...running, pruning]);
    },
  };
}
