---
"@nestjs-yalc/errors": minor
"@nestjs-yalc/event-manager": minor
"@nestjs-yalc/utils": patch
---

Map domain errors to safe HTTP responses with `toHttpError` and
`YalcEventService.errorFromDomain`. Keep existing error and event imports
while reducing the modules loaded by Errors and Utils.

When present, the optional peer `@nestjs-yalc/event-manager` must be `^1.4.0`
so it registers the shared error sink. Upgrade both packages together and
deduplicate Errors. Applications relying on Errors to load CrudGen must
import CrudGen explicitly.
