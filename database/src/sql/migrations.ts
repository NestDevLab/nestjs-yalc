import {
  finish,
  requireOption,
  SqlStorageError,
  type MigrationRow,
  type MigrationStore,
  type MigrationTarget,
  type SqlClient,
  type SqlDialect,
  type SqlPool,
  type StepId,
} from './contract.js';

export interface Step {
  index: number;
  checksum: string;
  transactional: boolean;
  idempotent?: boolean;
  up(client: SqlClient): Promise<void>;
}
export interface Migration {
  id: string;
  steps: readonly Step[];
}

export class MigrationDirtyError extends SqlStorageError {
  get step(): StepId {
    return this.data as StepId;
  }
  constructor({ id, index }: StepId) {
    super('dirty', undefined, { id, index });
  }
}

function same(a: StepId, b: StepId) {
  return a.id === b.id && a.index === b.index;
}
function interrupted(row: MigrationRow) {
  return row.state === 'running' || row.dirty;
}

export function migrationRunner(
  pool: SqlPool,
  dialect: SqlDialect,
  target: MigrationTarget,
  migrations: readonly Migration[],
  mode: 'per-step' | 'single-transaction' = 'per-step',
) {
  const single = mode === 'single-transaction';
  requireOption(single || mode === 'per-step');
  const plan = migrations.flatMap(({ id, steps }) =>
    steps.map((step) => ({ ...step, id })),
  );
  requireOption(
    dialect.sessionLocks && dialect.isolationLevels.includes('read committed'),
  );
  requireOption(
    !single ||
      (dialect.transactionalDdl &&
        plan.every((step) => step.transactional === true)),
  );
  for (const [i, step] of plan.entries()) {
    requireOption(
      typeof step.transactional === 'boolean' &&
        (step.idempotent === undefined ||
          typeof step.idempotent === 'boolean') &&
        !!step.id &&
        !!step.checksum &&
        Number.isSafeInteger(step.index) &&
        step.index >= 0,
    );
    requireOption(plan.findIndex((other) => same(other, step)) === i);
  }
  const location = { ...target };
  const key = JSON.stringify([location.schema, location.table]);

  async function locked<T>(
    task: (
      client: SqlClient,
      store: MigrationStore,
      check: () => Promise<void>,
    ) => Promise<T>,
  ) {
    const client = await pool.connect();
    let destroy = true;
    const check = async () => {
      if (!(await dialect.holdsSessionLock(client, key)))
        throw new SqlStorageError('lock-lost');
    };
    try {
      await dialect.acquireSessionLock(client, key);
      const store = dialect.migrationStore(client, location);
      await store.ensure();
      const result = await task(client, store, check);
      await dialect.releaseSessionLock(client, key);
      destroy = false;
      return result;
    } finally {
      // Closing a failed session also rolls back open work and drops its lock.
      client.release(destroy);
    }
  }

  function verified(row: MigrationRow) {
    const step = plan.find((candidate) => same(candidate, row));
    if (!step || step.checksum !== row.checksum)
      throw new SqlStorageError('drift', undefined, row);
    return step;
  }

  const begin = (client: SqlClient) =>
    dialect.begin(client, { isolation: 'read committed', readOnly: false });
  return {
    run: () =>
      locked(async (client, store, check) => {
        const rows = await store.read();
        const pending = plan.filter(
          (step) =>
            !rows.some(
              (row) => same(row, step) && row.state === 'applied' && !row.dirty,
            ),
        );
        for (const row of rows) {
          const step = verified(row);
          // Never open a second dirty window ahead of interrupted work.
          if (interrupted(row) && (!step.idempotent || step !== pending[0]))
            throw new MigrationDirtyError(row);
        }
        if (single) await begin(client);
        for (const step of pending) {
          await check();
          await store.start(step);
          const transactional =
            !single && dialect.transactionalDdl && step.transactional;
          if (transactional) await begin(client);
          await step.up(client);
          await check();
          await store.finish(step, 'applied');
          if (transactional) await finish(client, 'COMMIT');
        }
        if (single) await finish(client, 'COMMIT');
        return pending.length;
      }),
    repair: (step: StepId, state: 'applied' | 'failed') =>
      locked(async (_, store, check) => {
        requireOption(state === 'applied' || state === 'failed');
        const row = (await store.read()).find((candidate) =>
          same(candidate, step),
        );
        requireOption(!!row && interrupted(row));
        verified(row);
        await check();
        await store.finish(row, state);
      }),
  };
}
