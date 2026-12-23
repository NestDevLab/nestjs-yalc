# Package dependencies and exports

The target is a one-way dependency graph. From the base up, the layers are

1. Shared types, interfaces and utilities
2. Logger core and GraphQL primitives
3. Errors
4. Event manager
5. Database helpers
6. CrudGen (including data loading), audit and health
7. Application wiring and adapters such as API Strategy and observability

Keep dependencies in the same or a lower layer. Keep domain errors and
standalone SQL and PostgreSQL helpers independent of Nest and other YALC
packages. The graph check enforces cycles and package boundaries today.
Layer assignments describe the direction for refactoring.

## Run locally

Use Node 24 and the locked dependencies. Both `npm run ci:checks` and the
libs workflow run the following checks after the build.

```sh
npm run build
npm run test:package-graph
npm run check:package-graph
```

The scanner reads each workspace's source, including nested workspaces,
literal dynamic imports and requires, re-exports and deep paths. It uses
TypeScript's isolated emit with the repository compiler options to see which
imports survive, including uses in decorator metadata. A package pair is
runtime if any import survives. Only runtime edges form cycles. Both kinds
of named imports require a dependency or peer dependency. Relative imports
outside a package are forbidden even when erased or targeting unowned files.
The graph scanner applies this rule using the same TypeScript resolution
and nested workspace ownership as the cycle check.

Only `.spec.*`, `.test.*`, `__tests__/` and `__mocks__/` enter the advisory
report. Tests can use development dependencies and fixtures outside
the published runtime. Files under `src/test/` and `src/tests/` otherwise
count as production.

## Reviewing changes to the checks

Flag changes to check scripts, exception lists or `.github` at the top of
the PR description. Reviewers run the checks from `dev` against the proposed
changes and review edits to the checks separately.

## Remove exceptions as dependencies change

Each entry in `scripts/package-graph-exceptions.json` identifies one edge
inside a multi-package runtime component, one undeclared package pair, or
one relative import by file and specifier. This catches new edges inside
an existing cycle. When fixing a violation, remove its entry. The count
comes from the keys. Breaking one cycle can make several entries stale. Remove all of them.

The checker rejects stale entries, missing reasons, unapproved violations,
and new keys, including same-count replacements. CI reads
the committed list from the pull request base or pre-push commit via
`PACKAGE_GRAPH_BASE`. Locally it uses the merge base with `origin/dev`,
falling back to `HEAD` when the remote branch is absent. A base predating
the list accepts only the original set of keys pinned by its digest.
Pull requests fail if the resolved base is HEAD.

**Bootstrap follow-up.** Once this PR has merged and `dev` contains
`scripts/package-graph-exceptions.json`, remove the pinned digest and
bootstrap fallback from `scripts/package-graph-baseline.mjs`. Make a missing
exception file in the selected base a hard failure and update the regression
test to require that failure.

## Export compatibility

`test/fixtures/package-exports.json` records sorted runtime and declaration
names at each built package root. The checker expands explicit and wildcard
subpaths from the distribution, including CrudGen's `./*`, and checks Node
resolution and file existence. Removal of a name, subpath or package fails.
Sibling re-exports resolve through built package maps. Unresolved local
stars fail in either mode. A third-party star appears as `* from 'module'`
because its names belong to an external distribution. This check compares
names and paths only. Signature changes still need review. The export
fixture has no base ratchet, so review every fixture diff.

After a clean build, run `npm run update:package-exports` to record additions
or an explicitly approved breaking change. Review the fixture diff and run
the checks again. The update command leaves graph exceptions untouched.

## Runtime imports

After building on Node 24, run `npm run check:package-imports`. The check
walks built imports and re-exports, including literal dynamic imports and
`require` calls, from every runtime root and named runtime export (including
`./directory`). Wildcard paths are followed when imported. Type declarations
are excluded. The check collects optional peers from every workspace reached,
even when the entry uses only a deep file in that workspace.

An optional peer cannot be loaded by that workspace or through another
undeclared import. A different workspace may explicitly require the same
package as a dependency or a non-optional peer. This also applies to external
packages such as TypeORM. For example, Logger requires EventManager
even though Errors declares it as an optional integration. Only the requiring
workspace can make that import. Both checks use the same list and rule.
For third-party and nested packages outside the workspace graph, the smoke
test checks the importing package's own installed manifest. A nested package
does not inherit permission from its parent.

A disposable npm consumer installs the built packages with `--omit=optional`
and rebuilds the native SQLite driver for Health. It imports Framework and
its runtime packages, every named subpath and every entry with optional
peers in its closure. Jest tooling outside Framework needs a Jest runtime
and still gets the static check. Each import runs in a fresh process that
also blocks hoisted optional peers, even if the importer catches the error.

Before Changesets bumps EventManager, the Errors development dependency
and the disposable consumer use the local build. The published optional
peer keeps its declared minimum. A separate offline npm install test checks
the peer contract without overrides.

Seven fresh processes measure the Errors root. Each run must resolve at most
1,520 files and load no GraphQL, Nest GraphQL, Nest Swagger or TypeORM modules.
The only permitted CrudGen files are `missing-arguments.error.js` and
`strings.enum.js`, to preserve the existing constructor identity until it
moves to Errors. Remove that allowance with the move. Lower the ceiling as
imports shrink. The median time and total RSS thresholds of 600 ms and
125 MB are warnings because they depend on the runner.
