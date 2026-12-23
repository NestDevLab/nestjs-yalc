import { registerDialectCases } from './sql-dialect-conformance.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Pool } from 'pg';
import { migrationRunner, withTransaction } from '@nestjs-yalc/sql';
import {
  postgresPool,
  postgresDialect as pg,
  advisoryXactLock,
} from '@nestjs-yalc/sql/pg';

const image =
  'postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685';
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8' }).trim();
const target = (table) => ({ schema: 'public', table, runnerId: 'test' });
const step = (up, transactional = true) => ({
  index: 0,
  checksum: 'v1',
  transactional,
  up,
});
const run = (pool, table, steps, mode) =>
  migrationRunner(
    postgresPool(pool),
    pg,
    target(table),
    [{ id: 'initial', steps }],
    mode,
  );
const options = {
  isolation: 'read committed',
  timeouts: { statementMs: 2000, lockMs: 100, idleMs: 3000 },
  deadlineMs: 5000,
  retry: {
    attempts: 2,
    on: ['serialization', 'deadlock', 'lock-timeout'],
    backoff: () => 5,
    replay: 'after-confirmed-abort',
  },
};
async function until(probe) {
  const end = performance.now() + 15000;
  while (!(await probe())) {
    assert(performance.now() < end, 'condition did not become true');
    await sleep(20);
  }
}

