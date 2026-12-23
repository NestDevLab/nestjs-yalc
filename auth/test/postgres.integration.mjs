import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { after, test } from 'node:test';
import pg from 'pg';
import { createAuthCore, createIdentityDirectory } from '@nestjs-yalc/auth';
import {
  migrateAuthPostgresStore as migrate,
  openAuthPostgresStore as openStore,
} from '@nestjs-yalc/auth/postgres';
import {
  harness as sessions,
  cookie,
  readCookie,
  bearer,
  readBearer,
} from '../../test/auth/session-core/fixtures/fixtures.mjs';
import {
  harness as directory,
  commandId,
  identity,
  identityRow,
} from '../../test/auth/directory-core/fixtures.mjs';

const port = Number(process.env.AUTH_PG_TEST_PORT);
const password = process.env.AUTH_PG_TEST_PASSWORD;
assert.ok(
  Number.isInteger(port) && port > 0 && password,
  'Requires an explicitly configured disposable PostgreSQL instance',
);
const config = {
  host: '127.0.0.1',
  port,
  password,
  user: 'postgres',
  connectionTimeoutMillis: 3000,
  query_timeout: 5000,
};
const database =
  process.env.AUTH_PG_CHILD_DB ?? 'test_' + randomBytes(12).toString('hex');
const admin = new pg.Pool({ ...config, database: 'postgres' });
const pool = new pg.Pool({
  ...config,
  database,
  max: 12,
  idleTimeoutMillis: 1000,
});
const second = new pg.Pool({ ...config, database, max: 1 });
function advancingClock(start = 10000) {
  let now = start;
  return () => now++;
}
const options = (namespace = 'app', source = pool) => ({
  pool: source,
  namespace,
  sessionEvents: 'outbox',
  now: advancingClock(),
  limits: {
    maxSessionLifetimeMs: 1000,
    replayWindowMs: 1000,
    pruneIntervalMs: 60000,
    pruneBatchSize: 64,
    maxQueueDepth: 512,
    transactionTimeoutMs: 5000,
  },
});
const stores = [];
async function open(o) {
  const handle = await openStore(o);
  stores.push(handle);
  return handle;
}
const setup = async (namespace) => {
  const o = options(namespace);
  await migrate(o);
  return open(o);
};
const counts = async (namespace) =>
  (
    await pool.query(
      `SELECT (SELECT count(*) FROM yalc_auth.identities WHERE namespace=$1)::int
      +(SELECT count(*) FROM yalc_auth.commands WHERE namespace=$1)::int
      +(SELECT count(*) FROM yalc_auth.consents WHERE namespace=$1)::int
      +(SELECT count(*) FROM yalc_auth.account_revisions WHERE namespace=$1)::int
      +(SELECT count(*) FROM yalc_auth.directory_events WHERE namespace=$1)::int AS n`,
      [namespace],
    )
  ).rows[0].n;
const outbox = async (namespace) =>
  (
    await second.query(
      'SELECT * FROM yalc_auth.auth_session_outbox WHERE namespace=$1 ORDER BY revision',
      [namespace],
    )
  ).rows;
const unavailable = { code: 'storage_unavailable' };
const unknown = { status: 'unknown' },
  abort = { status: 'confirmed_abort' };

// Intercept only the selected real client's replies, after PostgreSQL executed the SQL.
function intercept(afterQuery, source = pool) {
  return {
    connect: async () => {
      const client = await source.connect();
      return {
        on: client.on.bind(client),
        off: client.off.bind(client),
        release: (destroy) => client.release(destroy),
        query: async (sql, values) => {
          const result = await client.query(sql, values);
          await afterQuery(sql, result, client.processID, values);
          return result;
        },
      };
    },
  };
}
if (process.env.AUTH_PG_CHILD_DB) {
  const phase = process.env.AUTH_PG_PHASE;
  const namespace = 'kill-' + phase;
  let inserted = false;
  async function pause(pid) {
    process.send({ pid });
    await new Promise(() => {});
  }
  const store = await open(
    options(
      namespace,
      intercept(async (sql, result, pid) => {
        if (sql.startsWith('INSERT INTO yalc_auth.sessions')) {
          inserted = true;
          if (phase === 'before') await pause(pid);
          if (phase === 'during') process.send({ pid });
        }
        if (phase === 'after' && inserted && sql === 'COMMIT') await pause(pid);
      }),
    ),
  );
  await sessions(createAuthCore, {
    namespace,
    now: advancingClock(),
    sessions: store.sessions,
  }).login();
  await new Promise(() => {});
}

await admin.query('CREATE DATABASE ' + database);
after(async () => {
  await Promise.all(stores.map((store) => store.close()));
  await Promise.all([pool.end(), second.end()]);
  await admin.end();
});

test('migrates an empty database once and pins limits on subsequent opens', async () => {
  await assert.rejects(open(options()), unavailable);
  await Promise.all([migrate(options()), migrate(options('app', second))]);
  const changed = options();
  changed.limits.maxSessionLifetimeMs++;
  await assert.rejects(migrate(changed), unavailable);
  await assert.rejects(open(changed), unavailable);
  await assert.rejects(open(options('missing')), unavailable);
  assert.deepEqual(
    (await pool.query('SELECT version FROM yalc_auth.version')).rows,
    [{ version: 1 }],
  );
});

test('round-trips exact account revision keys through a new connection', async () => {
  const ns = 'account-keys';
  const a = await setup(ns);
  const keys = ['user\u0000x', '\ud800', '\ufffd', 'a'.repeat(512)];
  for (const id of keys) {
    assert.deepEqual(
      await a.directory.transaction(ns, (tx) =>
        tx.putAccountRevision(id, null, 1),
      ),
      { status: 'committed', value: true },
    );
  }
  await a.close();
  const b = await open(options(ns, second));
  assert.deepEqual(
    await b.directory.transaction(ns, async (tx) => {
      await tx.putAccountRevision(keys[1], 1, 2);
      return Promise.all(keys.map((id) => tx.getAccountRevision(id)));
    }),
    { status: 'committed', value: [1, 2, 1, 1] },
  );
});

