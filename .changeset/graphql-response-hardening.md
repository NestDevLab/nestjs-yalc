---
"@nestjs-yalc/app": patch
---

Ship production GraphQL response hardening as a patch. Clients receive a
public message, a code and an optional field path. Request and validation
messages remain readable, HTTP client errors use status-specific codes and
unexpected failures use a generic message. Schema suggestions and diagnostic
fields are omitted in production. Unmapped domain errors keep their safe
message and use `INTERNAL_SERVER_ERROR`. Development and test modes keep
their detailed GraphQL formatting.

REST validation responses now include a top-level `message` string that
summarizes the failed constraints. Structured field errors stay at the top
level unless a DTO field named `message` fails validation. In that case,
the entire field map moves under `errors`, including `errors.message`.
