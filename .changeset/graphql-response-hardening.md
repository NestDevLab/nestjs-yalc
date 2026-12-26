---
"@nestjs-yalc/app": minor
---

Harden production GraphQL responses. Clients receive a public message, a code
and the available field path. Update clients that read exception details or
other extensions.

`DefaultError` keeps its public message at every status. Raw Nest 5xx and
unexpected failures use a generic message, while unmapped `YalcDomainError`
instances use their safe message. GraphQL validation-pipe errors summarize
constraints and Apollo hides production schema suggestions. REST validation
keeps its existing body. Apollo logs masked context failures and uncoded
GraphQL output coercion errors.