test('two connections rotate once, commit reuse revocation and retain only canonical stable events', async () => {
  const namespace = 'sessions';
  const store = await setup(namespace);
  const peer = await open(options(namespace, second));
  const h = sessions(createAuthCore, {
    namespace,
    sessions: store.sessions,
    now: advancingClock(),
  });
  const issued = await h.login();
  const other = createAuthCore({ ...h.options, sessions: peer.sessions });
  const input = {
    token: issued.token,
    context: cookie({ csrf: issued.csrfToken }),
  };
  await assert.rejects(other.refresh({ ...input, context: cookie() }), {
    code: 'csrf_denied',
  });
  const results = await Promise.allSettled([
    h.core.refresh(input),
    other.refresh(input),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(
    results.find((r) => r.status === 'rejected').reason.code,
    'session_reused',
  );
  const winner = results.find((r) => r.status === 'fulfilled').value;
  await assert.rejects(
    other.authenticate({ token: winner.token, context: readCookie() }),
    { code: 'session_denied' },
  );
  await store.close();
  await peer.close();
  await migrate(options(namespace));
  const rows = await outbox(namespace);
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['session_created', 'session_refreshed', 'session_reused'],
  );
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), [
      'acknowledged',
      'at',
      'event_id',
      'kind',
      'namespace',
      'reason',
      'revision',
      'session_id',
    ]);
    assert.equal(row.namespace, namespace);
    assert.equal(row.session_id, issued.profile.sessionId);
  }
  assert.equal(new Set(rows.map((r) => r.event_id)).size, 3);
  const bytes =
    JSON.stringify(
      (
        await pool.query(
          'SELECT s.*,t.token_hash,t.state FROM yalc_auth.sessions s JOIN yalc_auth.tokens t USING(namespace,session_id) WHERE s.namespace=$1',
          [namespace],
        )
      ).rows,
    ) + JSON.stringify(rows);
  for (const secret of [
    issued.token,
    issued.csrfToken,
    winner.token,
    'alice-proof',
  ])
    assert.ok(!bytes.includes(secret));
  const fresh = await open(options(namespace));
  await assert.rejects(
    fresh.sessions.transaction((tx) =>
      tx.putEvent({
        namespace,
        eventId: rows[0].event_id,
        kind: rows[0].kind,
        sessionId: rows[0].session_id,
        revision: 1,
        reason: rows[0].reason,
        at: Number(rows[0].at),
      }),
    ),
    unavailable,
  );
  assert.deepEqual(await outbox(namespace), rows);
  const core = createAuthCore({ ...h.options, sessions: fresh.sessions });
  const login = () =>
    core.login({
      proof: 'alice-proof',
      providerId: 'external',
      context: bearer(),
    });
  const a = await login();
  await core.authenticate({ token: a.token, context: readBearer() });
  assert.deepEqual(await core.logout({ token: a.token, context: bearer() }), {
    revoked: true,
  });
  await login();
  assert.deepEqual(await core.revokeAll('account-alice'), { revoked: 1 });
});

test('provision, guard, link replay, tombstone, restore and acknowledge across opens', async () => {
  const s = await open(options());
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: { directoryStore: s.directory },
  });
  const provision = await h.provision(commandId(), 'alice');
  h.bindings.get('session-alice').linkId = provision.linkId;
  assert.equal((await h.guard()).generation, 1);
  const bob = await h.link(commandId(10000, 2));
  assert.equal((await h.link(commandId(10000, 2))).replay, true);
  assert.equal((await h.list()).links.length, 2);
  await h.unlink(commandId(10000, 3), bob.linkId);
  assert.equal(await h.directory.resolveIdentity(identity('bob')), null);
  await h.link(commandId(10000, 4));
  assert.equal((await h.reconcileSession(commandId(10000, 4))).replay, true);
  await s.close();
  const other = await open(options('app', second));
  const result = await other.directory.transaction('app', async (tx) => {
    const row = await tx.getIdentity(identity().issuer, 'bob');
    const receipt = await tx.getCommand(commandId(10000, 2));
    const before = await tx.countPendingEvents();
    await tx.acknowledgeEvent(receipt.eventId);
    return [
      row.generation,
      row.linkId,
      before,
      await tx.countPendingEvents(),
      await tx.countRows(),
    ];
  });
  assert.deepEqual(result, {
    status: 'committed',
    value: [3, bob.linkId, 4, 3, 15],
  });
  assert.equal(h.capacitySnapshot().length, 4);
  assert.ok(h.capacitySnapshot().every((r) => r.state === 'settled'));
});

test('overlapping callbacks preserve issuer, link and CAS uniqueness', async () => {
  const ns = 'contend';
  const a = await setup(ns),
    b = await open(options(ns, second));
  const row = identityRow({ namespace: ns });
  let entered,
    release,
    started = false;
  const gate = new Promise((r) => {
    release = r;
  });
  const ready = new Promise((r) => {
    entered = r;
  });
  const first = a.directory.transaction(ns, async (tx) => {
    const inserted = await tx.insertIdentity(row);
    entered();
    await gate;
    return inserted;
  });
  await ready;
  const next = b.directory.transaction(ns, async (tx) => {
    started = true;
    return tx.insertIdentity({
      ...row,
      linkId: Buffer.alloc(32, 99).toString('base64url'),
    });
  });
  const deadline = Date.now() + 1500;
  let waiting = false;
  do {
    waiting =
      (
        await pool.query(
          "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())",
        )
      ).rowCount > 0;
  } while (!waiting && Date.now() < deadline);
  const early = started;
  release();
  assert.deepEqual(await first, { status: 'committed', value: true });
  assert.deepEqual(await next, abort);
  assert.ok(waiting && early);
  assert.deepEqual(
    await b.directory.transaction(ns, (tx) =>
      tx.insertIdentity({ ...row, subject: 'other' }),
    ),
    abort,
  );
  assert.deepEqual(
    await a.directory.transaction(ns, async (tx) => {
      await tx.putAccountRevision(row.accountId, null, 1);
      return tx.updateIdentity(2, { ...row, generation: 3 });
    }),
    abort,
  );
  assert.equal(await counts(ns), 1);
  const isolated = await setup('isolated');
  assert.deepEqual(
    await isolated.directory.transaction('isolated', (tx) => tx.countRows()),
    { status: 'committed', value: 0 },
  );
  assert.deepEqual(
    await isolated.directory.transaction('isolated', (tx) =>
      tx.insertIdentity(row),
    ),
    abort,
  );
});

