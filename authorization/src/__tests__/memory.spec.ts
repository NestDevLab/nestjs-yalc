import { expect, it } from '@jest/globals';
import { initialPolicy, MemoryAuthorizationStore } from '../core/index.js';
import type { Commit, RowChange, Snapshot } from '../core/index.js';

const boundary = { authority: 'service', tenant: 'organization' };
const commit: Commit = {
  boundary,
  expectedRevision: 0,
  receipt: { id: 'command', fingerprint: 'fingerprint', revision: 1 },
  audit: {
    boundary,
    actor: 'admin',
    change: { kind: 'member', account: 'member', enabled: true },
  },
  changes: [{ kind: 'member', account: 'member', operation: 'insert' }],
};

it('rejects a commit to a missing boundary without affecting an existing boundary', async () => {
  const store = new MemoryAuthorizationStore([
    { boundary, snapshot: initialPolicy('admin') },
  ]);
  const absent = { ...boundary, tenant: 'missing' };
  await expect(
    store.commit({
      ...commit,
      boundary: absent,
      audit: { ...commit.audit, boundary: absent },
    }),
  ).rejects.toMatchObject({ code: 'UNKNOWN_BOUNDARY' });
  expect(await store.readAudit(absent)).toBeUndefined();
  expect(await store.readAudit(boundary)).toEqual({ revision: 0, audit: [] });
  expect(await store.readReceipt(boundary, commit.receipt.id)).toEqual({
    revision: 0,
    receipt: undefined,
  });
  expect(
    (await store.readSubject(boundary, { kind: 'account', id: 'member' }))
      ?.exists,
  ).toBe(false);
});

it('owns the stored rows, receipts and audit independently of caller objects', async () => {
  const snapshot = initialPolicy('admin', [
    { id: 'reader', actions: ['read'] },
  ]);
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  snapshot.roles[0].actions.push('edit');
  const input = structuredClone(commit);
  await expect(store.commit(input)).resolves.toEqual({
    status: 'committed',
    affectedRows: [1],
  });
  input.receipt.fingerprint = 'altered';
  input.audit.actor = 'altered';
  const receipt = await store.readReceipt(boundary, commit.receipt.id);
  const audit = await store.readAudit(boundary);
  const roles = await store.readRoles(boundary);
  receipt!.receipt!.fingerprint = 'altered again';
  audit!.audit[0].actor = 'altered again';
  roles!.roles[0].actions.push('altered');
  expect(await store.readReceipt(boundary, commit.receipt.id)).toEqual({
    revision: 1,
    receipt: { revision: 1, fingerprint: 'fingerprint' },
  });
  expect(await store.readAudit(boundary)).toEqual({
    revision: 1,
    audit: [commit.audit],
  });
  expect(await store.readRoles(boundary)).toEqual({
    revision: 1,
    roles: [{ id: 'reader', actions: ['read'] }],
  });
});

function fixture(): Snapshot {
  const snapshot = initialPolicy('admin', [
    { id: 'reader', actions: ['read'] },
  ]);
  snapshot.members.push('member');
  snapshot.groupIds.push('group');
  snapshot.groups.push({ group: 'group', account: 'member' });
  snapshot.scopes.push({ id: 'parent' }, { id: 'child', parent: 'parent' });
  snapshot.assignments.push(
    { subject: { kind: 'account', id: 'member' }, role: 'reader' },
    {
      subject: { kind: 'group', id: 'group' },
      role: 'reader',
      scope: 'child',
      expiresAt: 50,
    },
  );
  return snapshot;
}

const rows: [RowChange, RowChange][] = [
  [
    { kind: 'member', operation: 'delete', account: 'member' },
    { kind: 'member', operation: 'delete', account: 'missing' },
  ],
  [
    { kind: 'owner', operation: 'delete', account: 'admin' },
    { kind: 'owner', operation: 'delete', account: 'missing' },
  ],
  [
    { kind: 'group', operation: 'delete', group: 'group' },
    { kind: 'group', operation: 'delete', group: 'missing' },
  ],
  [
    {
      kind: 'link',
      operation: 'delete',
      link: { group: 'group', account: 'member' },
    },
    {
      kind: 'link',
      operation: 'delete',
      link: { group: 'group', account: 'missing' },
    },
  ],
  [
    { kind: 'role', operation: 'delete', roleId: 'reader' },
    { kind: 'role', operation: 'delete', roleId: 'missing' },
  ],
  [
    {
      kind: 'roleAction',
      operation: 'delete',
      roleId: 'reader',
      action: 'read',
    },
    {
      kind: 'roleAction',
      operation: 'delete',
      roleId: 'reader',
      action: 'missing',
    },
  ],
  [
    {
      kind: 'scope',
      operation: 'delete',
      scope: { id: 'child', parent: 'parent' },
    },
    {
      kind: 'scope',
      operation: 'delete',
      scope: { id: 'child', parent: 'missing' },
    },
  ],
  [
    {
      kind: 'scopePath',
      operation: 'delete',
      path: { ancestor: 'parent', descendant: 'child', depth: 1 },
    },
    {
      kind: 'scopePath',
      operation: 'delete',
      path: { ancestor: 'parent', descendant: 'child', depth: 2 },
    },
  ],
  [
    {
      kind: 'assignment',
      operation: 'delete',
      assignment: {
        subject: { kind: 'group', id: 'group' },
        role: 'reader',
        scope: 'child',
        expiresAt: 50,
      },
    },
    {
      kind: 'assignment',
      operation: 'delete',
      assignment: {
        subject: { kind: 'group', id: 'group' },
        role: 'reader',
        scope: 'child',
        expiresAt: 60,
      },
    },
  ],
];

