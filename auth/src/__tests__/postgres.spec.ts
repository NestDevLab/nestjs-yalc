import { createAuthCore, createIdentityDirectory } from '../index.js';
import {
  harness as sessionHarness,
  bearer,
  readBearer,
} from '../../../test/auth/session-core/fixtures/fixtures.mjs';
import { refuseAdmission } from '../directory/directory-errors.js';
import {
  harness,
  identity as proofIdentity,
  commandId,
} from '../../../test/auth/directory-core/fixtures.mjs';
import { describe, expect, it } from '@jest/globals';
import {
  openAuthPostgresStore as open,
  migrateAuthPostgresStore as migrate,
} from '../postgres/index.js';
import type {
  DirectoryTx,
  IdentityRow,
  SessionRecord,
  SessionEvent,
  TokenEntry,
  EventRow,
  CommandRow,
} from '../index.js';

const namespace = 'app';
const limits = {
  maxSessionLifetimeMs: 1000,
  replayWindowMs: 1000,
  pruneIntervalMs: 60000,
  pruneBatchSize: 40,
  maxQueueDepth: 2,
  transactionTimeoutMs: 1000,
};
const linkId = Buffer.alloc(32, 1).toString('base64url');
const eventId = Buffer.alloc(32, 2).toString('base64url');
const identity: IdentityRow = {
  namespace,
  issuer: 'issuer',
  subject: 'subject',
  providerId: 'provider',
  accountId: 'user',
  linkId,
  generation: 1,
  status: 'active',
  linkedAt: 10,
  unlinkedAt: null,
};
const session: SessionRecord = {
  namespace,
  sessionId: 'session',
  accountId: 'user',
  providerId: 'provider',
  issuer: 'issuer',
  subject: 'subject',
  authTime: 10,
  methods: ['test'],
  createdAt: 10,
  lastSeenAt: 10,
  expiresAt: 50,
  transport: 'cookie',
  csrfHash: 'f'.repeat(64),
  revokedAt: null,
  revision: 1,
};
const token: TokenEntry = {
  namespace,
  sessionId: 'session',
  tokenHash: 'a'.repeat(64),
  state: 'current',
};
const event: SessionEvent = {
  namespace,
  eventId: 'created',
  kind: 'session_created',
  at: 10,
  sessionId: 'session',
  revision: 1,
  reason: 'login',
};
const linkEvent: EventRow = {
  namespace,
  eventId,
  kind: 'identity_linked',
  accountId: 'user',
  linkId,
  providerId: 'provider',
  revision: 1,
  at: 10,
  commandId: 'command',
  delivery: 'pending',
};
const command: CommandRow = {
  namespace,
  commandId: 'command',
  accountId: 'user',
  action: 'link',
  intentDigest: 'b'.repeat(64),
  result: {
    status: 'linked',
    accountId: 'user',
    linkId,
    revision: 1,
    replay: false,
  },
  reservationId: 'held',
  eventId,
  expiresAt: 20,
};
const unavailable = { code: 'storage_unavailable' };
const abort = { status: 'confirmed_abort' },
  unknown = { status: 'unknown' };
