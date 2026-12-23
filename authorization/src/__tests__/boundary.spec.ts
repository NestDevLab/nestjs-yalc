import { expect, it } from '@jest/globals';
import {
  createAuthorization,
  initialPolicy,
  MemoryAuthorizationStore,
} from '../index.js';

it('gives an unprivileged member the same denial for present and absent scopes', async () => {
  const boundary = { authority: 'service', tenant: 'club' };
  const snapshot = initialPolicy('owner', [
    { id: 'reader', actions: ['read'] },
  ]);
  snapshot.members.push('member');
  snapshot.scopes.push({ id: 'present' });
  const api = createAuthorization({
    store: new MemoryAuthorizationStore([{ boundary, snapshot }]),
    clock: () => 1,
    catalog: ['read'],
  });
  for (const scope of ['present', 'absent']) {
    await expect(
      api.execute(
        {
          actor: 'member',
          boundary,
          change: {
            kind: 'assign',
            assignment: {
              role: 'reader',
              scope,
              subject: { kind: 'account', id: 'member' },
            },
          },
        },
        0,
        scope,
      ),
    ).rejects.toMatchObject({ code: 'DENIED' });
  }
});
