import { AuthorizationError } from './index.js';
import type {
  Assignment,
  Boundary,
  Command,
  Receipt,
  Scope,
  Snapshot,
  Subject,
} from './index.js';
import type {
  AuthorizationStore,
  Commit,
  CommitResult,
  RowChange,
  ScopePath,
  ValidateCounts,
} from './port.js';

function sameSubject(a: Subject, b: Subject) {
  return a.kind === b.kind && a.id === b.id;
}

function matchesGrant(a: Assignment, b: Assignment) {
  return (
    a.role === b.role &&
    (a.scope ?? null) === (b.scope ?? null) &&
    sameSubject(a.subject, b.subject)
  );
}

/** An insert must be new by key; a delete must match the complete row. */
function applyRow<T>(
  rows: T[],
  row: T,
  operation: 'insert' | 'delete',
  sameKey: (a: T, b: T) => boolean,
  sameRow = sameKey,
): number {
  if (operation === 'insert') {
    if (rows.some((existing) => sameKey(existing, row))) return 0;
    rows.push(row);
    return 1;
  }
  const matches = rows.flatMap((existing, index) =>
    sameRow(existing, row) ? [index] : [],
  );
  if (matches.length === 1) rows.splice(matches[0], 1);
  return matches.length;
}

const sameId = (a: string, b: string) => a === b;

type State = Omit<Snapshot, 'roles'> & {
  roleIds: string[];
  roleActions: { roleId: string; action: string }[];
  scopePaths: ScopePath[];
};

function seedState(snapshot: Snapshot): State {
  const { roles, ...state } = structuredClone(snapshot);
  const scopePaths: ScopePath[] = [];
  for (const descendant of state.scopes) {
    const visited = new Set<string>();
    let scope: Scope | undefined = descendant;
    while (scope && !visited.has(scope.id)) {
      scopePaths.push({
        ancestor: scope.id,
        descendant: descendant.id,
        depth: visited.size,
      });
      visited.add(scope.id);
      const parent: string | undefined = scope.parent;
      scope = state.scopes.find((row) => row.id === parent);
    }
  }
  return {
    ...state,
    roleIds: roles.map((role) => role.id),
    roleActions: roles.flatMap((role) =>
      role.actions.map((action) => ({ roleId: role.id, action })),
    ),
    scopePaths,
  };
}

function readRole(state: State, roleId: string) {
  return {
    id: roleId,
    actions: state.roleActions
      .filter((row) => row.roleId === roleId)
      .map((row) => row.action),
  };
}

function apply(state: State, change: RowChange): number {
  const { operation } = change;
  switch (change.kind) {
    case 'member':
      return applyRow(state.members, change.account, operation, sameId);
    case 'owner':
      return applyRow(state.owners, change.account, operation, sameId);
    case 'group':
      return applyRow(state.groupIds, change.group, operation, sameId);
    case 'link':
      return applyRow(
        state.groups,
        change.link,
        operation,
        (a, b) => a.group === b.group && a.account === b.account,
      );
    case 'role':
      return applyRow(state.roleIds, change.roleId, operation, sameId);
    case 'roleAction':
      return applyRow(
        state.roleActions,
        { roleId: change.roleId, action: change.action },
        operation,
        (a, b) => a.roleId === b.roleId && a.action === b.action,
      );
    case 'scope':
      return applyRow(
        state.scopes,
        change.scope,
        operation,
        (a, b) => a.id === b.id,
        (a, b) => a.id === b.id && (a.parent ?? null) === (b.parent ?? null),
      );
    case 'scopePath':
      return applyRow(
        state.scopePaths,
        change.path,
        operation,
        (a, b) => a.ancestor === b.ancestor && a.descendant === b.descendant,
        (a, b) =>
          a.ancestor === b.ancestor &&
          a.descendant === b.descendant &&
          a.depth === b.depth,
      );
    case 'assignment':
      return applyRow(
        state.assignments,
        change.assignment,
        operation,
        matchesGrant,
        (a, b) =>
          matchesGrant(a, b) && (a.expiresAt ?? null) === (b.expiresAt ?? null),
      );
  }
}

type Entry = {
  state: State;
  receipts: Map<string, Receipt>;
  audit: Command[];
};

const key = (boundary: Boundary) =>
  JSON.stringify([boundary.authority, boundary.tenant]);