// Inject driver replies at specific protocol boundaries, including after a
// successful server response. Real SQL and process loss are tested separately.
function driver(overrides: Partial<typeof limits> = {}) {
  const state = {
    version: 0,
    database_id: 'database',
    tables: new Map<string, Record<string, unknown>[]>(),
  };
  const trace: string[] = [];
  let lost!: () => void;
  const controls = {
    disconnect: () => lost(),
    after: (_sql: string) => {},
    broken: false,
    touchConflict: false,
  };
  const releases: boolean[] = [];
  const primary: Record<string, string> = {
    sessions: 'session_id',
    tokens: 'token_hash',
    auth_session_outbox: 'event_id',
    identities: 'link_id',
    commands: 'command_id',
    consents: 'consent_id',
    account_revisions: 'account_id',
    directory_events: 'event_id',
  };
  const equal = (a: unknown, b: unknown) =>
    Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b;
  const query = async (sql: string, args: unknown[] = []) => {
    trace.push(sql);
    const command = sql.split(' ')[0];
    let rows: Record<string, unknown>[] = [];
    if (sql.startsWith('SELECT version') && state.version)
      rows = [{ version: state.version }];
    if (sql.startsWith('INSERT INTO yalc_auth.version')) state.version = 1;
    let affected =
      controls.touchConflict && sql.startsWith('WITH candidate') ? 0 : 1;
    if (sql.startsWith('SELECT database_id')) rows = [{ ...state }];
    if (sql.startsWith('SELECT ('))
      rows = [
        {
          n: controls.broken
            ? null
            : String([...state.tables.values()].flat().length),
        },
      ];
    if (sql.startsWith('SELECT count(*)') && sql.includes('directory_events'))
      rows = [
        {
          n: String(
            state.tables
              .get('directory_events')
              ?.filter((r) => r.delivery === 'pending').length ?? 0,
          ),
        },
      ];
    if (sql.startsWith('SELECT at FROM') || sql.startsWith('SELECT event_id,'))
      rows = state.tables.get('auth_session_outbox') ?? [];
    const table = sql.match(/yalc_auth\.(\w+)/)?.[1] ?? '';
    const key = primary[table];

    if (
      key &&
      !rows.length &&
      !sql.includes('SET acknowledged') &&
      !sql.includes('SET settled') &&
      !sql.includes('ORDER BY at,')
    ) {
      const records = state.tables.get(table) ?? [];
      state.tables.set(table, records);
      if (command === 'SELECT') {
        const field = sql.includes('account_id=$2')
          ? 'account_id'
          : sql.includes('sha256')
            ? 'issuer'
            : key;
        rows = records.filter((row) => equal(row[field], args[1]));
        if (sql.includes('count(*)')) rows = [{ n: String(rows.length) }];
      }
      if (command === 'INSERT' || command === 'UPDATE') {
        const fields =
          command === 'INSERT'
            ? sql.split('(')[1].split(')')[0].split(',')
            : sql
                .split(' SET ')[1]
                .split(' WHERE')[0]
                .split(',')
                .map((a) => a.split('=')[0]);
        const item = Object.fromEntries(fields.map((f, i) => [f, args[i]]));
        const old = records.find((r) => equal(r[key], item[key]));
        if (old && command === 'INSERT') affected = 0;
        else if (old) Object.assign(old, item);
        else records.push(item);
      }
    }
    controls.after(sql);
    return {
      command,
      rowCount: controls.broken
        ? null
        : command === 'SELECT'
          ? rows.length
          : affected,
      rows,
    };
  };
  const options = {
    namespace,
    sessionEvents: 'outbox' as const,
    limits: { ...limits, ...overrides },
    pool: {
      connect: async () => ({
        query,
        on: (_event: string, fn: () => void) => {
          lost = fn;
        },
        off: () => {},
        release: (destroy = false) => {
          releases.push(destroy);
        },
      }),
    },
  };
  return {
    options,
    state,
    trace,
    controls,
    releases,
    async start() {
      await migrate(options);
      return open(options);
    },
  };
}

