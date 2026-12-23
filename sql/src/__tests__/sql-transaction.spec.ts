import { failureAction } from '../sql/failure.js';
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
      if (queries.length > 30) throw Error('unbounded queries');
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
    if (success) expect(f.release).toHaveBeenCalledWith(true);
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
    expect(client.isLost!()).toBe(!!loss);
    client.release(false);
    expect(client.isLost!()).toBe(true);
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

test('loss before COMMIT never sends COMMIT, observers cannot change the outcome', async () => {
  const f = fixture();
  let lost = false;
  f.client.isLost = () => lost;
  const events: unknown[] = [];
  const result = await withTransaction(
    f.pool,
    pg,
    {
      ...replay,
      observer: {
        observe(event) {
          events.push(event);
          throw Error('offline');
        },
      },
    },
    async () => {
      lost = true;
    },
  );
  expect(result.status).toBe('confirmed_abort');
  expect(events).toEqual([
    { kind: 'transaction_outcome', status: 'confirmed_abort' },
  ]);
  expect(f.queries).not.toContain('COMMIT');
  expect(f.release).toHaveBeenCalledWith(true);
});
test('lock polling times out and never leaves a blocking statement', async () => {
  jest.useFakeTimers();
  const f = fixture();
  let polls = 0;
  const query = jest.spyOn(f.client, 'query').mockImplementation(async () => {
    if (++polls > 20) throw Error('unbounded polling');
    return { rows: [{ acquired: false }], rowCount: 1 };
  });
  const result = pg
    .acquireSessionLock(f.client, 'key', performance.now() + 20)
    .then(
      () => null,
      (e) => e.code,
    );
  await jest.advanceTimersByTimeAsync(25);
  expect(await result).toBe('deadline');
  expect(query.mock.calls.length).toBeGreaterThan(1);
  expect(
    query.mock.calls.every(([q]) => q.includes('pg_try_advisory_lock')),
  ).toBe(true);
});
test('undefined timeout is absent, configuration errors identify the option', async () => {
  const f = fixture();
  await pg.applyTimeouts(f.client, { statementMs: undefined });
  expect(f.queries).toEqual([]);
  await expect(
    withTransaction(
      f.pool,
      pg,
      { ...options, timeouts: { statementMs: -1 } },
      ok,
    ),
  ).rejects.toMatchObject({ data: { option: 'statementMs' } });
});
test('state guard, owner PID and replacement checksum are part of the SQL', async () => {
  const f = fixture();
  const store = pg.migrationStore(f.client, {
    schema: 'public',
    table: 'history',
    runnerId: 'A',
  });
  await store.start({ id: 'm', index: 0, checksum: 'new', atomic: true });
  await store.finish({ id: 'm', index: 0 }, 'failed');
  const query = jest
    .spyOn(f.client, 'query')
    .mockImplementation(async (sql) => {
      f.queries.push(sql);
      return { rows: [{ held: false }], rowCount: 1 };
    });
  expect(await pg.holdsSessionLock(f.client, 'k')).toBe(false);
  expect(query).toHaveBeenCalled();
  expect(f.queries[0]).toContain(
    "DO UPDATE SET state='running',checksum=$3,atomic=$5",
  );
  expect(f.queries[1]).toContain("AND (state='running' OR dirty)");
  expect(f.queries[2]).toContain('pid = pg_backend_pid()');
});
test('unexpected transaction control tags never count as success', async () => {
  const f = fixture();
  f.client.query = async () => ({ rows: [], rowCount: 0, command: 'OTHER' });
  expect((await withTransaction(f.pool, pg, options, ok)).status).toBe(
    'unknown',
  );
});
test('dialect capabilities and defaults are enforced even when called directly', async () => {
  const f = fixture();
  expect([
    pg.transactionalDdl,
    pg.sessionLocks,
    pg.transactionScopedLocks,
  ]).toEqual([true, true, true]);
  await expect(
    pg.begin(f.client, { isolation: 'read uncommitted', readOnly: false }),
  ).rejects.toMatchObject({ data: { option: 'isolation' } });
  await expect(
    withTransaction(
      f.pool,
      pg,
      { ...options, retry: { ...options.retry, replay: 'bad' as never } },
      ok,
    ),
  ).rejects.toThrow();
  await withTransaction(f.pool, pg, options, ok);
  expect(f.queries[0]).toContain('READ WRITE');
  const g = fixture();
  g.pool.connect.mockRejectedValueOnce(conflict);
  await expect(
    withTransaction(
      g.pool,
      pg,
      { ...options, retry: { ...options.retry, backoff: () => -1 } },
      ok,
    ),
  ).rejects.toMatchObject({ data: { option: 'retry.backoff' } });
});
test('checkout, work and each scoped query recheck elapsed time', async () => {
  jest.useFakeTimers();
  const f = fixture(),
    g = fixture();
  const work = jest.fn(ok);
  await withTransaction(
    f.pool,
    {
      ...pg,
      async applyTimeouts() {
        jest.setSystemTime(0);
        jest.advanceTimersByTime(5001);
      },
    },
    options,
    work,
  );
  expect(work).not.toHaveBeenCalled();
  await withTransaction(g.pool, pg, options, async (c) => {
    jest.advanceTimersByTime(5001);
    await c.query('too late');
  });
  expect(g.queries).not.toContain('too late');
});
test('backoff consumes elapsed budget before a second checkout', async () => {
  jest.useFakeTimers();
  const f = fixture();
  f.pool.connect.mockRejectedValueOnce(conflict);
  const result = withTransaction(
    f.pool,
    pg,
    { ...options, retry: { ...options.retry, backoff: () => 20 } },
    ok,
  );
  await jest.advanceTimersByTimeAsync(19);
  expect(f.pool.connect).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect((await result).status).toBe('committed');
});
test('jitter uses the upper half of the backoff interval', async () => {
  jest.useFakeTimers();
  const f = fixture();
  const rand = jest.spyOn(Math, 'random').mockReturnValue(0.9);
  try {
    const query = jest
      .spyOn(f.client, 'query')
      .mockResolvedValueOnce({ rows: [{ acquired: false }], rowCount: 1 });
    const lock = pg
      .acquireSessionLock(f.client, 'key', performance.now() + 20)
      .then(
        () => true,
        () => false,
      );
    await jest.advanceTimersByTimeAsync(2);
    expect(query).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(25);
    expect(await lock).toBe(true);
  } finally {
    rand.mockRestore();
  }
});
test('late lock is released, final wait is capped at the remaining budget', async () => {
  jest.useFakeTimers();
  try {
    jest.advanceTimersByTime(100);
    const f = fixture();
    const query = jest
      .spyOn(f.client, 'query')
      .mockImplementationOnce(async () => {
        jest.advanceTimersByTime(3);
        return { rows: [{ acquired: true }], rowCount: 1 };
      });
    await expect(
      pg.acquireSessionLock(f.client, 'key', performance.now() + 2),
    ).rejects.toMatchObject({ code: 'deadline' });
    expect(f.queries[0]).toContain('pg_advisory_unlock');
    query.mockResolvedValueOnce({ rows: [{ acquired: false }], rowCount: 1 });
    let state = 'pending';
    const lock = pg
      .acquireSessionLock(f.client, 'key', performance.now() + 1)
      .then(
        () => {
          state = 'acquired';
        },
        (e) => {
          state = e.code;
        },
      );
    await jest.advanceTimersByTimeAsync(1);
    expect(state).toBe('deadline');
    await lock;
  } finally {
    jest.useRealTimers();
  }
});
test('a late wakeup cannot start another checkout', async () => {
  jest.useFakeTimers();
  try {
    const f = fixture();
    f.pool.connect.mockRejectedValueOnce(conflict);
    const result = withTransaction(
      f.pool,
      pg,
      { ...replay, retry: { ...replay.retry, backoff: () => 100 } },
      ok,
    );
    await jest.advanceTimersByTimeAsync(1);
    jest.advanceTimersByTime(5000);
    expect((await result).status).toBe('confirmed_abort');
    expect(f.pool.connect).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test.each(['before', 'after'])(
  'COMMIT rejection is unknown when the disconnect arrives %s rejection',
  async (timing) => {
    const f = fixture();
    const raw = Object.assign(new EventEmitter(), f.client);
    const query = raw.query;
    raw.query = async (text) => {
      if (text !== 'COMMIT') return query(text);
      if (timing === 'before') raw.emit('end');
      throw Object.assign(Error('lost COMMIT response'), { code: '08006' });
    };
    const connect = jest.fn(async () => raw);
    const work = jest.fn(ok);
    const outcome = await withTransaction(
      postgresPool({ connect }),
      pg,
      { ...replay, retry: { ...replay.retry, on: ['connection'] } },
      work,
    );
    if (timing === 'after') raw.emit('end');
    expect(outcome).toMatchObject({
      status: 'unknown',
      error: { code: 'connection' },
    });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledTimes(1);
    expect(f.release).toHaveBeenCalledWith(true);
    expect(f.queries).not.toContain('ROLLBACK');
  },
);

test('the deadline during COMMIT cannot confirm an abort', async () => {
  jest.useFakeTimers();
  const f = fixture();
  const query = f.client.query;
  f.client.query = async (text) => {
    if (text === 'COMMIT')
      await new Promise((resolve) => setTimeout(resolve, 6000));
    return query(text);
  };
  const pending = withTransaction(f.pool, pg, replay, ok);
  await jest.advanceTimersByTimeAsync(5001);
  expect(await pending).toMatchObject({
    status: 'unknown',
    error: { code: 'deadline' },
  });
  expect(f.release).toHaveBeenCalledWith(true);
  await jest.advanceTimersByTimeAsync(1000);
  expect(f.queries.at(-1)).toBe('COMMIT');
  expect(f.pool.connect).toHaveBeenCalledTimes(1);
});

// Each row gives the decisions with a live session and with a lost session.
// Exercise all eight combinations of rollback acknowledgement, COMMIT and timeout per row.
test.each([
  [false, false, 'never', 'abort_after_rollback', 'confirmed_abort'],
  [
    false,
    false,
    'after-confirmed-abort',
    'abort_after_rollback',
    'confirmed_abort',
  ],
  [false, true, 'never', 'retry_after_rollback', 'retry'],
  [false, true, 'after-confirmed-abort', 'retry_after_rollback', 'retry'],
  [true, false, 'never', 'abort_after_rollback', 'confirmed_abort'],
  [
    true,
    false,
    'after-confirmed-abort',
    'abort_after_rollback',
    'confirmed_abort',
  ],
  [true, true, 'never', 'abort_after_rollback', 'confirmed_abort'],
  [
    true,
    true,
    'after-confirmed-abort',
    'retry_after_rollback',
    'confirmed_abort',
  ],
] as const)(
  'failure matrix started=%s retryable=%s replay=%s',
  (started, retryable, replay, live, disconnected) => {
    for (const lost of [false, true]) {
      const state = { started, retryable, replay, lost };
      for (const expired of [false, true]) {
        for (const committing of [false, true]) {
          const input = { ...state, expired, committing };
          expect(failureAction({ ...input, rolledBack: true })).toBe(
            'confirmed_abort',
          );
          const beforeCommit = expired
            ? 'confirmed_abort'
            : lost
              ? disconnected
              : live;
          expect(failureAction({ ...input, rolledBack: false })).toBe(
            committing ? 'unknown' : beforeCommit,
          );
        }
      }
    }
  },
);

test.each([true, false])(
  'a lost setup session retries only when allowed (%s)',
  async (allowed) => {
    const f = fixture();
    const discard = jest.fn();
    f.pool.connect.mockResolvedValueOnce({
      isLost: () => true,
      query: async () => {
        throw Error('disconnected during BEGIN');
      },
      release: discard,
    });
    const work = jest.fn(ok);
    const result = await withTransaction(
      f.pool,
      pg,
      {
        ...options,
        retry: { ...options.retry, on: allowed ? ['connection'] : [] },
      },
      work,
    );
    expect(discard).toHaveBeenCalledWith(true);
    expect(f.pool.connect).toHaveBeenCalledTimes(allowed ? 2 : 1);
    expect(work).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(result.status).toBe(allowed ? 'committed' : 'confirmed_abort');
  },
);

test.each(['resolved', 'rejected'])(
  'a %s BEGIN on a lost session never admits application work',
  async (timing) => {
    const f = fixture();
    const discard = jest.fn();
    const setup = jest.fn(async () => {
      if (timing === 'rejected') throw { code: '08006' };
      return { rows: [], rowCount: 0 };
    });
    f.pool.connect.mockResolvedValueOnce({
      isLost: () => timing === 'resolved',
      query: setup,
      release: discard,
    });
    const work = jest.fn(ok);
    const outcome = await withTransaction(
      f.pool,
      pg,
      {
        ...options,
        timeouts: {},
        retry: { ...options.retry, on: ['connection'] },
      },
      work,
    );
    expect(setup).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith(true);
    expect(f.pool.connect).toHaveBeenCalledTimes(2);
    expect(work).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ status: 'committed', value: 42 });
  },
);

test('a late failed lock poll skips the backoff entirely', async () => {
  jest.useFakeTimers();
  const f = fixture();
  f.client.query = async () => {
    jest.advanceTimersByTime(3);
    return { rows: [{ acquired: false }], rowCount: 1 };
  };
  await expect(
    pg.acquireSessionLock(f.client, 'key', performance.now() + 2),
  ).rejects.toMatchObject({ code: 'deadline' });
  expect(jest.getTimerCount()).toBe(0);
});

test('connection errors in work require rollback confirmation before replay', async () => {
  const f = fixture('ROLLBACK');
  const work = jest.fn(async () => {
    throw { code: '08006' };
  });
  const result = await withTransaction(
    f.pool,
    pg,
    {
      ...replay,
      retry: { ...replay.retry, on: ['connection'] },
    },
    work,
  );
  expect(f.queries.at(-1)).toBe('ROLLBACK');
  expect(result.status).toBe('unknown');
  expect(work).toHaveBeenCalledTimes(1);
});
