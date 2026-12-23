import { createHash } from 'node:crypto';
import {
  requireOption,
  SqlStorageError,
  type SqlClient,
  type SqlConnection,
  type SqlPool,
  type SqlDialect,
  type Isolation,
  type MigrationStore,
  type MigrationTarget,
  type MigrationRow,
} from '../sql/contract.js';

interface PgConnection extends SqlConnection {
  on(event: 'error' | 'end', listener: () => void): unknown;
  off(event: 'error' | 'end', listener: () => void): unknown;
}

export function postgresPool(pool: {
  connect(): Promise<PgConnection>;
}): SqlPool {
  return {
    async connect() {
      const client = await pool.connect();
      let lost = false;
      const disconnect = () => {
        lost = true;
      };
      client.on('error', disconnect);
      client.on('end', disconnect);
      return {
        isLost: () => lost,
        async query(text, values) {
          if (lost) throw new SqlStorageError('connection');
          return client.query(text, values);
        },
        release(destroy) {
          client.off('error', disconnect);
          client.off('end', disconnect);
          client.release(lost || destroy);
          lost = true;
        },
      };
    },
  };
}

function lockKey(namespace: string, key: string) {
  return createHash('sha256')
    .update(JSON.stringify([namespace, key]))
    .digest()
    .readBigInt64BE()
    .toString();
}
export async function advisoryXactLock(
  client: SqlClient,
  namespace: string,
  key: string,
) {
  await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [
    lockKey(namespace, key),
  ]);
}

const migrationKey = (key: string) => lockKey('migrations', key);
const levels: readonly Isolation[] = Object.freeze([
  'read committed',
  'repeatable read',
  'serializable',
]);
const settings = {
  statementMs: 'statement_timeout',
  lockMs: 'lock_timeout',
  idleMs: 'idle_in_transaction_session_timeout',
};

export const postgresDialect: SqlDialect = {
  transactionalDdl: true,
  transactionScopedLocks: true,
  sessionLocks: true,
  isolationLevels: levels,
  async begin(client, { isolation, readOnly }) {
    requireOption(levels.includes(isolation), 'isolation');
    await client.query(
      `BEGIN ISOLATION LEVEL ${isolation} ${readOnly ? 'READ ONLY' : 'READ WRITE'}`,
    );
  },
  validateTimeouts(options) {
    for (const [name, value] of Object.entries(options)) {
      requireOption(
        Object.hasOwn(settings, name) &&
          (value === undefined ||
            (Number.isInteger(value) && value > 0 && value <= 2147483647)),
        name,
      );
    }
  },
  async applyTimeouts(client, options) {
    const values = { ...options };
    postgresDialect.validateTimeouts(values);
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) continue;
      await client.query(
        `SET LOCAL ${settings[name as keyof typeof settings]} = ${value}`,
      );
    }
  },
  classify(error) {
    const code = String((error as { code?: unknown } | null)?.code);
    switch (code) {
      case '40001':
        return 'serialization';
      case '40P01':
        return 'deadlock';
      case '55P03':
        return 'lock-timeout';
      default:
        return /^(08|57P0[123]|ECONN|EPIPE|ETIMEDOUT|connection)/.test(code)
          ? 'connection'
          : 'other';
    }
  },
  async acquireSessionLock(client, key, deadline = performance.now() + 30000) {
    const value = migrationKey(key);
    let delay = 5;
    while (performance.now() < deadline) {
      const { rows } = await client.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
        [value],
      );
      if (rows[0].acquired === true) {
        if (performance.now() < deadline) return;
        await postgresDialect.releaseSessionLock(client, key);
        throw new SqlStorageError('deadline');
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const wait = Math.min(remaining, delay * (0.5 + Math.random() / 2));
      await new Promise((resolve) => setTimeout(resolve, wait));
      delay = Math.min(100, delay * 2);
    }
    throw new SqlStorageError('deadline');
  },
  async releaseSessionLock(client, key) {
    const { rows } = await client.query(
      'SELECT pg_advisory_unlock($1::bigint) AS released',
      [migrationKey(key)],
    );
    if (!rows[0].released) throw new SqlStorageError('lock-lost');
  },
  async holdsSessionLock(client, key) {
    const { rows } = await client.query(
      `SELECT EXISTS (
      SELECT FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      AND granted AND mode = 'ExclusiveLock' AND objsubid = 1
      AND classid::bigint = (($1::bigint >> 32) & 4294967295)
      AND objid::bigint = ($1::bigint & 4294967295)) AS held`,
      [migrationKey(key)],
    );
    return rows[0].held === true;
  },
  migrationStore,
};

function identifier(name: string, option: string) {
  requireOption(/^[A-Za-z_][A-Za-z_0-9]{0,62}$/.test(name), option);
  return `"${name}"`;
}

function migrationStore(
  client: SqlClient,
  { schema, table, runnerId }: MigrationTarget,
): MigrationStore {
  const name = `${identifier(schema, 'schema')}.${identifier(table, 'table')}`;
  return {
    async ensure() {
      await client.query(`CREATE TABLE IF NOT EXISTS ${name} (
        migration_id text NOT NULL, step_index bigint NOT NULL, checksum text NOT NULL,
        state text NOT NULL CHECK(state IN ('running','applied','failed')),
        dirty boolean NOT NULL, atomic boolean NOT NULL, started_at timestamptz NOT NULL,
        finished_at timestamptz, runner_id text NOT NULL,
        PRIMARY KEY(migration_id,step_index))`);
    },
    async read() {
      const { rows } = await client.query(
        `SELECT migration_id AS id, step_index::float8 AS index, checksum, state, dirty, atomic FROM ${name}`,
      );
      return rows as unknown as MigrationRow[];
    },
    async start({ id, index, checksum, atomic = false }) {
      await client.query(
        `INSERT INTO ${name}
        (migration_id,step_index,checksum,state,dirty,started_at,finished_at,runner_id,atomic)
        VALUES ($1,$2,$3,'running',true,clock_timestamp(),NULL,$4,$5)
        ON CONFLICT(migration_id,step_index) DO UPDATE SET state='running',checksum=$3,atomic=$5,
        dirty=true,started_at=clock_timestamp(),finished_at=NULL,runner_id=$4`,
        [id, index, checksum, runnerId, atomic],
      );
    },
    async finish({ id, index }, state) {
      const { rowCount } = await client.query(
        `UPDATE ${name} SET state=$3, dirty=false,
        finished_at=clock_timestamp(),runner_id=$4
        WHERE migration_id=$1 AND step_index=$2 AND (state='running' OR dirty)`,
        [id, index, state, runnerId],
      );
      if (rowCount !== 1) throw new SqlStorageError('drift');
    },
  };
}