describe('PostgreSQL store protocol', () => {
  it('pins schema, namespace and limits and fails closed on malformed counts', async () => {
    const d = driver();
    await expect(open(d.options)).rejects.toMatchObject(unavailable);
    await d.start();
    await migrate(d.options);
    await expect(open({ ...d.options, namespace: '' })).rejects.toMatchObject(
      unavailable,
    );
    await expect(
      open({ ...d.options, limits: { ...limits, pruneBatchSize: 0 } }),
    ).rejects.toMatchObject(unavailable);
    d.controls.broken = true;
    const store = await open(d.options);
    expect(
      await store.directory.transaction(namespace, (tx) => tx.countRows()),
    ).toEqual(abort);
    d.state.version = 2;
    await expect(migrate(d.options)).rejects.toMatchObject(unavailable);
    d.controls.after = () => {
      throw Error('private');
    };
    await expect(migrate(d.options)).rejects.toMatchObject(unavailable);
  });
  it('detaches session state, forbids rebinding and keeps outbox insert-only', async () => {
    const d = driver(),
      { sessions: s } = await d.start();
    await s.transaction(async (tx) => {
      await tx.insertSession(session);
      await tx.insertSession({
        ...session,
        sessionId: 'other',
        accountId: 'other',
        transport: 'bearer',
        csrfHash: null,
      });
      await tx.insertToken(token);
      await tx.putEvent(event);
    });
    await s.transaction(async (tx) => {
      const found = await tx.getSession(namespace, session.sessionId);
      found!.methods.length = 0;
      expect(await tx.listSessions(namespace, 'user')).toEqual([session]);
      expect(await tx.getToken(namespace, 'missing')).toBeNull();
      expect(await tx.getToken(namespace, token.tokenHash)).toEqual(token);
      await tx.putSession({ ...session, lastSeenAt: 11 });
      await tx.putSession({ ...session, lastSeenAt: 11, revision: 2 });
      await tx.putToken({ ...token, state: 'rotated' });
    });
    await expect(
      s.transaction((tx) => tx.putEvent(event)),
    ).rejects.toMatchObject(unavailable);
    await expect(
      s.transaction((tx) => tx.putToken({ ...token, sessionId: 'other' })),
    ).rejects.toMatchObject(unavailable);
    await expect(
      s.transaction((tx) => tx.putSession({ ...session, accountId: 'other' })),
    ).rejects.toMatchObject(unavailable);
    await expect(
      s.transaction((tx) => tx.getToken('other', 'key')),
    ).rejects.toMatchObject(unavailable);
    await expect(
      s.transaction((tx) => tx.insertToken({ ...token, tokenHash: 'raw' })),
    ).rejects.toMatchObject(unavailable);
    await expect(
      s.transaction((tx) =>
        tx.putEvent({ ...event, secret: 'raw' } as SessionEvent),
      ),
    ).rejects.toBeDefined();
    await expect(
      s.transaction((tx) =>
        tx.insertToken({ ...token, state: 'bad' } as never),
      ),
    ).rejects.toMatchObject(unavailable);
    await expect(
      s.transaction((tx) => tx.putEvent({ ...event, reason: 1 } as never)),
    ).rejects.toMatchObject(unavailable);
    await s.transaction((tx) =>
      tx.putSession({ ...session, revision: 3, lastSeenAt: 11, revokedAt: 15 }),
    );
    const error = { bad: true };
    await expect(
      s.transaction(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await expect(
      s.transaction(async (tx) => {
        await tx.getSession('other', 'key').catch(() => null);
      }),
    ).rejects.toMatchObject(unavailable);
  });
  it('counts all directory classes, retains acknowledgements and protects CAS', async () => {
    const d = driver(),
      { directory: s } = await d.start();
    const consent = {
      namespace,
      commandId: 'command',
      consentId: 'consent',
      expiresAt: 20,
    };
    const result = await s.transaction(namespace, async (tx) => {
      expect(await tx.getLink(linkId)).toBeNull();
      expect(await tx.getIdentity('issuer', 'subject')).toBeNull();
      expect(await tx.getAccountRevision('user')).toBeNull();
      await tx.insertIdentity(identity);
      await tx.putAccountRevision('user', null, 1);
      await tx.insertCommand(command);
      await tx.insertConsent(consent);
      await tx.countRows(20);
      await tx.countPendingEvents(5);
      await tx.insertEvent(linkEvent);
    });
    expect(result).toStrictEqual({ status: 'committed', value: undefined });
    const changed = {
      ...identity,
      generation: 2,
      status: 'unlinked' as const,
      unlinkedAt: 11,
    };
    const seen = await s.transaction(namespace, async (tx) => {
      expect(await tx.getAccountRevision('user')).toBe(1);
      expect(await tx.getLink(linkId)).toEqual(identity);
      expect(await tx.getIdentity('issuer', 'subject')).toEqual(identity);
      expect(await tx.getCommand('command')).toEqual(command);
      expect(await tx.getConsent('consent')).toEqual(consent);
      expect(await tx.listLinks('user', 1)).toEqual([identity]);
      expect(await tx.countCommands('user')).toBe(1);
      expect(await tx.countLinks('user')).toBe(1);
      expect(await tx.countPendingEvents()).toBe(1);
      await tx.updateIdentity(1, changed);
      await tx.putAccountRevision('user', 1, 2);
      await tx.acknowledgeEvent(eventId);
      expect(await tx.countPendingEvents()).toBe(0);
      return tx.countRows();
    });
    expect(seen).toEqual({ status: 'committed', value: 5 });
    for (const action of [
      (tx: DirectoryTx) => tx.insertIdentity(identity),
      (tx: DirectoryTx) => tx.updateIdentity(1, changed),
      (tx: DirectoryTx) =>
        tx.updateIdentity(2, { ...changed, accountId: 'other', generation: 3 }),
      (tx: DirectoryTx) => tx.putAccountRevision('user', 1, 2),
      (tx: DirectoryTx) => tx.acknowledgeEvent('missing'),
      (tx: DirectoryTx) => tx.insertConsent({ ...consent, namespace: 'other' }),
    ])
      expect(await s.transaction(namespace, action)).toEqual(abort);
    expect(await s.transaction('foreign', async () => 1)).toEqual(abort);
  });
  it('bounds time, closes retained ports and drains close', async () => {
    const d = driver({ transactionTimeoutMs: 30, maxQueueDepth: 1 }),
      s = await d.start();
    let entered!: () => void, retained!: DirectoryTx;
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const task = s.directory.transaction(namespace, async (tx) => {
      retained = tx;
      entered();
      await new Promise(() => {});
    });
    await ready;
    await expect(
      s.directory.transaction(namespace, async () => 0),
    ).rejects.toMatchObject({ code: 'storage_busy' });
    await expect(
      s.sessions.transaction(async () => true),
    ).rejects.toMatchObject({ code: 'storage_busy' });
    await s.close();
    expect(await task).toEqual(abort);
    await expect(retained.countRows()).rejects.toMatchObject(unavailable);
    await s.close();
  });
  it('discards a client that disconnects between statements', async () => {
    const d = driver(),
      s = await d.start();
    expect(
      await s.directory.transaction(namespace, async () =>
        d.controls.disconnect(),
      ),
    ).toEqual(unknown);
    expect(d.releases.at(-1)).toBe(true);
  });
  it('retries only pre-callback serialization errors and bounds attempts', async () => {
    const d = driver(),
      s = await d.start();
    let attempts = 0,
      invocations = 0;
    d.controls.after = (sql) => {
      if (sql.startsWith('SELECT database_id') && ++attempts <= 2)
        throw { code: '40001' };
    };
    expect(
      await s.directory.transaction(namespace, async () => ++invocations),
    ).toEqual({ status: 'committed', value: 1 });
    expect(attempts).toBe(3);
    d.controls.after = () => {};
    attempts = 0;
    d.controls.after = (sql) => {
      if (sql.startsWith('SELECT database_id')) {
        attempts++;
        throw { code: '40001' };
      }
    };
    expect(
      await s.directory.transaction(namespace, async () => ++invocations),
    ).toEqual(unknown);
    expect(attempts).toBe(3);
    expect(invocations).toBe(1);
  });
  it('discards the failed connection and accepts work after lost replies', async () => {
    for (const phase of ['COMMIT', 'ROLLBACK']) {
      const d = driver(),
        s = await d.start();
      let count = 0;
      d.controls.after = (sql) => {
        if (sql === phase && ++count === 1) throw Error('private');
      };
      const response = await s.directory.transaction(namespace, async (tx) => {
        if (phase === 'ROLLBACK') throw Error('denied');
        await tx.putAccountRevision('user', null, 1);
        return tx.insertIdentity(identity);
      });
      expect(response).toEqual(unknown);
      expect(d.releases.at(-1)).toBe(true);
      expect(await s.sessions.transaction(async () => 42)).toBe(42);
      await s.close();
      await expect(s.prune()).rejects.toMatchObject(unavailable);
      await expect(s.sessions.transaction(async () => 0)).rejects.toMatchObject(
        unavailable,
      );
    }
  });
  it('binds the database, reads without row locks, and reports pruning failures', async () => {
    const d = driver(),
      s = await d.start();
    await s.sessions.transaction(async (tx) => {
      await tx.insertSession(session);
      await tx.insertToken(token);
      await tx.putEvent(event);
    });
    expect(await s.pendingSessionEvents()).toEqual([event]);
    expect(await s.acknowledgeSessionEvent(event.eventId)).toBe(true);
    expect(await s.confirmSettlement('command', 'held')).toBe(true);
    const start = d.trace.length;
    await s.sessions.transaction(async (tx) => {
      await tx.getToken(namespace, token.tokenHash);
      await tx.getSession(namespace, session.sessionId);
    }, 'authenticate');
    expect(d.trace.slice(start).join(' ')).not.toMatch(
      /FOR UPDATE|advisory|namespaces/,
    );
    const batch = await s.prune();
    expect(batch.oldestPendingAt).toBe(10);
    expect(s.metrics().lastBatch).toEqual(batch);
    d.state.database_id = 'another';
    await expect(s.prune()).rejects.toMatchObject(unavailable);
    expect(s.metrics().pruneFailures).toBe(1);
    expect(await s.directory.transaction(namespace, async () => 42)).toEqual(
      unknown,
    );
    await s.close();
  });
  it('runs the automatic timer, records failures and resumes after recovery', async () => {
    const d = driver({ pruneIntervalMs: 5 });
    const s = await d.start();
    d.controls.after = (sql) => {
      if (sql.startsWith('WITH due')) throw Error('offline');
    };
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(s.metrics().pruneFailures).toBeGreaterThan(0);
    d.controls.after = () => {};
    await s.prune();
    expect(s.metrics().lastBatch?.oldestPendingAt).toBeNull();
    await s.close();
  });
  it('skips the session outbox unless enabled, and rejects oversize lifetimes', async () => {
    const d = driver();
    await migrate(d.options);
    const s = await open({ ...d.options, sessionEvents: undefined });
    expect(await s.sessions.transaction((tx) => tx.putEvent(event))).toBe(true);
    expect(await s.pendingSessionEvents()).toEqual([]);
    await expect(
      s.sessions.transaction((tx) =>
        tx.insertSession({ ...session, expiresAt: 2000 }),
      ),
    ).rejects.toMatchObject(unavailable);
    await s.close();
  });
});

describe('directory recovery scope', () => {
  const make = (busy = false) =>
    harness(
      (o: Parameters<typeof createIdentityDirectory>[0]) =>
        createIdentityDirectory({
          ...o,
          verifyProof: async (input) => proofIdentity(input.proof),
          canonicalProviderForIssuer: async () => ({
            providerId: 'providerA',
            revision: 'route1',
          }),
          providerState: async () => ({ enabled: true, revision: 'p1' }),
          directoryStore: {
            ...o.directoryStore,
            uncertaintyScope: 'account',
            supportsRetention: true,
            transaction: busy
              ? async (_ns, work) => refuseAdmission(work)
              : o.directoryStore.transaction,
          },
          limits: {
            ...o.limits,
            maxRowsPerNamespace: null,
            maxPendingEvents: null,
            maxCommandReceiptsPerAccount: null,
          },
        }),
      { seedActor: false },
    );
  it('only counts links without optional ceilings and clears account holds after exact reconciliation', async () => {
    const h = make();
    h.controls.settleError = Error();
    await expect(h.provision()).rejects.toMatchObject({
      code: 'commit_unknown',
    });
    expect(h.store.controls.reads).toContain('countLinks');
    expect(h.store.controls.reads).not.toContain('countRows');
    expect(h.store.controls.reads).not.toContain('countCommands');
    expect(h.store.controls.reads).not.toContain('countPendingEvents');
    await expect(h.provision(commandId(10000, 2), 'bob')).rejects.toMatchObject(
      {
        code: 'commit_unknown',
      },
    );
    h.controls.settleError = null;
    const [receipt] = h.store.snapshot().commands;
    h.store.controls.readAt = 'getCommand';
    h.store.controls.readValue = { ...receipt, result: { ...receipt.result } };
    await h.reconcileProvision();
    h.store.controls.readAt = null;
    await h.provision(commandId(10000, 2), 'bob');
  });
  it('expires a local hold without releasing the original reservation', async () => {
    const h = make();
    h.controls.settleError = Error();
    await expect(h.provision()).rejects.toMatchObject({
      code: 'commit_unknown',
    });
    h.controls.settleError = null;
    h.setTime(11000);
    await h.provision(commandId(11000, 2), 'bob');
    expect(h.calls.release).toHaveLength(0);
  });
  it('does not fence after unknown reads or pre-admission refusal', async () => {
    const h = make();
    for (const outcome of ['reject', 'unknown']) {
      h.store.controls.outcome = outcome;
      await expect(h.provision()).rejects.toMatchObject({
        code: 'commit_unknown',
      });
    }
    h.store.controls.outcome = 'normal';
    await h.provision();
    await expect(make(true).provision()).rejects.toMatchObject({
      code: 'storage_busy',
    });
  });
  it('requires the replay window pinned by the store', async () => {
    const s = await driver().start();
    expect(() =>
      harness(createIdentityDirectory, {
        options: { directoryStore: { ...s.directory, replayWindowMs: 123 } },
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid_config' }));
    await s.close();
  });
  it('supports independent directory ceilings', async () => {
    for (const limit of ['rows', 'pending', 'none']) {
      const s = await driver().start();
      const result = await s.directory.transaction(namespace, async (tx) => {
        if (limit === 'rows') await tx.countRows(20);
        if (limit === 'pending') await tx.countPendingEvents(5);
        return tx.insertEvent(linkEvent);
      });
      expect(result).toEqual({ status: 'committed', value: true });
      await s.close();
    }
  });
});

describe('conditional session activity', () => {
  it('coalesces touches, checks the credential and re-reads on a failed update', async () => {
    const d = driver();
    const s = await d.start();
    await s.sessions.transaction((tx) => tx.insertSession(session));
    const touch = (at: number) =>
      s.sessions.transaction(
        (tx) => tx.touchSession!(session, at, 100),
        'authenticate',
      );
    expect(await touch(11)).toBe('current');
    expect(await touch(20)).toBe('current');
    d.controls.touchConflict = true;
    expect(await touch(21)).toBe('current');
    d.controls.touchConflict = false;
    await s.sessions.transaction(async (tx) => {
      expect(
        await tx.getSession(namespace, session.sessionId, token.tokenHash),
      ).toEqual(session);
      expect(
        await tx.getSession(namespace, 'absent', token.tokenHash),
      ).toBeNull();
    }, 'authenticate');
    d.controls.after = (sql) => {
      if (sql.startsWith('WITH candidate')) throw Error('touch failed');
    };
    expect(await touch(21)).toBe('current');
    expect(d.trace).toContain('ROLLBACK TO SAVEPOINT idle_touch');
    await s.sessions.transaction((tx) =>
      tx.putSession({ ...session, revokedAt: 22, revision: 2 }),
    );
    expect(await touch(23)).toBe('changed');
    await s.close();
  });
  it('denies a changed session and uses the optional touch port for idle activity', async () => {
    const store = await driver().start();
    let now = 10000;
    const h = sessionHarness(createAuthCore, {
      namespace,
      sessions: store.sessions,
      now: () => now,
      providers: new Map([['external', async () => proofIdentity()]]),
      resolveIdentity: async () => ({ accountId: 'user' }),
    });
    const issued = await h.login(undefined, bearer());
    const input = { token: issued.token, context: readBearer() };
    now += 10;
    await expect(h.core.authenticate(input)).resolves.toMatchObject({
      accountId: 'user',
    });
    const changed = createAuthCore({
      ...h.options,
      sessions: {
        transaction: (work) =>
          store.sessions.transaction((tx) =>
            work({ ...tx, touchSession: async () => 'changed' }),
          ),
      },
    });
    now++;
    await expect(changed.authenticate(input)).rejects.toMatchObject({
      code: 'session_denied',
    });
    await store.close();
  });
  it('allows only retention-capable stores to opt out of directory counts', () => {
    for (const key of [
      'maxRowsPerNamespace',
      'maxPendingEvents',
      'maxCommandReceiptsPerAccount',
    ]) {
      const h = harness(createIdentityDirectory);
      expect(() =>
        createIdentityDirectory({
          ...h.options,
          limits: { ...h.options.limits, [key]: null },
        }),
      ).toThrow(expect.objectContaining({ code: 'invalid_config' }));
    }
  });
});
