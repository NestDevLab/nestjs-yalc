import type {
  AuthorizationStore,
  RevisionRead,
  RowChange,
  SubjectRead,
  ValidateCounts,
} from './port.js';
export type * from './port.js';

export interface Boundary {
  authority: string;
  tenant: string;
}
export interface Subject {
  kind: 'account' | 'group';
  id: string;
}
export interface Request {
  boundary: Boundary;
  account: string;
  action: string;
  scope?: string;
}
export interface Assignment {
  subject: Subject;
  role: string;
  scope?: string;
  expiresAt?: number;
}
export interface Role {
  id: string;
  actions: string[];
}
export interface Scope {
  id: string;
  parent?: string;
}
export interface Snapshot {
  revision: number;
  members: string[];
  owners: string[];
  roles: Role[];
  groupIds: string[];
  groups: { group: string; account: string }[];
  scopes: Scope[];
  assignments: Assignment[];
}
export type Change =
  | { kind: 'member' | 'owner'; account: string; enabled: boolean }
  | { kind: 'group'; account: string; group: string; enabled: boolean }
  | { kind: 'createGroup' | 'deleteGroup'; group: string }
  | { kind: 'deleteRole'; roleId: string }
  | { kind: 'deleteScope'; scopeId: string }
  | { kind: 'syncRoles'; roles: Role[] }
  | { kind: 'role'; role: Role }
  | { kind: 'flatGrant'; roleId: string; configured: Role[]; account: string }
  | { kind: 'scope'; scope: Scope }
  | { kind: 'assign' | 'revoke'; assignment: Assignment };
export interface Command {
  boundary: Boundary;
  actor: string;
  change: Change;
}
export interface Receipt {
  revision: number;
  fingerprint: string;
}

export type ErrorCode =
  | 'ROLE_OUT_OF_DATE'
  | 'DENIED'
  | 'INVALID_CHANGE'
  | 'REVISION_CONFLICT'
  | 'COMMAND_CONFLICT'
  | 'UNKNOWN_BOUNDARY';
export class AuthorizationError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}
export function requireValue(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new AuthorizationError('INVALID_CHANGE', reason);
}
export interface DecisionRead {
  /** Present when the caller asks whether a stored role defines an action. */
  storedAction?: boolean;
  revision: number;
  active: boolean;
  owner: boolean;
  groups: string[];
  ancestors: Scope[];
  assignments: Assignment[];
  roles: Role[];
}
export interface Options {
  store: AuthorizationStore;
  clock: () => number;
  catalog: readonly string[];
}
const management = {
  createGroup: 'authz.groups',
  deleteGroup: 'authz.groups',
  syncRoles: 'authz.roles',
  deleteRole: 'authz.roles',
  deleteScope: 'authz.scopes',
  member: 'authz.members',
  owner: 'authz.owners',
  group: 'authz.groups',
  role: 'authz.roles',
  scope: 'authz.scopes',
  assign: 'authz.assignments',
  revoke: 'authz.assignments',
  flatGrant: 'authz.assignments',
} as const;
function validPath(rows: Scope[], scope?: string) {
  const visited = new Set<string>();
  while (scope !== undefined) {
    const row = rows.find((x) => x.id === scope);
    if (!row || visited.has(scope)) return false;
    visited.add(scope);
    scope = row.parent;
  }
  return true;
}
function permits(
  s: DecisionRead,
  account: string,
  scope: string | undefined,
  action: string,
  now: number,
  until = now,
) {
  if (!s.active || !validPath(s.ancestors, scope)) return false;
  return (
    s.owner ||
    s.assignments.some(
      (a) =>
        (a.scope === undefined || s.ancestors.some((p) => p.id === a.scope)) &&
        (a.expiresAt === undefined ||
          (a.expiresAt > now && a.expiresAt >= until)) &&
        (a.subject.kind === 'account'
          ? a.subject.id === account
          : s.groups.includes(a.subject.id)) &&
        s.roles.some((r) => r.id === a.role && r.actions.includes(action)),
    )
  );
}
function matchesGrant(a: Assignment, b: Assignment) {
  return (
    a.role === b.role &&
    a.scope === b.scope &&
    a.subject.kind === b.subject.kind &&
    a.subject.id === b.subject.id
  );
}
function sameRoles(current: Role[], configured: Role[]) {
  return (
    JSON.stringify(normalizedRoles(current)) ===
    JSON.stringify(normalizedRoles(configured))
  );
}
function verifyReceipt(receipt: Receipt, fingerprint: string) {
  if (receipt.fingerprint !== fingerprint)
    throw new AuthorizationError('COMMAND_CONFLICT');
  return receipt;
}
class InconsistentRevision extends Error {}

