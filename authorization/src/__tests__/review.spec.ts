import { expect, it } from '@jest/globals';
import {
  Authorization,
  createAuthorization,
  initialPolicy,
  MemoryAuthorizationStore,
} from '../index.js';
import type { Change, Commit, CommitResult, ValidateCounts } from '../index.js';

const boundary = { authority: 'community', tenant: 'root' };

it('an officer cannot revoke a leader grant', async () => {
  const seed = initialPolicy('admin', [
    { id: 'officer', actions: ['authz.assignments'] },
    { id: 'leader', actions: ['promote'] },
  ]);
  seed.members.push('officer', 'leader');
  for (const id of ['officer', 'leader'])
    seed.assignments.push({ role: id, subject: { kind: 'account', id } });
  const api = createAuthorization({
    store: new MemoryAuthorizationStore([{ boundary, snapshot: seed }]),
    clock: () => 1,
    catalog: ['promote'],
  });
  await expect(
    api.execute(
      {
        boundary,
        actor: 'officer',
        change: { kind: 'revoke', assignment: seed.assignments[1] },
      },
      0,
      'revoke',
    ),
  ).rejects.toMatchObject({ code: 'DENIED' });
});

it('widening the configured clerk role needs explicit owner sync', async () => {
  const snapshot = initialPolicy('admin', [{ id: 'clerk', actions: ['read'] }]);
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const api = Authorization.flat({
    authority: boundary.authority,
    store,
    roles: { clerk: ['read', 'edit'] },
  });
  await expect(api.assign('admin', 'staff', 'clerk')).rejects.toMatchObject({
    code: 'ROLE_OUT_OF_DATE',
  });
  await expect(api.syncRoles('staff')).rejects.toMatchObject({
    code: 'DENIED',
  });
  await api.syncRoles('admin');
  await api.assign('admin', 'staff', 'clerk');
  expect(await api.check('staff', 'edit')).toEqual({
    allowed: true,
    revision: 2,
  });
});

it('a delegate must cover the old grant lifetime and all lost direct and group grants', async () => {
  const snapshot = initialPolicy('owner', [
    {
      id: 'admin',
      actions: ['authz.members', 'authz.groups', 'authz.assignments', 'read'],
    },
    { id: 'reader', actions: ['read'] },
    { id: 'leader', actions: ['promote'] },
  ]);
  snapshot.members.push('officer', 'staff');
  snapshot.groupIds.push('team');
  snapshot.groups.push(
    { account: 'staff', group: 'team' },
    { account: 'owner', group: 'team' },
  );
  snapshot.scopes.push({ id: 'tab' });
  const direct = {
    subject: { kind: 'account' as const, id: 'staff' },
    role: 'reader',
    scope: 'tab',
    expiresAt: 20,
  };
  const team = {
    subject: { kind: 'group' as const, id: 'team' },
    role: 'leader',
    scope: 'tab',
  };
  snapshot.assignments.push(
    {
      subject: { kind: 'account', id: 'officer' },
      role: 'admin',
      expiresAt: 10,
    },
    direct,
    team,
  );
  const api = createAuthorization({
    store: new MemoryAuthorizationStore([{ boundary, snapshot }]),
    clock: () => 1,
    catalog: ['read', 'promote'],
  });
  let revision = 0;
  const write = async (actor: string, change: Change) => {
    const r = await api.execute(
      { boundary, actor, change },
      revision,
      crypto.randomUUID(),
    );
    revision = r.revision;
  };
  const membership = {
    kind: 'member' as const,
    account: 'staff',
    enabled: false,
  };
  const unlink = {
    kind: 'group' as const,
    group: 'team',
    account: 'staff',
    enabled: false,
  };
  for (const kind of ['assign', 'revoke'] as const)
    await expect(
      write('officer', { kind, assignment: { ...direct, expiresAt: 8 } }),
    ).rejects.toMatchObject({ code: 'DENIED' });
  for (const change of [
    membership,
    unlink,
    { ...unlink, account: 'owner' },
    { ...membership, account: 'owner' },
  ])
    await expect(write('officer', change)).rejects.toMatchObject({
      code: 'DENIED',
    });
  await write('owner', { kind: 'revoke', assignment: team });
  await write('officer', unlink);
  await expect(write('officer', membership)).rejects.toMatchObject({
    code: 'DENIED',
  });
  await write('owner', {
    kind: 'assign',
    assignment: { ...direct, expiresAt: 10 },
  });
  await write('officer', membership);
  expect(
    await api.check({
      boundary,
      account: 'staff',
      action: 'read',
      scope: 'tab',
    }),
  ).toEqual({ allowed: false, revision: 4 });
});