test('a late write failure rolls back every directory row and release remains terminal', async () => {
  const ns = 'abort';
  await migrate(options(ns));
  let fail = true;
  const s = await open(
    options(
      ns,
      intercept((sql) => {
        if (fail && sql.startsWith('INSERT INTO yalc_auth.directory_events'))
          throw Error('private');
      }),
    ),
  );
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: { namespace: ns, directoryStore: s.directory },
  });
  await assert.rejects(h.provision(), unavailable);
  assert.equal(await counts(ns), 0);
  assert.equal(h.capacitySnapshot()[0].state, 'released');
  fail = false;
  await assert.rejects(h.provision(), { code: 'capacity_exceeded' });
  assert.equal(await counts(ns), 0);
  await h.provision(commandId(10000, 2));
  assert.equal(h.capacitySnapshot()[1].state, 'settled');
});

test('lost target COMMIT reply retains the hold, allows ordinary opens and permits exact receipt reconciliation', async () => {
  const ns = 'lost';
  await migrate(options(ns));
  let writes = 0,
    lost = false;
  const s = await open(
    options(
      ns,
      intercept((sql) => {
        if (
          /^INSERT INTO yalc_auth\.(identities|account_revisions|commands|consents|directory_events) /.test(
            sql,
          )
        )
          writes++;
        if (!lost && writes && sql === 'COMMIT') {
          lost = true;
          throw Error('private');
        }
      }),
    ),
  );
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: { namespace: ns, directoryStore: s.directory },
  });
  await assert.rejects(h.provision(), { code: 'commit_unknown' });
  assert.equal(writes, 5);
  assert.equal(h.capacitySnapshot()[0].state, 'held');
  assert.equal(h.calls.release.length, 0);
  assert.deepEqual(await s.directory.transaction(ns, async () => 1), {
    status: 'committed',
    value: 1,
  });
  const fresh = options(ns, second);

  const records = (
    await pool.query(
      `SELECT event_id AS "eventId" FROM yalc_auth.commands WHERE namespace=$1 UNION ALL SELECT event_id FROM yalc_auth.directory_events WHERE namespace=$1`,
      [ns],
    )
  ).rows;
  assert.equal(records.length, 2);
  assert.equal(records[0].eventId, records[1].eventId);
  const recovered = await open(fresh);
  assert.equal(recovered.databaseId, s.databaseId);
  const dir = createIdentityDirectory({
    ...h.options,
    directoryStore: recovered.directory,
  });
  const replay = await dir.reconcile({
    scope: {
      kind: 'provision',
      proof: { providerId: 'providerA', proof: 'charlie' },
      enrollmentRef: 'enrollment-1',
    },
    commandId: commandId(),
  });
  assert.equal(replay.replay, true);
  assert.equal(h.capacitySnapshot()[0].state, 'settled');
});

test('lost session commit never issues credentials, lost rollback never confirms abort', async () => {
  for (const phase of ['COMMIT', 'ROLLBACK']) {
    const ns = 'missing-' + phase;
    await migrate(options(ns));
    let calls = 0;
    const s = await open(
      options(
        ns,
        intercept((sql) => {
          if (sql === phase && ++calls === (phase === 'COMMIT' ? 2 : 1))
            throw Error('lost');
        }),
      ),
    );
    if (phase === 'COMMIT') {
      const h = sessions(createAuthCore, {
        namespace: ns,
        sessions: s.sessions,
      });
      await assert.rejects(h.login(), unavailable);
      assert.equal((await outbox(ns)).length, 1);
    } else {
      assert.deepEqual(
        await s.directory.transaction(ns, async () => {
          throw Error('private');
        }),
        unknown,
      );
    }
    assert.equal((await open(options(ns, second))).databaseId, s.databaseId);
  }
});

test('server disconnect while a callback is active cannot report an abort', async () => {
  const ns = 'disconnect';
  const now = advancingClock();
  await migrate(options(ns));
  const healthy = await open(options(ns));
  const s = await open(options(ns, second));
  await sessions(createAuthCore, {
    namespace: ns,
    sessions: healthy.sessions,
    now,
    randomBytes,
  }).login();
  const {
    rows: [{ pid }],
  } = await second.query('SELECT pg_backend_pid() AS pid');
  const result = await s.directory.transaction(ns, async (tx) => {
    await tx.putAccountRevision('user', null, 1);
    const killed = await pool.query(
      'SELECT pg_terminate_backend($1, 1000) AS killed',
      [pid],
    );
    assert.equal(killed.rows[0].killed, true);
  });
  assert.deepEqual(result, unknown);
  assert.equal(await counts(ns), 0);
  for (const handle of [s, healthy, await open(options(ns))]) {
    await sessions(createAuthCore, {
      namespace: ns,
      sessions: handle.sessions,
      now,
      randomBytes,
    }).login();
  }
});

test('different accounts overlap after successful login and link writes on eight backends', async () => {
  const namespace = 'parallel';
  const now = advancingClock();
  const o = options(namespace);
  await migrate(o);
  const clients = new Set();
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  let armed = false;
  const store = await open(
    options(
      namespace,
      intercept(async (sql, result, pid) => {
        if (
          !armed ||
          !/^INSERT INTO yalc_auth\.(auth_session_outbox|directory_events) /.test(
            sql,
          )
        )
          return;
        assert.equal(result.rowCount, 1);
        clients.add(pid);
        if (clients.size === 8) release();
        await barrier;
      }),
    ),
  );
  const work = [];
  for (let i = 1; i <= 4; i++) {
    const accountId = 'account-' + i;
    const h = directory(createIdentityDirectory, {
      seedActor: false,
      options: { namespace, directoryStore: store.directory, randomBytes, now },
    });
    const actor = 'actor-' + i;
    h.proofs.set('alice', identity(actor));
    h.proofs.set('bob', identity('target-' + i));
    h.controls.approvalResult = {
      accountId,
      approvalId: 'approval-' + i,
      commandId: commandId(10000, i),
      issuedAt: 10000,
      expiresAt: 11000,
    };
    const provision = await h.provision(commandId(10000, i), 'alice');
    Object.assign(h.sessions.get('alice-session'), {
      accountId,
      subject: actor,
    });
    Object.assign(h.bindings.get('session-alice'), {
      namespace,
      accountId,
      subject: actor,
      linkId: provision.linkId,
    });
    const login = sessions(createAuthCore, {
      namespace,
      sessions: store.sessions,
      now,
      randomBytes,
      resolveIdentity: async () => ({ accountId: 'login-' + i }),
    });
    work.push(
      () => login.login(),
      () => h.link(commandId(10000, 10 + i)),
    );
  }
  armed = true;
  const results = await Promise.all(work.map((fn) => fn()));
  assert.equal(clients.size, 8);
  assert.equal(results.filter((r) => r.status === 'linked').length, 4);
  assert.equal((await outbox(namespace)).length, 4);
  assert.equal(await counts(namespace), 36);
  await store.close();
});

