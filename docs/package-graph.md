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

Use Node 24 and the locked dependencies. The graph CLI fails on older runtimes.
Both `npm run ci:checks` and the libs workflow run these checks after the build.

```sh
npm run build
npm run test:package-graph
npm run check:package-graph
```

The scanner reads each workspace's source, including nested workspaces,
literal dynamic imports and requires, re-exports and deep paths. Directories
named `dist` or `var` inside `src` can contain application source, so the
scanner includes them. It skips workspace-level build output and dependencies.

TypeScript resolves bare imports through `baseUrl` and `paths`, including
`nestjs-yalc` and its subpaths. Cross-workspace imports must use the
published `@nestjs-yalc/` name, even for declared dependencies. TypeScript
leaves bare aliases in emitted code, where consumers cannot resolve them.
For example, use `@nestjs-yalc/utils/class.helper.js` instead of
`utils/src/class.helper.js`. The scanner reports each bare crossing by
file and specifier and still checks declarations and cycles.

ESM resolution takes precedence so a built workspace directory does
not shadow an installed package with the same name. Unresolved bare
names outside `@nestjs-yalc/` have no known owner and are left to
TypeScript. The scanner uses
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
one relative or bare crossing by file and specifier. This catches new edges inside
an existing cycle. When fixing a violation, remove its entry. The count
comes from the keys. Breaking one cycle can make several entries stale. Remove all of them.

The checker rejects stale entries, missing reasons, unapproved violations,
and new keys, including same-count replacements. CI reads
the committed list from the pull request base or pre-push commit via
`PACKAGE_GRAPH_BASE`. Locally it uses the merge base with `origin/dev`,
falling back to `HEAD` when the remote branch is absent. The selected base
must contain the exception list. Pull requests also fail if the resolved
base is HEAD.

## Export compatibility

`test/fixtures/package-exports.json` records sorted runtime and declaration
names at each built package root. The checker expands explicit and wildcard
subpaths from the distribution, including CrudGen's `./*`, and checks Node
resolution and file existence. The deep path list excludes `__tests__`,
`__mocks__`, `__fixtures__`, and `*.spec.*` and `*.test.*` files, including
their declarations and source maps. Ordinary `fixture/` and `fixtures/`
directories stay covered. This does not change archive contents
or exclude root exports. Removal of a tracked name, subpath or package fails.
Sibling re-exports resolve through built package maps. Unresolved local
stars fail in either mode. A third-party star appears as `* from 'module'`
because its names belong to an external distribution. This check compares
names and paths only. Signature changes still need review. The export
fixture has no base ratchet, so review every fixture diff.

After a clean build, run `npm run update:package-exports` to record additions
or an explicitly approved breaking change. Review the fixture diff and run
the checks again. The update command leaves graph exceptions untouched.
