import { expect, it } from '@jest/globals';
import {
  createAuthorization,
  initialPolicy,
  MemoryAuthorizationStore,
  Authorization,
} from '../index.js';
import type { Snapshot, Command } from '../index.js';

function delegateFixture() {
  const s = initialPolicy('owner', [
    { id: 'members', actions: ['authz.members', 'authz.groups'] },
    { id: 'admin', actions: ['authz.assignments', 'x', 'y'] },
    { id: 'rx', actions: ['authz.assignments', 'x'] },
    { id: 'x', actions: ['x'] },
  ]);
  s.members.push('d', 'victim');
  s.scopes.push({ id: 'P' }, { id: 'C', parent: 'P' });
  s.groupIds.push('g');
  s.groups.push(
    { account: 'victim', group: 'g' },
    { account: 'owner', group: 'g' },
  );
  s.assignments.push(
    { subject: { kind: 'account', id: 'd' }, role: 'members' },
    {
      subject: { kind: 'account', id: 'd' },
      role: 'rx',
      scope: 'P',
      expiresAt: 100,
    },
    { subject: { kind: 'group', id: 'g' }, role: 'admin', scope: 'P' },
  );
  return s;
}

it('enforces scoped delegation across ancestors and at expiry', async () => {
  const boundary = { authority: 'a', tenant: 't' };
  const run = async (change: any, now = 1, extra?: (s: Snapshot) => void) => {
    const s = delegateFixture();
    extra?.(s);
    const store = new MemoryAuthorizationStore([{ boundary, snapshot: s }]);
    const api = createAuthorization({
      store,
      clock: () => now,
      catalog: ['x', 'y'],
    });
    try {
      await api.execute({ boundary, actor: 'd', change }, 0, 'k');
      return 'OK';
    } catch (e: any) {
      return e.code;
    }
  };
  // unlink owner from group
  expect(
    await run({ kind: 'group', account: 'owner', group: 'g', enabled: false }),
  ).toBe('DENIED');
  // unlink victim from g (loses admin@P incl y)
  expect(
    await run({ kind: 'group', account: 'victim', group: 'g', enabled: false }),
  ).toBe('DENIED');
  // revoke group admin grant with caller-faked role? role is admin - needs y
  expect(
    await run({
      kind: 'revoke',
      assignment: {
        subject: { kind: 'group', id: 'g' },
        role: 'admin',
        scope: 'P',
      },
    }),
  ).toBe('DENIED');
  // victim has x@P forever; d holds rx@P until 100 -> cannot shorten/revoke
  const xForever = (s: Snapshot) =>
    s.assignments.push({
      subject: { kind: 'account', id: 'victim' },
      role: 'x',
      scope: 'P',
    });
  expect(
    await run(
      {
        kind: 'revoke',
        assignment: {
          subject: { kind: 'account', id: 'victim' },
          role: 'x',
          scope: 'P',
          expiresAt: 1,
        },
      },
      1,
      xForever,
    ),
  ).toBe('DENIED');
  expect(
    await run(
      {
        kind: 'assign',
        assignment: {
          subject: { kind: 'account', id: 'victim' },
          role: 'x',
          scope: 'P',
          expiresAt: 50,
        },
      },
      1,
      xForever,
    ),
  ).toBe('DENIED');
  // x until 100 -> can revoke
  const x100 = (s: Snapshot) =>
    s.assignments.push({
      subject: { kind: 'account', id: 'victim' },
      role: 'x',
      scope: 'P',
      expiresAt: 100,
    });
  expect(
    await run(
      {
        kind: 'revoke',
        assignment: {
          subject: { kind: 'account', id: 'victim' },
          role: 'x',
          scope: 'P',
        },
      },
      1,
      x100,
    ),
  ).toBe('OK');
  // same at the deadline itself -> denied
  expect(
    await run(
      {
        kind: 'revoke',
        assignment: {
          subject: { kind: 'account', id: 'victim' },
          role: 'x',
          scope: 'P',
        },
      },
      100,
      x100,
    ),
  ).toBe('DENIED');
  // grant at root while holding only at P
  expect(
    await run({
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: 'victim' },
        role: 'x',
        expiresAt: 50,
      },
    }),
  ).toBe('DENIED');
  // grant forever while holding until 100
  expect(
    await run({
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: 'victim' },
        role: 'x',
        scope: 'C',
      },
    }),
  ).toBe('DENIED');
  expect(
    await run({
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: 'victim' },
        role: 'x',
        scope: 'C',
        expiresAt: 100,
      },
    }),
  ).toBe('OK');
  expect(
    await run({
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: 'victim' },
        role: 'x',
        scope: 'C',
        expiresAt: 101,
      },
    }),
  ).toBe('DENIED');
  // escalate: grant admin (has y)
  expect(
    await run({
      kind: 'assign',
      assignment: {
        subject: { kind: 'account', id: 'victim' },
        role: 'admin',
        scope: 'C',
        expiresAt: 50,
      },
    }),
  ).toBe('DENIED');
  // member removal: victim with only x@C until 100 and no groups -> allowed
  const onlyX = (s: Snapshot) => {
    s.groups = s.groups.filter((g) => g.account !== 'victim');
    s.assignments.push({
      subject: { kind: 'account', id: 'victim' },
      role: 'x',
      scope: 'C',
      expiresAt: 100,
    });
  };
  expect(
    await run({ kind: 'member', account: 'victim', enabled: false }, 1, onlyX),
  ).toBe('OK');
  // member removal with group-derived loss -> denied
  expect(await run({ kind: 'member', account: 'victim', enabled: false })).toBe(
    'DENIED',
  );
  // member admission / group link add / role edits / deletes -> denied
  for (const c of [
    { kind: 'member', account: 'z', enabled: true },
    { kind: 'group', account: 'd', group: 'g', enabled: true },
    { kind: 'deleteGroup', group: 'g' },
    { kind: 'owner', account: 'd', enabled: true },
  ])
    expect(await run(c)).toBe('DENIED');
  // owner removal of self as last owner
  const s = delegateFixture();
  const store = new MemoryAuthorizationStore([{ boundary, snapshot: s }]);
  const api = createAuthorization({ store, clock: () => 1, catalog: ['x'] });
  await expect(
    api.execute(
      {
        boundary,
        actor: 'owner',
        change: { kind: 'member', account: 'owner', enabled: false },
      },
      0,
      'a',
    ),
  ).rejects.toMatchObject({ code: 'INVALID_CHANGE' });
});

