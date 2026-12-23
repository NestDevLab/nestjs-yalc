# Engineering principles

These rules apply to everyone who changes this repository, person or agent, on any tool or model.
Read them before planning a change. [`AGENTS.md`](../AGENTS.md) holds the commands and delivery steps.
[The backend blueprint](backend-blueprint.md) explains how applications use the framework.

## The rule behind the others

**No shortcuts in the framework.** Many applications build on it, so a weak choice here is repeated
everywhere. An application feature can take a shortcut when its owner asks for one, because it can
change quickly. A shared package cannot. If the right solution is larger than the task, say so and
plan it. Do not merge known design debt with a promise to fix it later.

## Principles

1. **Keep the intent, improve the code.** A package is defined by its purpose. Its implementation can
   always be improved. When a package fits by purpose but falls short in code, improve it.
2. **Ask whether it can be generalized.** Split a feature into its components and ask for each one.
   If yes, it belongs in the framework. If no, it stays in the application.
3. **Reuse first.** Look for an existing package before writing code. If it lacks something, add it
   there. Never build a second version beside it.
4. **Describe once, derive the rest.** One definition produces the API, validation and storage mapping.
   Use CrudGen for CRUD-shaped resources and lists. Write commands by hand when they carry rules.
5. **Depend on contracts, not internals.** Modules talk through small interfaces and strategies.
6. **Keep the core independent.** Business rules do not import HTTP, a database driver or a queue.
   Rules live in one place; adapters only read and write.
7. **Pay only for what you import.** Package dependencies have one direction and no cycles. Optional
   capabilities have their own entry point and optional peer dependencies.
8. **Keep the simple case simple.** A small application must not carry the setup of a large one.
9. **Make behaviour observable.** Use the shared structured errors, events and logs.
10. **Protect existing users.** Published entry points keep working. A breaking change needs a
    migration path and a changeset.

## Before writing code

- State the intent in a few plain sentences.
- Test the design against at least three different consumers, including the simplest one.
- Fill in the yalc reuse table in the [pull request template](../.github/pull_request_template.md).

| Component | Used? | Reason and evidence (`file:line`) |
| --- | --- | --- |

"Too heavy" or "does not fit" needs a measurement or a source reference. If the cause is a limit of
the package, the next step is to improve that package.

## Proof

- Test normal use first: one person doing several things at once must not see errors.
- Run concurrency and load tests with a clock that advances.
- Test a database adapter on the real database, including a process killed around commit.
- Check that a contract suite rejects deliberately broken implementations.
- An independent reviewer checks the exact commit that will be merged, including the reuse table.

## What is enforced

| Rule | Check |
| --- | --- |
| Lint and build | On pull requests, [libs.yml](../.github/workflows/libs.yml) runs `npm run lint:no-fix` with zero warnings allowed and `npm run build`. |
| Coverage thresholds | The same workflow runs `npm run test:cov`. [Jest](../jest.config.ts) defaults to 100% for branches, functions, lines and statements, with per-project overrides. |
| Example applications | On pull requests, [examples.yml](../.github/workflows/examples.yml) tests Skeleton, OmniKernel and Task end to end, including separate Task jobs for RabbitMQ and observability. |
| Full framework checks | [npm-publish.yml](../.github/workflows/npm-publish.yml) runs [`npm run ci:checks`](../package.json) on matching pushes to `dev`, published releases and manual runs. It checks lint, package documentation data, the build, local CrudGen consumers, coverage and example applications. |
| Public package validation | The same publication workflow runs `pack:dry-run`, `publish:dry-run` and [tarball consumer smoke tests](../scripts/smoke-public-packages.mjs). |
| Merge into `dev` | Branch protection requires an up-to-date branch, the three library and five example checks, one independent approval after the latest push and resolved review conversations. Stale approvals are dismissed. GitHub does not enforce these branch rules for administrators. |

The full `npm run ci:checks` suite is required on the reviewed commit before merge.
The pull request workflows run only part of that suite. Record the full result in the pull request.

A rule that can be checked by a script should move into this table.
