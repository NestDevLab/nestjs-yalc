# @nestjs-yalc/audit

## 2.0.0

### Major Changes

- dc6cea1: Remove in-process mutation-journal retention cleanup and scheduling.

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

See [Retention and cleanup](../docs/mutation-journal.md#retention-and-cleanup).

## 1.4.0

### Minor Changes

- ad920d0: Add trigger-based database mutation journaling with a SQLite driver, NestJS
  module services, and query and retention cleanup support.