it('denies malformed paths and unknown actions even for owners', async () => {
  const boundary = { authority: 'a', tenant: 't' };
  const s = initialPolicy('o', [{ id: 'r', actions: ['x'] }]);
  s.scopes.push(
    { id: 'a', parent: 'b' },
    { id: 'b', parent: 'a' },
    { id: 'm', parent: 'gone' },
  );
  const store = new MemoryAuthorizationStore([{ boundary, snapshot: s }]);
  const api = createAuthorization({ store, clock: () => 1, catalog: ['x'] });
  for (const scope of ['a', 'm', 'nope'])
    expect(
      (await api.check({ boundary, account: 'o', action: 'x', scope })).allowed,
    ).toBe(false);
  expect(
    (await api.check({ boundary, account: 'o', action: 'zzz' })).allowed,
  ).toBe(false);
  expect(
    await api.check({
      boundary: { authority: 'a', tenant: 'u' },
      account: 'o',
      action: 'x',
    }),
  ).toEqual({ allowed: false, revision: null });
});

it('replays matching grants and keeps role drift explicit', async () => {
  const boundary = { authority: 'office', tenant: 'root' };
  const store = new MemoryAuthorizationStore([
    { boundary, snapshot: initialPolicy('admin') },
  ]);
  const v1 = Authorization.flat({
    store,
    authority: 'office',
    roles: { reader: ['b', 'a', 'a'] },
  });
  await v1.syncRoles('admin');
  const v1b = Authorization.flat({
    store,
    authority: 'office',
    roles: { reader: ['a', 'b'] },
  });
  await v1b.assign('admin', 'e', 'reader', 'k1');
  // same key same payload
  const r = await v1b.assign('admin', 'e', 'reader', 'k1');
  expect(r.revision).toBe(2);
  await expect(v1b.assign('admin', 'f', 'reader', 'k1')).rejects.toMatchObject({
    code: 'COMMAND_CONFLICT',
  });
  const v2 = Authorization.flat({
    store,
    authority: 'office',
    roles: { reader: ['a', 'b', 'c'] },
  });
  await expect(v2.assign('admin', 'g', 'reader')).rejects.toMatchObject({
    code: 'ROLE_OUT_OF_DATE',
  });
  expect((await v2.check('e', 'c')).allowed).toBe(false);
  expect((await v2.check('admin', 'c')).allowed).toBe(false);
  expect((await v2.check('e', 'a')).allowed).toBe(true);
  // Only an owner can synchronize the stored roles.
  const v1c = Authorization.flat({
    store,
    authority: 'office',
    roles: { reader: ['a', 'b'] },
  });
  await expect(v1c.syncRoles('e')).rejects.toMatchObject({ code: 'DENIED' });
});

