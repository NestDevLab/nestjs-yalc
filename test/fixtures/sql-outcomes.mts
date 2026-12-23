import type { TransactionOutcome as AuthOutcome } from '@nestjs-yalc/auth';
import type { TransactionOutcome, SqlStorageError } from '@nestjs-yalc/sql';

declare const result: TransactionOutcome<number>;
if (result.status === 'committed') {
  const value: number = result.value;
  // @ts-expect-error A committed outcome has no error.
  result.error;
} else {
  const failure: SqlStorageError = result.error;
}

// @ts-expect-error SQL failures require diagnostics.
const missing: TransactionOutcome<number> = { status: 'unknown' };
// @ts-expect-error A confirmed abort requires diagnostics as well.
const aborted: TransactionOutcome<number> = { status: 'confirmed_abort' };
const directory: AuthOutcome<number>[] = [
  result,
  { status: 'unknown' },
  { status: 'confirmed_abort' },
];
