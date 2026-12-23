# @nestjs-yalc/sql

The `@nestjs-yalc/sql` entry contains a driver-independent transaction
helper and migration runner. The `@nestjs-yalc/sql/pg` entry adapts a
caller-owned `pg` 8 pool. Install `pg` when using that driver. Neither entry
loads TypeORM or Nest. The supported optional peer range is `pg ^8`. Install `@nestjs-yalc/sql`
alone for the neutral contract or alongside `pg@^8` for PostgreSQL.
The separate database package retains its TypeORM root.

```ts
import { Pool } from 'pg';
import { withTransaction, migrationRunner } from '@nestjs-yalc/sql';
import { postgresPool, postgresDialect } from '@nestjs-yalc/sql/pg';

const driver = new Pool();
const pool = postgresPool(driver);
const outcome = await withTransaction(pool, postgresDialect, {
  isolation: 'read committed',
  timeouts: { statementMs: 2000, lockMs: 250, idleMs: 3000 },
  deadlineMs: 5000,
  retry: {
    on: ['serialization', 'deadlock'],
    attempts: 2,
    backoff: attempt => attempt * 25,
    replay: 'never',
  },
}, async client => (await client.query('SELECT 1 AS value')).rows);
if (outcome.status === 'committed') useRows(outcome.value);
else if (outcome.status === 'unknown') await reconcile();
else handleAbort(outcome.error);
```

The deadline is an elapsed millisecond budget across checkout, work, retries
and COMMIT. It cannot stop arbitrary application code. Await all queries,
use the supplied client only inside the callback, and leave transaction control
to the helper. Drivers must discard a connection on `release(true)`. Dialects
that change session timeouts return a restore callback. PostgreSQL uses
`SET LOCAL` and supports read committed, repeatable read and serializable.
Invalid isolation or unsupported timeout settings fail before checkout.

Attempts include the first try. During setup, a lost session is discarded.
With `connection` in `retry.on`, a fresh checkout can retry within the remaining
attempt and time budgets because the application callback has not run. Once
work starts, only `after-confirmed-abort` permits replay after successful
rollback. Opt in only for replay-safe work without external side effects.
Never issue implicit-commit DDL inside `withTransaction` on a dialect without
transactional DDL. Keep transaction control with the helper. A deadline or
connection loss before sending COMMIT is a confirmed abort. A ROLLBACK command
tag answering COMMIT also confirms abort. Lost confirmation after sending
COMMIT yields `unknown` and destroys the session. No attempt replays after
sending COMMIT. Reconcile before trying again. A successful COMMIT
is final even if restoring session settings fails. SQL storage errors keep
driver diagnostics in the internal cause. Both unsuccessful outcomes always
include an `error`. A deadline during COMMIT gives `unknown` even if the row
later appears. A disconnect reported after rejection cannot change that result.

### Migration recovery

```ts
const runner = migrationRunner(pool, postgresDialect,
  { schema: 'public', table: 'migration_steps', runnerId: 'deploy' },
  [{
    id: 'products',
    steps: [{
      index: 0,
      checksum: 'products-v1',
      transactional: true,
      async up(client) {
        await client.query('CREATE TABLE products (id integer PRIMARY KEY)');
      },
    }],
  }],
);
await runner.run();
await driver.end();
```

Use a dedicated state table in an existing schema and one consistent plan
in execution order. Supply stable checksums covering step content. Keep
migration IDs and step indexes immutable. Use a session-affine connection,
not a transaction-pooling proxy. Each run and repair takes the same session
lock. PostgreSQL derives a signed 64-bit key from the first eight SHA-256
bytes of the JSON namespace and key pair. Use `advisoryXactLock(client, ns,
key)` inside a transaction for application protocols.

Waiters poll `pg_try_advisory_lock` with jitter between completed queries.
The target's `lockWaitMs` budgets lock acquisition including elapsed checkout
time. The default 60 seconds accommodates a concurrent replica's short migration.
A second replica that waits longer fails with `deadline`. Restart it after the
lock holder finishes so it can recheck the migration state. Increase the budget
for longer deployments. This limit ends at acquisition and does not bound DDL.
Configure driver checkout and statement limits too.
Independent runner IDs share the schema and table lock. A dialect must throw
if it cannot acquire the lock, including a zero return from MySQL GET_LOCK.

Inject a synchronous `observer` with an `observe(event)` method on the target
or transaction options. The neutral `SqlObserver` contract in
`@nestjs-yalc/sql` reports lock wait and acquisition,
step start, dirty state, failure, application and the transaction outcome.
Observer failures cannot change the result. A future Nest adapter can
translate these events through YalcEventService.

The runner rejects unknown steps and checksum drift before applying work.
By default it commits a running, dirty marker first. Transactional DDL and
the applied marker commit together when supported. Set `transactional: false`
for operations such as `CREATE INDEX CONCURRENTLY`. A crash between the
marker and completion leaves the step dirty, even if the DDL took effect.
A crash before the marker leaves it pending. The state table records whether
the original attempt used atomic DDL. Only an atomic attempt on a transactional
dialect is automatically recoverable without an explicit idempotence flag.
A successful atomic attempt would have committed the applied marker with
the DDL. Preserve increasing step indexes and an applied prefix. A repaired
failed step may change checksum on its next start. Completed steps stay applied.

On `MigrationDirtyError`, inspect the schema, including any invalid indexes.
After verifying completion, call `await runner.repair(error.step, 'applied')`.
After undoing partial effects, use `'failed'` to allow another attempt. Only
declare `idempotent: true` if repeating partial work is safe. Automatic
recovery requires the interrupted step to be first pending. Supplying
`'single-transaction'` as the fifth argument requires transactional DDL and
all steps transactional. The steps and markers then roll back together.

After building with Node 24, run `node scripts/check-sql-mutations.mjs` and
`node --test test/sql-postgres.test.mjs`. The latter requires the cached
PostgreSQL 16 Alpine digest pinned in the test. It starts an isolated loopback
container and removes it after the suite.
