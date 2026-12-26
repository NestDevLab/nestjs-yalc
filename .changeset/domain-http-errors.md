---
"@nestjs-yalc/errors": minor
"@nestjs-yalc/event-manager": minor
"@nestjs-yalc/utils": patch
---

Map domain failures with `YalcEventService.errorFromDomain(error, mapping, options?)`.
The service logs and emits once by default and keeps diagnostics out of the
HTTP response. Masking now works with frozen data and preserves the input.

`errorHttp` and `errorHttpResult` now return `NotAcceptableError` for 406 and
`AdditionalVerificationNeededError` for 451 instead of falling back to 500.
Unsupported statuses fall back to 500 and log at the error level.

Errors now requires peers `@nestjs-yalc/types@^1.3.3` and
`@nestjs/event-emitter@^3.0.1` alongside `@nestjs/common`. Upgrade Errors and
EventManager to 1.4 or later and keep one installed copy of Errors to share the
global emitter. Existing EventManager emitter and helper imports still work.
`getLogLevelByStatus` now uses Nest's log levels in place of TypeORM's
`LogLevel` and returns `'log' | 'warn' | 'error'`.

Errors and Utils load fewer modules. Import CrudGen explicitly if your
application relies on its initialization.
