---
"@nestjs-yalc/app": patch
---

Ship production GraphQL response hardening as a patch. Clients receive a
public message, a code and an optional field path. Request and validation
messages remain readable, HTTP client errors use status-specific codes and
unexpected failures use a generic message. Schema suggestions and diagnostic
fields are omitted in production. The application validation pipe also adds
a text summary alongside its structured fields. Development and test modes
keep their detailed GraphQL formatting.
