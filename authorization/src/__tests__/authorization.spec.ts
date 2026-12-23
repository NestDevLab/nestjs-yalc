import { expect, it } from '@jest/globals';
import {
  Authorization,
  createAuthorization,
  initialPolicy,
  MemoryAuthorizationStore,
} from '../index.js';
import type { Change, ValidateCounts, Commit } from '../index.js';

it('supports flat roles and preserves the last owner', async () => {
  const boundary = { authority: 'office', tenant: 'root' };
  const store = new MemoryAuthorizationStore([
    {
      boundary,
      snapshot: initialPolicy('admin', [{ id: 'reader', actions: ['read'] }]),
    },
  ]);
  const api = Authorization.flat({
    authority: 'office',
    store,
    roles: { reader: ['read'] },
  });
  await api.assign('admin', 'staff', 'reader', 'grant');
  expect(await api.check('staff', 'read')).toEqual({
    allowed: true,
    revision: 1,
  });
  await expect(
    api.assign('admin', 'other', 'reader', 'grant'),
  ).rejects.toMatchObject({ code: 'COMMAND_CONFLICT' });
  await api.revoke('admin', 'staff', 'reader');
  expect((await api.check('staff', 'read')).allowed).toBe(false);
  const core = createAuthorization({
    store,
    clock: Date.now,
    catalog: ['read'],
  });
  await expect(
    core.execute(
      {
        boundary,
        actor: 'admin',
        change: { kind: 'owner', account: 'admin', enabled: false },
      },
      2,
      'remove',
    ),
  ).rejects.toThrow('Last owner');
});

it.each([
  ['community', 'moderator', 'space', 'channel'],
  ['guild', 'rank', 'bank', 'tab'],
])(
  'isolates %s group assignments and enforces inheritance, expiry and revocation',
  async (tenant, role, parent, child) => {
    const boundary = { authority: 'domain', tenant };
    const store = new MemoryAuthorizationStore([
      {
        boundary,
        snapshot: initialPolicy('owner', [{ id: role, actions: ['read'] }]),
      },
    ]);
    let now = 1,
      revision = 0;
    const api = createAuthorization({
      store,
      clock: () => now,
      catalog: ['read'],
    });
    const write = (change: Change) =>
      api.execute(
        { boundary, actor: 'owner', change },
        revision,
        String(++revision),
      );
    await write({ kind: 'member', account: 'user', enabled: true });
    await write({ kind: 'scope', scope: { id: parent } });
    await write({ kind: 'scope', scope: { id: child, parent } });
    await write({ kind: 'createGroup', group: 'team' });
    await write({
      kind: 'group',
      account: 'user',
      group: 'team',
      enabled: true,
    });
    const assignment = {
      subject: { kind: 'group' as const, id: 'team' },
      role,
      scope: parent,
      expiresAt: 5,
    };
    await write({ kind: 'assign', assignment });
    const request = { boundary, account: 'user', scope: child, action: 'read' };
    expect((await api.check(request)).allowed).toBe(true);
    for (const override of [
      { scope: 'missing' },
      { account: 'inactive' },
      { action: 'unknown' },
      { boundary: { ...boundary, tenant: 'elsewhere' } },
      { boundary: { ...boundary, authority: 'elsewhere' } },
    ])
      expect((await api.check({ ...request, ...override })).allowed).toBe(
        false,
      );
    now = 5;
    expect((await api.check(request)).allowed).toBe(false);
    await write({
      kind: 'assign',
      assignment: { ...assignment, expiresAt: 10 },
    });
    await write({ kind: 'revoke', assignment });
    expect((await api.check(request)).allowed).toBe(false);
  },
);

it('bounds officer delegation by tab, permission and grant lifetime', async () => {
  const boundary = { authority: 'game', tenant: 'guild' };
  const seed = initialPolicy('owner', [
    { id: 'officer', actions: ['authz.assignments', 'withdraw'] },
    { id: 'banker', actions: ['withdraw'] },
    { id: 'leader', actions: ['promote'] },
  ]);
  seed.members.push('officer', 'ally');
  seed.scopes.push({ id: 'silver' }, { id: 'gold' });
  seed.assignments.push({
    subject: { kind: 'account', id: 'officer' },
    role: 'officer',
    scope: 'silver',
    expiresAt: 10,
  });
  const store = new MemoryAuthorizationStore([{ boundary, snapshot: seed }]);
  const api = createAuthorization({
    store,
    clock: () => 1,
    catalog: ['withdraw', 'promote'],
  });
  const grant = (
    scope: string,
    role: string,
    expiresAt: number,
    revision: number,
  ) =>
    api.execute(
      {
        boundary,
        actor: 'officer',
        change: {
          kind: 'assign',
          assignment: {
            subject: { kind: 'account', id: 'ally' },
            scope,
            role,
            expiresAt,
          },
        },
      },
      revision,
      JSON.stringify([scope, role, expiresAt]),
    );
  await grant('silver', 'banker', 10, 0);
  expect(
    await api.check({
      boundary,
      account: 'ally',
      scope: 'silver',
      action: 'withdraw',
    }),
  ).toEqual({ allowed: true, revision: 1 });
  for (const denied of [
    grant('gold', 'banker', 9, 1),
    grant('silver', 'leader', 9, 1),
    grant('silver', 'banker', 11, 1),
  ])
    await expect(denied).rejects.toMatchObject({ code: 'DENIED' });
});
it('fails closed on a malformed cyclic scope chain even for an owner', async () => {
  const boundary = { authority: 'service', tenant: 'one' };
  const seed = initialPolicy('admin');
  seed.scopes.push({ id: 'a', parent: 'b' }, { id: 'b', parent: 'a' });
  const api = createAuthorization({
    store: new MemoryAuthorizationStore([{ boundary, snapshot: seed }]),
    clock: Date.now,
    catalog: ['read'],
  });
  expect(
    await api.check({ boundary, account: 'admin', scope: 'a', action: 'read' }),
  ).toEqual({ allowed: false, revision: 0 });
});

