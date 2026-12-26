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

Assess [code design](./engineering-principles.md#code-design) and [design patterns](./engineering-principles.md#design-patterns) in context. Report a design finding only when the code becomes harder to understand, change or test. Cite `file:line` and explain the impact. Do not use the tables as a checklist.

Approval is invalidated by a later push. The updated head must be reviewed again. Self-review, checklist-only review, and review of a stale commit do not satisfy this policy.

## Review contract

[`.github/review-contract.json`](../.github/review-contract.json) lists what an independent review must answer:

- **Principles:** one question for each [engineering principle](./engineering-principles.md#principles). Every answer needs a reason and evidence, such as `file:line` or a command with its result.
- **Surfaces:** the changed paths that affect REST, GraphQL, the repository checks or package consumers. For each affected surface, the reviewer runs one success, one expected failure and one unexpected failure, and records what was observed. The contract also lists the only accepted reasons for skipping this.

The version of the contract on the target branch applies, so a pull request cannot relax its own review. Update the paths when a package is added, moved or removed.

## Enforcement

Use Syncwheel for source changes. Branch protection on `dev` applies to everyone, administrators included. A merge requires:

- a branch that is up to date with `dev`;
- eight test checks: `Linter checks`, `Common libs unit tests`, `Common libs build tests`, `Skeleton example e2e`, `OmniKernel example e2e`, `Task example e2e`, `Task RabbitMQ example e2e` and `Task observability example e2e`;
- the `independent-review` check, accepted only from the `nestdevlab-review` GitHub App;
- all review conversations resolved;
- a linear history. Force pushes to `dev` and its deletion are blocked.

GitHub does not require a separate number of approving reviews: the `independent-review` check stands for the independent review on the exact commit. A new push needs a new check.

| Rule | Check |
| --- | --- |
| Lint and build | On pull requests, [libs.yml](../.github/workflows/libs.yml) runs `npm run lint:no-fix` with zero warnings allowed and `npm run build`. |
| Package dependencies and exports | On pull requests, `libs.yml` also runs [the package graph and export checks](./package-graph.md). |
| Coverage thresholds | The same workflow runs `npm run test:cov`. [Jest](../jest.config.ts) defaults to 100% for branches, functions, lines and statements, with per-project overrides. |
| Example applications | On pull requests, [examples.yml](../.github/workflows/examples.yml) tests Skeleton, OmniKernel and Task end to end, including separate Task jobs for RabbitMQ and observability. |
| Full framework checks | [npm-publish.yml](../.github/workflows/npm-publish.yml) runs [`npm run ci:checks`](../package.json) on matching pushes to `dev`, published releases and manual runs. It checks lint, package documentation data, the build, package dependencies and exports, local CrudGen consumers, coverage and example applications. |
| Public package validation | The same publication workflow runs `pack:dry-run`, `publish:dry-run` and [tarball consumer smoke tests](../scripts/smoke-public-packages.mjs). |

The full `npm run ci:checks` suite is required on the reviewed commit before merge. The pull request workflows run only part of it, so record the full result in the pull request. A rule that a script can check should move into this table.

The automated gates establish the minimum evidence. The independent reviewer remains responsible for the quality of the technical assessment.
