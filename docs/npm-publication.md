# Public npm publication

`nestjs-yalc` is published as a generated npm distribution, not directly from
the source workspace folders.

The source repository remains a monorepo with npm workspaces. `npm run build`
compiles the TypeScript sources into `var/dist` and then writes one publishable
package per library:

- `@nestjs-yalc/framework`: the all-in-one framework package. It depends on the
  individual `@nestjs-yalc/*` libraries and re-exports their public entrypoints.
- `@nestjs-yalc/crud-gen`, `@nestjs-yalc/database`, `@nestjs-yalc/graphql`,
  `@nestjs-yalc/event-manager`, and the other scoped libraries: individually
  installable building blocks.
- `@nestjs-yalc/types` and `@nestjs-yalc/types-extends`: declaration packages
  used by the framework packages and by consumers that need shared type aliases.

## Why publish from `var/dist`

The source workspaces are optimized for local development, examples, TypeScript
path aliases, and tests. Public npm packages need a different shape:

- compiled JavaScript and declaration files;
- no `file:` dependencies;
- no monorepo-only scripts, workspaces, overrides, or dev dependencies;
- `publishConfig.access = "public"` for scoped packages;
- package-local `README.md` and `LICENSE` files.

`build-dist.mjs` is the boundary between those two worlds. It rewrites the
package metadata for npm and keeps generated artifacts out of git.

Every published package must keep its own npm-safe `README.md` next to its
`package.json`. The build intentionally fails when a publishable package is
missing that file, or when the README contains Jekyll front matter, Liquid
expressions, or landing-page HTML. `docs/README.md` is the documentation site
landing page and must not be used as an npm README fallback.

## Framework 2.0.0 release order

Publish `@nestjs-yalc/framework@2.0.0` only after the Changesets version PR
merges into protected `dev`. Build from that merge so the generated dependency
ranges reflect the approved workspace versions. The aggregate continues to
re-export Audit, including its 2.0.0 removal of in-process mutation-journal
retention cleanup and scheduling. The root version and changelog are maintained
separately until root versioning is automated.

A green push preview checks collisions for the proposed post-Changesets
versions. The versions committed before the version PR may still collide.
Manual and tag releases use the versions committed at their selected SHA.

The production build excludes `__tests__` and `__mocks__` directories.
CrudGen 1.5.1 now packs without `src/__tests__/fixtures`. To prevent a
recurrence, the publication plan checks the actual tar entries, including
on staged reuse. It rejects whole path segments named `__tests__`, `__mocks__`,
`fixture`, `fixtures`, `__fixture__` or `__fixtures__`, regardless of case.

## Release commands

Run the full checks before any publication:

```bash
npm run ci:checks
```

Build the publishable distribution:

```bash
npm run build
```

Validate every generated package with `npm pack --dry-run`:

```bash
npm run pack:dry-run
```

Preview which generated packages would be published:

```bash
npm run publish:dry-run
```

The preview checks each selected archive against the registry. A matching
name and version with different SHA-512 integrity stops the whole batch,
even with `--skip-existing`. Resolve the difference or bump the version.
This check compares exact archive bytes, so use the reviewed tarballs for
retries. Only identical published versions can be skipped. Without
`--skip-existing` even an identical version stops publication. Missing or
unreadable integrity also stops the run. Both npm's `E404` and the older
`404 Not Found` indicate an absent version.

Supply short or scoped names and optionally pin each exact version. Pins
must match the build. Empty, duplicate or unknown entries and version ranges
are rejected. Selection preserves dependency order and never adds packages.

```bash
npm run publish:dry-run -- --only database@1.3.5,@nestjs-yalc/crud-gen@1.5.1
```

A dry run without a selector previews all packages. Live publication requires
exactly one of `--only`, `--release-tag` or `--all`. Only use `--all` after
reviewing every package, including first publications. The workflow never
supplies `--all`. The selector runs `npm pack --json --ignore-scripts` once
per selected package and verifies each archive before any registry write.
The preview prints names, versions, file counts and integrity values.

Run the public-package smoke test against local tarballs:

