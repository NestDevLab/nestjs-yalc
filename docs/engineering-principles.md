# Engineering principles

These rules apply to everyone who changes this repository, person or agent, on any tool or model.
**Read both this guide and [`AGENTS.md`](../AGENTS.md) before planning a change or changing code.**
[The backend blueprint](backend-blueprint.md) explains how applications use the framework.

## The rule behind the others

**No shortcuts in the framework.** Many applications build on it, so a weak choice here is repeated
everywhere. An application feature can take a shortcut when its owner asks for one, because it can
change quickly. A shared package cannot. If the right solution is larger than the task, say so and
plan it. Do not merge known design debt with a promise to fix it later.

## Principles

The [review contract](../.github/review-contract.json) asks one question for each principle. This section
explains what a good answer looks like. The name in parentheses is the key in the contract.

### Use the right solution (`right-solution`)

- **Reuse first.** Look for an existing solution in Nest, Apollo, a standard tool or YALC before writing
  code. Check the installed version. If a YALC package lacks something, add it there. Never build a
  second version beside it.
- **Keep the intent, improve the code.** A package is defined by its purpose. Its implementation can
  always be improved. When a package fits by purpose but falls short in code, improve it.
- "Too heavy" or "does not fit" needs a measurement or a source reference.

### Write each rule once (`one-rule-one-place`)

- **Ask whether it can be generalized.** Split a feature into its components and ask for each one.
  If yes, it belongs in the framework. If no, it stays in the application.
- **Describe once, derive the rest.** One definition produces the API, validation and storage mapping.
  Use CrudGen for CRUD-shaped resources and lists. Write commands by hand when they carry rules.