/** Hold both callers immediately before CAS so they plan against the same revision. */
class RaceStore extends MemoryAuthorizationStore {
  private release!: () => void;
  private barrier = new Promise<void>((resolve) => {
    this.release = resolve;
  });
  private arrivals = 0;

  async commit(input: Commit, validate?: ValidateCounts) {
    if (++this.arrivals === 2) this.release();
    await this.barrier;
    return super.commit(input, validate);
  }
}

it.each([true, false])(
  'serializes concurrent receipt replay (matching payload: %p)',
  async (matching) => {
    const boundary = { authority: 'service', tenant: 'club' };
    const store = new RaceStore([
      { boundary, snapshot: initialPolicy('owner') },
    ]);
    const api = createAuthorization({ store, clock: () => 1, catalog: [] });
    const command = (account: string) => ({
      boundary,
      actor: 'owner',
      change: { kind: 'member' as const, account, enabled: true },
    });
    const outcomes = await Promise.allSettled([
      api.execute(command('member-a'), 0, 'same-id'),
      api.execute(command(matching ? 'member-a' : 'member-b'), 0, 'same-id'),
    ]);
    const stored = await store.readReceipt(boundary, 'same-id');
    expect(stored?.revision).toBe(1);
    const receipts = outcomes.filter(
      (outcome) => outcome.status === 'fulfilled',
    );
    expect(receipts).toHaveLength(matching ? 2 : 1);
    for (const receipt of receipts)
      expect(receipt.value).toEqual(stored?.receipt);
    if (!matching) {
      expect(
        outcomes.find((result) => result.status === 'rejected')?.reason,
      ).toMatchObject({ code: 'COMMAND_CONFLICT' });
    }
    expect((await store.readAudit(boundary))?.audit).toHaveLength(1);
    const active = await Promise.all(
      ['member-a', 'member-b'].map((account) =>
        store.readDecision(boundary, account),
      ),
    );
    expect(active.filter((decision) => decision?.active)).toHaveLength(1);
  },
);

it('prevents concurrent demotion of both remaining owners', async () => {
  const boundary = { authority: 'service', tenant: 'club' };
  const snapshot = initialPolicy('owner-a');
  snapshot.members.push('owner-b');
  snapshot.owners.push('owner-b');
  const store = new RaceStore([{ boundary, snapshot }]);
  const api = createAuthorization({ store, clock: () => 1, catalog: [] });
  const demote = (account: string, revision: number) =>
    api.execute(
      {
        boundary,
        actor: account,
        change: { kind: 'owner', account, enabled: false },
      },
      revision,
      account,
    );
  const outcomes = await Promise.allSettled([
    demote('owner-a', 0),
    demote('owner-b', 0),
  ]);
  expect(
    outcomes.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(
    outcomes.find((result) => result.status === 'rejected')?.reason,
  ).toMatchObject({ code: 'REVISION_CONFLICT' });
  const current = await store.readOwners(boundary);
  expect(current?.revision).toBe(1);
  expect(current?.owners).toHaveLength(1);
  await expect(demote(current!.owners[0], 1)).rejects.toMatchObject({
    code: 'INVALID_CHANGE',
  });
  expect(await store.readOwners(boundary)).toEqual(current);
  expect((await store.readAudit(boundary))?.audit).toHaveLength(1);
});

it('rejects delegated writes when authority expires during store reads', async () => {
  const boundary = { authority: 'service', tenant: 'club' };
  const snapshot = initialPolicy('owner', [
    { id: 'manager', actions: ['authz.assignments', 'read'] },
    { id: 'reader', actions: ['read'] },
  ]);
  snapshot.members.push('manager', 'target');
  snapshot.assignments.push({
    subject: { kind: 'account', id: 'manager' },
    role: 'manager',
    expiresAt: 5,
  });
  let now = 4;
  class DelayedStore extends MemoryAuthorizationStore {
    async readSubject(
      ...args: Parameters<MemoryAuthorizationStore['readSubject']>
    ) {
      const target = await super.readSubject(...args);
      now = 5;
      return target;
    }
  }
  const store = new DelayedStore([{ boundary, snapshot }]);
  const api = createAuthorization({
    store,
    clock: () => now,
    catalog: ['read'],
  });
  await expect(
    api.execute(
      {
        boundary,
        actor: 'manager',
        change: {
          kind: 'assign',
          assignment: {
            subject: { kind: 'account', id: 'target' },
            role: 'reader',
            expiresAt: 5,
          },
        },
      },
      0,
      'expired',
    ),
  ).rejects.toMatchObject({ code: 'DENIED' });
  expect(await store.readReceipt(boundary, 'expired')).toMatchObject({
    revision: 0,
  });
  expect(
    (await store.readReceipt(boundary, 'expired'))?.receipt,
  ).toBeUndefined();
  expect((await store.readAudit(boundary))?.audit).toEqual([]);
});
