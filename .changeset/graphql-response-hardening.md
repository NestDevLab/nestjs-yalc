---
"@nestjs-yalc/app": minor
---

Harden production GraphQL responses. Clients receive a public message, a code
and the available field path. Update clients that read exception details or
other extensions.

`DefaultError` keeps its public message at every status, including joined
message arrays. GraphQL validation-pipe errors summarize constraints and Apollo
hides production schema suggestions. The app logs masked context failures,
including raw Nest 5xx exceptions.