it('rejects absent and empty target roles for a delegate', async () => {
  const snapshot = delegateFixture();
  const boundary = { authority: 'community', tenant: 'club' };
  snapshot.roles.push({ id: 'empty', actions: [] });
  const api = createAuthorization({
    store: new MemoryAuthorizationStore([{ boundary, snapshot }]),
    catalog: ['x'],
    clock: () => 1,
  });
  for (const role of ['empty', 'missing']) {
    await expect(
      api.execute(
        {
          actor: 'd',
          boundary,
          change: {
            kind: 'assign',
            assignment: {
              subject: { kind: 'account', id: 'victim' },
              scope: 'P',
              role,
              expiresAt: 5,
            },
          },
        },
        0,
        'test',
      ),
    ).rejects.toMatchObject({
      code: role === 'missing' ? 'INVALID_CHANGE' : 'DENIED',
    });
  }
});

it('sync and assignment receipts survive role order changes; duplicate definitions fail atomically', async () => {
  const boundary = { authority: 'office', tenant: 'root' };
  const store = new MemoryAuthorizationStore([
    { boundary, snapshot: initialPolicy('owner') },
  ]);
  const flat = (roles: Record<string, string[]>) =>
    Authorization.flat({ authority: 'office', store, roles });
  const a = flat({ b: ['read'], a: ['read'] });
  const b = flat({ a: ['read'], b: ['read'] });
  expect(await a.syncRoles('owner', 'sync')).toEqual(
    await b.syncRoles('owner', 'sync'),
  );
  expect(await a.assign('owner', 'user', 'a', 'grant')).toEqual(
    await b.assign('owner', 'user', 'a', 'grant'),
  );
  const api = createAuthorization({ store, catalog: ['read'], clock: () => 1 });
  const role = { id: 'a', actions: ['read'] };
  await expect(
    api.execute(
      {
        actor: 'owner',
        boundary,
        change: { kind: 'syncRoles', roles: [role, role] },
      },
      2,
      'duplicate',
    ),
  ).rejects.toMatchObject({ code: 'INVALID_CHANGE' });
  await api.execute(
    { actor: 'owner', boundary, change: { kind: 'role', role } },
    2,
    'edit',
  );
  await api.execute(
    {
      actor: 'owner',
      boundary,
      change: { kind: 'owner', account: 'user', enabled: true },
    },
    3,
    'owner',
  );
  await expect(a.assign('owner', 'user', 'absent')).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
  });
});

it('bounds retries on a stale decision and reports an absent boundary', async () => {
  const boundary = { authority: 'office', tenant: 'root' };
  let attempts = 0;
  class HotStore extends MemoryAuthorizationStore {
    async commit() {
      attempts++;
      return { status: 'revision-conflict' } as const;
    }
  }
  const store = new HotStore([{ boundary, snapshot: initialPolicy('admin') }]);
  const flat = Authorization.flat({ store, authority: 'office', roles: {} });
  await expect(flat.syncRoles('admin')).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  expect(attempts).toBe(3);
  expect(await store.readAudit(boundary)).toEqual({ revision: 0, audit: [] });
  const missing = Authorization.flat({
    store,
    authority: 'missing',
    roles: {},
  });
  expect(await missing.check('admin', 'any')).toEqual({
    allowed: false,
    revision: null,
  });
  await expect(missing.syncRoles('admin')).rejects.toMatchObject({
    code: 'UNKNOWN_BOUNDARY',
  });
});

it('core refuses stale, malformed or orphaned commands before any commit', async () => {
  const snapshot = delegateFixture();
  const boundary = { authority: 'service', tenant: 'org' };
  snapshot.assignments.push({
    subject: { kind: 'account', id: 'victim' },
    role: 'missing',
  });
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const api = createAuthorization({
    store,
    clock: () => 1,
    catalog: ['x', 'y'],
  });
  const cmd: Command = {
    boundary,
    actor: 'd',
    change: { kind: 'member', account: 'victim', enabled: false },
  };
  await expect(api.execute(cmd, 0, 'cmd')).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
  });
  const owner = { ...cmd, actor: 'owner' };
  await expect(
    api.execute(
      { ...owner, boundary: { ...boundary, tenant: 'missing' } },
      0,
      'cmd',
    ),
  ).rejects.toMatchObject({ code: 'UNKNOWN_BOUNDARY' });
  await expect(api.execute(owner, 1, 'cmd')).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  await expect(
    api.execute(
      {
        ...owner,
        change: { kind: 'unsupported' } as unknown as Command['change'],
      },
      0,
      'cmd',
    ),
  ).rejects.toMatchObject({ code: 'INVALID_CHANGE' });
  expect((await store.readDecision(boundary, 'victim'))?.revision).toBe(0);
  expect((await store.readDecision(boundary, 'victim'))?.active).toBe(true);
});