async function planChanges(
  store: AuthorizationStore,
  cmd: Command,
  actor: DecisionRead,
  scope: string | undefined,
  actions: ReadonlySet<string>,
  now: number,
) {
  const { boundary, change: c } = cmd;
  async function atRevision<T extends RevisionRead>(
    pending: Promise<T | undefined>,
  ): Promise<T> {
    const result = await pending;
    if (!result || result.revision !== actor.revision)
      throw new InconsistentRevision();
    return result;
  }
  const requirements: ((at: number) => boolean)[] = [];
  function requirePermission(
    view: DecisionRead,
    targetScope: string | undefined,
    action: string,
    until?: number,
  ) {
    const test = (at: number) =>
      actions.has(action) &&
      permits(view, cmd.actor, targetScope, action, at, until ?? at);
    requirements.push(test);
    return test(now);
  }
  const until =
    c.kind === 'assign' ? (c.assignment.expiresAt ?? Infinity) : undefined;
  const can = (action: string) =>
    requirePermission(actor, scope, action, until);
  if (actor.owner && actor.active && scope !== undefined)
    requireValue(validPath(actor.ancestors, scope), 'Unknown scope');
  if (actor.owner && actor.active)
    requireValue(Object.hasOwn(management, c.kind), 'Unknown change');
  if (!Object.hasOwn(management, c.kind) || !can(management[c.kind]))
    throw new AuthorizationError('DENIED');

  const definitions =
    c.kind === 'role' ? [c.role] : c.kind === 'syncRoles' ? c.roles : [];
  for (const role of definitions)
    requireValue(
      role.actions.every((action) => actions.has(action)),
      'Unknown action',
    );

  if (
    !actor.owner &&
    (c.kind === 'owner' ||
      c.kind === 'deleteRole' ||
      c.kind === 'deleteScope' ||
      c.kind === 'deleteGroup' ||
      c.kind === 'syncRoles' ||
      c.kind === 'flatGrant' ||
      c.kind === 'role' ||
      ((c.kind === 'group' || c.kind === 'member') && c.enabled))
  )
    throw new AuthorizationError('DENIED');

  function subject(kind: Subject['kind'], id: string) {
    return atRevision(store.readSubject(boundary, { kind, id }));
  }
  let ownerIds: string[] | undefined;
  async function owners() {
    return (ownerIds ??= (await atRevision(store.readOwners(boundary))).owners);
  }
  async function account(id: string) {
    const target = await subject('account', id);
    if (
      !actor.owner &&
      (c.kind === 'group' || c.kind === 'member') &&
      (await owners()).includes(id)
    )
      throw new AuthorizationError('DENIED');
    return target;
  }
  async function group(id: string) {
    const target = await subject('group', id);
    requireValue(target.exists, 'Unknown group');
    return target;
  }
  async function role(id: string) {
    const view = await atRevision(store.readRole(boundary, id));
    requireValue(view.role, 'Unknown role');
    return view.role;
  }
  // Read every affected direct and inherited grant at its own scope. Replacements
  // and revocations match stored grant identity irrespective of the incoming expiry.
  async function authorizeLosses(assignments: Assignment[]) {
    if (actor.owner) return;
    const decisions = new Map<string | undefined, DecisionRead>([
      [scope, actor],
    ]);
    const roles = new Map<string, Role>();
    for (const assignment of assignments) {
      let definition = roles.get(assignment.role);
      if (!definition) {
        definition = await role(assignment.role);
        roles.set(assignment.role, definition);
      }
      let decision = decisions.get(assignment.scope);
      if (!decision) {
        decision = await atRevision(
          store.readDecision(boundary, cmd.actor, assignment.scope),
        );
        decisions.set(assignment.scope, decision);
      }
      const view = decision;
      if (
        !['authz.assignments', ...definition.actions].every((action) =>
          requirePermission(
            view,
            assignment.scope,
            action,
            assignment.expiresAt ?? Infinity,
          ),
        )
      )
        throw new AuthorizationError('DENIED');
    }
  }
  const changes: RowChange[] = [];
  function planRoleChange(role: Role, current?: Role) {
    if (!current)
      changes.push({ kind: 'role', operation: 'insert', roleId: role.id });
    const desired = new Set(role.actions);
    const existing = new Set(current?.actions);
    for (const action of existing) {
      if (!desired.has(action))
        changes.push({
          kind: 'roleAction',
          operation: 'delete',
          roleId: role.id,
          action,
        });
    }
    for (const action of desired) {
      if (!existing.has(action))
        changes.push({
          kind: 'roleAction',
          operation: 'insert',
          roleId: role.id,
          action,
        });
    }
  }
  function removeRole(role: Role) {
    for (const action of new Set(role.actions))
      changes.push({
        kind: 'roleAction',
        operation: 'delete',
        roleId: role.id,
        action,
      });
    changes.push({ kind: 'role', operation: 'delete', roleId: role.id });
  }
  function removeSubjectRows(target: SubjectRead) {
    for (const assignment of target.assignments)
      changes.push({
        kind: 'assignment',
        operation: 'delete',
        assignment,
      });
    for (const link of target.links)
      changes.push({ kind: 'link', operation: 'delete', link });
  }
  async function assignmentChange(
    assignment: Assignment,
    operation: 'insert' | 'delete',
    admit = false,
  ) {
    const definition = await role(assignment.role);
    if (
      !actor.owner &&
      (!definition.actions.length || !definition.actions.every(can))
    )
      throw new AuthorizationError('DENIED');
    requireValue(
      assignment.expiresAt === undefined ||
        Number.isSafeInteger(assignment.expiresAt),
      'Invalid expiry',
    );
    requireValue(
      assignment.subject.kind === 'account' ||
        assignment.subject.kind === 'group',
      'Unknown subject',
    );
    const target = await subject(
      assignment.subject.kind,
      assignment.subject.id,
    );
    requireValue(target.exists || admit, 'Unknown subject');
    const previous = target.assignments.find((existing) =>
      matchesGrant(existing, assignment),
    );
    await authorizeLosses(previous ? [previous] : []);
    if (admit && !target.exists)
      changes.push({
        kind: 'member',
        operation: 'insert',
        account: assignment.subject.id,
      });
    if (
      operation === 'insert' &&
      previous &&
      previous.expiresAt === assignment.expiresAt
    )
      return;
    if (previous)
      changes.push({
        kind: 'assignment',
        operation: 'delete',
        assignment: previous,
      });
    if (operation === 'insert')
      changes.push({ kind: 'assignment', operation, assignment });
  }

  switch (c.kind) {
    case 'member': {
      const target = await account(c.account);
      if (c.enabled) {
        if (!target.exists)
          changes.push({
            kind: 'member',
            operation: 'insert',
            account: c.account,
          });
      } else {
        requireValue(
          !(await owners()).includes(c.account),
          'Remove ownership first',
        );
        if (!actor.owner) {
          const grants = [...target.assignments];
          for (const link of target.links)
            grants.push(...(await group(link.group)).assignments);
          await authorizeLosses(grants);
        }
        removeSubjectRows(target);
        if (target.exists)
          changes.push({
            kind: 'member',
            operation: 'delete',
            account: c.account,
          });
      }
      break;
    }
    case 'owner': {
      const target = await account(c.account);
      requireValue(target.exists, 'Unknown member');
      const currentOwners = await owners();
      if (currentOwners.includes(c.account) !== c.enabled) {
        if (!c.enabled) requireValue(currentOwners.length > 1, 'Last owner');
        changes.push({
          kind: 'owner',
          operation: c.enabled ? 'insert' : 'delete',
          account: c.account,
        });
      }
      break;
    }
    case 'createGroup': {
      const target = await subject('group', c.group);
      requireValue(!target.exists, 'Group already exists');
      changes.push({ kind: 'group', operation: 'insert', group: c.group });
      break;
    }
    case 'deleteGroup': {
      const target = await group(c.group);
      removeSubjectRows(target);
      changes.push({ kind: 'group', operation: 'delete', group: c.group });
      break;
    }
    case 'group': {
      const target = await account(c.account);
      const team = await group(c.group);
      requireValue(target.exists, 'Unknown member');
      const linked = target.links.some((link) => link.group === c.group);
      if (linked !== c.enabled) {
        if (!c.enabled) await authorizeLosses(team.assignments);
        changes.push({
          kind: 'link',
          operation: c.enabled ? 'insert' : 'delete',
          link: { account: c.account, group: c.group },
        });
      }
      break;
    }
    case 'role': {
      const current = await atRevision(store.readRole(boundary, c.role.id));
      planRoleChange(c.role, current.role);
      break;
    }
    case 'deleteRole': {
      const current = await atRevision(store.readRole(boundary, c.roleId));
      requireValue(current.role, 'Unknown role');
      requireValue(!current.referenced, `Role in use: ${c.roleId}`);
      removeRole(current.role);
      break;
    }
    case 'syncRoles': {
      const desired = new Map(c.roles.map((row) => [row.id, row]));
      requireValue(desired.size === c.roles.length, 'Duplicate role');
      const { roles: current } = await atRevision(store.readRoles(boundary));
      const blocked: string[] = [];
      for (const row of current) {
        if (!desired.has(row.id)) {
          const view = await atRevision(store.readRole(boundary, row.id));
          if (view.referenced) blocked.push(row.id);
          else removeRole(row);
        }
      }
      requireValue(
        !blocked.length,
        `Role in use: ${blocked.sort().join(', ')}`,
      );
      for (const row of c.roles) {
        const existing = current.find((r) => r.id === row.id);
        planRoleChange(row, existing);
      }
      break;
    }
    case 'flatGrant': {
      const { roles } = await atRevision(store.readRoles(boundary));
      if (!sameRoles(roles, c.configured))
        throw new AuthorizationError('ROLE_OUT_OF_DATE');
      await assignmentChange(
        { subject: { kind: 'account', id: c.account }, role: c.roleId },
        'insert',
        true,
      );
      break;
    }
    case 'scope': {
      const view = await atRevision(store.readScope(boundary, c.scope.id));
      requireValue(!view.scope, 'Scope already exists');
      changes.push({ kind: 'scope', operation: 'insert', scope: c.scope });
      let ancestor: string | undefined = c.scope.id;
      let depth = 0;
      while (ancestor !== undefined) {
        changes.push({
          kind: 'scopePath',
          operation: 'insert',
          path: { descendant: c.scope.id, ancestor, depth },
        });
        ancestor =
          depth === 0
            ? c.scope.parent
            : actor.ancestors.find((row) => row.id === ancestor)?.parent;
        depth++;
      }
      break;
    }
    case 'deleteScope': {
      const view = await atRevision(store.readScope(boundary, c.scopeId));
      requireValue(view.scope, 'Unknown scope');
      requireValue(!view.referenced, 'Scope in use');
      for (const path of view.paths)
        changes.push({ kind: 'scopePath', operation: 'delete', path });
      changes.push({ kind: 'scope', operation: 'delete', scope: view.scope });
      break;
    }
    case 'assign':
    case 'revoke':
      await assignmentChange(
        c.assignment,
        c.kind === 'assign' ? 'insert' : 'delete',
      );
      break;
  }
  return {
    changes,
    authorizedAt: (at: number) => requirements.every((test) => test(at)),
  };
}