test('one command across concurrent provisioning calls funds a single receipt and replays it', async () => {
  const namespace = 'same-command';
  const store = await setup(namespace);
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: {
      namespace,
      directoryStore: store.directory,
      now: advancingClock(),
    },
  });
  const values = await Promise.all([h.provision(), h.provision()]);
  assert.deepEqual(values.map((v) => v.replay).sort(), [false, true]);
  assert.equal(values[0].linkId, values[1].linkId);
  assert.equal(await counts(namespace), 5);
  assert.deepEqual(
    h.capacitySnapshot().map((r) => r.state),
    ['settled'],
  );
  assert.equal(h.calls.release.length, 0);
});

for (const phase of ['before', 'during', 'after']) {
  test(
    'SIGKILL ' + phase + ' COMMIT releases locks without a recovery callback',
    { timeout: 20000 },
    async (t) => {
      const namespace = 'kill-' + phase;
      const healthy = await setup(namespace);
      const blocker = await pool.connect();
      t.after(() => blocker.release(true));
      if (phase === 'during') {
        // A server-side deferred trigger makes the COMMIT interval observable.
        await blocker.query(`CREATE FUNCTION wait_for_test() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(183,723); RETURN NEW; END $$;
        CREATE CONSTRAINT TRIGGER hold_commit AFTER INSERT ON yalc_auth.sessions
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.namespace='kill-during')
        EXECUTE FUNCTION wait_for_test()`);
        await blocker.query('BEGIN');
        await blocker.query('SELECT pg_advisory_xact_lock(183,723)');
      }
      const child = fork(new URL(import.meta.url), [], {
        env: {
          ...process.env,
          AUTH_PG_CHILD_DB: database,
          AUTH_PG_PHASE: phase,
        },
        execArgv: [],
      });
      t.after(() => child.kill('SIGKILL'));
      const [{ pid }] = await once(child, 'message', {
        signal: AbortSignal.timeout(10000),
      });
      if (phase === 'during') {
        const deadline = Date.now() + 4000;
        for (;;) {
          const { rowCount } = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND query='COMMIT' AND wait_event='advisory'",
            [pid],
          );
          if (rowCount === 1) break;
          assert.ok(
            Date.now() < deadline,
            'server did not reach blocked COMMIT',
          );
          await delay(5);
        }
      }
      const exit = once(child, 'exit');
      child.kill('SIGKILL');
      assert.equal((await exit)[1], 'SIGKILL');
      const start = Date.now();
      if (phase === 'during') await blocker.query('ROLLBACK');
      const fresh = await open(options(namespace, second));
      const key = Buffer.alloc(32, 1).toString('base64url');
      const record = await fresh.sessions.transaction((tx) =>
        tx.getSession(namespace, key),
      );
      if (phase === 'before') assert.equal(record, null);
      else assert.equal(record.sessionId, key);
      assert.equal((await outbox(namespace)).length, record ? 1 : 0);
      const now = advancingClock(10001);
      for (const store of [healthy, fresh]) {
        await sessions(createAuthCore, {
          namespace,
          sessions: store.sessions,
          now,
          randomBytes,
        }).login();
      }
      t.diagnostic('recovery ' + (Date.now() - start) + 'ms');
      assert.ok(Date.now() - start < 5000);
    },
  );
}

test('lost refresh acknowledgement revokes the family on retry, login and idempotent logout continue', async () => {
  const namespace = 'refresh-loss';
  await migrate(options(namespace));
  let lose = false;
  const store = await open(
    options(
      namespace,
      intercept((sql) => {
        if (lose && sql === 'COMMIT') {
          lose = false;
          throw Error('lost');
        }
      }),
    ),
  );
  const h = sessions(createAuthCore, { namespace, sessions: store.sessions });
  const first = await h.login(undefined, bearer());
  const input = { token: first.token, context: bearer() };
  lose = true;
  await assert.rejects(h.core.refresh(input), unavailable);
  await assert.rejects(h.core.refresh(input), { code: 'session_reused' });
  const next = await h.login(undefined, bearer());
  const fresh = { token: next.token, context: bearer() };
  lose = true;
  await assert.rejects(h.core.logout(fresh), unavailable);
  assert.deepEqual(await h.core.logout(fresh), { revoked: false });
  await h.login(undefined, bearer());
  lose = true;
  await assert.rejects(h.core.revokeAll('account-alice'), unavailable);
  assert.deepEqual(await h.core.revokeAll('account-alice'), { revoked: 0 });
});

test('queue overflow is storage_busy before checkout, handle survives', async () => {
  const namespace = 'busy';
  let begins = 0,
    release,
    enter;
  const gate = new Promise((r) => {
      release = r;
    }),
    ready = new Promise((r) => {
      enter = r;
    });
  const o = options(
    namespace,
    intercept((sql) => {
      if (sql.startsWith('BEGIN')) begins++;
    }),
  );
  o.limits.maxQueueDepth = 1;
  await migrate(o);
  const store = await open(o);
  const task = store.sessions.transaction(async () => {
    enter();
    await gate;
  });
  await ready;
  const before = begins;
  const h = sessions(createAuthCore, {
    namespace,
    sessions: store.sessions,
    now: advancingClock(),
  });
  const d = directory(createIdentityDirectory, {
    seedActor: false,
    options: {
      namespace,
      directoryStore: store.directory,
      now: advancingClock(),
    },
  });
  await assert.rejects(h.login(), { code: 'storage_busy' });
  await assert.rejects(d.provision(), { code: 'storage_busy' });
  assert.equal(begins, before);
  release();
  await task;
  await h.login();
  await d.provision();
});

test('read-only authentication takes no row or advisory locks and has no namespace lookup', async () => {
  const namespace = 'read-only';
  const sql = [];
  const o = options(
    namespace,
    intercept((q) => sql.push(q)),
  );
  await migrate(o);
  const store = await open(o);
  const h = sessions(createAuthCore, { namespace, sessions: store.sessions });
  sql.length = 0;
  const issued = await h.login(undefined, bearer());
  assert.doesNotMatch(sql.join(' '), /namespaces|capacity|fences/);
  sql.length = 0;
  await h.core.authenticate({ token: issued.token, context: readBearer() });
  assert.doesNotMatch(
    sql.join(' '),
    /UPDATE|advisory|namespaces|capacity|fences/,
  );
  h.setTime(10009);
  await h.core.authenticate({ token: issued.token, context: readBearer() });
  assert.doesNotMatch(sql.join(' '), /UPDATE|advisory/);
  h.setTime(10010);
  await h.core.authenticate({ token: issued.token, context: readBearer() });
  assert.match(sql.join(' '), /UPDATE yalc_auth.sessions/);
});

