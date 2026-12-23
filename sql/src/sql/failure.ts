import type { TransactionOptions } from './transaction.js';

interface FailureState {
  rolledBack: boolean;
  committing: boolean;
  expired: boolean;
  lost: boolean;
  started: boolean;
  retryable: boolean;
  replay: TransactionOptions['retry']['replay'];
}

// An explicit ROLLBACK tag is the only conclusive failure after sending COMMIT.
export function failureAction(state: FailureState) {
  if (state.rolledBack) return 'confirmed_abort';
  if (state.committing) return 'unknown';
  if (state.expired) return 'confirmed_abort';
  if (state.lost)
    return !state.started && state.retryable ? 'retry' : 'confirmed_abort';
  if (
    state.retryable &&
    (!state.started || state.replay === 'after-confirmed-abort')
  )
    return 'retry_after_rollback';
  return 'abort_after_rollback';
}
