import { expect, it } from '@jest/globals';
import {
  createAuthorization,
  initialPolicy,
  MemoryAuthorizationStore,
} from '../index.js';
import type { ValidateCounts, Commit, Command } from '../index.js';

const boundary = { authority: 'service', tenant: 'root' };
const initial = () => [{ boundary, snapshot: initialPolicy('owner') }];
const admit: Command = {
  actor: 'owner',
  boundary,
  change: { kind: 'member', account: 'member', enabled: true },
};

it('retries inconsistent actor and subject projections without rebasing the command', async () => {
  class Store extends MemoryAuthorizationStore {
    decisions = 0;
    subjects = 0;
    override async readDecision(
      ...args: Parameters<MemoryAuthorizationStore['readDecision']>
    ) {
      const view = await super.readDecision(...args);
      if (++this.decisions === 1 && view) return { ...view, revision: 1 };
      return view;
    }
    override async readSubject(
      ...args: Parameters<MemoryAuthorizationStore['readSubject']>
    ) {
      const view = await super.readSubject(...args);
      if (++this.subjects === 1) return undefined;
      return view;
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  const receipt = await api.execute(admit, 0, 'admit');
  expect(receipt.revision).toBe(1);
  expect(store.decisions).toBe(3);
  expect(store.subjects).toBe(2);
});

it('bounds inconsistent reads and leaves no stored receipt when all attempts disagree', async () => {
  class Store extends MemoryAuthorizationStore {
    attempts = 0;
    override async readSubject(
      ...args: Parameters<MemoryAuthorizationStore['readSubject']>
    ) {
      const view = await super.readSubject(...args);
      this.attempts++;
      return view && { ...view, revision: view.revision + 1 };
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  await expect(api.execute(admit, 0, 'admit')).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  expect(store.attempts).toBe(3);
  expect(await store.readReceipt(boundary, 'admit')).toEqual({
    revision: 0,
    receipt: undefined,
  });
});

it('replays a receipt created during the last inconsistent read', async () => {
  class Store extends MemoryAuthorizationStore {
    attempts = 0;
    override async readSubject(
      ...args: Parameters<MemoryAuthorizationStore['readSubject']>
    ) {
      const view = await super.readSubject(...args);
      const attempt = ++this.attempts;
      if (attempt === 3)
        await createAuthorization({
          store: this,
          clock: () => 1,
          catalog: [],
        }).execute(admit, 0, 'admit');
      return attempt <= 3 && view ? { ...view, revision: 1 } : view;
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  const receipt = await api.execute(admit, 0, 'admit');
  expect(receipt.revision).toBe(1);
  expect((await store.readReceipt(boundary, 'admit'))?.receipt).toEqual(
    receipt,
  );
});

it('rechecks grant expiry after collecting projections before dispatching commit', async () => {
  let now = 1;
  class Store extends MemoryAuthorizationStore {
    override async readSubject(
      ...args: Parameters<MemoryAuthorizationStore['readSubject']>
    ) {
      const view = await super.readSubject(...args);
      now = 5;
      return view;
    }
    override async commit(_input: Commit): Promise<never> {
      throw new Error('Expired command reached commit');
    }
  }
  const snapshot = initialPolicy('owner', [
    { id: 'manager', actions: ['authz.groups'] },
  ]);
  snapshot.members.push('delegate');
  snapshot.assignments.push({
    role: 'manager',
    subject: { kind: 'account', id: 'delegate' },
    expiresAt: 5,
  });
  const store = new Store([{ boundary, snapshot }]);
  const api = createAuthorization({ store, clock: () => now, catalog: [] });
  await expect(
    api.execute(
      {
        boundary,
        actor: 'delegate',
        change: { kind: 'createGroup', group: 'new' },
      },
      0,
      'create',
    ),
  ).rejects.toMatchObject({ code: 'DENIED' });
  expect(
    (await store.readSubject(boundary, { kind: 'group', id: 'new' }))?.exists,
  ).toBe(false);
});

it('handles same-key commit races by reading the winning fingerprint', async () => {
  const store = new MemoryAuthorizationStore(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  const first = await Promise.all([
    api.execute(admit, 0, 'same'),
    api.execute(admit, 0, 'same'),
  ]);
  expect(first[0]).toEqual(first[1]);
  const commands = [
    {
      ...admit,
      change: { kind: 'member', account: 'second', enabled: true } as const,
    },
    {
      ...admit,
      change: { kind: 'member', account: 'third', enabled: true } as const,
    },
  ];
  const outcomes = await Promise.allSettled(
    commands.map((cmd) => api.execute(cmd, 1, 'collision')),
  );
  expect(
    outcomes.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  const rejected = outcomes.find((result) => result.status === 'rejected');
  expect(rejected).toMatchObject({ reason: { code: 'COMMAND_CONFLICT' } });
});

it('rechecks displaced grant authority even when the management grant remains active', async () => {
  let now = 1;
  class Store extends MemoryAuthorizationStore {
    override async readDecision(
      ...args: Parameters<MemoryAuthorizationStore['readDecision']>
    ) {
      const view = await super.readDecision(...args);
      if (args[2] === 'scope') now = 5;
      return view;
    }
  }
  const snapshot = initialPolicy('owner', [
    { id: 'manager', actions: ['authz.members'] },
    { id: 'delegate', actions: ['authz.assignments', 'read'] },
    { id: 'reader', actions: ['read'] },
  ]);
  snapshot.members.push('delegate', 'target');
  snapshot.scopes.push({ id: 'scope' });
  const delegate = { kind: 'account' as const, id: 'delegate' };
  const target = { kind: 'account' as const, id: 'target' };
  snapshot.assignments.push(
    { role: 'manager', subject: delegate },
    { role: 'delegate', subject: delegate, scope: 'scope', expiresAt: 5 },
    { role: 'reader', subject: target, scope: 'scope', expiresAt: 5 },
  );
  const store = new Store([{ boundary, snapshot }]);
  const api = createAuthorization({
    store,
    clock: () => now,
    catalog: ['read'],
  });
  await expect(
    api.execute(
      {
        boundary,
        actor: 'delegate',
        change: { kind: 'member', account: 'target', enabled: false },
      },
      0,
      'remove',
    ),
  ).rejects.toMatchObject({ code: 'DENIED' });
  expect((await store.readSubject(boundary, target))?.exists).toBe(true);
  expect((await store.readReceipt(boundary, 'remove'))?.revision).toBe(0);
});

it('commits audit and receipts for no-ops without manufacturing row changes', async () => {
  class Store extends MemoryAuthorizationStore {
    commits: Commit[] = [];
    override async commit(input: Commit, validate?: ValidateCounts) {
      this.commits.push(structuredClone(input));
      return super.commit(input, validate);
    }
  }
  const snapshot = initialPolicy('owner', [
    { id: 'used', actions: ['read'] },
    { id: 'unused', actions: ['edit'] },
  ]);
  snapshot.members.push('member');
  snapshot.groupIds.push('group');
  snapshot.groups.push({ group: 'group', account: 'member' });
  const assignment = {
    role: 'used',
    subject: { kind: 'account' as const, id: 'member' },
  };
  snapshot.assignments.push(assignment);
  const store = new Store([{ boundary, snapshot }]);
  const api = createAuthorization({
    store,
    clock: () => 1,
    catalog: ['read', 'edit'],
  });
  const noops: Command['change'][] = [
    { kind: 'member', account: 'member', enabled: true },
    { kind: 'member', account: 'absent', enabled: false },
    { kind: 'owner', account: 'owner', enabled: true },
    { kind: 'group', account: 'member', group: 'group', enabled: true },
    { kind: 'assign', assignment },
    { kind: 'revoke', assignment: { ...assignment, role: 'unused' } },
  ];
  for (const [index, change] of noops.entries()) {
    const result = await api.execute(
      { boundary, actor: 'owner', change },
      index,
      `noop-${index}`,
    );
    expect(result.revision).toBe(index + 1);
    expect(store.commits[index].changes).toEqual([]);
    expect(store.commits[index].audit.change).toEqual(change);
  }
  const change = {
    kind: 'syncRoles' as const,
    roles: [{ id: 'used', actions: ['read'] }],
  };
  await api.execute({ boundary, actor: 'owner', change }, noops.length, 'sync');
  expect(store.commits.at(-1)?.changes).toEqual([
    {
      kind: 'roleAction',
      operation: 'delete',
      roleId: 'unused',
      action: 'edit',
    },
    { kind: 'role', operation: 'delete', roleId: 'unused' },
  ]);
  expect((await store.readRoles(boundary))?.roles).toEqual(change.roles);
});

it.each([
  { affectedRows: [] },
  { affectedRows: [0] },
  { affectedRows: [2] },
  { affectedRows: [1, 1] },
  { affectedRows: new Array<number>(1) },
  { affectedRows: undefined as unknown as number[] },
])(
  'rejects a successful commit report with invalid per-row counts $affectedRows',
  async ({ affectedRows }) => {
    class Store extends MemoryAuthorizationStore {
      override async commit(_input: Commit, validate?: ValidateCounts) {
        validate!(affectedRows);
        return { status: 'committed' as const, affectedRows };
      }
    }
    const store = new Store(initial());
    const api = createAuthorization({ store, clock: () => 1, catalog: [] });
    await expect(api.execute(admit, 0, 'admit')).rejects.toMatchObject({
      code: 'INVALID_CHANGE',
      message: 'Invalid affected-row counts',
    });
    expect((await store.readReceipt(boundary, 'admit'))?.revision).toBe(0);
  },
);

it('reports an exact row conflict without rebasing the caller revision', async () => {
  class Store extends MemoryAuthorizationStore {
    attempts = 0;
    override async commit(_input: Commit) {
      this.attempts++;
      return { status: 'row-conflict' as const, affectedRows: [0] };
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  await expect(api.execute(admit, 0, 'admit')).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
    message: 'Exact row conflict',
  });
  expect(store.attempts).toBe(1);
  expect((await store.readReceipt(boundary, 'admit'))?.revision).toBe(0);
});

it('plans exact old-row deletion before an assignment replacement and revoke', async () => {
  class Store extends MemoryAuthorizationStore {
    commits: Commit[] = [];
    override async commit(input: Commit, validate?: ValidateCounts) {
      this.commits.push(structuredClone(input));
      return super.commit(input, validate);
    }
  }
  const snapshot = initialPolicy('owner', [
    { id: 'reader', actions: ['read'] },
  ]);
  snapshot.members.push('member');
  snapshot.scopes.push({ id: 'scope' });
  const previous = {
    subject: { kind: 'account' as const, id: 'member' },
    role: 'reader',
    scope: 'scope',
    expiresAt: 10,
  };
  snapshot.assignments.push(previous);
  const store = new Store([{ boundary, snapshot }]);
  const api = createAuthorization({ store, clock: () => 1, catalog: ['read'] });
  const next = { ...previous, expiresAt: 20 };
  await api.execute(
    { boundary, actor: 'owner', change: { kind: 'assign', assignment: next } },
    0,
    'replace',
  );
  expect(store.commits[0].changes).toEqual([
    { kind: 'assignment', operation: 'delete', assignment: previous },
    { kind: 'assignment', operation: 'insert', assignment: next },
  ]);
  await api.execute(
    {
      boundary,
      actor: 'owner',
      change: { kind: 'revoke', assignment: previous },
    },
    1,
    'revoke',
  );
  expect(store.commits[1].changes).toEqual([
    { kind: 'assignment', operation: 'delete', assignment: next },
  ]);
  expect(
    (await store.readSubject(boundary, previous.subject))?.assignments,
  ).toEqual([]);
});

it('reports every blocking role name during synchronization and individual deletion', async () => {
  const roles = [
    { id: 'writer', actions: ['write'] },
    { id: 'reader', actions: ['read'] },
    { id: 'unused', actions: ['read'] },
  ];
  const snapshot = initialPolicy('owner', roles);
  snapshot.members.push('member');
  for (const role of roles.slice(0, 2))
    snapshot.assignments.push({
      role: role.id,
      subject: { kind: 'account', id: 'member' },
    });
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const api = createAuthorization({
    store,
    clock: () => 1,
    catalog: ['read', 'write'],
  });
  await expect(
    api.execute(
      {
        boundary,
        actor: 'owner',
        change: { kind: 'deleteRole', roleId: 'writer' },
      },
      0,
      'delete',
    ),
  ).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
    message: 'Role in use: writer',
  });
  await expect(
    api.execute(
      { boundary, actor: 'owner', change: { kind: 'syncRoles', roles: [] } },
      0,
      'sync',
    ),
  ).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
    message: 'Role in use: reader, writer',
  });
  expect(await store.readRoles(boundary)).toEqual({ revision: 0, roles });
  expect((await store.readReceipt(boundary, 'sync'))?.receipt).toBeUndefined();
});

it('checks reported counts against the dispatched plan even if the adapter mutates its input', async () => {
  class Store extends MemoryAuthorizationStore {
    override async commit(input: Commit, validate?: ValidateCounts) {
      input.changes.length = 0;
      return super.commit(input, validate);
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  await expect(api.execute(admit, 0, 'admit')).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
    message: 'Invalid affected-row counts',
  });
  expect(await store.readAudit(boundary)).toEqual({ revision: 0, audit: [] });
  expect((await store.readReceipt(boundary, 'admit'))?.receipt).toBeUndefined();
});

it('rejects a store that skips the transaction check even with plausible counts', async () => {
  class Store extends MemoryAuthorizationStore {
    override async commit() {
      return { status: 'committed' as const, affectedRows: [1] };
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  await expect(api.execute(admit, 0, 'admit')).rejects.toThrow(
    'Missing transaction validation',
  );
});

it('recovers the receipt when the adapter reports bad counts after publication', async () => {
  class Store extends MemoryAuthorizationStore {
    attempts = 0;
    override async commit(input: Commit, validate?: ValidateCounts) {
      this.attempts++;
      const result = await super.commit(input, validate);
      return { ...result, affectedRows: [0] };
    }
  }
  const store = new Store(initial());
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  await expect(api.execute(admit, 0, 'admit')).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
    message: 'Invalid affected-row counts',
  });
  const published = await store.readReceipt(boundary, 'admit');
  expect(published?.receipt?.revision).toBe(1);
  await expect(api.execute(admit, 0, 'admit')).resolves.toEqual(
    published?.receipt,
  );
  expect(store.attempts).toBe(1);
  expect(await store.readAudit(boundary)).toEqual({
    revision: 1,
    audit: [admit],
  });
});