export function createAuthorization({ store, clock, catalog }: Options) {
  const actions = new Set([...catalog, ...Object.values(management)]);
  return {
    async check(r: Request) {
      const s = await store.readDecision(r.boundary, r.account, r.scope);
      return {
        allowed:
          actions.has(r.action) &&
          !!s &&
          permits(s, r.account, r.scope, r.action, clock()),
        revision: s?.revision ?? null,
      };
    },
    async execute(input: Command, expectedRevision: number, id: string) {
      requireValue(id.length > 0, 'Missing command ID');
      const cmd = structuredClone(input),
        c = cmd.change;
      const scope =
        'assignment' in c
          ? c.assignment.scope
          : c.kind === 'scope'
            ? c.scope.parent
            : undefined;
      if (c.kind === 'syncRoles') c.roles = normalizedRoles(c.roles);
      const fingerprint = JSON.stringify(cmd, (_k, v: unknown) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)),
            )
          : v,
      );
      const receipt = { revision: expectedRevision + 1, fingerprint };
      for (let attempt = 0; attempt < 3; attempt++) {
        const view = await store.readReceipt(cmd.boundary, id);
        if (!view) throw new AuthorizationError('UNKNOWN_BOUNDARY');
        if (view.receipt) return verifyReceipt(view.receipt, fingerprint);
        if (view.revision !== expectedRevision)
          throw new AuthorizationError('REVISION_CONFLICT');
        try {
          const actor = await store.readDecision(
            cmd.boundary,
            cmd.actor,
            scope,
          );
          if (!actor || actor.revision !== expectedRevision)
            throw new InconsistentRevision();
          const { changes, authorizedAt } = await planChanges(
            store,
            cmd,
            actor,
            scope,
            actions,
            clock(),
          );
          if (!authorizedAt(clock())) throw new AuthorizationError('DENIED');
          const plannedCount = changes.length;
          let validated = false;
          const validateCounts: ValidateCounts = (counts) => {
            requireValue(
              Array.isArray(counts) &&
                counts.length === plannedCount &&
                [...counts].every((count) => count === 1),
              'Invalid affected-row counts',
            );
            validated = true;
          };
          const outcome = await store.commit(
            {
              boundary: cmd.boundary,
              expectedRevision,
              receipt: { ...receipt, id },
              audit: cmd,
              changes,
            },
            validateCounts,
          );
          if (outcome.status === 'committed') {
            requireValue(validated, 'Missing transaction validation');
            validateCounts(outcome.affectedRows);
            return receipt;
          }
          if (outcome.status === 'row-conflict')
            throw new AuthorizationError(
              'INVALID_CHANGE',
              'Exact row conflict',
            );
          throw new AuthorizationError(
            outcome.status === 'receipt-exists'
              ? 'COMMAND_CONFLICT'
              : 'REVISION_CONFLICT',
          );
        } catch (error) {
          if (error instanceof InconsistentRevision) continue;
          if (
            error instanceof AuthorizationError &&
            (error.code === 'REVISION_CONFLICT' ||
              error.code === 'COMMAND_CONFLICT')
          ) {
            const current = await store.readReceipt(cmd.boundary, id);
            if (current?.receipt)
              return verifyReceipt(current.receipt, fingerprint);
          }
          throw error;
        }
      }
      const current = await store.readReceipt(cmd.boundary, id);
      if (current?.receipt) return verifyReceipt(current.receipt, fingerprint);
      throw new AuthorizationError('REVISION_CONFLICT');
    },
  };
}
export function initialPolicy(owner: string, roles: Role[] = []): Snapshot {
  requireValue(owner.length > 0, 'Missing owner');
  return {
    revision: 0,
    owners: [owner],
    members: [owner],
    roles: structuredClone(roles),
    groupIds: [],
    groups: [],
    assignments: [],
    scopes: [],
  };
}

