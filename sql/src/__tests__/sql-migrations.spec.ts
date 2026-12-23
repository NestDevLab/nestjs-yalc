import { expect, test } from '@jest/globals';
import {
  migrationRunner,
  MigrationDirtyError,
  withTransaction,
  type SqlDialect,
  type MigrationRow,
  type Step,
  type SqlConnection,
} from '../sql/index.js';

const target = { schema: 'app', table: 'steps', runnerId: 'worker' };
const id = { id: 'm', index: 0 };
const done: MigrationRow = {
  ...id,
  checksum: 'a',
  state: 'applied',
  dirty: false,
};
const dirty: MigrationRow = { ...done, state: 'running', dirty: true };

// A paper MySQL session. Only writes between BEGIN and COMMIT are provisional.
function fixture(
  initial: MigrationRow[] = [],
  crash = '',
  transactionalDdl = false,
) {
  const log: string[] = [];
  let rows = structuredClone(initial);
  let snapshot: MigrationRow[] | undefined;
  let owner = 0;
  let checks = 0;
  const event = (name: string) => {
    log.push(name);
    if (crash === name) throw Error(name);
  };
  const client: SqlConnection = {
    async query(text) {
      event(text);
      if (text === 'BEGIN') snapshot = structuredClone(rows);
      if (text === 'COMMIT') snapshot = undefined;
      return { rowCount: 1, rows: [] };
    },
    release(destroy) {
      event(destroy ? 'destroy' : 'release');
      if (destroy) {
        owner = 0;
        rows = snapshot ?? rows;
        snapshot = undefined;
      }
    },
  };
  const pool = { connect: async () => client };
  const dialect: SqlDialect = {
    sessionLocks: true,
    transactionalDdl,
    transactionScopedLocks: false,
    isolationLevels: ['read committed'],
    async begin(c) {
      await c.query('BEGIN');
    },
    validateTimeouts({ idleMs }) {
      if (idleMs) throw Error('unsupported');
    },
    async applyTimeouts(c, { lockMs, statementMs }) {
      await c.query(
        'SET innodb_lock_wait_timeout = ?, max_execution_time = ?',
        [Math.ceil(lockMs! / 1000), statementMs],
      );
      return async () => {
        await c.query('restore session');
      };
    },
    classify(e) {
      return e === 1213 ? 'deadlock' : e === 1205 ? 'lock-timeout' : 'other';
    },
    async acquireSessionLock(c, key) {
      await c.query('SELECT GET_LOCK(?, 5)', [key]);
      owner = 1;
    },
    async holdsSessionLock(c, key) {
      await c.query('SELECT IS_USED_LOCK(?) = CONNECTION_ID()', [key]);
      return owner === 1 && crash !== 'lost' + ++checks;
    },
    async releaseSessionLock(c, key) {
      await c.query('SELECT RELEASE_LOCK(?)', [key]);
      owner = 0;
    },
    migrationStore() {
      return {
        async ensure() {
          event('ensure');
        },
        async read() {
          event('read');
          return structuredClone(rows);
        },
        async start({ id, index, checksum }) {
          rows = rows.filter((r) => r.id !== id || r.index !== index);
          rows.push({ id, index, checksum, state: 'running', dirty: true });
          event('marked');
        },
        async finish({ id, index }, state) {
          event('before finish');
          Object.assign(rows.find((r) => r.id === id && r.index === index)!, {
            state,
            dirty: false,
          });
          event('finished');
        },
      };
    },
  };
  const step: Step = {
    index: 0,
    checksum: 'a',
    transactional: true,
    async up(c) {
      event('before ddl');
      await c.query('DDL');
      event('after ddl');
    },
  };
  const runner = (steps = [step], single = false) =>
    migrationRunner(
      pool,
      dialect,
      target,
      [{ id: 'm', steps }],
      single ? 'single-transaction' : 'per-step',
    );
  return { pool, dialect, step, log, runner, rows: () => rows };
}

test('GET_LOCK spans an entire mixed plan and DDL auto-commits', async () => {
  const f = fixture();
  const r = f.runner([f.step, { ...f.step, index: 1, transactional: false }]);
  expect(await r.run()).toBe(2);
  expect(f.log).toEqual([
    'SELECT GET_LOCK(?, 5)',
    'ensure',
    'read',
    ...Array(2)
      .fill([
        'SELECT IS_USED_LOCK(?) = CONNECTION_ID()',
        'marked',
        'before ddl',
        'DDL',
        'after ddl',
        'SELECT IS_USED_LOCK(?) = CONNECTION_ID()',
        'before finish',
        'finished',
      ])
      .flat(),
    'SELECT RELEASE_LOCK(?)',
    'release',
  ]);
  expect(await r.run()).toBe(0);
  expect(f.rows()).toEqual([done, { ...done, index: 1 }]);
  expect(f.dialect.classify(1213)).toBe('deadlock');
  expect(f.dialect.classify(1205)).toBe('lock-timeout');
  expect(() => f.runner(undefined, true)).toThrow('Storage');
});

test('session settings are restored after commit', async () => {
  const f = fixture();
  const result = await withTransaction(
    f.pool,
    f.dialect,
    {
      isolation: 'read committed',
      timeouts: { lockMs: 1000, statementMs: 50 },
      deadlineMs: 5000,
      retry: { on: [], attempts: 1, replay: 'never', backoff: () => 0 },
    },
    async () => true,
  );
  expect(result.status).toBe('committed');
  expect(f.log.slice(-3)).toEqual(['COMMIT', 'restore session', 'release']);
});