```bash
npm run smoke:public:tarball
```

Publish every generated package publicly:

```bash
npm run publish:public -- --all
```

The script publishes the verified tarball path with lifecycle scripts disabled.

After publishing, run the same smoke test against the npm registry:

```bash
npm run smoke:public:registry
```

The smoke test creates temporary consumer projects outside the monorepo. One
installs the aggregate framework; the other declares only
`@nestjs-yalc/crud-gen`, type-checks the projection API, and executes both the
SQLite and PostgreSQL dialect factories. In tarball mode, local package
overrides let npm resolve transitive Yalc dependencies without adding them as
top-level consumer dependencies. The smoke also rejects undeclared runtime
imports anywhere in CrudGen's reachable package graph. Use the tarball smoke
before publication and the registry smoke immediately after publication.
The framework consumer installs with lifecycle scripts disabled, then rebuilds
only `sqlite3` so its native binding is available for the runtime check.

## GitHub Actions publication

Public npm releases are automated by
`.github/workflows/npm-publish.yml`. The workflow separates validation from
publication. The validation job has no npm environment, token, or OIDC
permission and runs the release gates on the distribution built by CI.

- `npm run ci:checks`
- `node scripts/pack-public-packages.mjs` for full distribution validation
- A staged preview of the selected packages
- Tarball consumer smoke tests with the selected archives and locally packed
  copies of the rest of the distribution

Validation uses `--dry-run --stage <new-directory>` to retain archives and
a plan. Publication downloads the same run's artifact by ID and uses
`--stage <directory> --from-stage <plan-integrity>`. It verifies the plan
digest from the validation job, each archive, the package identity inside
each tarball (using `tar`) and current registry integrity before publishing
with provenance. There is no second build. Separate workflow dispatches
produce separate artifacts. Check their digests before approving publication.
Only the publication job requests the `npm` environment and `id-token: write`.
An environment name alone provides no approval gate. Configure deployment
restrictions and required reviewers separately.

The workflow has three entrypoints:

- `push` to `dev` when package version metadata, changelogs, or the publish
  workflow changes runs validation only. The runner applies pending changesets
  with `npm run version:packages` in its disposable checkout before building.
  This checks the proposed versions even before the version PR merges. The
  runner discards the edits. Tag and manual runs use committed versions.
- `release.published` requires a root `release-packages.json` committed before tagging.
  For example, for tag `v2.0.1` use
  `{"tag":"v2.0.1","packages":["database@1.3.5","crud-gen@1.5.1"]}`.
  Preview with `npm run publish:dry-run -- --release-tag v2.0.1`.
  Validation and publication both reject missing or malformed manifests, a
  different tag, an empty list, duplicate names or unknown packages. Each
  release needs its own review of the tag and selection.
- `workflow_dispatch` validates by default. Set `only` to preview a selection.
  Manual publication requires both `publish = true` and a nonempty `only` list.
  Both jobs pass that list to the same script. Each manifest array element
  specifies exactly one package.

The publication job uses `--skip-existing` for release runs and manual runs by
default. The script rechecks registry integrity on every retry. A dry run on
`dev` fails if a published version differs from the current build.

Preferred authentication is npm Trusted Publishing with GitHub OIDC. Configure
each published package under the `@nestjs-yalc` scope with this trusted
publisher:

```text
Repository: NestDevLab/nestjs-yalc
Workflow: .github/workflows/npm-publish.yml
Environment: npm
```

The publication job requests `id-token: write` and publishes with
`--provenance`, so no long-lived npm token is required once Trusted Publishing
is configured. Audit token fallback availability at environment, repository
and organization scope before enabling publication.

## Versioning model

The repository uses Changesets with independent workspace package versions. A
changeset explicitly declares which public package or packages changed and
whether each change is `patch`, `minor`, or `major`. There is no automatic file
analysis: the PR author records the intended public release impact in the
changeset.

Internal package dependencies are rewritten to the current public version of the
target package:

```json
{
  "@nestjs-yalc/database": "^1.3.3"
}
```

