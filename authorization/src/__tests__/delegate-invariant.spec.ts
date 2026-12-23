import { expect, it } from '@jest/globals';
import {
  AuthorizationError,
  createAuthorization,
  initialPolicy,
  MemoryAuthorizationStore,
} from '../index.js';
import type {
  Assignment,
  Boundary,
  Change,
  Snapshot,
  Subject,
} from '../index.js';

const boundary: Boundary = { authority: 'invariant', tenant: 'guild' };
const accounts = ['owner', 'delegate', 'alice', 'bob', 'charlie', 'absent'];
const groups = ['team', 'club', 'unused', 'missing-group'];
const scopeIds = ['parent', 'child', 'sibling', 'new-scope', 'missing-scope'];
const roleIds = ['manager', 'read', 'write', 'both', 'empty', 'missing-role'];
const actions = [
  'read',
  'write',
  'authz.assignments',
  'authz.members',
  'authz.groups',
  'authz.scopes',
  'authz.roles',
  'authz.owners',
];
const expiries = [undefined, 1, 2, 4, 7, 10];

function generator(seed: number) {
  let state = seed;
  return <T>(values: readonly T[]): T => {
    // xorshift32 gives a reproducible stream independently of Math.random.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return values[(state >>> 0) % values.length];
  };
}

function identity(grant: Assignment) {
  return JSON.stringify([
    grant.subject.kind,
    grant.subject.id,
    grant.role,
    grant.scope,
  ]);
}

function fixture(pick: ReturnType<typeof generator>) {
  const snapshot = initialPolicy('owner', [
    {
      id: 'manager',
      actions: [
        'authz.members',
        'authz.groups',
        'authz.assignments',
        'authz.scopes',
      ],
    },
    { id: 'read', actions: ['read'] },
    { id: 'write', actions: ['write'] },
    { id: 'both', actions: ['read', 'write'] },
    { id: 'empty', actions: [] },
  ]);
  snapshot.members.push('delegate', 'alice', 'bob', 'charlie');
  snapshot.groupIds.push('team', 'club');
  snapshot.scopes.push(
    { id: 'parent' },
    { id: 'child', parent: 'parent' },
    { id: 'sibling' },
  );
  snapshot.groups.push(
    { group: 'team', account: 'alice' },
    { group: 'club', account: 'delegate' },
  );
  const delegate: Subject = { kind: 'account', id: 'delegate' };
  const guaranteed: Assignment[] = [
    { subject: delegate, role: 'manager' },
    { subject: delegate, role: 'read', scope: 'parent', expiresAt: 7 },
    {
      subject: delegate,
      role: 'write',
      scope: pick([undefined, 'parent', 'sibling']),
      expiresAt: pick([undefined, 4, 7]),
    },
  ];
  const assignments = new Map(
    guaranteed.map((grant) => [identity(grant), grant]),
  );
  for (let i = 0; i < 10; i++) {
    const subject = pick<Subject>([
      { kind: 'account', id: pick(['bob', 'charlie']) },
      { kind: 'group', id: pick(['team', 'club']) },
    ]);
    const grant = {
      subject,
      role: pick(['read', 'write', 'both', 'empty']),
      scope: pick([undefined, 'parent', 'child', 'sibling']),
      expiresAt: pick(expiries),
    };
    assignments.set(identity(grant), grant);
  }
  snapshot.assignments = [...assignments.values()];
  return snapshot;
}

function randomChange(
  pick: ReturnType<typeof generator>,
  step: number,
): Change {
  if (step === 0)
    return {
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: 'alice' },
        role: 'read',
        scope: 'child',
        expiresAt: 7,
      },
    };
  if (step === 1) return { kind: 'owner', account: 'delegate', enabled: true };
  const account = pick([
    'alice',
    'bob',
    'charlie',
    'delegate',
    'owner',
    'absent',
  ]);
  const group = pick(groups);
  const assignment: Assignment = {
    subject: pick([
      { kind: 'account', id: account },
      { kind: 'group', id: group },
    ] as Subject[]),
    role: pick([
      'read',
      'read',
      'write',
      'both',
      'manager',
      'empty',
      'missing-role',
    ]),
    scope: pick([
      undefined,
      'parent',
      'child',
      'sibling',
      'new-scope',
      'missing-scope',
    ]),
    expiresAt: pick(expiries),
  };
  // More grant and revocation traffic ensures the property covers allowed and denied writes.
  const candidates: Change[] = [
    { kind: 'assign', assignment },
    { kind: 'assign', assignment },
    { kind: 'assign', assignment },
    { kind: 'revoke', assignment },
    { kind: 'revoke', assignment },
    {
      kind: 'member',
      account: pick(['alice', 'bob', 'charlie', 'owner', 'absent']),
      enabled: false,
    },
    { kind: 'group', account, group, enabled: false },
    { kind: 'group', account, group, enabled: true },
    { kind: 'member', account, enabled: true },
    { kind: 'owner', account, enabled: pick([true, false]) },
    { kind: 'createGroup', group: 'unused' },
    { kind: 'deleteGroup', group },
    { kind: 'scope', scope: { id: 'new-scope', parent: 'parent' } },
    { kind: 'deleteScope', scopeId: pick(scopeIds) },
    { kind: 'deleteRole', roleId: pick(roleIds) },
    { kind: 'syncRoles', roles: [] },
    { kind: 'flatGrant', configured: [], account, roleId: 'read' },
    { kind: 'role', role: { id: 'read', actions: ['read', 'write'] } },
  ];
  return pick(candidates);
}

