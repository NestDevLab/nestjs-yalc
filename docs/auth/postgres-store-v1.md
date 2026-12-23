# PostgreSQL auth store v1

## Proposed PR description and contract amendment

PostgreSQL drops the SQLite installation-wide writer lock, durable pending
and rollback markers, host-cleared recovery fence, lifetime session row,
logical-byte and outbox budgets, and unconditional session event recording.
This gives up a single installation-wide order and stop after uncertainty,
a fixed logical storage ceiling, and an event history when no consumer is
configured. An unacknowledged login can leave an unused session until expiry.
A lost refresh reply can force another login. A stalled consumer can grow
the database. Operators must monitor disk capacity and delivery lag.

The adapter uses the affected keys and committed effects for recovery.
Independent requests can continue during a failure. Automatic bounded
retention removes expired credentials and eligible delivery and replay
records. It preserves live token reuse detection, pending events, unknown
reservations and identity ownership.

This amendment applies to `@nestjs-yalc/auth/postgres` only. It specifies
the differences from [SQLite](sqlite-store-v1.md), the [session core](session-core-v1.md),
the [directory](directory-core-v1.md) and its [transaction outcomes](directory-core-transaction-outcome-v1.md).
The [terminal reservation rules](directory-core-reservation-terminal-v1.md)
still apply. Other stores retain their existing defaults.

## Setup

Use PostgreSQL 16 with a trusted writable UTF-8 primary, durable WAL and
fsync. Keep the default pg type parsers, one connection per transaction,
finite pool acquisition and query timeouts, and a host listener for idle
pool errors. Configure credentials, transport and failover in the host.
The core has no driver import. Only the optional peer `pg@^8.0.0` is needed.

```ts
import pg from 'pg';
import { createAuthCore, createIdentityDirectory } from '@nestjs-yalc/auth';
import {
  migrateAuthPostgresStore,
  openAuthPostgresStore,
} from '@nestjs-yalc/auth/postgres';

const pool = new pg.Pool({
  ...connection,
  max: 32,
  connectionTimeoutMillis: 5000,
  query_timeout: 10000,
});
pool.on('error', reportPoolError);
const options = {
  pool,
  namespace: 'accounts',
  limits: {
    maxSessionLifetimeMs: 86400000,
    replayWindowMs: 3600000,
    transactionTimeoutMs: 5000,
    maxQueueDepth: 512,
    pruneIntervalMs: 10000,
    pruneBatchSize: 500,
  },
};
await migrateAuthPostgresStore(options);
const store = await openAuthPostgresStore(options);
const directory = createIdentityDirectory({
  ...directoryPorts,
  namespace: options.namespace,
  directoryStore: store.directory,
  limits: {
    ...directoryLimits,
    replayWindowMs: options.limits.replayWindowMs,
    maxRowsPerNamespace: null,
    maxCommandReceiptsPerAccount: null,
    maxPendingEvents: null,
  },
});
const auth = createAuthCore({
  ...sessionPorts,
  namespace: options.namespace,
  absoluteTtlMs: options.limits.maxSessionLifetimeMs,
  resolveIdentity: directory.resolveIdentity,
  sessions: store.sessions,
});
// During shutdown, after stopping request admission
await store.close();
await pool.end();
```

The example assumes host proof, session, clock, authorization, capacity
and binding ports. Supply the same trusted millisecond clock to the cores
and to the store (`now` defaults to `Date.now`). Prevent backward time and
unsafe restores across processes. Stop traffic before changing authority
or restoring a database. The database UUID cannot detect a stale clone.

## Schema and isolation

Run migration explicitly with DDL privileges. The versioned statements in
`auth/src/postgres/migration.ts` run under a transaction-scoped migration
lock. Repeating migration preserves rows. Only migration registers a
namespace. It pins the session lifetime bound, replay window and outbox mode.
Open checks these, schema version 1 and the database UUID. Every transaction
verifies the UUID against the open handle. Use separate trusted runtime
credentials with only the required schema usage and table DML permissions.
This is the first published layout. Earlier experimental schemas marked
version 1 have no in-place upgrade path.

All business primary keys include the namespace. Session and token lookup
uses random session IDs and token digests. A partial unique index permits one
current token per family. Identity ownership is unique by issuer digest and
subject, with a full issuer comparison on reads. Exact JS account, issuer
and subject strings use UTF-16LE bytea. Links, account revisions, commands,
consents and directory events have typed columns and indexed predicates.
References bind receipts to accounts and links, and events and consents to
commands. The separate session outbox can outlive a session. No core rows
or opaque payloads require JSON.

