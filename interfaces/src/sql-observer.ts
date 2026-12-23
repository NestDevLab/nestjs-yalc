export type SqlEvent =
  | { kind: 'lock_wait' | 'lock_acquired'; runnerId: string }
  | {
      kind: 'step_start' | 'step_applied' | 'step_failed' | 'step_dirty';
      runnerId: string;
      id: string;
      index: number;
    }
  | {
      kind: 'transaction_outcome';
      status: 'confirmed_abort' | 'unknown' | 'committed';
    };

export interface SqlObserver {
  observe(event: SqlEvent): void;
}
