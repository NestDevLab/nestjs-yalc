Rev: 2.0.0
=============

## Breaking changes

* The framework re-exports all of `@nestjs-yalc/audit` 2.0.0, which removes in-process mutation-journal retention cleanup and scheduling.

### Migrating mutation-journal retention

`retentionDays` remains a valid option but deletes no rows. The scheduler
ignores `cleanupIntervalMs` and starts no timer. Setting `cleanupIntervalMs`
without `retentionDays` still fails configuration validation.

When the module is enabled and `retentionDays` is set,
`MutationJournalCleanupService.runOnce()` rejects at runtime. Otherwise it
returns `0`. The SQLite driver's `cleanup()` always rejects. The library
provides no replacement cleanup API.

1. Remove both `retentionDays` and `cleanupIntervalMs` from
   `MutationJournalModule.forRoot()`.
2. Remove calls to `MutationJournalCleanupService.runOnce()` and the SQLite
   driver's `cleanup()`.
3. Run a host command to delete rows older than your retention cutoff from
   the table named by `journalTableName` (default `_mutation_journal`).
   Coordinate writers, account for the SQLite database and its WAL, SHM and
   rollback journal files, and keep a durable report of the operation,
   including any failures and rollback evidence.

See [Retention and cleanup](docs/mutation-journal.md#retention-and-cleanup).

## Changes

* Update `@nestjs-yalc/app` to 1.4.0 for Swagger document options and the Fastify adapter fix.
* Re-export the public entries of `@nestjs-yalc/auth` and `@nestjs-yalc/health`.

Rev: 1.4.0
=============

## Additions

* Export the public `@nestjs-yalc/omnikernel-module` package from the aggregate framework.



Rev: 1.2.1
=============
 
## Additions

* Created documentation for API

## Changes

* Improved generic-resolver type hinting
* Improved code documentation
* Fixed issue with Dataloader where it returned the same result with different parameters
* Add possibility to enable synchronize options for specific db connections
* Change the way we disable typeorm logging to completely avoid logs when TYPEORM_LOGGING is false
* Improved returnValue type-hinting
* Fix tsconfig for dev



Rev: 1.1.0
=============
 ## Added
- New kafka generic controller for nest microservices applications
- Avro deserializer
- Generic interface for debezium data
- New logic in extraArgs: possibility to add a fixed filter with runtime value assignment.

## Changed
- join field type is only JoinType

## Fixed
- DateType  graphql scalar
- Fixed filterConditions problem with some filter on Date type
- Fixed One-to-many relationship problem with nested resource as aggrid type