Writes use explicit READ COMMITTED transactions, FOR UPDATE, unique
constraints and revision/generation comparisons. Two-integer advisory
transaction locks cover account predicates and absent session and command
keys. A collision can delay another request but cannot change a lookup.
Acquire the key first, then read in a separate statement with a fresh
snapshot. A waiter sees the preceding writer's final state on that primary.
Lock waits are subject to the statement timeout. PostgreSQL releases locks
at transaction end or disconnect. A lost client also has a server-side
idle transaction timeout. Only setup serialization failures with confirmed
rollback get up to two retries. The adapter never replays a callback.

Login, authentication and refresh have no namespace counters or namespace
catalog lookups. Read-only authentication uses one REPEATABLE READ snapshot
without row or advisory locks. Updating idle time takes a row lock and can
fail safely on a concurrent change. The directory still counts account
links. Explicit null disables only the three optional counts in the example.
Finite ceilings retain indexed admission checks. If either namespace
ceiling is enabled, directory mutations take a short advisory lock at
final admission and recheck the count including concurrent commits.
The five-row quote, per-record bound, funded admission, link limit and
command horizon remain in force. There is no session byte accounting.

## Admission, outcomes and lost replies

`maxQueueDepth` includes running requests and pool waiters. Overflow returns
`storage_busy` before checkout or BEGIN. A directory refusal is privately
bound to that exact uninvoked callback. This is the only pre-admission
exception to the rejection rule. An arbitrary rejection, even one with
the same code, cannot prove abort. Only explicit close stops admission.
It cancels the maintenance timer, drains admitted work and leaves the pool
to its owner. Set the driver timeouts as well as the callback timeout.

Only an acknowledged COMMIT returns the detached callback value, including
an own `value` field for undefined directory results. A failed operation
poisons its transaction even if caught. A confirmed rollback preserves the
session callback error and gives the directory `confirmed_abort`. A lost
COMMIT or ROLLBACK response discards the connection. The directory reports
`unknown`, the facade reports `commit_unknown`, and the session core returns
`storage_unavailable`. There is no recovery callback or per-read fence.
Transaction IDs and `pg_xact_status` are never used as evidence. Old status
can be null and asynchronous failover can reuse an xid for unrelated work.

| Operation | What to do after a lost reply |
| --- | --- |
| Login | Return no credentials. Retry login with fresh randomness. A committed, undelivered session expires normally. A trusted transaction can read the original random ID under the same key lock. |
| Authenticate | Retry under current authority. An idle touch may already have committed. |
| Refresh | Keep reuse detection. If rotation committed and the client only has the old token, retry revokes the family. The cost is a rare forced login with no relaxation of the reuse check. |
| Logout and revokeAll | Retry idempotently. Already revoked sessions contribute no further revocation. A fresh account-wide revoke covers sessions then present. |
| Directory read | Fail the read. No absence or grant is inferred. Other requests may proceed. |
| Directory mutation | Retain the exact hold. Use current authorization and reconcile the same command. A committed matching receipt permits idempotent settlement. |

A local uncertain mutation delays new mutations for that account until
exact reconciliation or its deadline. Expired entries are removed on the
next mutation. This throttle is local to the directory instance. It does
not decide reservation state. A missing receipt, expiration, timeout or
restart cannot release a hold or authorize a replacement command. Use the
host's durable reconciliation for unresolved economic effects. A confirmed
abort or proven refusal can release only its own reservation. Released
commands stay terminal. A backward or invalid authority clock still fails
closed independently of store health.

## Retention and event delivery

Each open handle starts one unreferenced timer. Each tick or explicit
`store.prune()` shares the current batch on that handle. Replicas claim
rows with FOR UPDATE SKIP LOCKED. Each class is limited to `pruneBatchSize`
roots per transaction. Token histories drain separately, so a heavily
rotated family cannot create an unlimited cascade. A failed batch rolls
back independently of login, increments `store.metrics().pruneFailures`
and leaves the next tick enabled. Monitor the last successful batch counts
and `lastBatch.oldestPendingAt` in milliseconds to measure session backlog
age. Allocate pool capacity and pruning throughput for the expected load.

* Keep current and rotated digests, including revoked families, until
  absolute expiry. Delete expired sessions once their tokens are gone.
* Omit `sessionEvents` for no session consumer. To enable it, supply
  `sessionEvents: 'outbox'` at migration and open. Read bounded pages with
  `pendingSessionEvents()`, deduplicate by namespace and stable event ID,
  and call `acknowledgeSessionEvent(eventId)` only after durable sink success.
  Reads never dequeue. Maintenance removes acknowledged rows. A stalled
  consumer retains its rows without a pending-event admission cap.