test.each([
  'marked',
  'BEGIN',
  'before ddl',
  'DDL',
  'after ddl',
  'before finish',
  'finished',
  'COMMIT',
  'lost2',
])(
  'crash at %s preserves exactly one dirty step until repair',
  async (point) => {
    const prior = { ...done, id: 'prior' };
    const f = fixture([prior], point, true);
    const plan = [
      { id: 'prior', steps: [f.step] },
      { id: 'm', steps: [f.step, { ...f.step, index: 1 }] },
    ];
    const r = migrationRunner(f.pool, f.dialect, target, plan);
    await expect(r.run()).rejects.toThrow();
    expect(f.rows()).toEqual([prior, dirty]);
    expect(f.log.at(-1)).toBe('destroy');
    await expect(r.run()).rejects.toThrow(MigrationDirtyError);
  },
);
test.each([
  'marked',
  'before ddl',
  'DDL',
  'after ddl',
  'before finish',
  'lost2',
])('autocommit crash at %s leaves dirty state', async (point) => {
  const f = fixture([], point);
  await expect(f.runner().run()).rejects.toThrow();
  expect(f.rows()).toEqual([dirty]);
  await expect(f.runner().run()).rejects.toThrow(MigrationDirtyError);
});
test('outside the dirty window, a restart sees pending or durable completion', async () => {
  for (const point of [
    'ensure',
    'read',
    'lost1',
    'finished',
    'SELECT RELEASE_LOCK(?)',
  ]) {
    const f = fixture([], point);
    await expect(f.runner().run()).rejects.toThrow();
    expect(f.rows()).toEqual(
      ['finished', 'SELECT RELEASE_LOCK(?)'].includes(point) ? [done] : [],
    );
    if (point === 'lost1') expect(f.log).not.toContain('marked');
  }
});
test.each([
  { ...done, checksum: 'b' },
  { ...done, id: 'future' },
  { ...done, index: 2 },
])('refuses drift before doing work %o', async (row) => {
  const f = fixture([row]);
  await expect(f.runner().run()).rejects.toMatchObject({ code: 'drift' });
  expect(f.log).not.toContain('marked');
});
test.each([
  { ...dirty, dirty: false },
  { ...done, dirty: true },
])('running and dirty are independently blocking %o', async (row) => {
  const f = fixture([row]);
  await expect(f.runner().run()).rejects.toThrow(MigrationDirtyError);
  await f.runner().repair(id, 'applied');
  expect(f.rows()).toEqual([done]);
  expect(await f.runner().run()).toBe(0);
});
test('repair failed permits replay and rejects clean, unknown and mismatched rows', async () => {
  const f = fixture([dirty]);
  await f.runner().repair(id, 'failed');
  expect(f.rows()).toEqual([{ ...done, state: 'failed' }]);
  expect(await f.runner().run()).toBe(1);
  await expect(f.runner().repair(id, 'failed')).rejects.toMatchObject({
    code: 'configuration',
  });
  await expect(
    f.runner().repair({ ...id, index: 1 }, 'failed'),
  ).rejects.toThrow();
  await expect(
    fixture([{ ...dirty, checksum: 'b' }])
      .runner()
      .repair(id, 'applied'),
  ).rejects.toMatchObject({ code: 'drift' });
  await expect(
    fixture([dirty], 'lost1').runner().repair(id, 'failed'),
  ).rejects.toMatchObject({ code: 'lock-lost' });
});
test('idempotence is explicit and never bypasses checksum validation', async () => {
  const f = fixture([{ ...done, dirty: true }]);
  expect(await f.runner([{ ...f.step, idempotent: true }]).run()).toBe(1);
  expect(f.rows()).toEqual([done]);
  await expect(
    fixture([dirty])
      .runner([{ ...f.step, idempotent: true, checksum: 'b' }])
      .run(),
  ).rejects.toMatchObject({ code: 'drift' });
});
test('single transaction rolls back every step, mixed plans use per-step boundaries', async () => {
  const f = fixture([], 'COMMIT', true);
  const two = [f.step, { ...f.step, index: 1 }];
  await expect(f.runner(two, true).run()).rejects.toThrow();
  expect(f.rows()).toEqual([]);
  expect(f.log.filter((e) => e === 'BEGIN')).toHaveLength(1);
  const g = fixture([], '', true);
  const mixed = [g.step, { ...g.step, index: 1, transactional: false }];
  expect(() => g.runner(mixed, true)).toThrow();
  expect(await g.runner(mixed).run()).toBe(2);
  expect(g.log.filter((e) => ['BEGIN', 'DDL', 'COMMIT'].includes(e))).toEqual([
    'BEGIN',
    'DDL',
    'COMMIT',
    'DDL',
  ]);
  expect(() => g.runner([g.step, g.step])).toThrow();
  expect(() => g.runner([{ ...g.step, index: -1 }])).toThrow();
  expect(() =>
    migrationRunner(g.pool, { ...g.dialect, sessionLocks: false }, target, []),
  ).toThrow();
});
test('refuses to open a second dirty window and keeps row details private', async () => {
  for (const rows of [
    [{ ...dirty, index: 1 }],
    [dirty, { ...dirty, index: 1 }],
  ]) {
    const f = fixture(rows);
    const step = { ...f.step, idempotent: true };
    const r = f.runner([step, { ...step, index: 1 }]);
    const error = await r.run().catch((e) => e);
    expect(error).toBeInstanceOf(MigrationDirtyError);
    expect(error.step).toEqual({ id: 'm', index: 1 });
    expect(JSON.stringify(error)).not.toContain('checksum');
    expect(f.log).not.toContain('marked');
  }
});
test('rejects invalid flags and repair commands from untyped callers', async () => {
  const f = fixture([dirty]);
  for (const flag of ['transactional', 'idempotent']) {
    expect(() => f.runner([{ ...f.step, [flag]: 'false' }])).toThrow();
  }
  await expect(f.runner().repair(id, 'invalid' as 'failed')).rejects.toThrow();
});