test(
  '256 distinct accounts admitted together without shared writer slots',
  { timeout: 90000 },
  async (t) => {
    const namespace = 'burst';
    const max = Number(process.env.AUTH_PG_TEST_CLIENTS ?? 64);
    const clients = new pg.Pool({
      ...config,
      database,
      max,
      connectionTimeoutMillis: 30000,
      query_timeout: 30000,
    });
    t.after(() => clients.end());
    let barrier, release, target;
    const pids = new Set();
    const o = options(
      namespace,
      intercept(async (sql, result, pid) => {
        if (
          !barrier ||
          !sql.startsWith('INSERT INTO yalc_auth.auth_session_outbox')
        )
          return;
        pids.add(pid);
        if (pids.size === target) release();
        await barrier;
      }, clients),
    );
    o.limits.transactionTimeoutMs = 30000;
    await migrate(o);
    const a = await open(o);
    let sequence = 0;
    const h = sessions(createAuthCore, {
      namespace,
      sessions: a.sessions,
      now: o.now,
      randomBytes,
      resolveIdentity: async () => ({ accountId: 'user-' + ++sequence }),
    });
    async function burst(size, block = false) {
      pids.clear();
      target = Math.min(max, size);
      barrier = block
        ? new Promise((r) => {
            release = r;
          })
        : null;
      const timer = setTimeout(() => release(), 15000);

      const results = await Promise.allSettled(
        Array.from({ length: size }, () => h.login(undefined, bearer())),
      );
      clearTimeout(timer);
      const ok = results.filter((r) => r.status === 'fulfilled');
      assert.equal(
        new Set(ok.map((r) => r.value.profile.accountId)).size,
        size,
      );
      if (block) {
        assert.equal(pids.size, target);
        t.diagnostic(
          ok.length + ' logins, ' + pids.size + ' simultaneous backends',
        );
      }
    }
    await burst(40, true);
    await burst(256, true);
    for (let i = 0; i < 5; i++) await burst(60);
    for (const n of [16, 32, 48, 64]) {
      await burst(n * 4);
      for (let wave = 0; wave < 4; wave++) await burst(n);
    }
    assert.equal((await outbox(namespace)).length, sequence);
    t.diagnostic(sequence + ' distinct-account logins, zero refusals');
    await a.close();
  },
);

async function sessionCounts(namespace) {
  return (
    await pool.query(
      `SELECT
  (SELECT count(*)::int FROM yalc_auth.sessions WHERE namespace=$1) sessions,
  (SELECT count(*)::int FROM yalc_auth.tokens WHERE namespace=$1) tokens,
  (SELECT count(*)::int FROM yalc_auth.auth_session_outbox WHERE namespace=$1) events`,
      [namespace],
    )
  ).rows[0];
}

test(
  'two pools keep session storage stable across 10,240 logins without an event consumer',
  { timeout: 300000 },
  async (t) => {
    const namespace = 'cycles';
    let now = 10000;
    const replica = (source) => ({
      ...options(namespace, source),
      sessionEvents: undefined,
      now: () => now++,
    });
    await migrate(replica(pool));
    const other = new pg.Pool({ ...config, database, max: 12 });
    t.after(() => other.end());
    const stores = await Promise.all([
      open(replica(pool)),
      open(replica(other)),
    ]);
    let sequence = 0;
    const logins = stores.map((s) =>
      sessions(createAuthCore, {
        namespace,
        sessions: s.sessions,
        randomBytes,
        resolveIdentity: async () => ({
          accountId: 'account-' + (++sequence % 80),
        }),
        now: () => now++,
      }),
    );
    for (let n = 0; n < 128; n++) {
      await Promise.all(
        Array.from({ length: 80 }, (_, i) => logins[i % 2].login()),
      );
      assert.deepEqual(await sessionCounts(namespace), {
        sessions: 80,
        tokens: 80,
        events: 0,
      });
      now += 1000;
      const batches = await Promise.all(stores.map((s) => s.prune()));
      assert.ok(batches.every((b) => b.sessions <= 64));
      assert.equal(batches[0].sessions + batches[1].sessions, 80);
      assert.deepEqual(await sessionCounts(namespace), {
        sessions: 0,
        tokens: 0,
        events: 0,
      });
    }
    t.diagnostic(
      sequence +
        ' logins over 128 cycles, 80 to zero sessions and tokens each cycle',
    );
    await Promise.all(stores.map((s) => s.close()));
  },
);

test('automatic pruners tolerate failure, stalled consumer and acknowledgement on a second replica', async () => {
  const namespace = 'consumer';
  let now = 10000;
  const replica = (source) => {
    const o = options(namespace, source);
    o.limits.pruneIntervalMs = 25;
    o.limits.pruneBatchSize = 8;
    o.now = () => now++;
    return o;
  };
  await migrate(replica(pool));
  const a = await open(
    replica(
      intercept((sql) => {
        if (sql.startsWith('WITH due')) throw Error('maintenance failure');
      }),
    ),
  );
  const b = await open(replica(second));
  const h = sessions(createAuthCore, {
    namespace,
    sessions: a.sessions,
    now: () => now++,
    randomBytes,
  });
  for (let n = 0; n < 40; n++) {
    const issued = await h.login(undefined, bearer());
    await h.core.logout({ token: issued.token, context: bearer() });
  }
  assert.deepEqual(await sessionCounts(namespace), {
    sessions: 40,
    tokens: 40,
    events: 80,
  });
  const [first] = (await outbox(namespace)).sort(
    (x, y) => Number(x.at) - Number(y.at),
  );
  now += 1000;
  async function until(fn) {
    const deadline = Date.now() + 5000;
    while (!(await fn())) {
      assert.ok(Date.now() < deadline);
      await delay(20);
    }
  }
  await until(
    async () =>
      a.metrics().pruneFailures > 0 &&
      b.metrics().lastBatch?.oldestPendingAt === Number(first.at) &&
      (await sessionCounts(namespace)).sessions === 0,
  );
  assert.equal((await outbox(namespace)).length, 80);
  const pending = await b.pendingSessionEvents();
  assert.equal(pending.length, 8);
  for (const row of pending)
    assert.ok(await a.acknowledgeSessionEvent(row.eventId));
  await until(async () => (await sessionCounts(namespace)).events === 72);
  await a.close();
  await b.close();
  const stopped = a.metrics();
  await delay(80);
  assert.deepEqual(a.metrics(), stopped);
});