* Directory events are always transactional. Read pending rows from
  `yalc_auth.directory_events` using a trusted worker, deduplicate on delivery,
  and call `tx.acknowledgeEvent(eventId)` in a committed directory transaction.
  Once capacity settlement is durably known, the host calls
  `store.confirmSettlement(commandId, reservationId)` with the exact pair.
  This records evidence for retention only. It cannot settle or release
  funds. Retry a missed confirmation from durable host evidence. Expired
  commands remain until both confirmation and acknowledgement. Their single
  consent and event are removed with them.
* Only unlinked identities older than **both** the maximum session lifetime
  and replay window, with no remaining receipt, can be compacted. Keep
  account revisions and a compact issuer, subject and owner digest record
  with the last retired link ID. This prevents ownership transfer and
  reuse of that retired ID. Relinking requires fresh authority and a new
  random link ID. An old binding cannot pass the current-link guard.

There is no physical disk guarantee. Pending delivery, unconfirmed
settlement, active identities and compact ownership records can grow.
Monitor those separately and protect data, backups and sink credentials.
Real host proof and routing, durable funding, trusted restart time, restore
lineage and sink deduplication remain host integration responsibilities.

## Executable coverage

The build job runs the integration suite and both unchanged acceptance
capsules against a disposable PostgreSQL 16 service. After building, set
`AUTH_PG_TEST_PORT` and `AUTH_PG_TEST_PASSWORD` for a disposable loopback
server that allows creating databases. Never use a shared server. The
tests create random databases and kill only their own clients. Destroy
the disposable service after the run.

```sh
node --test auth/test/postgres.integration.mjs
YALC_AUTH_CANDIDATE="$PWD/auth/test/postgres.conformance.mjs" \
  node --test test/auth/session-core/acceptance/conformance.test.mjs
YALC_AUTH_DIRECTORY_CANDIDATE="$PWD/auth/test/postgres.conformance.mjs" \
  node --test test/auth/directory-core-phase-v1/conformance.test.mjs
```

A01–A41 and DIR-T01–DIR-T44 run without exclusions. The test bridge
maps fixture namespaces, supplies relationally valid pressure seeds,
mirrors committed writes for synchronous snapshots and injects requested
port faults. A30's external revocation advances the SQL revision. T05
uses a distinct link key for its second seeded subject. T28, T39 and T43
use real referenced rows for pressure. T40's modeled compaction is
supplemented by actual SQL pruning. T24 and T38 retain the hold and
reconciliation assertions. The PostgreSQL amendment replaces a permanent
facade-wide block with scoped recovery. Additional tests exercise live
handles, process death, parallelism and expiry.

### PostgreSQL equivalents of the [SQLite cases](sqlite-store-cases-v1.md)

| Case | PostgreSQL coverage or difference |
| --- | --- |
| DS-T01 | Empty migration, repeat migration and reopen. Idempotent migration replaces exclusive file creation. |
| DS-T02 | Missing namespace, wrong policy, schema and database binding fail closed. File modes and hostile file types belong to the server. |
| DS-T03 | Conflicting keys wait on separate backends. Unrelated callbacks overlap because no database-wide writer lock is needed. |
| DS-T04 | Atomic login, unique token and session keys, stable outbox when enabled. No session event without a consumer. |
| DS-T05 | Two concurrent refreshes produce one rotation and committed reuse revocation. |
| DS-T06 | A rollback preserves the callback error object. Swallowed operation failures still roll back. |
| DS-T07 | Independent connections contend for one identity, link and CAS winner. |
| DS-T08 | Five directory classes, durable reopen and pending versus acknowledged counts. |
| DS-T09 | Detached results and cross-namespace refusal. |
| DS-T10 | Exact committed envelope with present undefined value. |
| DS-T11 | False writes abort atomically. Lost rollback acknowledgement remains unknown. |
| DS-T12 | Suppress a real COMMIT reply. Check effects and retained hold without poisoning the handle. |
| DS-T13 | Lost responses discard a connection. Fresh handles can check affected keys because the server owns transaction locks. No persisted fence. |
| DS-T14 | Kill a client before, during and after COMMIT. Check durable effects and automatic recovery from another connection. |
| DS-T15 | No fence-clear API. Exact receipt reconciliation and terminal reservation evidence replace host clearance. |
| DS-T16 | Bounded admission, callback expiry, closed ports and continued service after overflow or unknown outcomes. |
| DS-T17 | No lifetime session quotas. Test sustained expiry cycles, stalled delivery, remaining directory ceilings and malformed counts. |
| DS-T18 | Stable IDs, explicit acknowledgements and bounded deletion. |
| DS-T19 | Multiple explicitly registered namespaces can coexist. Each handle is scoped. Distinct accounts overlap. |
| DS-T20 | Close drains an admitted callback or COMMIT, rejects new work and is idempotent. |
| DS-T21 | Built package and real pg smoke tests replace sqlite3 and file checks. |
