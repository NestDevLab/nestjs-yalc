# @nestjs-yalc/interfaces

Shared TypeScript interfaces and utility types used across YALC packages.

Use this package when an application or library needs the common YALC shapes
without importing heavier runtime packages.

## Installation

```bash
npm install @nestjs-yalc/interfaces
```

## Main Exports

- `IPagingParams` for paging/query parameter contracts.
- Field mapper types and guards.
- NestJS helper types such as `ImportType` and decorator type aliases.

## Example

```ts
import type { IPagingParams } from '@nestjs-yalc/interfaces';

function normalizePaging(params: IPagingParams) {
  return {
    skip: params.skip ?? 0,
    take: params.take ?? 25,
  };
}
```

## Domain errors

Import the dedicated entry to keep Nest types out of a core's declarations.

```ts
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';

throw new YalcDomainError('item_missing', 'Item unavailable', {
  data: { itemId },
  cause,
});
```

Use `isYalcDomainError` to narrow caught errors from the same package instance.
Only expose the mapped code and safe message. Keep `data` and `cause` internal.

The domain error guard recognizes errors from duplicate installations in the
same realm via a non-enumerable `Symbol.for('yalc.domain-error')` brand.
Local subclasses still support `instanceof`. The brand is a convention, not a
trust boundary. Validate external data separately.