if (process.argv[2] === 'crash-worker') {
  const pool = new Pool(JSON.parse(process.argv[3]));
  await run(pool, 'crash_history', [
    step(async (c) => {
      await c.query('CREATE TABLE interrupted (id integer)');
      process.send('ddl-executed');
      await once(process, 'message');
    }),
  ]).run();
} else {
  registerDialectCases(test, () => ({
    pool: postgresPool(first),
    dialect: pg,
    key: 'conformance',
    target: target('state_test'),
  }));
  test('a deadline during deferred COMMIT leaves the outcome unknown even when the row lands', async () => {
    await first.query(`
      CREATE TABLE slow_commit (id integer PRIMARY KEY);
      CREATE FUNCTION delay_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_sleep(1);
        RETURN NEW;
      END $$;
      CREATE CONSTRAINT TRIGGER pause_commit AFTER INSERT ON slow_commit
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION delay_commit();
    `);
    const outcome = await withTransaction(
      postgresPool(first),
      pg,
      { ...options, deadlineMs: 500, timeouts: {} },
      async (client) => client.query('INSERT INTO slow_commit VALUES (1)'),
    );
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.error.code, 'deadline');
    await until(
      async () =>
        (await second.query('SELECT id FROM slow_commit WHERE id=1'))
          .rowCount === 1,
    );
  });
  test('actual session lock loss fences the next step', async () => {
    let called = false;
    const steps = [
      step(async (client) => {
        await client.query('SELECT pg_advisory_unlock_all()');
      }),
      {
        ...step(async () => {
          called = true;
        }),
        index: 1,
      },
    ];
    await assert.rejects(run(first, 'loss_history', steps).run(), {
      code: 'lock-lost',
    });
    assert.equal(called, false);
  });
  for (const timeout of [0, 500]) {
    test(
      'two runner IDs share a CIC lock with statement_timeout ' + timeout,
      async () => {
        const table = 'rows_' + timeout,
          history = 'cic_' + timeout;
        await first.query(
          'CREATE TABLE ' +
            table +
            ' AS SELECT i FROM generate_series(1,200000) AS i',
        );
        const waiter = new Pool({
          ...config,
          options: '-c statement_timeout=' + timeout,
        });
        const entered = Promise.withResolvers();
        let applications = 0;
        const plan = [
          {
            id: 'migration',
            steps: [
              step(async (c) => {
                applications++;
                entered.resolve();
                // Keep the lock beyond the waiter's statement timeout before the index scan.
                await sleep(650);
                await c.query('CREATE INDEX CONCURRENTLY ON ' + table + '(i)');
              }, false),
            ],
          },
        ];
        const runner = (pool, runnerId) =>
          migrationRunner(
            postgresPool(pool),
            pg,
            { ...target(history), runnerId, lockWaitMs: 10000 },
            plan,
          ).run();
        try {
          const a = runner(first, 'one');
          await Promise.race([a, entered.promise]);
          await sleep(100);
          assert.deepEqual(
            await Promise.all([a, runner(waiter, 'two')]),
            [1, 0],
          );
          assert.equal(applications, 1);
          assert.equal(
            (await second.query('SELECT runner_id FROM ' + history)).rows[0]
              .runner_id,
            'one',
          );
        } finally {
          await waiter.end();
        }
      },
    );
  }
  let container, first, second, config;
  before(async () => {
    container = docker(
      'run',
      '--rm',
      '--detach',
      '--pull=never',
      '--label',
      'purpose=yalc-sql-test',
      '-p',
      '127.0.0.1::5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_HOST_AUTH_METHOD=trust',
      image,
    );
    const port = Number(
      docker('port', container, '5432/tcp').split(':').at(-1),
    );
    config = {
      host: '127.0.0.1',
      port,
      user: 'postgres',
      database: 'postgres',
      ssl: false,
      connectionTimeoutMillis: 5000,
    };
    await until(() => {
      try {
        docker(
          'exec',
          container,
          'pg_isready',
          '-h',
          config.host,
          '-U',
          config.user,
        );
        return true;
      } catch {
        return false;
      }
    });
    first = new Pool(config);
    second = new Pool(config);
    const { rows } = await first.query('SHOW server_version');
    assert.match(rows[0].server_version, /^16\./);
    console.log('PostgreSQL', rows[0].server_version);
  });
  after(async () => {
    try {
      await Promise.all([first?.end(), second?.end()]);
    } finally {
      if (container) docker('rm', '-f', container);
    }
  });

  test('two independent pools contend for the same lock and apply once', async () => {
    let calls = 0;
    const steps = [
      step(async (c) => {
        calls++;
        // Observe an actual waiter while the first runner owns the lock.
        await sleep(100);
        await c.query('CREATE TABLE items (id int PRIMARY KEY, label text)');
      }),
    ];
    const counts = await Promise.all(
      [first, second].map((p) => run(p, 'history', steps).run()),
    );
    assert.deepEqual(counts.sort(), [0, 1]);
    assert.equal(calls, 1);
    const { rows } = await first.query(
      'SELECT state,dirty,finished_at >= started_at AS finished FROM history',
    );
    assert.deepEqual(rows, [
      { state: 'applied', dirty: false, finished: true },
    ]);
  });

  test('SIGKILL during DDL leaves a durable marker and rolls back the DDL', async () => {
    const child = fork(
      new URL(import.meta.url),
      ['crash-worker', JSON.stringify(config)],
      { execArgv: [] },
    );
    const exit = once(child, 'exit');
    try {
      const [message] = await once(child, 'message', {
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(message, 'ddl-executed');
    } finally {
      child.kill('SIGKILL');
    }
    assert.equal((await exit)[1], 'SIGKILL');
    const r = run(second, 'crash_history', [
      step(async (c) => {
        await c.query('CREATE TABLE interrupted (id integer)');
      }),
    ]);

    const { rows } = await first.query(
      "SELECT state,dirty, to_regclass('interrupted') AS relation FROM crash_history",
    );
    assert.deepEqual(rows, [{ state: 'running', dirty: true, relation: null }]);

    assert.equal(await r.run(), 1);
  });

  test('concurrent index creation runs outside a transaction', async () => {
    await first.query('CREATE TABLE searchable (label text)');
    const r = run(first, 'index_history', [
      step(async (c) => {
        await c.query(
          'CREATE INDEX CONCURRENTLY by_label ON searchable(label)',
        );
      }, false),
    ]);
    assert.equal(await r.run(), 1);
    assert.equal(await r.run(), 0);
    assert.equal(
      (
        await first.query(
          "SELECT indisvalid FROM pg_index WHERE indexrelid='by_label'::regclass",
        )
      ).rows[0].indisvalid,
      true,
    );
  });

  test('single transaction rolls back every step and state row together', async () => {
    const r = run(
      first,
      'atomic_history',
      [
        step(async (c) => {
          await c.query('CREATE TABLE atomic (id int)');
        }),
        {
          ...step(async () => {
            throw Error('interrupt');
          }),
          index: 1,
        },
      ],
      'single-transaction',
    );
    await assert.rejects(r.run(), /interrupt/);
    const { rows } = await first.query(
      "SELECT to_regclass('atomic') AS relation, (SELECT count(*)::int FROM atomic_history) AS count",
    );
    assert.deepEqual(rows, [{ relation: null, count: 0 }]);
  });

  test('local timeouts cancel slow statements and expire at rollback', async () => {
    const result = await withTransaction(
      postgresPool(first),
      pg,
      { ...options, timeouts: { ...options.timeouts, statementMs: 50 } },
      async (c) => {
        const { rows } = await c.query(
          "SELECT current_setting('lock_timeout') AS lock,current_setting('idle_in_transaction_session_timeout') AS idle",
        );
        assert.deepEqual(rows, [{ lock: '100ms', idle: '3s' }]);
        await c.query('SELECT pg_sleep(2)');
      },
    );
    assert.equal(result.status, 'confirmed_abort');
    assert.equal(result.error.cause.code, '57014');
    assert.equal(
      (await first.query('SHOW statement_timeout')).rows[0].statement_timeout,
      '0',
    );
  });

  test('transaction lock timeout can replay only after confirmed rollback', async () => {
    const holder = await second.connect();
    try {
      await holder.query('BEGIN');
      await advisoryXactLock(holder, 'test', 'item');
      let calls = 0;
      const result = await withTransaction(
        postgresPool(first),
        pg,
        options,
        async (c) => {
          if (++calls === 2) await holder.query('ROLLBACK');
          await advisoryXactLock(c, 'test', 'item');
          return calls;
        },
      );
      assert.deepEqual(result, { status: 'committed', value: 2 });
    } finally {
      holder.release(true);
    }
  });

  test('never replay and failed deferred constraint at COMMIT', async () => {
    let attempts = 0;
    const pool = postgresPool(first);
    const aborted = await withTransaction(
      pool,
      pg,
      { ...options, retry: { ...options.retry, replay: 'never' } },
      async (c) => {
        attempts++;
        await c.query(
          "DO $$ BEGIN RAISE EXCEPTION 'conflict' USING ERRCODE='40001'; END $$",
        );
      },
    );
    assert.equal(aborted.status, 'confirmed_abort');
    assert.equal(aborted.error.code, 'serialization');
    assert.equal(attempts, 1);
    const result = await withTransaction(
      pool,
      pg,
      { ...options, retry: { ...options.retry, on: ['other'] } },
      async (c) => {
        attempts++;
        await c.query(
          'CREATE TEMP TABLE deferred_check (n int UNIQUE DEFERRABLE INITIALLY DEFERRED)',
        );
        await c.query('INSERT INTO deferred_check VALUES (1),(1)');
      },
    );
    assert.equal(result.status, 'unknown');
    assert.equal(result.error.cause.code, '23505');
    assert.equal(attempts, 2);
  });
}