it('stored roles govern checks until sync, including config removals and reordered actions', async () => {
  const snapshot = initialPolicy('owner', [
    { id: 'clerk', actions: ['delete', 'read'] },
    { id: 'auditor', actions: ['audit'] },
  ]);
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const flat = (roles: Record<string, string[]>) =>
    Authorization.flat({ authority: boundary.authority, store, roles });
  await flat({ clerk: ['read', 'delete', 'read'], auditor: ['audit'] }).assign(
    'owner',
    'staff',
    'clerk',
  );
  const next = flat({ clerk: ['read'], auditor: ['audit'] });
  expect((await next.check('staff', 'delete')).allowed).toBe(true);
  await expect(
    next.assign('owner', 'someone', 'auditor'),
  ).rejects.toMatchObject({ code: 'ROLE_OUT_OF_DATE' });
  const first = await next.syncRoles('owner', 'sync');
  expect(await next.syncRoles('owner', 'sync')).toEqual(first);
  expect(await next.check('staff', 'delete')).toEqual({
    allowed: false,
    revision: 2,
  });
  await expect(flat({}).syncRoles('owner')).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
  });
});

it('group deletion cascades links and grants; referenced roles and scopes resist deletion', async () => {
  const snapshot = initialPolicy('owner', [
    { id: 'reader', actions: ['read'] },
    { id: 'officer', actions: ['authz.groups', 'authz.roles', 'authz.scopes'] },
  ]);
  snapshot.members.push('staff');
  snapshot.assignments.push({
    subject: { kind: 'account', id: 'staff' },
    role: 'officer',
  });
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const api = createAuthorization({ store, clock: () => 1, catalog: ['read'] });
  const write = async (change: Change, actor = 'owner') => {
    const view = await store.readDecision(boundary, actor);
    return api.execute(
      { change, actor, boundary },
      view!.revision,
      crypto.randomUUID(),
    );
  };
  const grant = {
    subject: { kind: 'group' as const, id: 'team' },
    role: 'reader',
    scope: 'tab',
  };
  await write({ kind: 'scope', scope: { id: 'bank' } });
  await write({ kind: 'scope', scope: { id: 'tab', parent: 'bank' } });
  await write({ kind: 'createGroup', group: 'team' });
  await write({
    kind: 'group',
    group: 'team',
    account: 'staff',
    enabled: true,
  });
  await write({ kind: 'assign', assignment: grant });
  for (const change of [
    { kind: 'deleteRole', roleId: 'reader' },
    { kind: 'deleteScope', scopeId: 'tab' },
    { kind: 'deleteScope', scopeId: 'bank' },
  ] as const)
    await expect(write(change)).rejects.toMatchObject({
      code: 'INVALID_CHANGE',
    });
  for (const change of [
    { kind: 'deleteRole', roleId: 'reader' },
    { kind: 'deleteScope', scopeId: 'tab' },
    { kind: 'deleteGroup', group: 'team' },
  ] as const)
    await expect(write(change, 'staff')).rejects.toMatchObject({
      code: 'DENIED',
    });
  await write({ kind: 'deleteGroup', group: 'team' });
  await expect(
    write({ kind: 'assign', assignment: grant }),
  ).rejects.toMatchObject({ code: 'INVALID_CHANGE' });
  await write({ kind: 'createGroup', group: 'team' });
  expect((await store.readDecision(boundary, 'staff', 'tab'))?.groups).toEqual(
    [],
  );
  await write({
    kind: 'group',
    group: 'team',
    account: 'staff',
    enabled: true,
  });
  expect(
    (
      await api.check({
        boundary,
        account: 'staff',
        scope: 'tab',
        action: 'read',
      })
    ).allowed,
  ).toBe(false);
  await write({ kind: 'deleteRole', roleId: 'reader' });
  await write({ kind: 'deleteScope', scopeId: 'tab' });
  await write({ kind: 'deleteScope', scopeId: 'bank' });
});

