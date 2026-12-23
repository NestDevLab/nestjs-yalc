// Run the unchanged session and directory capsules. Only the synchronous test snapshot,
// fixture seeds and injected faults live here. All policy reads and mutations
// go through the real PostgreSQL port.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after } from 'node:test';
import pg from 'pg';
import {
  createIdentityDirectory as create,
  createAuthCore as auth,
} from '@nestjs-yalc/auth';
import {
  openAuthPostgresStore,
  migrateAuthPostgresStore,
} from '@nestjs-yalc/auth/postgres';
import {
  commandId,
  linkId,
  nonce,
} from '../../test/auth/directory-core-phase-v1/fixtures.mjs';

const port = Number(process.env.AUTH_PG_TEST_PORT),
  password = process.env.AUTH_PG_TEST_PASSWORD;
assert.ok(Number.isInteger(port) && port > 0 && password);
const config = {
  host: '127.0.0.1',
  user: 'postgres',
  port,
  password,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
};
const database = 'conformance_' + randomBytes(12).toString('hex');
const admin = new pg.Pool({ ...config, database: 'postgres' });
await admin.query('CREATE DATABASE ' + database);
await admin.end();
const pool = new pg.Pool({ ...config, database });
const handles = [];
after(async () => {
  await Promise.all(handles.map((h) => h.close()));
  await pool.end();
});

async function start(namespace, port = 'directory') {
  const options = {
    namespace,
    pool,
    sessionEvents: 'outbox',
    now: () => 10000,
    limits: {
      maxSessionLifetimeMs: 1000,
      replayWindowMs: 1000,
      pruneIntervalMs: 600000,
      pruneBatchSize: 64,
      maxQueueDepth: 16,
      transactionTimeoutMs: 5000,
    },
  };
  await migrateAuthPostgresStore(options);
  const h = await openAuthPostgresStore(options);
  handles.push(h);
  return h[port];
}

function bridge(store) {
  const namespace = randomBytes(12).toString('hex');
  const controls = store.controls;
  const seed = { ...store };
  const initial = store.snapshot();
  let ready;
  let seeds = [];
  // The capsule can add seeds between operations and inspect its model
  // synchronously. Flush each new seed once, before the next SQL callback.
  for (const name of [
    'seedIdentity',
    'seedRevision',
    'seedEvent',
    'seedCommand',
    'modelAcknowledge',
  ]) {
    store[name] = (...args) => {
      seed[name](...args);
      seeds.push([name, ...structuredClone(args)]);
    };
  }
  const fixtureEvent = nonce(244);
  async function flush(directory, entries) {
    const outcome = await directory.transaction(namespace, async (tx) => {
      for (const [name, value] of entries) {
        if (name === 'seedIdentity') {
          // T05 adds a second subject using the actor's default link id.
          const row = { ...value, namespace };
          if (row.subject === 'old') row.linkId = linkId(245);
          assert.ok(await tx.insertIdentity(row));
        } else if (name === 'seedRevision') {
          assert.ok(await tx.putAccountRevision(value, null, 1));
        } else if (name === 'modelAcknowledge') {
          assert.ok(
            await tx.acknowledgeEvent(value === 'old' ? fixtureEvent : value),
          );
        } else {
          // T28, T39 and T43 use partial pressure rows. Supply valid ids
          // and the referenced receipt for the relational event constraint.
          const accountId = 'account-alice';
          const id = commandId(10000, 244);
          assert.ok(
            await tx.insertCommand({
              namespace,
              accountId,
              commandId: id,
              action: 'link',
              intentDigest: '0'.repeat(64),
              result: {
                status: 'linked',
                accountId,
                linkId: linkId(),
                revision: 1,
                replay: false,
              },
              reservationId: 'r',
              eventId: fixtureEvent,
              expiresAt: 11000,
            }),
          );
          if (name === 'seedEvent') {
            assert.ok(
              await tx.insertEvent({
                ...value,
                namespace,
                linkId: linkId(),
                eventId: fixtureEvent,
                commandId: id,
                delivery: 'pending',
              }),
            );
            if (value.delivery === 'acknowledged')
              assert.ok(await tx.acknowledgeEvent(fixtureEvent));
          }
        }
      }
    });
    assert.equal(outcome.status, 'committed', 'PostgreSQL fixture setup');
    return directory;
  }
  function ensure() {
    if (!ready) {
      const current = store.snapshot();
      seeds = seeds.filter(([name]) => name !== 'seedIdentity');
      for (const row of current.identities)
        seeds.unshift(['seedIdentity', row]);
      if (initial.revisions.length)
        seeds.unshift(['seedRevision', 'account-alice']);
      ready = start(namespace);
    }
    if (seeds.length) {
      const entries = seeds;
      seeds = [];
      ready = ready.then((d) => flush(d, entries));
    }
    return ready;
  }
  store.uncertaintyScope = 'account';
  store.transaction = async (ns, work) => {
    assert.equal(ns, 'app');
    const directory = await ensure();
    const writes = [];
    let value;
    const fault = () =>
      controls.outcomeScope === 'mutation' && !writes.length
        ? 'normal'
        : controls.outcome;
    const outcome = await directory.transaction(namespace, async (tx) => {
      const fromDb = (row) =>
        row?.namespace ? { ...row, namespace: ns } : row;
      const methods = Object.entries(tx).map(([name, method]) => [
        name,
        async (...args) => {
          const write = /^(insert|update|put|acknowledge)/.test(name);
          (write ? controls.writes : controls.reads).push(name);
          if (write) writes.push([name, ...structuredClone(args)]);
          const result = await method(
            ...args.map((a) => (a?.namespace ? { ...a, namespace } : a)),
          );
          if (controls.falseAt === name) return false;
          if (controls.readAt === name) return controls.readValue;
          return Array.isArray(result) ? result.map(fromDb) : fromDb(result);
        },
      ]);
      value = await work(Object.fromEntries(methods));
      await controls.beforeCommit?.();
      if (!['normal', 'committedThenUnknown'].includes(fault()))
        throw Error('injected rollback');
      return value;
    });
    if (outcome.status === 'committed') {
      for (const [name, a, b, c] of writes) {
        if (name === 'putAccountRevision') seed.seedRevision(ns, a, c);
        else if (name === 'updateIdentity') seed.seedIdentity(b);
        else seed[name.replace('insert', 'seed')](a);
      }
    }
    switch (fault()) {
      case 'normal':
        return outcome;
      case 'committedThenUnknown':
        assert.equal(outcome.status, 'committed');
        return { status: 'unknown' };
      case 'unknown':
        return { status: 'unknown' };
      case 'reject':
        throw Error('injected rejection');
      case 'malformed':
        return { status: 'committed', value, extra: true };
      case 'missingValue':
        return { status: 'committed' };
      case 'accessor':
        return {
          get status() {
            controls.outcomeGetterCalls++;
            return 'committed';
          },
          value,
        };
      default:
        return { status: 'committed', value: controls.foreignValue };
    }
  };
}
export function createIdentityDirectory(options) {
  const store = options.directoryStore;
  if (store?.controls && !store.uncertaintyScope) bridge(store);
  return create(options);
}

