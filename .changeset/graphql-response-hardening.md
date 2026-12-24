---
"@nestjs-yalc/app": minor
---

**What can break**

- Production GraphQL errors no longer include `extensions.exception` or internal details.
- Some errors that used to return `INTERNAL_SERVER_ERROR` now return a more specific code, such as `NOT_FOUND`, `CONFLICT` or `SERVICE_UNAVAILABLE`.
- REST validation responses add a `message` string. If a DTO field named `message` fails validation, the entire field map moves under `errors`, including `errors.message`.

This is a minor release because clients may have relied on details included
by accident in an undocumented production response. Development and test
formatting stay unchanged.

HTTP 400 exceptions keep `BAD_REQUEST`. Apollo variable coercion and
user-input errors keep `BAD_USER_INPUT`.