it('bounds distinct-scope and role reads while deleting every direct grant on member removal', async () => {
  const snapshot = initialPolicy('owner', [
    { id: 'manager', actions: ['authz.members', 'authz.assignments', 'read'] },
  ]);
  snapshot.members.push('manager', 'staff', 'colleague');
  snapshot.groupIds.push('team');
  snapshot.groups.push(
    { group: 'team', account: 'staff' },
    { group: 'team', account: 'colleague' },
  );
  snapshot.assignments.push({
    subject: { kind: 'account', id: 'manager' },
    role: 'manager',
  });
  const scopeCount = 12;
  const roleCount = 12;
  for (let i = 0; i < scopeCount; i++)
    snapshot.scopes.push({ id: `scope-${i}` });
  for (let i = 0; i < roleCount; i++)
    snapshot.roles.push({ id: `reader-${i}`, actions: ['read'] });
  const staff = { kind: 'account' as const, id: 'staff' };
  const grants = snapshot.scopes.flatMap((scope) =>
    snapshot.roles.slice(1).map((role, i) => ({
      subject: staff,
      scope: scope.id,
      role: role.id,
      expiresAt: i % 2 ? 10 : 1,
    })),
  );
  snapshot.assignments.push(...grants);
  const team = { kind: 'group' as const, id: 'team' };
  const inherited = { subject: team, role: 'reader-0' };
  snapshot.assignments.push(inherited);
  const calls = { decision: 0, role: 0, subject: 0, roles: 0 };
  let committed: Commit | undefined;
  let result: CommitResult | undefined;
  class CountingStore extends MemoryAuthorizationStore {
    async readDecision(
      ...args: Parameters<MemoryAuthorizationStore['readDecision']>
    ) {
      calls.decision++;
      return super.readDecision(...args);
    }
    async readRole(...args: Parameters<MemoryAuthorizationStore['readRole']>) {
      calls.role++;
      return super.readRole(...args);
    }
    async readSubject(
      ...args: Parameters<MemoryAuthorizationStore['readSubject']>
    ) {
      calls.subject++;
      return super.readSubject(...args);
    }
    async readRoles(
      ...args: Parameters<MemoryAuthorizationStore['readRoles']>
    ) {
      calls.roles++;
      return super.readRoles(...args);
    }
    async commit(input: Commit, validate?: ValidateCounts) {
      committed = structuredClone(input);
      result = await super.commit(input, validate);
      return result;
    }
  }
  const store = new CountingStore([{ boundary, snapshot }]);
  const api = createAuthorization({ store, clock: () => 2, catalog: ['read'] });
  await api.execute(
    {
      boundary,
      actor: 'manager',
      change: { kind: 'member', account: 'staff', enabled: false },
    },
    0,
    'remove',
  );
  expect(calls.decision).toBeLessThanOrEqual(scopeCount + 1);
  expect(calls.role).toBeLessThanOrEqual(roleCount);
  expect(calls.subject).toBeLessThanOrEqual(2);
  expect(calls.roles).toBe(0);
  const deletes = grants.map((assignment) => ({
    kind: 'assignment',
    operation: 'delete',
    assignment,
  }));
  expect(committed?.changes).toHaveLength(grants.length + 2);
  expect(committed?.changes.slice(0, -2)).toEqual(
    expect.arrayContaining(deletes),
  );
  expect(committed?.changes.slice(-2)).toEqual([
    {
      kind: 'link',
      operation: 'delete',
      link: { group: 'team', account: 'staff' },
    },
    { kind: 'member', operation: 'delete', account: 'staff' },
  ]);
  expect(result).toEqual({
    status: 'committed',
    affectedRows: Array(grants.length + 2).fill(1),
  });
  expect(await store.readSubject(boundary, staff)).toMatchObject({
    revision: 1,
    exists: false,
    links: [],
    assignments: [],
  });
  expect(await store.readSubject(boundary, team)).toMatchObject({
    revision: 1,
    exists: true,
    links: [{ group: 'team', account: 'colleague' }],
    assignments: [inherited],
  });
});