// Capture only committed writes for the synchronous snapshot assertions.
// The fixture's failure switches inject faults inside real transactions.
const sessionFixtures = new WeakMap();
function sessionFixture(store) {
  const mirror = store.transaction.bind(store);
  const flags = { EventFailureAfter: null };
  for (const name of Object.keys(store).filter((k) => k.startsWith('set'))) {
    store[name] = (value) => {
      flags[name.slice(3)] = value;
    };
  }
  const scopes = new Map();
  return (logical) => {
    if (scopes.has(logical)) return scopes.get(logical);
    const namespace = randomBytes(12).toString('hex');
    let ready;
    const port = {
      async transaction(work, mode) {
        ready ??= start(namespace, 'sessions');
        const sessions = await ready;
        const writes = [];
        const value = await sessions.transaction(async (tx) => {
          if (flags.Unavailable) throw Error('offline');
          const read = (row) => (row ? { ...row, namespace: logical } : row);
          const methods = Object.entries(tx).map(([name, method]) => [
            name,
            async (...args) => {
              if (name.startsWith('get') || name === 'listSessions') {
                assert.equal(args[0], logical);
                const result = await method(namespace, ...args.slice(1));
                return Array.isArray(result) ? result.map(read) : read(result);
              }
              const [row] = args;
              assert.equal(row.namespace, logical);
              const input = { ...row, namespace };
              if (name === 'touchSession')
                return method(input, args[1], args[2]);
              // A30 models an external revocation without incrementing revision.
              // The SQL CAS port requires a revision change on revocation.
              if (name === 'putSession' && row.revokedAt !== null) {
                const old = await tx.getSession(namespace, row.sessionId);
                if (old.revision === row.revision) input.revision++;
              }
              const result = await method(input);
              if (name === 'putEvent') {
                if (flags.EventUnavailable || flags.EventFailureAfter === 0)
                  throw Error('outbox unavailable');
                if (flags.EventFailureAfter !== null) flags.EventFailureAfter--;
                if (flags.EventCollision) return false;
              }
              if (name === 'insertSession' && flags.SessionCollision)
                return false;
              if (name === 'insertToken' && flags.TokenCollision) return false;
              writes.push([name, structuredClone(row)]);
              return result;
            },
          ]);
          return work(Object.fromEntries(methods));
        }, mode);
        if (writes.length)
          await mirror(async (tx) => {
            for (const [name, row] of writes) await tx[name](row);
          });
        return value;
      },
    };
    scopes.set(logical, port);
    return port;
  };
}

export function createAuthCore(options) {
  const store = options.sessions;
  if (!store?.snapshot) return auth(options);
  if (!sessionFixtures.has(store)) {
    const fixture = sessionFixture(store);
    sessionFixtures.set(store, fixture);
    store.transaction = fixture(options.namespace).transaction;
  }
  return auth({
    ...options,
    sessions: sessionFixtures.get(store)(options.namespace),
  });
}
