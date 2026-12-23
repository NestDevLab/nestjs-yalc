# @nestjs-yalc/database

Database helpers for TypeORM-based YALC applications.

The package contains configuration builders, migration and operation services,
global migration registration helpers, repository utilities, JSON field helpers,
and query builder helpers.

## Installation

```bash
npm install @nestjs-yalc/database
```

Install the TypeORM driver package required by your application, such as
`mysql2`, `pg`, or `sqlite3`.

## Main Exports

- `buildDbConfigObject` for building TypeORM connection options from
  environment-style configuration.
- `DbMigrateService` and `DbMigrationServiceFactory` for migration execution.
- `DbOpsService` and `DbOpsServiceFactory` for database operations.
- TypeORM migration registration helpers such as `setGlobalMigrationClasses`.
- `yalcTypeOrmPostgresOptions` for Postgres option normalization.

## Example

```ts
import { buildDbConfigObject } from '@nestjs-yalc/database';

const dbConfig = buildDbConfigObject({
  dbName: 'app',
  entities: [UserEntity],
  migrationsDir: 'dist/database/migrations',
});
```

## Documentation

- Backend blueprint:
  https://github.com/NestDevLab/nestjs-yalc/blob/dev/docs/backend-blueprint.md
- Integration guide:
  https://github.com/NestDevLab/nestjs-yalc/blob/dev/docs/how-to-integrate-nestjs-yalc.md

## SQL transactions and migrations

The `@nestjs-yalc/database/sql` entry contains a driver-independent transaction
helper and migration runner. The `@nestjs-yalc/database/pg` entry adapts a
caller-owned `pg` 8 pool. Install `pg` when using that driver. Neither entry
loads TypeORM or Nest. The existing root still requires TypeORM.

```ts
import { Pool } from 'pg';
import { withTransaction, migrationRunner } from '@nestjs-yalc/database/sql';
import { postgresPool, postgresDialect } from '@nestjs-yalc/database/pg';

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

Attempts include the first try. Setup can retry on an allowed class. Once
work starts, only `after-confirmed-abort` permits replay after successful
rollback. Opt in only for replay-safe work without external side effects.
A failed COMMIT, failed rollback or in-flight deadline yields `unknown`
and destroys the session. Reconcile before trying again. A successful COMMIT
is final even if restoring session settings fails. SQL storage errors keep
driver diagnostics in the internal cause.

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

The runner rejects unknown steps and checksum drift before applying work.
By default it commits a running, dirty marker first. Transactional DDL and
the applied marker commit together when supported. Set `transactional: false`
for operations such as `CREATE INDEX CONCURRENTLY`. A crash between the
marker and completion leaves the step dirty, even if the DDL took effect.
A crash before the marker leaves it pending. Completed steps stay applied.

On `MigrationDirtyError`, inspect the schema, including any invalid indexes.
After verifying completion, call `await runner.repair(error.step, 'applied')`.
After undoing partial effects, use `'failed'` to allow another attempt. Only
declare `idempotent: true` if repeating partial work is safe. Automatic
recovery requires the interrupted step to be first pending. Supplying
`'single-transaction'` as the fifth argument requires transactional DDL and
all steps transactional. The steps and markers then roll back together.

After building with Node 24, run `node scripts/check-sql-mutations.mjs` and
`node --test test/database-postgres.test.mjs`. The latter requires the cached
PostgreSQL 16 Alpine digest pinned in the test. It starts an isolated loopback
container and removes it after the suite.
