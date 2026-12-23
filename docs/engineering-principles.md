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

## Use the framework itself

The framework's components are the patterns to follow. Use them everywhere, in applications and inside
the framework. Do not write a parallel mechanism.

| Need | Use | Never |
| --- | --- | --- |
| Logs, events and HTTP-aware errors | [`event-manager`](../event-manager/src/event.service.ts#L102-L126) ([`YalcEventService`](../event-manager/src/event.service.ts#L252-L265)) with [`logger`](../logger/src/logger-abstract.service.ts#L53-L62) | `console`, another logger or a separate event bus |
| Typed errors | [`errors`](../errors/src/error.class.ts#L76-L91) | A private error hierarchy or raw Nest exceptions |
| Create, read, update, delete and lists | [`crud-gen`](../crud-gen/src/crud-gen-resource.factory.ts#L155-L222), for [REST and GraphQL from one model](../examples/skeleton/app/apps/skeleton-app/src/phones/phones.resource.ts#L11-L37) | Handwritten CRUD controllers, resolvers or services |
| Business actions, such as assigning a role | One operation key and shared schemas, exposed as in [`docs/api-naming-conventions.md`](./api-naming-conventions.md#L70-L93) | A generated update that skips the rules, or a custom API style |
| Calls and events between modules | [`api-strategy` tokens](../api-strategy/src/strategy-selector.provider.ts#L86-L103), [local](../api-strategy/src/strategies/nest-local-event.strategy.ts#L5-L17) or [remote](../api-strategy/src/strategies/rabbitmq-event.strategy.ts#L31-L55) | Injecting another module's providers |
| Database access, [migrations and transactions](../database/src/db-migrate.service.ts#L45-L55) | [`database`](../database/src/typeorm.helpers.ts#L60-L74) | A private migration runner or transaction helper |
| Sessions, identities and permissions | [`auth`](../auth/src/core/auth-core.ts#L62-L100) for sessions and [identities](../auth/src/directory/directory-core.ts#L69-L73), and [`authorization`](https://github.com/NestDevLab/nestjs-yalc/blob/2c8e0fdeaecf52965b1a9eeb7d4d1113c19f5c47/authorization/src/core/index.ts#L553-L566) for permissions (proposed in [#178](https://github.com/NestDevLab/nestjs-yalc/pull/178)). Until then, use the [authorization port](../auth/src/directory/directory-types.ts#L157-L162). | An application-specific login or permission system |
| Reusable React interfaces | [`reactive-yalc`](https://github.com/NestDevLab/reactive-yalc/blob/2a34e6cafeee32b00b533f89344a2fb3bc367374/src/components.tsx#L47-L57) (separate React library) | A shared component kept inside one application |

If a component cannot do the job, improve it first. An exception needs evidence, an owner and the
condition that ends it, all recorded in the pull request. A core with no framework imports is not an
exception: its adapter connects it to these components, and that adapter ships with the package.

## Code design

Use these principles to judge a design. When two of them pull apart, choose the version that is easier
to read and change, and give the reason in the pull request.

| Principle | What it means here | Example |
| --- | --- | --- |
| Single responsibility | A module has one reason to change. Rules, storage, transport and wiring live in separate files. | [Health state transitions](../health/src/state-machine.ts#L17-L27) are separate from [persistence](../health/src/monitor.ts#L82-L104). |
| Open/closed | Add behaviour with a new strategy, adapter or plugin. Do not add a branch for one consumer to shared code. | [Register a strategy by token](../api-strategy/src/strategy-selector.provider.ts#L20-L25) without changing the [selector](../api-strategy/src/strategy-selector.provider.ts#L55-L73). |
| Liskov substitution | Every implementation of a contract passes the same conformance suite: memory, PostgreSQL, local or HTTP. | [Local and HTTP calls share the same explicit status policy tests](../api-strategy/src/__tests__/transport-reliability.spec.ts#L106-L124). |
| Interface segregation | Keep ports small. A consumer depends only on the methods it calls. | [Probes](../health/src/probes.ts#L472-L482) need only [`CredentialResolver.resolve`](../health/src/types.ts#L83-L85). |
| Dependency inversion | The core defines the port it needs. Adapters implement it, and the application wires them together. | The [auth core](../auth/src/core/auth-core.ts#L75-L90) accepts a [store supplied by the caller](../test/auth/session-core/fixtures/fixtures.mjs#L80-L85). |
| DRY | Each rule or piece of knowledge has one source. Similar-looking code with different reasons to change can stay separate. | [`getLogLevelByStatus`](../event-manager/src/event.helper.ts#L8-L24) sets the policy for [HTTP errors](../event-manager/src/event.service.ts#L252-L265) and [exception filters](../errors/src/filters/http-exception.filter.ts#L90). |
| KISS and YAGNI | Build what a real consumer needs. Generalize the contract, and leave out options nobody uses yet. | [`filterHeaders`](../api-strategy/src/header-whitelist.helper.ts#L3-L12) takes just headers and an allowlist for [local](../api-strategy/src/strategies/nest-local-call.strategy.ts#L52) and [HTTP](../api-strategy/src/strategies/nest-http-call.strategy.ts#L40) calls. |
| Composition over inheritance | Combine small parts. Use a base class only for a stable shared algorithm. | [`FallbackCallStrategy`](../api-strategy/src/strategies/fallback-call.strategy.ts#L42-L60) tries the supplied strategies in order. |
| Fail fast and fail closed | Reject invalid input at the boundary. When a permission is uncertain, deny it. | [The identity directory rejects missing, malformed or denied grants](../auth/src/directory/directory-core.ts#L284-L306). |
| Immutability by default | Do not change inputs or shared state. Return new values. | [`transitionCheck`](../health/src/state-machine.ts#L17-L22) copies the state and filters transitions into a new array. |

## Design patterns

Use a pattern when it solves a problem you have, and call it by its name. These are the ones the
framework already uses. Extend them before introducing another.

| Pattern | Use it for | Example |
| --- | --- | --- |
| Strategy | Interchangeable calls and events between modules | [`api-strategy`](../api-strategy/src/strategy-selector.provider.ts#L93-L103): [local](../api-strategy/src/strategies/nest-local-call.strategy.ts#L90-L93), [HTTP](../api-strategy/src/strategies/nest-http-call.strategy.ts#L74-L86), [fallback](../api-strategy/src/strategies/fallback-call.strategy.ts#L42-L60) and [conditional](../api-strategy/src/strategies/conditional-call.strategy.ts#L40-L52) |
| Composite | Several strategies used as one | [`CompositeEventStrategy`](../api-strategy/src/strategies/composite-event.strategy.ts#L10-L46) |
| Factory | Building providers, controllers and services from a definition | [`CrudGenResourceFactory`](../crud-gen/src/crud-gen-resource.factory.ts#L155-L222) |
| Decorator | Declaring metadata next to the model | [`ModelObject`](../crud-gen/src/object.decorator.ts#L170-L185), [`ModelField`](../crud-gen/src/object.decorator.ts#L88-L119) |
| Repository | Hiding storage behind a domain-shaped interface | [`OmniScopedRepository.findOneByGuid`](../examples/omnikernel/module/src/omni-scoped.repository.ts#L9-L29) applies the current scope. |
| Ports and adapters | Keeping rules independent of a database or protocol | [`SessionStore`](../auth/src/core/auth-types.ts#L70-L81) in `auth` and its [in-memory test adapter](../test/auth/session-core/fixtures/fixtures.mjs#L33-L45) |
| Facade | A small API over a larger package | [`YalcEventService`](../event-manager/src/event.service.ts#L102-L146) |
| Template method | One algorithm with replaceable steps | [`BaseProjectionDialect.explainIndexedEquality`](../crud-gen/src/projection/projection-dialect.ts#L387-L435) delegates steps to [SQLite](../crud-gen/src/projection/projection-dialect.ts#L508-L526) and [PostgreSQL](../crud-gen/src/projection/projection-dialect.ts#L612-L630). |
| Plugin | Optional behaviour without a dependency | [`WithPluginSystem`](../utils/src/plugin.helper.ts#L20-L41) |
| Transactional outbox | Publishing an event only if its data was committed | [`HealthMonitorService.record`](../health/src/monitor.ts#L63-L66) [passes the transaction manager](../health/src/monitor.ts#L137-L152) to [`OutboxNotifier`](../health/src/monitor.ts#L19-L42), which writes the alert alongside the [incident](../health/src/monitor.ts#L112-L130) for later delivery. |

Avoid service locators, hidden global state, classes that do everything, and a pattern added only for
its name.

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