test('retirement requires expiry, acknowledgement and settlement, and never revives a stale binding', async () => {
  const namespace = 'retirement';
  let now = 10000;
  const o = { ...options(namespace), now: () => now };
  await migrate(o);
  const a = await open(o);
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: { namespace, directoryStore: a.directory, randomBytes },
  });
  const actor = await h.provision(commandId(), 'alice');
  Object.assign(h.bindings.get('session-alice'), {
    namespace,
    linkId: actor.linkId,
  });
  const bob = await h.link(commandId(10000, 2));
  Object.assign(h.sessions.get('bob-session'), { accountId: actor.accountId });
  Object.assign(h.bindings.get('session-bob'), {
    namespace,
    accountId: actor.accountId,
    linkId: bob.linkId,
  });
  const guard = () =>
    h.directory.assertCurrentLink({
      sessionUse: { token: 'bob-session', context: { transport: 'test' } },
    });
  assert.equal((await guard()).generation, 1);
  await h.unlink(commandId(10000, 3), bob.linkId);
  await assert.rejects(guard(), { code: 'authentication_denied' });
  const receipts = (
    await pool.query(
      'SELECT command_id,reservation_id,event_id FROM yalc_auth.commands WHERE namespace=$1',
      [namespace],
    )
  ).rows;
  assert.equal(receipts.length, 3);
  now = 12001;
  assert.equal((await a.prune()).commands, 0);
  for (const row of receipts) {
    assert.equal(await a.confirmSettlement(row.command_id, 'wrong'), false);
    assert.ok(await a.confirmSettlement(row.command_id, row.reservation_id));
  }
  assert.equal((await a.prune()).commands, 0);
  for (const row of receipts) {
    assert.deepEqual(
      await a.directory.transaction(namespace, (tx) =>
        tx.acknowledgeEvent(row.event_id),
      ),
      { status: 'committed', value: true },
    );
  }
  const compacted = await a.prune();
  assert.equal(compacted.commands, 3);
  assert.equal(compacted.tombstones, 1);
  assert.deepEqual(
    await a.directory.transaction(namespace, (tx) => tx.getLink(bob.linkId)),
    { status: 'committed', value: null },
  );
  const stale = identityRow({ namespace, subject: 'bob', linkId: bob.linkId });
  for (const row of [
    stale,
    {
      ...stale,
      accountId: 'other',
      linkId: randomBytes(32).toString('base64url'),
    },
  ]) {
    assert.deepEqual(
      await a.directory.transaction(namespace, (tx) => tx.insertIdentity(row)),
      abort,
    );
  }
  h.setTime(now);
  for (const name of ['alice', 'bob']) h.proofs.get(name).authTime = now;
  const linked = await h.link(commandId(now, 4));
  assert.notEqual(linked.linkId, bob.linkId);
  await assert.rejects(guard(), { code: 'authentication_denied' });
});

test('rotated and revoked credentials survive until absolute expiry, then drain in bounded batches', async () => {
  const namespace = 'rotations';
  let now = 10000;
  const o = { ...options(namespace), sessionEvents: undefined, now: () => now };
  o.limits.pruneBatchSize = 2;
  await migrate(o);
  const a = await open(o);
  const h = sessions(createAuthCore, { namespace, sessions: a.sessions });
  let issued = await h.login(undefined, bearer());
  for (let n = 0; n < 4; n++)
    issued = await h.core.refresh({ token: issued.token, context: bearer() });
  await h.core.logout({ token: issued.token, context: bearer() });
  now = 10999;
  assert.equal((await a.prune()).tokens, 0);
  assert.deepEqual(await sessionCounts(namespace), {
    sessions: 1,
    tokens: 5,
    events: 0,
  });
  now++;
  for (const n of [2, 2, 1]) assert.equal((await a.prune()).tokens, n);
  assert.deepEqual(await sessionCounts(namespace), {
    sessions: 0,
    tokens: 0,
    events: 0,
  });
});

test('callback failure rolls back real writes, preserves error identity and refuses a swallowed failure', async () => {
  const namespace = 'rollback';
  const a = await setup(namespace);
  const h = sessions(createAuthCore, { namespace, sessions: a.sessions });
  const issued = await h.login();
  const key = issued.profile.sessionId;
  const reason = { test: true };
  await assert.rejects(
    a.sessions.transaction(async (tx) => {
      const row = await tx.getSession(namespace, key);
      await tx.putSession({ ...row, lastSeenAt: 10001 });
      throw reason;
    }),
    (err) => err === reason,
  );
  await assert.rejects(
    a.sessions.transaction(async (tx) => {
      const row = await tx.getSession(namespace, key);
      await tx.putSession({ ...row, lastSeenAt: 10001 });
      await tx.getSession('wrong', key).catch(() => null);
    }),
    unavailable,
  );
  const read = () =>
    a.sessions.transaction((tx) => tx.getSession(namespace, key));
  const result = await read();
  result.methods.push('invalid');
  assert.equal((await read()).lastSeenAt, 10000);
  assert.equal((await read()).methods.length, 1);
  assert.deepEqual(await a.directory.transaction(namespace, async () => {}), {
    status: 'committed',
    value: undefined,
  });
});

test('close drains an outstanding COMMIT reply and never reopens admission', async () => {
  const namespace = 'closing';
  let release,
    entered,
    armed = false;
  const gate = new Promise((r) => {
      release = r;
    }),
    ready = new Promise((r) => {
      entered = r;
    });
  const o = options(
    namespace,
    intercept(async (sql) => {
      if (armed && sql === 'COMMIT') {
        entered();
        await gate;
      }
    }),
  );
  await migrate(o);
  const a = await open(o);
  const h = sessions(createAuthCore, {
    namespace,
    sessions: a.sessions,
    now: advancingClock(),
  });
  armed = true;
  const login = h.login();
  await ready;
  let closed = false;
  const draining = a.close().then(() => {
    closed = true;
  });
  await assert.rejects(h.login(), unavailable);
  assert.equal(closed, false);
  release();
  await Promise.all([draining, login]);
  assert.equal(closed, true);
  await a.close();
  assert.equal((await outbox(namespace)).length, 1);
});

