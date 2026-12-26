---
"@nestjs-yalc/errors": minor
"@nestjs-yalc/event-manager": minor
"@nestjs-yalc/utils": patch
---

Map domain errors through `YalcEventService.errorFromDomain`. Missing mappings
and unsupported statuses fall back to 500. The HTTP helpers now select
`NotAcceptableError` for 406 and `AdditionalVerificationNeededError` for 451.
Unsupported statuses log at the `error` level.
HTTP 451 responses use the status name `Unavailable for legal reasons`.
`getLogLevelByStatus` returns a Nest `LogLevel`.

Errors owns the global emitter, result types and status-based log levels.
Existing EventManager imports remain available. Upgrade both packages to
1.4 or later and use a single installed copy of Errors. Errors now requires
`@nestjs-yalc/types@^1.3.3` and `@nestjs/event-emitter@^3.0.1` as peers.
Import CrudGen explicitly if your application relies on its initialization.
