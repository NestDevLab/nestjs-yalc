import { AuthError, type SessionTransaction } from '../core/index.js';
import type { DirectoryTx } from '../directory/index.js';
import { canonical } from '../directory/directory-validation.js';
import {
  binary,
  byId,
  save,
  select,
  validate,
  type Kind,
  type Records,
} from './records.js';
import { requireStorage, type Client, type Settings } from './schema.js';

export function transaction(
  connection: Client,
  settings: Settings,
  authenticating: boolean,
) {
  const { namespace, limits } = settings;
  let rowLimit: number | undefined, pendingLimit: number | undefined;
  let inserted = 0;
  let admission = false;
  let tail = Promise.resolve();
  let active = true,
    failed = false,
    outstanding = 0;
  const client: Client = {
    ...connection,
    query(sql, args) {
      requireStorage(active && !failed);
      return connection.query(sql, args);
    },
  };
  // Serialize operations on this pg client, including concurrent calls from
  // a single callback. A read/compare/write must finish before the next CAS.
  function run<T>(fn: () => Promise<T>) {
    outstanding++;
    const step = tail.then(() => perform(fn));
    tail = step.then(
      () => undefined,
      () => undefined,
    );
    return step;
  }
  async function perform<T>(fn: () => Promise<T>) {
    try {
      requireStorage(active && !failed);
      const result = await fn();
      if (result === false) failed = true;
      return result;
    } catch {
      failed = true;
      throw new AuthError('storage_unavailable');
    } finally {
      outstanding--;
    }
  }
  // Protect account predicates and absent command keys as well as existing
  // rows. Transaction-scoped locks are released by the server on disconnect.
  async function lock(scope: string, id: string) {
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',
      [namespace, canonical([scope, id])],
    );
  }
  async function get<K extends Kind>(
    kind: K,
    id: string,
    ns = namespace,
    lockRow = true,
  ) {
    requireStorage(ns === namespace);
    return byId(client, namespace, kind, id, lockRow);
  }

  async function write<K extends Kind>(
    kind: K,
    row: Records[K],
    previous?: Records[K],
  ) {
    const saved = await save(client, kind, row, !!previous);
    if (saved && !previous) inserted++;
    return saved;
  }
  async function insert<K extends Kind>(kind: K, input: Records[K]) {
    const row = validate(kind, input, namespace);
    if ('intentDigest' in row) await lock('command', row.commandId);
    if ('accountId' in row) await lock('account', row.accountId);
    if ('createdAt' in row) {
      requireStorage(
        row.expiresAt - row.createdAt <= limits.maxSessionLifetimeMs,
      );
      await lock('session', row.sessionId);
    }
    if (!(await write(kind, row))) return false;
    if ('generation' in row) {
      // Check after the unique insert, so a concurrent retirement has
      // published the prior owner before this statement takes its snapshot.
      const retired = await client.query(
        `SELECT 1 FROM yalc_auth.retired_identities WHERE namespace=$1
           AND issuer_digest=sha256($2) AND subject_digest=sha256($3)
           AND (owner_digest<>sha256($4) OR last_link_id=$5)`,
        [
          namespace,
          binary(row.issuer),
          binary(row.subject),
          binary(row.accountId),
          row.linkId,
        ],
      );
      return retired.rowCount === 0;
    }
    return true;
  }
  const sessions: SessionTransaction = {
    getToken: (ns, id) => run(() => get('token', id, ns, !authenticating)),
    getSession: (ns, id, currentTokenHash) =>
      run(async () => {
        requireStorage(ns === namespace);
        // At READ COMMITTED, a refresh can land between the token and
        // session reads. Validate their binding in the same statement.
        if (currentTokenHash !== undefined) {
          const rows = await select(
            client,
            namespace,
            'session',
            `session_id=$2 AND EXISTS (SELECT 1 FROM yalc_auth.tokens
            WHERE namespace=$1 AND session_id=$2 AND token_hash=$3 AND state='current')`,
            [id, currentTokenHash],
            false,
          );
          return rows[0] ?? null;
        }
        if (!authenticating) await lock('session', id);
        return get('session', id, ns, !authenticating);
      }),
    listSessions: (ns, id) =>
      run(async () => {
        requireStorage(ns === namespace);
        await lock('account', id);
        return select(
          client,
          namespace,
          'session',
          'account_id=$2 ORDER BY session_id',
          [binary(id)],
        );
      }),
    insertSession: (row) => run(() => insert('session', row)),
    insertToken: (row) => run(() => insert('token', row)),
    putEvent: (row) =>
      run(async () => {
        requireStorage(row.namespace === namespace);
        return !settings.sessionEvents || insert('outbox', row);
      }),
    touchSession: (record, at, idle) =>
      run(async () => {
        requireStorage(record.namespace === namespace);
        const interval = Math.min(
          settings.touchIntervalMs,
          Math.max(1, Math.floor(idle / 10)),
        );
        if (at - record.lastSeenAt < interval) return 'current' as const;
        // Do not wait behind another touch, rotation or revocation. A failed
        // optional write must not abort the authoritative read transaction.
        await client.query('SAVEPOINT idle_touch');
        try {
          const updated = await client.query(
            `WITH candidate AS (
            SELECT session_id FROM yalc_auth.sessions
            WHERE namespace=$1 AND session_id=$2 AND revision=$3 AND revoked_at IS NULL
              AND last_seen_at<=$5 AND last_seen_at>$6 AND expires_at>$4
            FOR UPDATE SKIP LOCKED)
          UPDATE yalc_auth.sessions s SET last_seen_at=$4
          FROM candidate WHERE s.namespace=$1 AND s.session_id=candidate.session_id`,
            [
              namespace,
              record.sessionId,
              record.revision,
              at,
              at - interval,
              at - idle,
            ],
          );
          if (updated.rowCount === 1) return 'current' as const;
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT idle_touch');
        }
        // A newer idle timestamp is benign. A missing, rotated or revoked
        // session invalidates this decision. Use a fresh READ COMMITTED view.
        const current = await get(
          'session',
          record.sessionId,
          namespace,
          false,
        );
        return current?.revokedAt === null &&
          current.revision === record.revision
          ? ('current' as const)
          : ('changed' as const);
      }),
    putToken: (input) =>
      run(async () => {
        const row = validate('token', input, namespace);
        const old = await get('token', row.tokenHash);
        requireStorage(
          old?.sessionId === row.sessionId &&
            old.state === 'current' &&
            row.state === 'rotated',
        );
        requireStorage(await write('token', row, old));
      }),
    putSession: (input) =>
      run(async () => {
        const row = validate('session', input, namespace);
        const old = await get('session', row.sessionId);
        requireStorage(
          old &&
            old.revokedAt === null &&
            row.lastSeenAt >= old.lastSeenAt &&
            (row.revision === old.revision + 1 ||
              (row.revision === old.revision && row.revokedAt === null)) &&
            canonical({
              ...old,
              lastSeenAt: row.lastSeenAt,
              revision: row.revision,
              revokedAt: row.revokedAt,
            }) === canonical(row),
        );
        requireStorage(await write('session', row, old));
      }),
  };

  async function count(sql: string, args: unknown[], source = client) {
    const { rows } = await source.query(sql, [namespace, ...args]);
    const value = rows[0].n;
    requireStorage(
      typeof value === 'string' &&
        /^\d+$/.test(value) &&
        Number.isSafeInteger(Number(value)),
    );
    return Number(value);
  }
  async function accountCount(table: string, id: string) {
    await lock('account', id);
    return count(
      'SELECT count(*) AS n FROM yalc_auth.' +
        table +
        ' WHERE namespace=$1 AND account_id=$2',
      [binary(id)],
    );
  }
  const total = `SELECT (
     (SELECT count(*) FROM yalc_auth.identities WHERE namespace=$1)+
     (SELECT count(*) FROM yalc_auth.account_revisions WHERE namespace=$1)+
     (SELECT count(*) FROM yalc_auth.commands WHERE namespace=$1)+
     (SELECT count(*) FROM yalc_auth.consents WHERE namespace=$1)+
     (SELECT count(*) FROM yalc_auth.directory_events WHERE namespace=$1)) AS n`;
  const pending =
    "SELECT count(*) AS n FROM yalc_auth.directory_events WHERE namespace=$1 AND delivery='pending'";
  const directory: DirectoryTx = {
    getIdentity: (issuer, subject) =>
      run(async () => {
        const rows = await select(
          client,
          namespace,
          'identity',
          'sha256(issuer)=sha256($2) AND issuer=$2 AND subject=$3',
          [binary(issuer), binary(subject)],
        );
        return rows[0] ?? null;
      }),
    getLink: (id) => run(() => get('identity', id)),
    listLinks: (id, limit) =>
      run(async () => {
        await lock('account', id);
        return select(
          client,
          namespace,
          'identity',
          'account_id=$2 ORDER BY link_id LIMIT $3',
          [binary(id), limit],
        );
      }),
    getAccountRevision: (id) =>
      run(async () => {
        await lock('account', id);
        return (await get('revision', id))?.revision ?? null;
      }),
    getCommand: (id) =>
      run(async () => {
        await lock('command', id);
        return get('command', id);
      }),
    getConsent: (id) => run(() => get('consent', id)),
    countLinks: (id) => run(() => accountCount('identities', id)),
    countCommands: (id) => run(() => accountCount('commands', id)),
    countRows: (ceiling) =>
      run(() => {
        rowLimit = ceiling;
        return count(total, []);
      }),
    countPendingEvents: (ceiling) =>
      run(() => {
        pendingLimit = ceiling;
        return count(pending, []);
      }),
    insertIdentity: (row) => run(() => insert('identity', row)),
    insertConsent: (row) => run(() => insert('consent', row)),
    insertCommand: (row) => run(() => insert('command', row)),
    insertEvent: (row) =>
      run(async () => {
        const event = validate('event', row, namespace);
        admission = true;
        return event.delivery === 'pending' && write('event', event);
      }),
    updateIdentity: (expected, input) =>
      run(async () => {
        const row = validate('identity', input, namespace);
        const old = await get('identity', row.linkId);
        return (
          old?.generation === expected &&
          row.generation === expected + 1 &&
          canonical({
            ...old,
            generation: row.generation,
            status: row.status,
            unlinkedAt: row.unlinkedAt,
          }) === canonical(row) &&
          write('identity', row, old)
        );
      }),
    putAccountRevision: (accountId, expected, revision) =>
      run(async () => {
        const row = validate(
          'revision',
          { namespace, accountId, revision },
          namespace,
        );
        await lock('account', accountId);
        const old = await get('revision', accountId);
        return (
          (old?.revision ?? null) === expected &&
          revision === (expected ?? 0) + 1 &&
          write('revision', row, old ?? undefined)
        );
      }),
    acknowledgeEvent: (id) =>
      run(async () => {
        const old = await get('event', id);
        return (
          !!old && write('event', { ...old, delivery: 'acknowledged' }, old)
        );
      }),
  };
  return {
    sessions,
    directory,
    stop: () => {
      active = false;
    },
    async prepare() {
      requireStorage(!failed && outstanding === 0);
      // Only a directory explicitly opting into global ceilings needs a
      // final serialized quota check. Sessions never enter this path.
      if (admission && (rowLimit !== undefined || pendingLimit !== undefined)) {
        await connection.query(
          "SELECT pg_advisory_xact_lock(hashtext($1),hashtext('directory quotas'))",
          [namespace],
        );
        if (rowLimit !== undefined)
          requireStorage(
            (await count(total, [], connection)) - inserted + 5 <= rowLimit,
          );
        if (pendingLimit !== undefined)
          requireStorage(
            (await count(pending, [], connection)) <= pendingLimit,
          );
      }
      if (admission) await connection.query('SET CONSTRAINTS ALL IMMEDIATE');
    },
  };
}
