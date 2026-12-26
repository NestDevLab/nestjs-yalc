# @nestjs-yalc/errors

Typed application errors and Result helpers for YALC and NestJS applications.

Use this package with `@nestjs-yalc/event-manager` when you need errors that
can carry safe client responses, internal diagnostics, structured data, HTTP
status codes, and logging metadata.

## Installation

```bash
npm install @nestjs-yalc/errors
```

## Main Exports

- `DefaultError` and HTTP-aware subclasses.
- Error enums and result helpers.
- `MissingArgumentsError` re-exported from CrudGen for compatibility.

## Example

```ts
import { BadRequestError } from '@nestjs-yalc/errors';

throw new BadRequestError('user.invalidEmail', {
  response: { message: 'Invalid email address.' },
  data: { field: 'email' },
});
```

## Documentation

- Error handling guide:
  https://github.com/NestDevLab/nestjs-yalc/blob/dev/docs/error-handling.md
- DefaultError library:
  https://github.com/NestDevLab/nestjs-yalc/blob/dev/docs/errors.md

## Domain errors

`@nestjs-yalc/errors/domain` re-exports `YalcDomainError` and `isYalcDomainError`
from `@nestjs-yalc/interfaces/domain-error` without loading the HTTP error classes.
In the core, throw `new YalcDomainError('MISSING', 'Item not found', { data })`.
Keep the HTTP mapping in the Nest adapter.

```ts
import type { DomainErrorMapping } from '@nestjs-yalc/errors';
import type { YalcDomainError } from '@nestjs-yalc/errors/domain';
import type { YalcEventService } from '@nestjs-yalc/event-manager';

const statuses = { MISSING: 404 } satisfies DomainErrorMapping<'MISSING'>;

function report(error: YalcDomainError<'MISSING'>, events: YalcEventService): never {
  throw events.errorFromDomain(error, statuses, { mask: ['itemId'] });
}
```

`errorFromDomain` uses `errorHttp` to log, emit and return the matching
`DefaultError`. Only `getResponse()` is client-facing. Its message defaults
to `safeMessage`. Missing mappings fall back to 500.

`getLogLevelByStatus` and `getLogLevelByError` select the log level for a
status or error. The package also exports the `Result` and `PromiseResult` types.