export function normalizedRoles(roles: Role[]): Role[] {
  return roles
    .map(({ id, actions }) => ({ id, actions: [...new Set(actions)].sort() }))
    .sort((a, b) => (a.id === b.id ? 0 : a.id < b.id ? -1 : 1));
}

export const Authorization = {
  flat({
    store,
    authority,
    roles,
  }: {
    store: AuthorizationStore;
    authority: string;
    roles: Record<string, string[]>;
  }) {
    const boundary = { authority, tenant: 'root' };
    const configured = normalizedRoles(
      Object.entries(roles).map(([id, actions]) => ({ id, actions })),
    );
    const core = createAuthorization({
      store,
      clock: Date.now,
      catalog: Object.values(roles).flat(),
    });
    async function mutate(
      actor: string,
      change: Change,
      key = crypto.randomUUID() as string,
    ) {
      for (let attempt = 0; ; attempt++) {
        const snapshot = await store.readDecision(boundary, actor);
        if (!snapshot) throw new AuthorizationError('UNKNOWN_BOUNDARY');
        try {
          return await core.execute(
            { actor, boundary, change },
            snapshot.revision,
            key,
          );
        } catch (e) {
          if (
            !(e instanceof AuthorizationError) ||
            e.code !== 'REVISION_CONFLICT' ||
            attempt >= 2
          )
            throw e;
        }
      }
    }
    return {
      syncRoles: (actor: string, key?: string) =>
        mutate(actor, { kind: 'syncRoles', roles: configured }, key),
      async assign(actor: string, account: string, role: string, key?: string) {
        requireValue(
          configured.some((r) => r.id === role),
          'Unknown role',
        );
        return mutate(
          actor,
          {
            kind: 'flatGrant',
            account,
            roleId: role,
            configured,
          },
          key,
        );
      },
      revoke: (actor: string, account: string, role: string, key?: string) =>
        mutate(
          actor,
          {
            kind: 'revoke',
            assignment: { role, subject: { kind: 'account', id: account } },
          },
          key,
        ),
      async check(account: string, action: string) {
        const view = await store.readDecision(
          boundary,
          account,
          undefined,
          action,
        );
        const known =
          view?.storedAction ||
          Object.values(management).some((a) => a === action);
        return {
          allowed:
            !!view &&
            !!known &&
            permits(view, account, undefined, action, Date.now()),
          revision: view?.revision ?? null,
        };
      },
    };
  },
};
export { MemoryAuthorizationStore } from './memory.js';