function decision(state: State, account: string, scope?: string) {
  const paths = state.scopePaths
    .filter((path) => path.descendant === scope)
    .sort((a, b) => a.depth - b.depth);
  const ancestors = paths.flatMap((path) =>
    state.scopes.filter((row) => row.id === path.ancestor),
  );
  const visited = new Set(ancestors.map((row) => row.id));
  const groups = state.groups
    .filter((link) => link.account === account)
    .map((link) => link.group);
  const assignments = state.assignments.filter(
    (assignment) =>
      (assignment.subject.kind === 'account'
        ? assignment.subject.id === account
        : groups.includes(assignment.subject.id)) &&
      (assignment.scope === undefined || visited.has(assignment.scope)),
  );
  const roles = state.roleIds
    .filter((roleId) =>
      assignments.some((assignment) => assignment.role === roleId),
    )
    .map((roleId) => readRole(state, roleId));
  return {
    active: state.members.includes(account),
    owner: state.owners.includes(account),
    groups,
    ancestors,
    assignments,
    roles,
  };
}

export class MemoryAuthorizationStore implements AuthorizationStore {
  private entries = new Map<string, Entry>();

  constructor(
    seeds: ReadonlyArray<{ boundary: Boundary; snapshot: Snapshot }>,
  ) {
    for (const seed of seeds)
      this.entries.set(key(seed.boundary), {
        state: seedState(seed.snapshot),
        receipts: new Map(),
        audit: [],
      });
  }

  private project<T extends object>(
    boundary: Boundary,
    read: (entry: Entry) => T,
  ) {
    const entry = this.entries.get(key(boundary));
    if (!entry) return undefined;
    return structuredClone({ revision: entry.state.revision, ...read(entry) });
  }

  async readDecision(
    boundary: Boundary,
    account: string,
    scope?: string,
    catalogAction?: string,
  ) {
    return this.project(boundary, ({ state }) => ({
      ...decision(state, account, scope),
      ...(catalogAction === undefined
        ? {}
        : {
            storedAction: state.roleActions.some(
              (row) =>
                row.action === catalogAction &&
                state.roleIds.includes(row.roleId),
            ),
          }),
    }));
  }

  async readReceipt(boundary: Boundary, id: string) {
    return this.project(boundary, ({ receipts }) => ({
      receipt: receipts.get(id),
    }));
  }

  async readSubject(boundary: Boundary, subject: Subject) {
    return this.project(boundary, ({ state }) => ({
      exists: (subject.kind === 'account'
        ? state.members
        : state.groupIds
      ).includes(subject.id),
      links: state.groups.filter((link) => link[subject.kind] === subject.id),
      assignments: state.assignments.filter((assignment) =>
        sameSubject(assignment.subject, subject),
      ),
    }));
  }

  async readOwners(boundary: Boundary) {
    return this.project(boundary, ({ state }) => ({ owners: state.owners }));
  }

  async readRole(boundary: Boundary, roleId: string) {
    return this.project(boundary, ({ state }) => ({
      role: state.roleIds.includes(roleId)
        ? readRole(state, roleId)
        : undefined,
      referenced: state.assignments.some(
        (assignment) => assignment.role === roleId,
      ),
    }));
  }

  async readRoles(boundary: Boundary) {
    return this.project(boundary, ({ state }) => ({
      roles: state.roleIds.map((id) => readRole(state, id)),
    }));
  }

  async readScope(boundary: Boundary, scopeId: string) {
    return this.project(boundary, ({ state }) => ({
      scope: state.scopes.find((scope) => scope.id === scopeId),
      paths: state.scopePaths.filter((path) => path.descendant === scopeId),
      referenced:
        state.scopes.some((scope) => scope.parent === scopeId) ||
        state.assignments.some((assignment) => assignment.scope === scopeId),
    }));
  }

  /** Test observation only; audit does not participate in policy reads. */
  async readAudit(boundary: Boundary) {
    return this.project(boundary, ({ audit }) => ({ audit }));
  }

  async commit(
    input: Commit,
    validateCounts?: ValidateCounts,
  ): Promise<CommitResult> {
    const {
      boundary,
      expectedRevision,
      receipt: { id, ...receipt },
      audit,
      changes,
    } = structuredClone(input);
    const entry = this.entries.get(key(boundary));
    if (!entry) throw new AuthorizationError('UNKNOWN_BOUNDARY');
    if (entry.receipts.has(id)) return { status: 'receipt-exists' };
    if (entry.state.revision !== expectedRevision)
      return { status: 'revision-conflict' };
    const next = structuredClone(entry.state);
    const affectedRows: number[] = [];
    for (const change of changes) {
      const count = apply(next, change);
      affectedRows.push(count);
      if (count !== 1) return { status: 'row-conflict', affectedRows };
    }
    validateCounts?.(affectedRows);
    next.revision++;
    this.entries.set(key(boundary), {
      state: next,
      receipts: new Map(entry.receipts).set(id, receipt),
      audit: [...entry.audit, audit],
    });
    return { status: 'committed', affectedRows };
  }
}
