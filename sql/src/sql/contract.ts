import type {
  SqlEvent,
  SqlObserver,
} from '@nestjs-yalc/interfaces/sql-observer';
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';

export type SqlFailure =
  | 'serialization'
  | 'deadlock'
  | 'lock-timeout'
  | 'connection'
  | 'other';
export type Isolation =
  | 'read committed'
  | 'repeatable read'
  | 'serializable'
  | 'read uncommitted';
export interface Timeouts {
  statementMs?: number;
  lockMs?: number;
  idleMs?: number;
}
export interface SqlClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{
    rows: Record<string, unknown>[];
    rowCount: number | null;
    command?: string;
  }>;
}
export interface SqlConnection extends SqlClient {
  isLost?(): boolean;
  release(destroy?: boolean): void;
}
export interface SqlPool {
  connect(): Promise<SqlConnection>;
}

export interface StepId {
  id: string;
  index: number;
}
export interface MigrationRow extends StepId {
  checksum: string;
  state: 'running' | 'applied' | 'failed';
  dirty: boolean;
  atomic?: boolean;
}

export interface MigrationStore {
  ensure(): Promise<void>;
  read(): Promise<MigrationRow[]>;
  start(step: StepId & { checksum: string; atomic?: boolean }): Promise<void>;
  finish(step: StepId, state: 'applied' | 'failed'): Promise<void>;
}
export interface MigrationTarget {
  schema: string;
  table: string;
  runnerId: string;
  deadlineMs?: number;
  observer?: SqlObserver;
}
export interface TransactionDialect {
  readonly transactionalDdl: boolean;
  readonly transactionScopedLocks: boolean;

  readonly isolationLevels: readonly Isolation[];
  validateTimeouts(timeouts: Timeouts): void;
  begin(
    client: SqlClient,
    options: { isolation: Isolation; readOnly: boolean },
  ): Promise<void>;
  applyTimeouts(
    client: SqlClient,
    timeouts: Timeouts,
  ): Promise<void | (() => Promise<void>)>;
  classify(error: unknown): SqlFailure;
}
export interface SessionLockDialect {
  readonly sessionLocks: boolean;
  /** Resolve only while holding the lock. Reject on timeout, including GET_LOCK returning zero. The deadline is absolute performance.now() time. */
  acquireSessionLock(
    client: SqlClient,
    key: string,
    deadline?: number,
  ): Promise<void>;
  releaseSessionLock(client: SqlClient, key: string): Promise<void>;
  holdsSessionLock(client: SqlClient, key: string): Promise<boolean>;
}
export interface StoreDialect {
  migrationStore(client: SqlClient, target: MigrationTarget): MigrationStore;
}

export type SqlDialect = TransactionDialect & SessionLockDialect & StoreDialect;
export function emit(observer: SqlObserver | undefined, event: SqlEvent) {
  try {
    observer?.observe(event);
  } catch {
    /* Telemetry cannot change a storage outcome. */
  }
}

export class SqlStorageError extends YalcDomainError<
  SqlFailure | 'configuration' | 'deadline' | 'dirty' | 'drift' | 'lock-lost'
> {
  constructor(code: SqlStorageError['code'], cause?: unknown, data?: unknown) {
    super(code, 'Storage operation failed', { cause, data });
  }
}

export function requireOption(valid: boolean, option: string): asserts valid {
  if (!valid) throw new SqlStorageError('configuration', undefined, { option });
}

export async function endTransaction(
  client: SqlClient,
  statement: 'COMMIT' | 'ROLLBACK',
) {
  const { command } = await client.query(statement);
  // PostgreSQL can acknowledge COMMIT with ROLLBACK after a caught query failure.
  if (statement === 'COMMIT' && command === 'ROLLBACK')
    throw new CommitRolledBack('other');
  if (command !== undefined && command !== statement)
    throw new SqlStorageError('other');
}

export class CommitRolledBack extends SqlStorageError {}
