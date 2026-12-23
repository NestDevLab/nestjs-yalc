import {
  endTransaction,
  emit,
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
  requireOption(single || mode === 'per-step', 'mode');
  const plan = migrations.flatMap(({ id, steps }) =>
    steps.map((step) => ({ ...step, id })),
  );
  requireOption(
    dialect.sessionLocks && dialect.isolationLevels.includes('read committed'),
    'dialect',
  );
  requireOption(
    !single ||
      (dialect.transactionalDdl &&
        plan.every((step) => step.transactional === true)),
    'transactional',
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
      'step',
    );
    requireOption(
      !plan
        .slice(0, i)
        .some((other) => other.id === step.id && other.index >= step.index),
      'step.index',
    );
  }
  const location = { ...target };
  const { runnerId, observer, deadlineMs = 30000 } = location;
  requireOption(
    Number.isSafeInteger(deadlineMs) &&
      deadlineMs > 0 &&
      deadlineMs <= 2147483647,
    'deadlineMs',
  );
  function event(
    kind: 'step_start' | 'step_applied' | 'step_failed' | 'step_dirty',
    { id, index }: StepId,
  ) {
    emit(observer, { kind, runnerId, id, index });
  }
  const key = JSON.stringify([location.schema, location.table]);

  async function locked<T>(
    task: (
      client: SqlClient,
      store: MigrationStore,
      check: () => Promise<void>,
    ) => Promise<T>,
  ) {
    const deadline = performance.now() + deadlineMs;
    const expired = new SqlStorageError('deadline');
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(expired), deadlineMs);
    });
    const checkout = Promise.resolve().then(() => pool.connect());
    let client;
    try {
      client = await Promise.race([checkout, timeout]);
    } catch (error) {
      clearTimeout(timer!);
      if (error === expired)
        void checkout.then(
          (late) => late.release(true),
          () => {},
        );
      throw error;
    }
    let destroy = true;
    const check = async () => {
      if (!(await dialect.holdsSessionLock(client, key)))
        throw new SqlStorageError('lock-lost');
    };
    try {
      emit(observer, { kind: 'lock_wait', runnerId });
      await Promise.race([
        dialect.acquireSessionLock(client, key, deadline),
        timeout,
      ]);
      clearTimeout(timer!);
      if (performance.now() >= deadline) throw expired;
      emit(observer, { kind: 'lock_acquired', runnerId });
      const store = dialect.migrationStore(client, location);
      await store.ensure();
      const result = await task(client, store, check);
      await dialect.releaseSessionLock(client, key);
      destroy = false;
      return result;
    } finally {
      // Closing a failed session also rolls back open work and drops its lock.
      clearTimeout(timer!);
      client.release(destroy);
    }
  }

  function verified(row: MigrationRow) {
    const step = plan.find((candidate) => same(candidate, row));
    if (
      !step ||
      ((row.state !== 'failed' || row.dirty) && step.checksum !== row.checksum)
    )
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
          if (interrupted(row)) {
            event('step_dirty', row);
            const recover =
              row.atomic && dialect.transactionalDdl && step.transactional;
            if ((!step.idempotent && !recover) || step !== pending[0])
              throw new MigrationDirtyError(row);
          }
        }
        if (
          plan
            .slice(plan.length - pending.length)
            .some((step, i) => step !== pending[i])
        )
          throw new SqlStorageError('drift');
        if (single) await begin(client);
        for (const step of pending) {
          await check();
          const atomic = dialect.transactionalDdl && step.transactional;
          const transactional = !single && atomic;
          event('step_start', step);
          try {
            await store.start({ ...step, atomic });
            if (transactional) await begin(client);
            await step.up(client);
            await check();
            await store.finish(step, 'applied');
            if (transactional) await endTransaction(client, 'COMMIT');
            if (!single) event('step_applied', step);
          } catch (error) {
            event('step_failed', step);
            throw error;
          }
        }
        if (single) {
          await endTransaction(client, 'COMMIT');
          for (const step of pending) event('step_applied', step);
        }
        return pending.length;
      }),
    repair: (step: StepId, state: 'applied' | 'failed') =>
      locked(async (_, store, check) => {
        requireOption(state === 'applied' || state === 'failed', 'state');
        const row = (await store.read()).find((candidate) =>
          same(candidate, step),
        );
        requireOption(!!row && interrupted(row), 'step');
        verified(row);
        await check();
        await store.finish(row, state);
        event(state === 'failed' ? 'step_failed' : 'step_applied', row);
      }),
  };
}
