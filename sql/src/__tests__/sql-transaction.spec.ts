import { expect, test, jest, afterEach } from '@jest/globals';
import { EventEmitter } from 'node:events';
import {
  postgresDialect as pg,
  postgresPool,
  advisoryXactLock,
} from '../pg/index.js';
import {
  withTransaction,
  type TransactionOptions,
  type SqlClient,
  type SqlConnection,
  SqlStorageError,
} from '../sql/index.js';
import { isYalcDomainError } from '@nestjs-yalc/interfaces/domain-error';

const options: TransactionOptions = {
  isolation: 'serializable',
  timeouts: { statementMs: 50, lockMs: 10, idleMs: 60 },
  deadlineMs: 5000,
  retry: {
    on: ['deadlock', 'serialization', 'lock-timeout'],
    attempts: 2,
    backoff: () => 1,
    replay: 'never',
  },
};
const replay: TransactionOptions = {
  ...options,
  retry: { ...options.retry, replay: 'after-confirmed-abort' },
};
const conflict = { code: '40001' };
const ok = async () => 42;
function fixture(fail = '') {
  const queries: string[] = [];
  const release = jest.fn();
  const client: SqlConnection = {
    async query(text) {
      queries.push(text);
      if (text === fail) throw conflict;
      return {
        rowCount: 1,
        rows: [{ released: true, held: true, acquired: true }],
        command: text,
      };
    },
    release,
  };
  const connect = jest.fn(async () => client);
  return { client, pool: { connect }, queries, release };
}
afterEach(() => {
  jest.useRealTimers();
});
test('uses explicit transaction settings, scopes the handle and commits once', async () => {
  const f = fixture();
  let saved: SqlClient;
  const result = await withTransaction(
    f.pool,
    pg,
    { ...options, readOnly: true },
    async (client) => {
      saved = client;
      await client.query('work');
      return 42;
    },
  );
  expect(result).toEqual({ status: 'committed', value: 42 });
  expect(f.queries).toEqual([
    'BEGIN ISOLATION LEVEL serializable READ ONLY',
    'SET LOCAL statement_timeout = 50',
    'SET LOCAL lock_timeout = 10',
    'SET LOCAL idle_in_transaction_session_timeout = 60',
    'work',
    'COMMIT',
  ]);
  expect(f.release).toHaveBeenCalledWith(false);
  await expect(saved!.query('late')).rejects.toMatchObject({
    code: 'connection',
  });
});
test.each([
  { isolation: 'read uncommitted' as const },
  { deadlineMs: 0 },
  { deadlineMs: 2147483648 },
  { timeouts: { idleMs: -3 } },
  { timeouts: { lockMs: 0 } },
  { timeouts: { statementMs: 0.5 } },
  { retry: { ...options.retry, attempts: 0 } },
])('invalid options fail before checkout %o', async (change) => {
  const f = fixture();
  await expect(
    withTransaction(f.pool, pg, { ...options, ...change }, ok),
  ).rejects.toMatchObject({ code: 'configuration' });
  expect(f.pool.connect).not.toHaveBeenCalled();
});
test('checkout or setup can retry before work even under never', async () => {
  const f = fixture();
  f.pool.connect.mockRejectedValueOnce(conflict);
  const work = jest.fn(ok);
  expect(await withTransaction(f.pool, pg, options, work)).toEqual({
    status: 'committed',
    value: 42,
  });
  expect(work).toHaveBeenCalledTimes(1);
  const g = fixture('SET LOCAL lock_timeout = 10');
  expect(await withTransaction(g.pool, pg, options, work)).toMatchObject({
    status: 'confirmed_abort',
  });
  expect(g.pool.connect).toHaveBeenCalledTimes(2);
  expect(g.release).toHaveBeenCalledWith(true);
  expect(work).toHaveBeenCalledTimes(1);
});
test('callback failure requires allowlist, confirmed rollback and explicit replay', async () => {
  for (const [opts, cause, times] of [
    [options, conflict, 1],
    [replay, Error('failure'), 1],
    [replay, conflict, 2],
  ] as const) {
    const f = fixture();
    const work = jest.fn(async () => {
      throw cause;
    });
    const result = await withTransaction(f.pool, pg, opts, work);
    expect(result).toMatchObject({
      status: 'confirmed_abort',
      error: { cause },
    });
    expect(work).toHaveBeenCalledTimes(times);
    expect(f.queries.filter((q) => q === 'ROLLBACK')).toHaveLength(times);
    expect(f.release).toHaveBeenCalledWith(false);
  }
  expect(isYalcDomainError(new SqlStorageError('other'))).toBe(true);
});
test.each(['ROLLBACK', 'COMMIT'])(
  'failed %s is unknown and never replays',
  async (statement) => {
    const f = fixture(statement);
    const work = jest.fn(async () => {
      if (statement === 'ROLLBACK') throw conflict;
    });
    const result = await withTransaction(f.pool, pg, replay, work);
    expect(result.status).toBe('unknown');
    expect(work).toHaveBeenCalledTimes(1);
    expect(f.pool.connect).toHaveBeenCalledTimes(1);
    expect(f.queries.at(-1)).toBe(statement);
    expect(f.release).toHaveBeenCalledWith(true);
  },
);
test('a rollback command tag on commit is not success', async () => {
  const f = fixture();
  f.client.query = async () => ({
    rows: [],
    rowCount: null,
    command: 'ROLLBACK',
  });
  expect((await withTransaction(f.pool, pg, replay, ok)).status).toBe(
    'confirmed_abort',
  );
  expect(f.release).toHaveBeenCalledWith(true);
});
test('session restore failure destroys a committed session without replay', async () => {
  const f = fixture();
  const dialect = {
    ...pg,
    applyTimeouts: async () => async () => {
      throw conflict;
    },
  };
  expect(await withTransaction(f.pool, dialect, replay, ok)).toEqual({
    status: 'committed',
    value: 42,
  });
  expect(f.release).toHaveBeenCalledWith(true);
});
test('deadline prevents a long backoff', async () => {
  const f = fixture();
  f.pool.connect.mockRejectedValueOnce(conflict);
  const result = await withTransaction(
    f.pool,
    pg,
    { ...options, retry: { ...options.retry, backoff: () => 5000 } },
    ok,
  );
  expect(result).toMatchObject({
    status: 'confirmed_abort',
    error: { code: 'deadline' },
  });
  expect(f.pool.connect).toHaveBeenCalledTimes(1);
});
test.each([true, false])(
  'checkout deadline disposes of a late result %s',
  async (success) => {
    jest.useFakeTimers();
    const f = fixture();
    f.pool.connect.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5100));
      if (!success) throw conflict;
      return f.client;
    });
    const result = withTransaction(f.pool, pg, replay, ok);
    await jest.advanceTimersByTimeAsync(5001);
    expect(await result).toMatchObject({
      status: 'confirmed_abort',
      error: { code: 'deadline' },
    });
    await jest.advanceTimersByTimeAsync(200);
    expect(f.release).toHaveBeenCalledTimes(success ? 1 : 0);
  },
);
test('deadline invalidates in-flight work and prevents a late commit', async () => {
  jest.useFakeTimers();
  const f = fixture();
  const result = withTransaction(
    f.pool,
    pg,
    replay,
    async () => new Promise((resolve) => setTimeout(resolve, 5100)),
  );
  await jest.advanceTimersByTimeAsync(5001);
  expect(await result).toMatchObject({
    status: 'confirmed_abort',
    error: { code: 'deadline' },
  });
  await jest.advanceTimersByTimeAsync(200);
  expect(f.queries).not.toContain('COMMIT');
  expect(f.release).toHaveBeenCalledWith(true);
});
test('check monotonic elapsed time before COMMIT even when callback blocks timers', async () => {
  jest.useFakeTimers();
  const f = fixture();
  const result = await withTransaction(f.pool, pg, replay, async () => {
    jest.advanceTimersByTime(5001);
  });
  expect(result.status).toBe('confirmed_abort');
  expect(f.queries).not.toContain('COMMIT');
});
test('PostgreSQL checkout tracks loss between statements and detaches listeners', async () => {
  const f = fixture();
  const raw = Object.assign(new EventEmitter(), f.client);
  for (const loss of ['end', 'error', null]) {
    const client = await postgresPool({ connect: async () => raw }).connect();
    await client.query('first');
    if (loss) {
      raw.emit(loss);
      await expect(client.query('second')).rejects.toMatchObject({
        code: 'connection',
      });
    }
    client.release(false);
    expect(f.release).toHaveBeenLastCalledWith(!!loss);
    expect(raw.listenerCount('error')).toBe(0);
    expect(raw.listenerCount('end')).toBe(0);
  }
});
test('SQLSTATE classes and advisory locks', async () => {
  expect(
    ['40001', '40P01', '55P03', '08006', 'ECONNRESET', '23505'].map((code) =>
      pg.classify({ code }),
    ),
  ).toEqual([
    'serialization',
    'deadlock',
    'lock-timeout',
    'connection',
    'connection',
    'other',
  ]);
  const f = fixture();
  const query = jest.spyOn(f.client, 'query');
  await advisoryXactLock(f.client, 'a', 'bc');
  await advisoryXactLock(f.client, 'ab', 'c');
  expect(query.mock.calls[0][1]).not.toEqual(query.mock.calls[1][1]);
  await pg.acquireSessionLock(f.client, 'key');
  expect(await pg.holdsSessionLock(f.client, 'key')).toBe(true);
  await pg.releaseSessionLock(f.client, 'key');
  const keys = query.mock.calls.slice(2).map((c) => c[1]![0]);
  expect(new Set(keys).size).toBe(1);
  expect(keys[0]).toMatch(/^-?\d+$/);
  expect(f.queries.join(' ')).not.toContain('hashtext');
  query.mockResolvedValueOnce({ rows: [{ released: false }], rowCount: 1 });
  await expect(pg.releaseSessionLock(f.client, 'key')).rejects.toMatchObject({
    code: 'lock-lost',
  });
});
test('state SQL quotes identifiers, binds values and checks affected rows', async () => {
  const f = fixture();
  const query = jest.spyOn(f.client, 'query');
  const target = { schema: 'public', table: 'history', runnerId: "a'b" };
  expect(() =>
    pg.migrationStore(f.client, { ...target, table: 'bad;' }),
  ).toThrow();
  const store = pg.migrationStore(f.client, target);
  await store.ensure();
  await store.read();
  const step = { id: "a'b", index: 0, checksum: 'hash' };
  await store.start(step);
  await store.finish(step, 'applied');
  expect(
    f.queries.every(
      (q) => q.includes('"public"."history"') && !q.includes(step.id),
    ),
  ).toBe(true);
  expect(query.mock.calls[2][1]).toEqual([
    step.id,
    0,
    'hash',
    target.runnerId,
    false,
  ]);
  query.mockResolvedValueOnce({ rows: [], rowCount: 0 });
  await expect(store.finish(step, 'failed')).rejects.toMatchObject({
    code: 'drift',
  });
});
test('caller mutation cannot widen replay policy or change validated timeouts', async () => {
  const f = fixture();
  const retry = { ...options.retry };
  const result = await withTransaction(
    f.pool,
    pg,
    { ...options, retry },
    async () => {
      retry.replay = 'after-confirmed-abort';
      throw conflict;
    },
  );
  expect(result.status).toBe('confirmed_abort');
  expect(f.pool.connect).toHaveBeenCalledTimes(1);
  let reads = 0;
  await pg.applyTimeouts(f.client, {
    get idleMs() {
      return ++reads === 1 ? 1 : -1;
    },
  });
  expect(f.queries.at(-1)).toBe(
    'SET LOCAL idle_in_transaction_session_timeout = 1',
  );
});
