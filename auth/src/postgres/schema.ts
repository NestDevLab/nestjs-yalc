import { migration1 } from './migration.js';
import { AuthError } from '../core/auth-errors.js';
import { data } from '../directory/directory-validation.js';

// Structural subset of pg.Pool. The host owns connection configuration and shutdown.
export interface AuthPostgresPool {
  connect(): Promise<{
    query(
      sql: string,
      values?: unknown[],
    ): Promise<{
      command: string;
      rowCount: number | null;
      rows: Record<string, unknown>[];
    }>;
    on(event: 'error', listener: () => void): unknown;
    off(event: 'error', listener: () => void): unknown;
    release(destroy?: boolean): void;
  }>;
}

export type Client = Pick<
  Awaited<ReturnType<AuthPostgresPool['connect']>>,
  'query' | 'release'
>;

// pg removes its idle error listener while a client is checked out. A dropped
// socket can emit between queries, including during an awaited callback.
export async function checkout(pool: AuthPostgresPool): Promise<Client> {
  const client = await pool.connect();
  let disconnected = false;
  const lost = () => {
    disconnected = true;
  };
  client.on('error', lost);
  return {
    async query(sql, args) {
      requireStorage(!disconnected);
      return client.query(sql, args);
    },
    release(destroy) {
      client.off('error', lost);
      client.release(disconnected || destroy);
    },
  };
}

export interface PostgresLimits {
  maxSessionLifetimeMs: number;
  replayWindowMs: number;
  pruneIntervalMs: number;
  pruneBatchSize: number;
  maxQueueDepth: number;
  transactionTimeoutMs: number;
}

export interface PostgresOptions {
  pool: AuthPostgresPool;
  namespace: string;
  limits: PostgresLimits;
  touchIntervalMs?: number;
  sessionEvents?: 'outbox';
  now?: () => number;
}

export function requireStorage(condition: unknown): asserts condition {
  if (!condition) throw new AuthError('storage_unavailable');
}

export function configuration({
  pool,
  namespace,
  sessionEvents,
  touchIntervalMs = 30000,
  now = Date.now,
  limits,
}: PostgresOptions) {
  const values = data(
    limits,
    [
      'maxSessionLifetimeMs',
      'replayWindowMs',
      'pruneIntervalMs',
      'pruneBatchSize',
      'maxQueueDepth',
      'transactionTimeoutMs',
    ],
    'invalid_config',
  );
  requireStorage(
    (sessionEvents === undefined || sessionEvents === 'outbox') &&
      Number.isSafeInteger(touchIntervalMs) &&
      touchIntervalMs > 0 &&
      typeof now === 'function' &&
      typeof namespace === 'string' &&
      namespace.length > 0 &&
      !namespace.includes('\0') &&
      Buffer.byteLength(namespace) <= 128 &&
      Buffer.from(namespace).toString() === namespace &&
      Object.values(values).every(
        (v) => Number.isSafeInteger(v) && Number(v) > 0,
      ) &&
      Number(values.pruneBatchSize) <= 10000 &&
      Number(values.pruneIntervalMs) <= 2147483647 &&
      Number(values.transactionTimeoutMs) <= 2147483647,
  );
  return {
    pool,
    namespace,
    sessionEvents,
    touchIntervalMs,
    now,
    limits: values as unknown as PostgresLimits,
  };
}

export type Settings = ReturnType<typeof configuration>;
export async function begin(client: Client, timeout: number) {
  requireStorage(
    (await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')).command ===
      'BEGIN',
  );
  await client.query(`SET LOCAL statement_timeout = ${timeout}`);
  await client.query(
    `SET LOCAL idle_in_transaction_session_timeout = ${timeout}; SET LOCAL synchronous_commit = on`,
  );
}

export async function finish(client: Client, command: 'COMMIT' | 'ROLLBACK') {
  requireStorage((await client.query(command)).command === command);
}

function parameters(settings: Settings) {
  return [
    settings.namespace,
    settings.limits.maxSessionLifetimeMs,
    settings.limits.replayWindowMs,
    settings.sessionEvents === 'outbox',
  ];
}

export async function migrateAuthPostgresStore(
  options: PostgresOptions,
): Promise<void> {
  const settings = configuration(options);
  const { pool, limits } = settings;
  let client: Client | undefined;
  try {
    client = await checkout(pool);
    await begin(client, limits.transactionTimeoutMs);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('yalc_auth.migrations'),0)",
    );
    await client.query('CREATE SCHEMA IF NOT EXISTS yalc_auth');
    await client.query(
      'CREATE TABLE IF NOT EXISTS yalc_auth.version (version integer PRIMARY KEY,database_id uuid NOT NULL DEFAULT gen_random_uuid())',
    );
    const { rows } = await client.query(
      'SELECT version FROM yalc_auth.version',
    );
    if (!rows.length) {
      for (const sql of migration1) await client.query(sql);
    } else requireStorage(rows.length === 1 && rows[0].version === 1);
    await client.query(
      `INSERT INTO yalc_auth.namespaces(namespace,session_lifetime,replay_window,session_events)
       VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      parameters(settings),
    );
    await checkNamespace(client, settings);
    await finish(client, 'COMMIT');
  } catch {
    await client?.query('ROLLBACK').catch(() => undefined);
    throw new AuthError('storage_unavailable');
  } finally {
    client?.release(true);
  }
}

export async function checkNamespace(client: Client, settings: Settings) {
  const { rows } = await client.query(
    `SELECT database_id, version FROM yalc_auth.namespaces CROSS JOIN yalc_auth.version
     WHERE namespace=$1 AND session_lifetime=$2 AND replay_window=$3 AND session_events=$4`,
    parameters(settings),
  );
  requireStorage(
    rows.length === 1 &&
      rows[0].version === 1 &&
      typeof rows[0].database_id === 'string',
  );
  return rows[0].database_id;
}
