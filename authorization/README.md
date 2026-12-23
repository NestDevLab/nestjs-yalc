# Authorization

The core evaluates current policy for a trusted authority, tenant and authenticated account.
Applications resolve these identifiers server-side. A scope inherits assignments from its ancestors.
Owners administer policy and can perform known actions. Only active accounts participate.
A scope can be created under an existing parent and cannot be reparented.

For a back office, provision the owner in tenant `root` under the authority, then:

    const access = Authorization.flat({store, authority: 'office', roles: {reader: ['invoice.read']}});
    await access.syncRoles(admin);
    await access.assign(admin, employee, 'reader');
    const {allowed, revision} = await access.check(employee, 'invoice.read');

The flat facade admits an account and assigns a configured role atomically. Revoke removes that assignment. Pass a final idempotency key for retries across calls. The facade retries revision conflicts up to twice. An absent boundary yields a denied decision with a null revision.

## Decisions and administration

Import the runtime from `@nestjs-yalc/authorization` or `@nestjs-yalc/authorization/core`. Keep permission data out of session claims. Resolve the authenticated account and boundary on the server. Pass the decision revision to the protected write and account for expiry at the time of use: a deadline can pass without a revision change.

A delegate needs the administrative action on the target scope. To grant, replace or revoke an assignment the delegate must hold every action it would grant or displace, through that assignment's expiry. Removing a member or group link must also cover the affected grants. Owners manage ownership, role definitions, membership admission and group deletion. Deleting a role with grants or a scope with children or grants is restricted. An active owner gets `INVALID_CHANGE` for an invalid target scope; an unauthorized member gets `DENIED` for both present and absent scopes.

The flat configuration defines the desired roles. `syncRoles` is an explicit, audited owner command. Assignment fails with `ROLE_OUT_OF_DATE` on drift. Decisions use stored roles until synchronization succeeds. The action catalog includes only known actions and built-in management actions.

### Removing a configured role

An owner must revoke every assignment before removing a role. If, for example, `syncRoles` reports `INVALID_CHANGE` with `Role in use: reader, writer`, the stored configuration and all grants are unchanged. Expired and group assignments also block removal.

1. Find holders in the same authority and tenant. Query the adapter's account and group grant tables by role ID, or enumerate account and group IDs from your directory and filter each `store.readSubject(boundary, subject)` result's `assignments` by role. Include every scope and expiry. `readRole().referenced` only tells you whether a holder exists.
2. For each flat account grant call `await access.revoke(admin, accountId, 'reader')`. For group or scoped grants, execute a core `revoke` with the stored assignment and the current revision. Use a distinct command ID for each revocation.
3. Remove the role from the configuration and run `await access.syncRoles(admin)` with the new configuration. If someone assigned the role concurrently, repeat the holder check and revoke those grants before retrying.

## Adapter contract

Each projection reads one authority and tenant at one revision. Return every matching row. A truncated result can hide grants that a delegate lacks permission to remove. Return absence for an unknown boundary; distinguish an absent row in an existing boundary from an absent boundary. Fetch decision data by account and requested scope: membership, ownership, that account's groups, ancestry, grants on that path, and the referenced roles. When asked about a catalog action, include whether any stored role defines it in that boundary. A subject read includes the existence of the account or group, its links and its direct assignments across scopes. The role list includes unassigned roles so that synchronization can detect drift.

The core checks revisions before combining projections, evaluates the clock and resolves commands to row changes. It derives lost grants using the subject and linked groups and checks the actor at the affected scopes. A failed optimistic attempt must never leave a partial update. A bounded retry that cannot obtain a coherent policy ends with `REVISION_CONFLICT`.

The core checks grant expiry again immediately before dispatching the commit. The adapter compares revisions and performs storage operations only. The in-memory adapter copies its test state to publish changes atomically; SQL implementations can update just the listed rows.

Commit the changes in one database transaction. Serialize mutations of the boundary, check for an existing command receipt, compare the policy revision, apply all row changes, advance the revision once, and persist the receipt and audit entry. A receipt collision lets the core read the original receipt and compare fingerprints. Replaying a successful command neither advances the revision nor adds an audit entry.

### Applying changes

Implement `commit(plan, validateCounts)`. Apply full rows in order. An insert needs an absent key. A delete must match every column, using null-safe equality for optional values. A replacement deletes the old row and inserts the new one with the same key. Upserts, ignored conflicts and reordering can leave stale permissions.

Measure the rows inserted or removed by each statement. On the first count other than one, roll back and return `row-conflict` with counts through the failed statement. Before committing, call `validateCounts(affectedRows)` synchronously inside the transaction. Propagate any exception and roll back. Return `{ status: 'committed', affectedRows }` only after successful publication. A successful no-op validates an empty array and still records the revision, receipt and audit. The core relies on these counts without rereading policy after success.

The core cannot detect whether an adapter called `validateCounts` too late. If the adapter reports incorrect counts after publication, the caller receives `INVALID_CHANGE` even though the write landed. Retry the same command with the original command ID to recover its receipt without another write. For the flat facade, pass an explicit key on the first attempt and reuse it on retry.

### Keys and constraints

- Include both authority and tenant in every policy primary key, foreign key, unique constraint and join. A global account identifier alone never identifies a membership.
- Owner rows reference live memberships. Group links reference both their member and their group. Use separate account and group grant tables or equivalent constraints enforcing subject type. Grant identity is subject, scope and role within the boundary; expiry is a value, not part of that key.
- Role actions reference the role. Scope parents and path endpoints reference scopes in the same boundary. A scope has at most one parent. Enforce unique ancestor/descendant pairs, zero depth for self, and positive depth otherwise. Reject deletes that would leave a child, grant or link dangling.
- Use an unambiguous representation of the boundary-wide grant scope in uniqueness constraints, including on SQL engines where nulls compare as distinct. Index grants by subject and scope, group links in both directions, role actions by action, and scope paths by descendant.
- A receipt is unique by boundary and command ID. Audit entries are unique by boundary and committed revision. Persist receipt, audit, revision and all row changes together, including on failure or concurrent replay. Only a successful commit is observable.