it.each(rows)('requires exact rows for %p', async (existing, mismatch) => {
  const snapshot = fixture();
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const insert: RowChange = { ...existing, operation: 'insert' };
  const before = await store.readDecision(boundary, 'member', 'child', 'read');
  const original = await store.readSubject(boundary, {
    kind: 'account',
    id: 'member',
  });
  for (const change of [insert, mismatch]) {
    await expect(
      store.commit({ ...commit, changes: [change] }),
    ).resolves.toEqual({ status: 'row-conflict', affectedRows: [0] });
    expect(
      await store.readDecision(boundary, 'member', 'child', 'read'),
    ).toEqual(before);
    expect(
      await store.readSubject(boundary, { kind: 'account', id: 'member' }),
    ).toEqual(original);
    expect(await store.readAudit(boundary)).toEqual({ revision: 0, audit: [] });
    expect(await store.readReceipt(boundary, 'command')).toEqual({
      revision: 0,
      receipt: undefined,
    });
  }
  await expect(
    store.commit({ ...commit, changes: [existing, insert] }),
  ).resolves.toEqual({ status: 'committed', affectedRows: [1, 1] });
});

it('rolls back preceding rows and returns attempted counts when a delete matches multiple rows', async () => {
  const snapshot = fixture();
  snapshot.members.push('member');
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const insert: RowChange = {
    kind: 'member',
    operation: 'insert',
    account: 'new',
  };
  const duplicate: RowChange = {
    kind: 'member',
    operation: 'delete',
    account: 'member',
  };
  const trailing: RowChange = {
    kind: 'member',
    operation: 'insert',
    account: 'trailing',
  };
  await expect(
    store.commit({ ...commit, changes: [insert, duplicate, trailing] }),
  ).resolves.toEqual({ status: 'row-conflict', affectedRows: [1, 2] });
  for (const id of ['new', 'trailing']) {
    expect(
      (await store.readSubject(boundary, { kind: 'account', id }))?.exists,
    ).toBe(false);
  }
  expect(await store.readAudit(boundary)).toEqual({ revision: 0, audit: [] });
  expect(await store.readReceipt(boundary, 'command')).toEqual({
    revision: 0,
    receipt: undefined,
  });
  // The same key and revision can be committed after the failed transaction.
  await expect(store.commit({ ...commit, changes: [insert] })).resolves.toEqual(
    { status: 'committed', affectedRows: [1] },
  );
});

it('requires full-row identity and applies replacement rows in the supplied order', async () => {
  const snapshot = fixture();
  const store = new MemoryAuthorizationStore([{ boundary, snapshot }]);
  const rootGrant = {
    subject: { kind: 'account' as const, id: 'member' },
    role: 'reader',
    scope: undefined,
    expiresAt: undefined,
  };
  const updated = { ...rootGrant, expiresAt: 25 };
  const remove: RowChange = {
    kind: 'assignment',
    operation: 'delete',
    assignment: rootGrant,
  };
  const insert: RowChange = {
    kind: 'assignment',
    operation: 'insert',
    assignment: updated,
  };
  // Inserting the same key with different expiry cannot behave as an upsert.
  await expect(
    store.commit({ ...commit, changes: [insert, remove] }),
  ).resolves.toEqual({ status: 'row-conflict', affectedRows: [0] });
  // A finite expiry predicate cannot match the root grant's absent expiry.
  const wrongExpiry: RowChange = { ...insert, operation: 'delete' };
  const addMember: RowChange = {
    kind: 'member',
    operation: 'insert',
    account: 'new',
  };
  await expect(
    store.commit({ ...commit, changes: [addMember, wrongExpiry] }),
  ).resolves.toEqual({ status: 'row-conflict', affectedRows: [1, 0] });
  expect(
    (await store.readSubject(boundary, { kind: 'account', id: 'new' }))?.exists,
  ).toBe(false);
  expect(await store.readAudit(boundary)).toEqual({ revision: 0, audit: [] });
  expect(await store.readReceipt(boundary, 'command')).toEqual({
    revision: 0,
    receipt: undefined,
  });
  await expect(
    store.commit({
      ...commit,
      changes: [
        remove,
        insert,
        {
          kind: 'scope',
          operation: 'delete',
          scope: { id: 'parent', parent: undefined },
        },
        { kind: 'scope', operation: 'insert', scope: { id: 'parent' } },
      ],
    }),
  ).resolves.toEqual({ status: 'committed', affectedRows: [1, 1, 1, 1] });
  expect(
    (await store.readSubject(boundary, rootGrant.subject))?.assignments,
  ).toEqual([updated]);
  expect(await store.readAudit(boundary)).toEqual({
    revision: 1,
    audit: [commit.audit],
  });
});
