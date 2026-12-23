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
}

export interface MigrationStore {
  ensure(): Promise<void>;
  read(): Promise<MigrationRow[]>;
  start(step: StepId & { checksum: string }): Promise<void>;
  finish(step: StepId, state: 'applied' | 'failed'): Promise<void>;
}
export interface MigrationTarget {
  schema: string;
  table: string;
  runnerId: string;
}
export interface SqlDialect {
  readonly transactionalDdl: boolean;
  readonly transactionScopedLocks: boolean;
  readonly sessionLocks: boolean;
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
  acquireSessionLock(client: SqlClient, key: string): Promise<void>;
  releaseSessionLock(client: SqlClient, key: string): Promise<void>;
  holdsSessionLock(client: SqlClient, key: string): Promise<boolean>;
  classify(error: unknown): SqlFailure;
  migrationStore(client: SqlClient, target: MigrationTarget): MigrationStore;
}

export class SqlStorageError extends YalcDomainError<
  SqlFailure | 'configuration' | 'deadline' | 'dirty' | 'drift' | 'lock-lost'
> {
  constructor(code: SqlStorageError['code'], cause?: unknown, data?: unknown) {
    super(code, 'Storage operation failed', { cause, data });
  }
}

export function requireOption(valid: boolean): asserts valid {
  if (!valid) throw new SqlStorageError('configuration');
}

export async function finish(
  client: SqlClient,
  statement: 'COMMIT' | 'ROLLBACK',
) {
  const { command } = await client.query(statement);
  // PostgreSQL can acknowledge COMMIT with ROLLBACK after a caught query failure.
  if (command !== undefined && command !== statement)
    throw new SqlStorageError('other');
}
