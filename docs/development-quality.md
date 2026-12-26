# Development Quality Policy

All changes to `nestjs-yalc` must be delivered through a focused pull request to the protected `dev` branch. This policy applies equally to human and AI-managed development.

## Required evidence

Every pull request must provide:

1. A single, explicit intent and a description of affected contracts.
2. Focused tests for the changed behavior, including realistic failure paths.
3. A successful full `npm run ci:checks` run on the exact reviewed head.
4. An independent approving review made after the latest push.
5. Resolution of all blocking findings and review conversations.
6. Documentation, migration, and rollout notes when the behavior or operational contract changes.

## Review standard

The reviewer must inspect the code and relevant surrounding contracts. The review must consider:

- functional correctness and edge cases;
- error, retry, concurrency, and partial-failure behavior;
- public API and backward compatibility;
- security, privacy, and data-integrity risks;
- whether tests can fail for the defect they claim to cover;
- documentation accuracy;
- migration, deployment, and rollback impact.

Approval is invalidated by a later push. The updated head must be reviewed again. Self-review, checklist-only review, and review of a stale commit do not satisfy this policy.

## Package dependencies and exports

These checks need Node 24, the version used by CI.

Packages have one fixed order, listed at the top of `.dependency-cruiser.cjs`. At runtime, a package may import only packages listed before it. Once the known violations are fixed, no runtime cycle can remain. Type-only imports may go against the order, but must be declared. Add a new workspace to that list in the position its dependencies allow.

`npm run check:dependencies` runs [dependency-cruiser](https://github.com/sverweij/dependency-cruiser) on production source. It rejects runtime imports that break the order, undeclared workspace dependencies, and imports that leave a package without using a published name. After a build, `npm run check:exports` runs [publint](https://publint.dev) on each package.

`.dependency-cruiser-known-violations.json` lists the violations that existed when the check was introduced. After fixing one, run `npm run update:known-violations`, which only removes entries. A pull request must not add entries, so review every change to this file. The checks do not detect a removed export. Review removals as breaking changes.

## Enforcement

The repository is Git-tracked and AI-managed through Syncwheel. GitHub branch protection on `dev` requires the repository CI checks, one approving review, approval after the latest push, and resolved conversations. Administrators are subject to the same branch rules.

Repository policy and branch protection are complementary: the automated gates establish the minimum evidence, while the independent reviewer remains responsible for the quality of the technical assessment.
