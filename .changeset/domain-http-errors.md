---
"@nestjs-yalc/errors": minor
"@nestjs-yalc/event-manager": minor
"@nestjs-yalc/utils": patch
---

Map domain errors to safe HTTP responses with `toHttpError` and
`YalcEventService.errorFromDomain`. Keep existing error and event imports
while reducing the modules loaded by Errors and Utils.