function ownerChange(
  actor: string,
  stage: number,
  pick: ReturnType<typeof generator>,
): Change {
  const account = pick(['alice', 'bob', 'charlie']);
  const repairs: Change[] = [
    // Start by explicitly trying to demote the sole owner.
    { kind: 'owner', account: actor, enabled: false },
    { kind: 'member', account, enabled: true },
    {
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: account },
        role: 'both',
        scope: 'parent',
        expiresAt: pick(expiries),
      },
    },
    { kind: 'owner', account, enabled: true },
    { kind: 'owner', account: actor, enabled: false },
    { kind: 'group', group: 'team', account, enabled: true },
    { kind: 'deleteScope', scopeId: 'sibling' },
    { kind: 'deleteGroup', group: 'club' },
  ];
  return repairs[stage];
}

function ensure(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(detail);
}

/** Read every candidate row, including subjects that should be absent, through the public projections. */
async function observe(store: MemoryAuthorizationStore): Promise<Snapshot> {
  const [owners, roles, memberRows, groupRows, scopeRows] = await Promise.all([
    store.readOwners(boundary),
    store.readRoles(boundary),
    Promise.all(
      accounts.map((id) =>
        store.readSubject(boundary, { kind: 'account', id }),
      ),
    ),
    Promise.all(
      groups.map((id) => store.readSubject(boundary, { kind: 'group', id })),
    ),
    Promise.all(scopeIds.map((id) => store.readScope(boundary, id))),
  ]);
  ensure(owners && roles, 'boundary disappeared');
  const snapshot: Snapshot = {
    revision: owners.revision,
    owners: owners.owners,
    roles: roles.roles,
    members: [],
    groupIds: [],
    groups: [],
    scopes: [],
    assignments: [],
  };
  ensure(roles.revision === snapshot.revision, 'role catalog revision differs');
  for (const [ids, rows, kind] of [
    [accounts, memberRows, 'account'],
    [groups, groupRows, 'group'],
  ] as const) {
    for (const [i, id] of ids.entries()) {
      const row = rows[i];
      ensure(
        row && row.revision === snapshot.revision,
        'subject revision differs',
      );
      if (row.exists)
        (kind === 'account' ? snapshot.members : snapshot.groupIds).push(id);
      else
        ensure(
          row.assignments.length === 0 && row.links.length === 0,
          `orphan subject rows: ${kind}/${id}`,
        );
      for (const assignment of row.assignments) {
        ensure(
          assignment.subject.kind === kind && assignment.subject.id === id,
          'assignment returned for a different subject',
        );
        snapshot.assignments.push(assignment);
      }
      if (kind === 'account') snapshot.groups.push(...row.links);
    }
  }
  for (const row of scopeRows) {
    ensure(row && row.revision === snapshot.revision, 'scope revision differs');
    if (row.scope) snapshot.scopes.push(row.scope);
    else ensure(row.paths.length === 0 && !row.referenced, 'orphan scope rows');
  }
  for (const [i, group] of groups.entries()) {
    const linkKey = (link: { group: string; account: string }) =>
      JSON.stringify([link.group, link.account]);
    const viaAccount = snapshot.groups
      .filter((link) => link.group === group)
      .map(linkKey)
      .sort();
    const viaGroup = groupRows[i]!.links.map(linkKey).sort();
    ensure(
      JSON.stringify(viaAccount) === JSON.stringify(viaGroup),
      'group and account link projections disagree',
    );
  }
  // Validate independently of the adapter's closure construction.
  for (const row of scopeRows) {
    if (!row?.scope) continue;
    const expected = new Set<string>();
    let next = row.scope;
    let depth = 0;
    for (;;) {
      ensure(!expected.has(next.id), 'cyclic scope');
      expected.add(next.id);
      ensure(
        row.paths.some(
          (path) =>
            path.ancestor === next.id &&
            path.descendant === row.scope!.id &&
            path.depth === depth,
        ),
        'wrong or missing scope path',
      );
      if (next.parent === undefined) break;
      const ancestor = snapshot.scopes.find(
        (scope) => scope.id === next.parent,
      );
      ensure(ancestor, 'orphan scope parent');
      next = ancestor;
      depth++;
    }
    ensure(row.paths.length === expected.size, 'extra or duplicate scope path');
  }
  ensure(snapshot.owners.length >= 1, 'last owner removed');
  ensure(
    snapshot.owners.every((id) => snapshot.members.includes(id)),
    'owner without membership',
  );
  for (const link of snapshot.groups)
    ensure(
      snapshot.members.includes(link.account) &&
        snapshot.groupIds.includes(link.group),
      'orphan group link',
    );
  for (const assignment of snapshot.assignments) {
    ensure(
      (assignment.subject.kind === 'account'
        ? snapshot.members
        : snapshot.groupIds
      ).includes(assignment.subject.id),
      'orphan assignment subject',
    );
    ensure(
      snapshot.roles.some((role) => role.id === assignment.role),
      'orphan assignment role',
    );
    ensure(
      assignment.scope === undefined ||
        snapshot.scopes.some((scope) => scope.id === assignment.scope),
      'orphan assignment scope',
    );
  }
  ensure(
    new Set(snapshot.assignments.map(identity)).size ===
      snapshot.assignments.length,
    'duplicate assignment identities',
  );
  return snapshot;
}

