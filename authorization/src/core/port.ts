import type {
  Assignment,
  Boundary,
  Command,
  DecisionRead,
  Receipt,
  Role,
  Scope,
  Subject,
} from './index.js';

export interface RevisionRead {
  revision: number;
}

export interface ReceiptRead extends RevisionRead {
  receipt?: Receipt;
}

export interface GroupLink {
  group: string;
  account: string;
}

export interface SubjectRead extends RevisionRead {
  exists: boolean;
  links: GroupLink[];
  /** Grants directly assigned to this subject, at every scope and expiry. */
  assignments: Assignment[];
}

export interface OwnersRead extends RevisionRead {
  owners: string[];
}

export interface RoleRead extends RevisionRead {
  role?: Role;
  /** Any assignment references this role, regardless of expiry. */
  referenced: boolean;
}

export interface RolesRead extends RevisionRead {
  roles: Role[];
}

export interface ScopePath {
  ancestor: string;
  descendant: string;
  depth: number;
}

export interface ScopeRead extends RevisionRead {
  scope?: Scope;
  /** Stored closure rows with this scope as descendant, including the self path. */
  paths: ScopePath[];
  /** Any child scope or assignment references this scope. */
  referenced: boolean;
}

/**
 * Ordered exact row operations. Every supplied row includes all columns;
 * undefined optional scope, parent or expiry values represent NULL.
 */
export type RowChange =
  | {
      kind: 'member' | 'owner';
      operation: 'insert' | 'delete';
      account: string;
    }
  | { kind: 'group'; operation: 'insert' | 'delete'; group: string }
  | { kind: 'link'; operation: 'insert' | 'delete'; link: GroupLink }
  | { kind: 'role'; operation: 'insert' | 'delete'; roleId: string }
  | {
      kind: 'roleAction';
      operation: 'insert' | 'delete';
      roleId: string;
      action: string;
    }
  | { kind: 'scope'; operation: 'insert' | 'delete'; scope: Scope }
  | { kind: 'scopePath'; operation: 'insert' | 'delete'; path: ScopePath }
  | {
      kind: 'assignment';
      operation: 'insert' | 'delete';
      assignment: Assignment;
    };

export interface Commit {
  boundary: Boundary;
  expectedRevision: number;
  receipt: Receipt & { id: string };
  audit: Command;
  changes: RowChange[];
}

export type CommitResult =
  | { status: 'committed'; affectedRows: number[] }
  | { status: 'row-conflict'; affectedRows: number[] }
  | { status: 'receipt-exists' }
  | { status: 'revision-conflict' };

/** Called synchronously inside the transaction. A thrown error aborts it. */
export type ValidateCounts = (affectedRows: readonly number[]) => void;

/**
 * One revision per projection. All rows, derived flags and the revision returned
 * by one read must come from the same boundary snapshot, even for multi-query
 * projections. Use snapshot isolation or retry if the revision changed.
 * Return every matching row. Truncation can hide grants from delegation checks.
 */
export interface AuthorizationStore {
  readDecision(
    boundary: Boundary,
    account: string,
    scope?: string,
    catalogAction?: string,
  ): Promise<DecisionRead | undefined>;
  readReceipt(boundary: Boundary, id: string): Promise<ReceiptRead | undefined>;
  readSubject(
    boundary: Boundary,
    subject: Subject,
  ): Promise<SubjectRead | undefined>;
  readOwners(boundary: Boundary): Promise<OwnersRead | undefined>;
  readRole(boundary: Boundary, roleId: string): Promise<RoleRead | undefined>;
  readRoles(boundary: Boundary): Promise<RolesRead | undefined>;
  readScope(
    boundary: Boundary,
    scopeId: string,
  ): Promise<ScopeRead | undefined>;
  /**
   * Serialize the boundary. Check the receipt before the expected revision.
   * Apply changes in order, even when a delete and the next insert share a key.
   * Insert a full row only if its key is absent. Never upsert or ignore conflicts.
   * Delete only an exact match on ALL columns. On every database use null-safe
   * equality (IS NOT DISTINCT FROM or equivalent) for scope, parent and expiry.
   *
   * Record the number of rows actually inserted or matched AND removed by each
   * statement. Count RETURNING rows or use the engine's per-statement INSERT /
   * DELETE count. Never infer this from UPDATE found-vs-changed flags (e.g.
   * MySQL), batch totals or planned rows. A duplicate key counts as zero.
   * Stop at the first count other than one, roll back and return row-conflict
   * with the counts through that operation.
   *
   * Call validateCounts synchronously INSIDE the transaction before publication,
   * with the ordered counts ([] for a no-op). Roll back on any throw. The core
   * cannot detect a callback invoked too late, after the write was published.
   * Persist rows, one revision advance, receipt and audit together and return
   * the same counts on success.
   *
   * Incorrect counts reported after publication cause INVALID_CHANGE even
   * though the write landed. Retry the identical command with the same ID to
   * recover the stored receipt without applying the changes a second time.
   */
  commit(commit: Commit, validateCounts: ValidateCounts): Promise<CommitResult>;
}