test('advancing idle clock admits every valid request across batches, sessions and replicas', async (t) => {
  const namespace = 'parallel-auth';
  const concurrentPool = new pg.Pool({ ...config, database, max: 50 });
  t.after(() => concurrentPool.end());
  let now = 10000;
  const o = {
    ...options(namespace, concurrentPool),
    touchIntervalMs: 1,
    now: () => now,
  };
  await migrate(o);
  const a = await open(o),
    b = await open({ ...o, pool: second });
  const h = sessions(createAuthCore, {
    namespace,
    sessions: a.sessions,
    now: o.now,
    randomBytes,
  });
  const clients = [
    h.core,
    createAuthCore({ ...h.options, sessions: b.sessions }),
  ];
  const issued = await h.login(undefined, bearer());
  for (const n of [2, 6, 10, 20]) {
    let count = 0;
    for (let i = 0; i < 20; i++) {
      now++;
      const results = await Promise.all(
        Array.from({ length: n }, () =>
          clients[0].authenticate({
            token: issued.token,
            context: readBearer(),
          }),
        ),
      );
      assert.ok(results.every((p) => p.sessionId === issued.profile.sessionId));
      count += results.length;
    }
    t.diagnostic(n + ' simultaneous x 20 batches, ' + count + ' authenticated');
  }
  const multi = createAuthCore({ ...h.options, now: () => ++now });
  const many = await Promise.all(
    Array.from({ length: 8 }, () =>
      multi.login({
        providerId: 'external',
        proof: 'alice-proof',
        context: bearer(),
      }),
    ),
  );
  now += 5;
  const active = await Promise.all(
    Array.from({ length: 80 }, (_, i) =>
      clients[i % 2].authenticate({
        token: many[i % 8].token,
        context: readBearer(),
      }),
    ),
  );
  assert.equal(new Set(active.map((p) => p.sessionId)).size, 8);
  assert.equal(new Set(active.map((p) => p.accountId)).size, 1);
  // Sample a new millisecond for each call, including through a wrapper
  // that ignores the optional authentication hint.
  for (const drop of [false, true]) {
    const sessions = drop
      ? { transaction: (work) => a.sessions.transaction(work) }
      : a.sessions;
    const client = createAuthCore({ ...h.options, now: () => ++now, sessions });
    const result = await Promise.all(
      Array.from({ length: 50 }, () =>
        client.authenticate({ token: issued.token, context: readBearer() }),
      ),
    );
    assert.equal(result.length, 50);
  }
  const saved = await pool.query(
    'SELECT last_seen_at FROM yalc_auth.sessions WHERE namespace=$1 AND session_id=$2',
    [namespace, issued.profile.sessionId],
  );
  assert.ok(now - Number(saved.rows[0].last_seen_at) < 3);
});

test('a concurrent revocation or rotation cannot be overwritten by a stale touch', async () => {
  for (const action of ['revoke', 'refresh', 'between-reads']) {
    const namespace = 'touch-' + action;
    let now = 10000,
      pause = false,
      release,
      entered;
    const gate = new Promise((r) => {
        release = r;
      }),
      ready = new Promise((r) => {
        entered = r;
      });
    const o = {
      ...options(
        namespace,
        intercept(async (sql) => {
          if (
            pause &&
            (action === 'between-reads'
              ? sql.startsWith('SELECT * FROM yalc_auth.tokens')
              : sql === 'SAVEPOINT idle_touch')
          ) {
            entered();
            await gate;
          }
        }),
      ),
      now: () => now,
    };
    await migrate(o);
    const a = await open(o),
      b = await open({ ...o, pool: second });
    const h = sessions(createAuthCore, {
      namespace,
      now: o.now,
      sessions: a.sessions,
    });
    const other = createAuthCore({ ...h.options, sessions: b.sessions });
    const issued = await h.login(undefined, bearer());
    const auth = () =>
      h.core.authenticate({ token: issued.token, context: readBearer() });
    const refresh = () =>
      other.refresh({ token: issued.token, context: bearer() });
    now += 10;
    pause = true;
    const waiting = assert.rejects(auth(), { code: 'session_denied' });
    await ready;
    now++;
    const next =
      action === 'revoke'
        ? await other.revokeAll('account-alice')
        : await refresh();
    now++;
    release();
    await waiting;
    await assert.rejects(auth(), { code: 'session_denied' });
    if (action !== 'revoke') {
      now++;
      await assert.rejects(refresh(), { code: 'session_reused' });
      await assert.rejects(
        other.authenticate({ token: next.token, context: readBearer() }),
        { code: 'session_denied' },
      );
    } else assert.equal(next.revoked, 1);
  }
});

test('idle deadline is inclusive even when a batched request waits for storage at the interval boundary', async () => {
  const namespace = 'idle-boundary';
  let now = 10000,
    delayed = false;
  const o = {
    ...options(
      namespace,
      intercept((sql) => {
        if (delayed && sql.includes('FROM yalc_auth.sessions WHERE')) now++;
      }),
    ),
    now: () => now,
    touchIntervalMs: 10,
  };
  await migrate(o);
  const a = await open(o);
  const h = sessions(createAuthCore, {
    namespace,
    now: o.now,
    sessions: a.sessions,
  });
  const issued = await h.login(undefined, bearer());
  const auth = () =>
    h.core.authenticate({ token: issued.token, context: readBearer() });
  now += 9;
  await auth();
  now++;
  await auth();
  now += 9;
  await auth();
  const result = await a.sessions.transaction((tx) =>
    tx.getSession(namespace, issued.profile.sessionId),
  );
  assert.equal(result.lastSeenAt, 10010);
  now = 10109;
  delayed = true;
  await Promise.all(
    Array.from({ length: 10 }, () =>
      assert.rejects(auth(), { code: 'session_expired' }),
    ),
  );
  assert.ok(now >= 10110);
  delayed = false;
  const secondLogin = await h.login(undefined, bearer());
  for (let i = 1; i <= 11; i++) {
    now += 90;
    await h.core.authenticate({
      token: secondLogin.token,
      context: readBearer(),
    });
  }
  now += 10;
  await assert.rejects(
    h.core.authenticate({ token: secondLogin.token, context: readBearer() }),
    { code: 'session_expired' },
  );
});

