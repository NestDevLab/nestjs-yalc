# NestJS YALC — AI Agent Guide

**Read both `AGENTS.md` and [Engineering principles](docs/engineering-principles.md) before planning a change or changing code.**

- Scope: this file applies when working in `nestjs-yalc`. Run commands from that directory.
- Use Node 24 to match CI. The repository has no `.nvmrc` or root `engines` field. Use ESM (`type: module`) and strict TypeScript with `moduleResolution: NodeNext`. Install with `npm ci` (workspaces enabled).
- The workspaces in [package.json](package.json) are `app`, `audit`, `auth`, `crud-gen`, `api-strategy`, `aws-helpers`, `data-loader`, `database`, `errors`, `event-manager`, `field-middleware`, `graphql`, `health`, `interfaces`, `jest`, `jest/src/config`, `kafka`, `logger`, `observability`, `types`, `types-extends`, `utils`, `examples/omnikernel/module`.
- Example apps live in `examples/skeleton/app`, `examples/omnikernel/app` and `examples/task/app`.
- When you need package details, read `docs/README.md` and package READMEs (e.g., `crud-gen/README.md`) before changing code.
- Documentation discipline: whenever you add or change meaningful behavior, update existing docs or create new ones that reflect the change (usage, rationale, examples) before handing off.
- Language: write everything in English (code, comments, docs, commit messages, etc.); use non-English only for domain-specific names that cannot be translated.

## Use the framework itself

Follow [Use the framework itself](docs/engineering-principles.md#use-the-framework-itself) in applications and inside the framework.

- Use `YalcEventService` for logging, errors and events through `@nestjs-yalc/event-manager` with `@nestjs-yalc/logger`. Use `@nestjs-yalc/errors` for typed errors. Do not use `console`, a parallel logger or event bus, or raw Nest exceptions.
- Use `crud-gen` for resource APIs, including CRUD and lists in REST and GraphQL from one model.
- Use one operation key and shared schemas for business actions, following [API naming conventions](docs/api-naming-conventions.md).
- Use `api-strategy` tokens for local or remote calls and events between modules.
- Use `database` for database access, migrations and transactions.
- Use `auth` for sessions and identities and `authorization` for permissions once [#178](https://github.com/NestDevLab/nestjs-yalc/pull/178) lands. Until then, use the `auth` authorization port.
- Use `reactive-yalc` for reusable React interfaces.

## Error handling and logging

- When you need to log and return an HTTP-aware error, use the HTTP helpers on `YalcEventService` (for example `errorBadRequest`, `errorNotFound`, or `errorHttp`) so that:
  - logging level is derived from the HTTP status code,
  - a structured event payload is emitted,
  - and the thrown error carries the correct status code and a safe response body for the client.
- Keep internal diagnostics in `data`/`internalMessage` and client-facing messages in the `response` field to avoid leaking sensitive information.
- Before changing error-handling behavior, read `docs/error-handling.md`, `docs/errors.md`, and `docs/event-manager-service.md` to align with the existing patterns.

## Required commands before handing off
- Run `npm run ci:checks` for the full suite. It runs `lint` (with auto-fix), `docs:packages:check`, `build`, `test:crud-gen:local-package`, `test:cov` and `test:e2e` in order.
- During iteration you may run individually: `npm run lint:no-fix`, `npm run build`, `npm run test:cov`. Use `JEST_WORKERS` to cap workers; coverage reports land in `var/coverage/` (`test:cov:serve` serves them).
- [Jest](jest.config.ts) defaults to 100% coverage for branches, functions, lines and statements. See `confOverrides` for per-project thresholds.
- Jest skips `types`, `types-extends`, `graphql`, `kafka` and `jest` by default. It includes `crud-gen` and sets `injectGlobals` to `true`.

## Mandatory delivery quality

- Use Syncwheel for every source change. Work in an isolated stack lane and never push a managed branch directly.
- Keep each pull request focused on one intent. Before creating a stack, inspect open stacks and pull requests and extend an existing one when it already owns that intent.
- A pull request is not ready to merge until the full `npm run ci:checks` suite and every relevant focused test pass on its current head.
- Every pull request requires an independent approving review after the latest push. The author and the person who made the latest push cannot satisfy that review.
- Review the actual diff and affected contracts, not only the pull request description. At minimum assess correctness, failure and concurrency paths, public API compatibility, security and data handling, test strength, documentation, and migration or rollout impact.
- Resolve every blocking finding and every review conversation, then repeat the review against the updated head. A checklist-only or summary-only review is insufficient.
- Merge only through the protected `dev` branch after GitHub reports all required checks, approval, and conversation-resolution gates satisfied.
- Record validation and review evidence in the pull request using the repository template.

## Lint/format/build
- ESLint + Prettier (single quotes, trailing commas). `no-console` is an error, `eqeqeq` enabled, `no-floating-promises` warns. Ignores `**/*spec.ts`, `__tests__`, `__mocks__`, `var`, `jest.config.ts`.
- TypeScript build emits declarations to `var/dist`; strict mode on, paths from `tsconfig.json`.

## Repo hygiene
- Do not commit `var/` outputs (coverage, dist) or `node_modules/`. `.editorconfig`: LF, 2 spaces for TS/JS/JSON, final newline.
- Keep generated artefacts out of git; only source/metadata should be committed.

## CI/CD
- On pull requests and pushes to `dev` or `master`, [libs.yml](.github/workflows/libs.yml) runs `lint:no-fix`, `build` and `test:cov`. [examples.yml](.github/workflows/examples.yml) runs Skeleton, OmniKernel and Task end-to-end tests, plus separate Task RabbitMQ and observability jobs. Both workflows use `npm ci --prefer-offline --no-audit`.
- [changesets.yml](.github/workflows/changesets.yml) creates or updates the version PR on pushes to `dev` or manual runs.
- [npm-publish.yml](.github/workflows/npm-publish.yml) runs `ci:checks`, packaging and publishing dry runs, and tarball smoke tests on published releases, manual runs and pushes to `dev` that touch a package manifest, the root lockfile, a changelog or the workflow itself. Publishing requires a published release or a manual run with `publish` enabled.

## Docs and references
- Overview: `docs/README.md`
- GraphQL CRUD guide: `docs/api-creation.md`
- Modeling (ModelObject/ModelField): `docs/crud-gen-modeling.md`
- Dependency factory options: `docs/crud-gen-factory.md`
- REST usage: `docs/crud-gen-rest.md`