This keeps version PRs focused: changing one leaf package usually updates that
package, its changelog, and any dependent packages that Changesets determines
must receive an internal dependency range update.

`@nestjs-yalc/framework` is the generated aggregate package published from the
repository root. It depends on the individual workspace packages using caret
ranges. For normal patch and minor workspace releases, existing framework
versions can resolve the newer compatible packages through npm's semver rules.
Only bump the root framework package when the aggregate package itself changes
or when a workspace package needs a new incompatible major range.

Add a changeset in every PR that changes public behavior:

```bash
npm run changeset
```

Select the workspace package or packages changed by the PR. Do not select
`@nestjs-yalc/framework` for ordinary library changes; it is the repository root
package and should only be bumped when the aggregate package itself needs a new
release.

Choose the highest required release type for the overall public release:

- `patch`: bug fixes, documentation corrections that affect package consumers,
  and compatible internal improvements.
- `minor`: new public APIs, new supported package entrypoints, or new framework
  capabilities.
- `major`: breaking public API or runtime behavior changes.

For changes that only affect CI, tests, or repository maintenance, do not add a
changeset.

Check pending release impact locally:

```bash
npm run changeset:status
```

After changes are merged into `dev`, `.github/workflows/changesets.yml` creates
or updates a release PR titled `chore(release): version packages`. That PR runs
`npm run version:packages`, updates the selected package versions, updates
internal dependency ranges, updates changelogs, updates `package-lock.json`, and
removes consumed changeset files.

The version PR does not publish by itself. Once the version PR is merged, use
the npm publication workflow described above to publish the new immutable npm
versions.

## Publishing order

The helper scripts publish acyclic packages in dependency-first order and treat
mutually dependent packages as one strongly connected component with stable
lexical order. This keeps the aggregate `@nestjs-yalc/framework` package after
the individual libraries while representing the framework's existing runtime
cycles honestly. npm accepts package metadata before every referenced version
is present; the registry smoke runs only after the complete component has been
published. For the first real public release, publish from a clean git state and
verify that the npm user has publish rights for the `@nestjs-yalc` scope before
running `npm run publish:public -- --all`.

If npm rejects a package because the version already exists, create or merge the
next Changesets version PR and rebuild. npm package versions are immutable.

## Consumer installation

Install the full framework:

```bash
npm install @nestjs-yalc/framework
```

Install only a specific library:

```bash
npm install @nestjs-yalc/crud-gen
```

Single-library installs are supported. npm installs the declared NestJS,
GraphQL, TypeORM, and Yalc peer graph for `@nestjs-yalc/crud-gen`; consumers
still choose and install the concrete TypeORM database driver required by their
application, such as `sqlite3` or `pg`.

## Public example mirrors

The examples inside this monorepo are development testbeds. They intentionally
use local `file:` dependencies so framework changes can be exercised immediately
by the runnable apps and e2e suites.

Public read-only example repositories should not be maintained by hand and
should not depend on monorepo paths. Generate their source trees from the
monorepo instead:

```bash
npm run examples:export
```

The export command writes standalone example sources under `var/example-exports`:

- `var/example-exports/skeleton`
- `var/example-exports/omnikernel`
- `var/example-exports/task`

During export, framework dependencies such as `@nestjs-yalc/crud-gen` and
`@nestjs-yalc/framework` are rewritten to their package-specific current public
version ranges. Example-local packages stay as local `file:` dependencies
inside the exported tree, for example `@nestjs-yalc/skeleton-module` or
`@nestjs-yalc/task-system-module`.

The exported directories are the intended source for future read-only mirrors
such as `nestjs-yalc-example-skeleton`, `nestjs-yalc-example-omnikernel`, and
`nestjs-yalc-example-task`. Those mirrors should demonstrate how a consumer
installs Yalc from npm, while the monorepo examples remain optimized for
framework development and CI coverage.

Each export also includes a standalone GitHub Actions workflow that installs the
example app, builds it, and runs its e2e tests. See
[Public example mirrors](./public-example-mirrors.md) for the repository sync
workflow, required GitHub token, and read-only mirror operating model.