for (const skew of [1, 1000]) {
  test(
    'pruning with ' + skew + ' ms skew cannot replay an old link as new',
    async () => {
      const namespace = 'skew-' + skew;
      let now = 10000;
      const o = { ...options(namespace), now: () => now };
      await migrate(o);
      const a = await open(o);
      const b = await open({ ...o, pool: second, now: () => now + skew });
      const h = directory(createIdentityDirectory, {
        seedActor: false,
        options: {
          namespace,
          directoryStore: a.directory,
          randomBytes,
          now: o.now,
        },
      });
      const actor = await h.provision(commandId(), 'alice');
      Object.assign(h.bindings.get('session-alice'), {
        namespace,
        linkId: actor.linkId,
      });
      now++;
      const old = commandId(10000, 2);
      const bob = await h.link(old);
      now++;
      await h.unlink(commandId(10000, 3), bob.linkId);
      for (const entry of h.capacitySnapshot()) {
        assert.equal(entry.state, 'settled');
        assert.ok(
          await a.confirmSettlement(entry.commandId, entry.reservationId),
        );
        assert.deepEqual(
          await a.directory.transaction(namespace, async (tx) => {
            const receipt = await tx.getCommand(entry.commandId);
            return tx.acknowledgeEvent(receipt.eventId);
          }),
          { status: 'committed', value: true },
        );
      }
      now = 10999;
      assert.equal((await b.prune()).commands, 0);
      assert.deepEqual(await h.link(old), { ...bob, replay: true });
      assert.equal(await h.directory.resolveIdentity(identity('bob')), null);
      assert.equal(
        (await h.list()).links.filter((link) => link.usable).length,
        1,
      );
      now = 11000;
      await assert.rejects(h.link(old), { code: 'command_expired' });
      now = 12000 - skew;
      assert.equal((await b.prune()).commands, 0);
      now++;
      assert.equal((await b.prune()).commands, 3);
      await assert.rejects(h.link(old), { code: 'command_expired' });
      assert.equal(await h.directory.resolveIdentity(identity('bob')), null);
    },
  );
}

test('deadline is checked after the final receipt read even if pruning ran during admission', async () => {
  const namespace = 'expired-in-flight';
  let now = 10000,
    reads = 0;
  const o = { ...options(namespace), now: () => now };
  await migrate(o);
  const b = await open({ ...o, pool: second });
  const a = await open({
    ...o,
    pool: intercept(async (sql) => {
      if (sql.startsWith('SELECT * FROM yalc_auth.commands') && ++reads === 2) {
        now = 11000;
        await b.prune();
      }
    }),
  });
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: { namespace, directoryStore: a.directory, now: o.now },
  });
  await assert.rejects(h.provision(), { code: 'command_expired' });
  assert.equal(reads, 2);
  assert.equal(h.capacitySnapshot()[0].state, 'released');
  assert.equal(await counts(namespace), 0);
});

test('T43 PostgreSQL acknowledgement removes only pending pressure and survives reopen', async () => {
  const namespace = 'ack-count';
  const a = await setup(namespace);
  const now = advancingClock();
  const h = directory(createIdentityDirectory, {
    seedActor: false,
    options: { namespace, directoryStore: a.directory, randomBytes, now },
  });
  const actor = await h.provision(commandId(), 'alice');
  Object.assign(h.bindings.get('session-alice'), {
    namespace,
    linkId: actor.linkId,
  });
  const count = async (tx) => [
    await tx.countPendingEvents(),
    await tx.countRows(),
  ];
  const receipt = await a.directory.transaction(namespace, async (tx) => {
    const row = await tx.getCommand(commandId());
    const before = await count(tx);
    const acknowledged = await tx.acknowledgeEvent(row.eventId);
    return { before, acknowledged, after: await count(tx) };
  });
  assert.deepEqual(receipt, {
    status: 'committed',
    value: { before: [1, 5], acknowledged: true, after: [0, 5] },
  });
  const b = await open(options(namespace, second));
  assert.deepEqual(await b.directory.transaction(namespace, count), {
    status: 'committed',
    value: [0, 5],
  });
  const withCap = (maxRowsPerNamespace) =>
    createIdentityDirectory({
      ...h.options,
      directoryStore: b.directory,
      limits: { ...h.options.limits, maxRowsPerNamespace, maxPendingEvents: 1 },
    });
  const link = {
    sessionUse: { token: 'alice-session', context: { transport: 'test' } },
    currentProof: { providerId: 'providerA', proof: 'alice' },
    targetProof: { providerId: 'providerA', proof: 'bob' },
    commandId: commandId(10000, 2),
    consent: 'consent-receipt',
  };
  await assert.rejects(withCap(9).link(link), { code: 'capacity_exceeded' });
  assert.equal((await withCap(10).link(link)).status, 'linked');
  assert.deepEqual(await b.directory.transaction(namespace, count), {
    status: 'committed',
    value: [1, 9],
  });
});

test('busy rows and a rejected optional touch preserve the decision but never extend idle validity', async (t) => {
  const namespace = 'optional-touch';
  let now = 10000;
  const o = { ...options(namespace), now: () => now };
  await migrate(o);
  const a = await open(o);
  const h = sessions(createAuthCore, {
    namespace,
    sessions: a.sessions,
    now: o.now,
  });
  const issued = await h.login(undefined, bearer());
  const auth = () =>
    h.core.authenticate({ token: issued.token, context: readBearer() });
  const lock = await second.connect();
  t.after(() => lock.release(true));
  await lock.query('BEGIN');
  await lock.query(
    'SELECT session_id FROM yalc_auth.sessions WHERE namespace=$1 FOR UPDATE',
    [namespace],
  );
  now += 10;
  await auth();
  await lock.query('ROLLBACK');
  await pool.query(`CREATE FUNCTION reject_test_touch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test touch failure'; END $$;
    CREATE TRIGGER reject_test_touch BEFORE UPDATE ON yalc_auth.sessions FOR EACH ROW
      WHEN (NEW.namespace='optional-touch') EXECUTE FUNCTION reject_test_touch()`);
  now += 10;
  await auth();
  const saved = await a.sessions.transaction((tx) =>
    tx.getSession(namespace, issued.profile.sessionId),
  );
  assert.equal(saved.lastSeenAt, 10000);
  now = 10100;
  await assert.rejects(auth(), { code: 'session_expired' });
});