- **DRY** applies to rules and knowledge. Similar-looking code with different reasons to change can stay
  separate. Example: [`getLogLevelByStatus`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/event-manager/src/event.helper.ts#L8-L24) sets the policy for [`errorHttp`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/event-manager/src/event.service.ts#L252-L265) and [`HttpExceptionFilter.catch`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/errors/src/filters/http-exception.filter.ts#L87-L95).

### Build the smallest complete version (`smallest-version`)

- **Keep the simple case simple.** A small application must not carry the setup of a large one.
- **KISS and YAGNI.** Build what a real consumer needs. Generalize the contract, and leave out options nobody uses yet. Example: [`filterHeaders`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/header-whitelist.helper.ts#L3-L12) takes just headers and an allowlist for [`NestLocalCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/nest-local-call.strategy.ts#L52-L55) and [`NestHttpCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/nest-http-call.strategy.ts#L40-L43).
- Small means nothing unused. It does not mean a shortcut that leaves part of the problem unsolved.

### Keep boundaries clean (`clean-boundaries`)

- **Depend on contracts, not internals.** Modules talk through small interfaces and strategies. A consumer
  depends only on the methods it calls. Example: [`runGenericProbe`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/probes.ts#L472-L482) needs only [`CredentialResolver.resolve`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/types.ts#L83-L85).
- **Keep the core independent.** Business rules do not import HTTP, a database driver or a queue. The core
  defines the port it needs; adapters implement it and only read and write. Example: [`createAuthCore`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/auth/src/core/auth-core.ts#L62-L90) accepts a store [supplied by `harness`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/test/auth/session-core/fixtures/fixtures.mjs#L56-L85).
- **Pay only for what you import.** Give optional capabilities their own entry point and optional
  peer dependencies. The target is package dependencies in one direction, with no cycles. Today cycles and
  undeclared dependencies remain, listed in
  [`package-graph-exceptions.json`](../scripts/package-graph-exceptions.json). CI blocks new ones. See
  [Package dependencies and exports](./package-graph.md).

### Fail safely (`safe-failure`)

- **Answer the caller.** End every failure in a response that contains only what the client may see.
- **Make behaviour observable.** Use the shared structured errors, events and logs, so the operator can
  find the cause that the client does not see.
- **Fail fast and fail closed.** Reject invalid input at the boundary. When a permission is uncertain, deny it. Example: [`authorize`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/auth/src/directory/directory-core.ts#L284-L306) rejects missing, malformed or denied grants.

### Prove it with tests (`tests-that-prove-it`)

- Test normal use first: one person doing several things at once must not see errors.
- Run concurrency and load tests with a clock that advances.
- Test a database adapter on the real database, including a process killed around commit.
- Every implementation of a contract passes the same conformance suite. Check that the suite rejects
  deliberately broken implementations. Example: [`IHttpCallStrategy` status policy tests](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/__tests__/transport-reliability.spec.ts#L106-L124) apply the same expectations to local and HTTP calls with an explicit policy.
- Declare every disabled test, lowered threshold and new exception in the pull request.

### Protect the people who use it (`consumers`)

- **Protect existing users.** Published entry points keep working. A breaking change needs a
  migration path and a changeset.
- Test the design against at least three different consumers, including the simplest one.
- Documentation describes what the code does today.

## Use the framework itself

The framework's components are the patterns to follow. Use them everywhere, in applications and inside
the framework. Do not write a parallel mechanism.

| Need | Use | Never |
| --- | --- | --- |
| Logs, events and HTTP-aware errors | [`event-manager` (`EventModule`)](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/event-manager/src/event.module.ts#L63-L81) ([`YalcEventService`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/event-manager/src/event.service.ts#L102-L126)) with [`logger` (`ImprovedLoggerService`)](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/logger/src/logger-abstract.service.ts#L53-L62) | `console`, another logger or a separate event bus |
| Typed errors | `errors`. Target: cores raise [`YalcDomainError`](https://github.com/NestDevLab/nestjs-yalc/blob/fb4b8421148ab50dd58f0be0e909b7530387edb7/interfaces/src/domain-error.ts#L3-L16) and only the Nest adapter maps it through `YalcEventService`. Today the type exists, but no core raises it and no adapter maps it: [`AuthError`](https://github.com/NestDevLab/nestjs-yalc/blob/fb4b8421148ab50dd58f0be0e909b7530387edb7/auth/src/core/auth-errors.ts#L27) and [`DirectoryError`](https://github.com/NestDevLab/nestjs-yalc/blob/fb4b8421148ab50dd58f0be0e909b7530387edb7/auth/src/directory/directory-errors.ts#L33) extend `Error`. See [`BadRequestError`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/errors/src/error.class.ts#L76-L81) for an existing typed HTTP error. | A private error hierarchy, or a raw Nest exception where `YalcEventService` has a helper |
| Create, read, update, delete and lists | [`crud-gen` (`CrudGenResourceFactory`)](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/crud-gen-resource.factory.ts#L155-L222), for [REST and GraphQL from one model in `phonesResource`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/examples/skeleton/app/apps/skeleton-app/src/phones/phones.resource.ts#L11-L37) | Handwritten CRUD controllers, resolvers or services |
| Business actions, such as assigning a role | One operation key and shared schemas, following [GraphQL and REST parity](./api-naming-conventions.md#4-11-parity-between-graphql-and-rest) and [shared contract requirements](./api-naming-conventions.md#5-shared-contract-requirements) | A generated update that skips the rules, or a custom API style |
| Calls and events between modules | `api-strategy` tokens from [`ApiCallStrategySelectorProvider` and `EventStrategySelectorProvider`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategy-selector.provider.ts#L93-L103), with [`NestLocalEventStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/nest-local-event.strategy.ts#L5-L17) or [`RabbitMqEventStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/rabbitmq-event.strategy.ts#L31-L55) | Injecting another module's providers |
| Database access, migrations and transactions | `database` ([`yalcTypeOrmPostgresOptions`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/database/src/typeorm.helpers.ts#L60-L74), [`DbMigrateService`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/database/src/db-migrate.service.ts#L25-L55)) for access and migrations. It has no helper for application transactions yet; the target is a shared one. Until then, call the TypeORM transaction API directly, as [`dataSource.transaction`](https://github.com/NestDevLab/nestjs-yalc/blob/fb4b8421148ab50dd58f0be0e909b7530387edb7/examples/omnikernel/module/src/omni-extension-projection.service.ts#L337) does here. | A private migration runner or transaction helper |
| Sessions, identities and permissions | [`auth` (`createAuthCore`)](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/auth/src/core/auth-core.ts#L62-L100) for sessions and [identities (`createIdentityDirectory`)](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/auth/src/directory/directory-core.ts#L69-L73), and [`authorization` (`createAuthorization`)](https://github.com/NestDevLab/nestjs-yalc/blob/2c8e0fdeaecf52965b1a9eeb7d4d1113c19f5c47/authorization/src/core/index.ts#L553-L566) for permissions (proposed in [#178](https://github.com/NestDevLab/nestjs-yalc/pull/178)). Until then, use [`DirectoryOptions.authorize`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/auth/src/directory/directory-types.ts#L157-L162). | An application-specific login or permission system |
| Reusable React interfaces | [`reactive-yalc` (`SiteHeader`)](https://github.com/NestDevLab/reactive-yalc/blob/2a34e6cafeee32b00b533f89344a2fb3bc367374/src/components.tsx#L47-L57) (separate React library) | A shared component kept inside one application |

If a component cannot do the job, improve it first. An exception needs evidence, an owner and the
condition that ends it, all recorded in the pull request. A core with no framework imports is not an
exception: its adapter connects it to these components, and that adapter ships with the package.

## Code design

These principles complete the ones above. When two of them pull apart, choose the version that is easier
to read and change, and give the reason in the pull request.

| Principle | What it means here | Example |
| --- | --- | --- |
| Single responsibility | A module has one reason to change. Rules, storage, transport and wiring live in separate files. | [`transitionCheck`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/state-machine.ts#L17-L27) handles state transitions separately from persistence in [`HealthMonitorService.record`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/monitor.ts#L82-L104). |
| Open/closed | Add behaviour with a new strategy, adapter or plugin. Do not add a branch for one consumer to shared code. | Register a token in [`StrategySelectorProviderOptions`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategy-selector.provider.ts#L20-L26) without changing [`StrategySelectorProvider`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategy-selector.provider.ts#L33-L73). |
| Composition over inheritance | Combine small parts. Use a base class only for a stable shared algorithm. | [`FallbackCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/fallback-call.strategy.ts#L42-L60) tries the supplied strategies in order. |
| Immutability by default | Do not change inputs or shared state. Return new values. | [`transitionCheck`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/state-machine.ts#L17-L22) copies the state and filters transitions into a new array. |

## Design patterns

Use a pattern when it solves a problem you have, and call it by its name. These are the ones the
framework already uses. Extend them before introducing another.

| Pattern | Use it for | Example |
| --- | --- | --- |
| Strategy | Interchangeable calls and events between modules | [`IApiCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/context-call.interface.ts#L17-L49) supports [`NestLocalCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/nest-local-call.strategy.ts#L23-L40), [`NestHttpCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/nest-http-call.strategy.ts#L20-L34), [`FallbackCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/fallback-call.strategy.ts#L11-L26) and [`ConditionalCallStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/conditional-call.strategy.ts#L13-L24). |
| Composite | Several strategies used as one | [`CompositeEventStrategy`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/api-strategy/src/strategies/composite-event.strategy.ts#L10-L46) |
| Factory | Building providers, controllers and services from a definition | [`CrudGenResourceFactory`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/crud-gen-resource.factory.ts#L155-L222) |
| Decorator | Declaring metadata next to the model | [`ModelObject`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/object.decorator.ts#L170-L185), [`ModelField`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/object.decorator.ts#L88-L119) |
| Repository | Hiding storage behind a domain-shaped interface | [`OmniScopedRepository.findOneByGuid`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/examples/omnikernel/module/src/omni-scoped.repository.ts#L9-L29) applies the current scope. |
| Ports and adapters | Keeping rules independent of a database or protocol | [`SessionStore`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/auth/src/core/auth-types.ts#L70-L81) in `auth` and its [`transactionalStore` test adapter](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/test/auth/session-core/fixtures/fixtures.mjs#L13-L45) |
| Facade | A small API over a larger package | [`YalcEventService`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/event-manager/src/event.service.ts#L102-L146) |
| Template method | One algorithm with replaceable steps | [`BaseProjectionDialect.explainIndexedEquality`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/projection/projection-dialect.ts#L387-L435) delegates steps to [`SqliteProjectionDialect`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/projection/projection-dialect.ts#L508-L526) and [`PostgresProjectionDialect`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/crud-gen/src/projection/projection-dialect.ts#L612-L630). |
| Plugin | Optional behaviour without a dependency | [`WithPluginSystem`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/utils/src/plugin.helper.ts#L20-L41) |
| Transactional outbox | Publishing an event only if its data was committed | [`HealthMonitorService.record`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/monitor.ts#L54-L66) can write an incident with [`incidents.save`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/monitor.ts#L112-L130) and [passes the transaction manager to `enqueue`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/monitor.ts#L137-L152). [`OutboxNotifier`](https://github.com/NestDevLab/nestjs-yalc/blob/82d34e2ac1681622d96c8650d7534c3c60224a46/health/src/monitor.ts#L19-L42) writes the alert in that transaction. The framework implements only the write side today. `health` has no outbox relay. |

Avoid service locators, hidden global state, classes that do everything, and a pattern added only for
its name.

## Before writing code

State the intent in a few plain sentences, then fill in the YALC reuse table in the
[pull request template](../.github/pull_request_template.md).

[Development quality policy](./development-quality.md) describes the required evidence, the independent
review and the automated checks.