/** Independent oracle: distribute each grant down the scope tree and to all recipients.
 * Each entitlement holds until the latest expiry of its contributing grants. */
function entitlements(snapshot: Snapshot) {
  const values = new Map<string, number>();
  const scopes = [undefined, ...snapshot.scopes.map((scope) => scope.id)];
  const recipients = (subject: Subject) =>
    subject.kind === 'account'
      ? [subject.id]
      : snapshot.groups
          .filter((link) => link.group === subject.id)
          .map((link) => link.account);
  function descendants(root: string | undefined) {
    if (root === undefined) return scopes;
    const result = [root];
    for (let cursor = 0; cursor < result.length; cursor++) {
      result.push(
        ...snapshot.scopes
          .filter((row) => row.parent === result[cursor])
          .map((row) => row.id),
      );
    }
    return result;
  }
  function set(
    account: string,
    scope: string | undefined,
    action: string,
    expiry: number,
  ) {
    const key = entitlementKey(account, scope, action);
    values.set(key, Math.max(expiry, values.get(key) ?? -Infinity));
  }
  for (const assignment of snapshot.assignments) {
    const role = snapshot.roles.find((row) => row.id === assignment.role)!;
    for (const recipient of recipients(assignment.subject)) {
      for (const scope of descendants(assignment.scope)) {
        for (const action of role.actions)
          set(recipient, scope, action, assignment.expiresAt ?? Infinity);
      }
    }
  }
  for (const owner of snapshot.owners) {
    for (const scope of scopes)
      for (const action of actions) set(owner, scope, action, Infinity);
  }
  return values;
}

function entitlementKey(
  account: string,
  scope: string | undefined,
  action: string,
) {
  return JSON.stringify([account, scope, action]);
}

function verifyDelta(
  before: Snapshot,
  after: Snapshot,
  now: number,
  change: Change,
) {
  const prior = entitlements(before);
  const next = entitlements(after);
  ensure(
    JSON.stringify(before.owners) === JSON.stringify(after.owners),
    'delegate modified owners',
  );
  ensure(
    JSON.stringify(before.roles) === JSON.stringify(after.roles),
    'delegate modified roles',
  );
  ensure(
    before.scopes.every((scope) =>
      after.scopes.some(
        (row) => row.id === scope.id && row.parent === scope.parent,
      ),
    ),
    'delegate removed or moved a scope',
  );
  const addedScopes = after.scopes.filter(
    (row) => !before.scopes.some((scope) => scope.id === row.id),
  );
  if (addedScopes.length) {
    ensure(
      change.kind === 'scope' &&
        addedScopes.length === 1 &&
        addedScopes[0].id === change.scope.id &&
        addedScopes[0].parent === change.scope.parent,
      'delegate added an unrequested scope',
    );
    // A new child inherits the old parent rights for all accounts. Compare its
    // exact inheritance before examining changes to existing scopes.
    for (const account of accounts)
      for (const action of actions) {
        ensure(
          next.get(entitlementKey(account, change.scope.id, action)) ===
            prior.get(entitlementKey(account, change.scope.parent, action)),
          'new scope changed inherited rights',
        );
      }
  }
  // Compare every pre-existing scope through its full lifetime.
  for (const scope of [undefined, ...before.scopes.map((row) => row.id)]) {
    for (const account of accounts) {
      for (const action of actions) {
        const key = entitlementKey(account, scope, action);
        const oldDeadline = prior.get(key) ?? -Infinity;
        const newDeadline = next.get(key) ?? -Infinity;
        const affectedUntil = Math.max(oldDeadline, newDeadline);
        if (oldDeadline === newDeadline || affectedUntil <= now) continue;
        const delegateDeadline =
          prior.get(entitlementKey('delegate', scope, action)) ?? -Infinity;
        ensure(
          delegateDeadline >= affectedUntil,
          `delegate changed ${account}/${scope ?? 'root'}/${action} past its own authority: old=${oldDeadline}, new=${newDeadline}, delegate=${delegateDeadline}, now=${now}`,
        );
      }
    }
  }
}

