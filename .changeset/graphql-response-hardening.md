---
"@nestjs-yalc/app": minor
---

**What can break**

- Production GraphQL errors no longer include `extensions.exception` or internal details.
- In production, every HTTP 4xx exception now gets a code based on its status instead of `INTERNAL_SERVER_ERROR`. HTTP 400 errors, including validation failures, now use `BAD_REQUEST`. Other mappings include 401 → `UNAUTHENTICATED`, 403 → `FORBIDDEN`, 404 → `NOT_FOUND`, 409 → `CONFLICT` and 422 → `BAD_USER_INPUT`.
- Unexpected failures and HTTP 5xx exceptions now return `Internal server error` instead of the raw message. Domain errors mapped to 5xx keep their safe message and use their own status code, such as `SERVICE_UNAVAILABLE` for 503.
- GraphQL validation pipe errors now show a summary of the failed constraints instead of `Bad Request Exception`.
- Production errors no longer include schema suggestions such as “Did you mean ...”.
- REST validation responses add a `message` string. If a DTO field named `message` fails validation, the entire field map moves under `errors`, including `errors.message`.
- When GraphQL modules are present, `AppDependencyFactory` now registers a global `APP_FILTER`. If you use custom global filters, check their registration order. It determines which filter handles an exception first.

This is a minor release because clients may rely on undocumented details
that appeared in production responses by accident. Development and test
formatting stay unchanged. Apollo variable coercion and user-input errors
keep `BAD_USER_INPUT`.
