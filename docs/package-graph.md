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
across package boundaries are forbidden even when erased.

Specs, tests and mocks have their own advisory report. They use development
dependencies and fixtures outside the published runtime, so their edges
stay out of the production graph and exception list. Only this report
accepts dev dependencies.

## Remove exceptions as dependencies change

Each entry in `scripts/package-graph-exceptions.json` identifies one edge
inside a multi-package runtime component, one undeclared package pair, or
one relative import by file and specifier. This catches new edges inside
an existing cycle. When fixing a violation, remove its entry and lower
`baselineCount` to the remaining number of entries. Breaking one cycle can
make several entries stale. Remove all of them.

The checker rejects stale entries, missing reasons, unapproved violations,
count increases and new keys, including same-count replacements. CI reads
the committed list from the pull request base or pre-push commit via
`PACKAGE_GRAPH_BASE`. Locally it uses the merge base with `origin/dev`,
falling back to `HEAD` when the remote branch is absent. A base predating
the list accepts only the original set of keys pinned by its digest.

## Export compatibility

`test/fixtures/package-exports.json` records sorted runtime and declaration
names at each built package root. The checker expands explicit and wildcard
subpaths from the distribution, including CrudGen's `./*`, and checks Node
resolution and file existence. Removal of a name, subpath or package fails.
This checks names and paths only. Signature changes still need review.

After a clean build, run `npm run update:package-exports` to record additions
or an explicitly approved breaking change. Review the fixture diff and run
the checks again. The update command leaves graph exceptions untouched.