// 32 seeded, reproducible streams of 64 delegated commands (2,048 total)
// interleaved with 256 owner operations to exercise lifecycle and last-owner invariants.
it.each(Array.from({ length: 32 }, (_, i) => (i + 1) * 0x9e3779b1))(
  'preserves delegated authority and referential integrity for seed %i',
  async (seed) => {
    const pick = generator(seed);
    const store = new MemoryAuthorizationStore([
      { boundary, snapshot: fixture(pick) },
    ]);
    let now = 1;
    const api = createAuthorization({
      store,
      clock: () => now,
      catalog: ['read', 'write'],
    });
    let before = await observe(store);
    let accepted = 0;
    let denied = 0;
    let delegateStep = 0;
    for (let step = 0; step < 72; step++) {
      const stage = Math.floor(step / 9);
      now = 1 + stage;
      const isOwnerCommand = step % 9 === 8;
      const actor = isOwnerCommand ? before.owners[0] : 'delegate';
      const change = isOwnerCommand
        ? ownerChange(actor, stage, pick)
        : randomChange(pick, delegateStep++);
      const id = `cmd-${step}`;
      let successful = false;
      try {
        const receipt = await api.execute(
          { boundary, actor, change },
          before.revision,
          id,
        );
        ensure(
          receipt.revision === before.revision + 1,
          'bad receipt revision',
        );
        successful = true;
        if (!isOwnerCommand) accepted++;
      } catch (error) {
        ensure(
          error instanceof AuthorizationError,
          `unexpected error: ${String(error)}`,
        );
        ensure(
          ['DENIED', 'INVALID_CHANGE'].includes(error.code),
          `unexpected rejection: ${error.code}`,
        );
        if (!isOwnerCommand) denied++;
      }
      try {
        const after = await observe(store);
        const outcome = await store.readReceipt(boundary, id);
        if (isOwnerCommand && stage === 0)
          ensure(
            !successful && after.owners.length === 1,
            'last-owner removal should fail',
          );
        ensure(
          outcome?.revision === after.revision,
          'receipt projection revision differs',
        );
        if (successful) {
          ensure(
            after.revision === before.revision + 1 &&
              outcome.receipt?.revision === after.revision,
            'successful command missing durable receipt',
          );
          if (!isOwnerCommand) verifyDelta(before, after, now, change);
        } else {
          ensure(
            outcome.receipt === undefined,
            'denied command left a receipt',
          );
          ensure(
            JSON.stringify(after) === JSON.stringify(before),
            'denied command changed policy',
          );
        }
        before = after;
      } catch (error) {
        throw new Error(
          `seed=${seed}, step=${step}, actor=${actor}, change=${JSON.stringify(change)}: ${String(error)}`,
        );
      }
    }
    expect(accepted).toBeGreaterThan(0);
    expect(denied).toBeGreaterThan(0);
  },
  15_000,
);

// A role projection hides actions after its parent disappears. Reusing the ID
// exposes orphan actions even if no subject currently has an assignment.
it('recreating a role never revives actions of its former definition', async () => {
  const snapshot = initialPolicy('owner', [
    { id: 'temporary', actions: ['read', 'write'] },
  ]);
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const api = createAuthorization({
    store,
    clock: () => 1,
    catalog: ['read', 'write'],
  });
  const changes: Change[] = [
    { kind: 'deleteRole', roleId: 'temporary' },
    { kind: 'role', role: { id: 'temporary', actions: [] } },
  ];
  for (const [revision, change] of changes.entries())
    await api.execute(
      { boundary, actor: 'owner', change },
      revision,
      String(revision),
    );
  expect((await store.readRole(boundary, 'temporary'))?.role?.actions).toEqual(
    [],
  );
});
