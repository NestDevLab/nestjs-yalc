Rev: 2.0.0
=============

## Breaking changes

* The framework re-exports all of `@nestjs-yalc/audit` 2.0.0, which removes in-process mutation-journal retention cleanup and scheduling. Run retention from a coordinated host command that records failures.

## Changes

* Update `@nestjs-yalc/app` to 1.4.0 for Swagger document options and the Fastify adapter fix.
* Re-export the public entries of `@nestjs-yalc/auth` and `@nestjs-yalc/health`.

Rev: 1.4.0
=============

## Additions

* Export the public `@nestjs-yalc/omnikernel-module` package from the aggregate framework.



Rev: 1.2.1
=============
 
## Additions

* Created documentation for API

## Changes

* Improved generic-resolver type hinting
* Improved code documentation
* Fixed issue with Dataloader where it returned the same result with different parameters
* Add possibility to enable synchronize options for specific db connections
* Change the way we disable typeorm logging to completely avoid logs when TYPEORM_LOGGING is false
* Improved returnValue type-hinting
* Fix tsconfig for dev



Rev: 1.1.0
=============
 ## Added
- New kafka generic controller for nest microservices applications
- Avro deserializer
- Generic interface for debezium data
- New logic in extraArgs: possibility to add a fixed filter with runtime value assignment.

## Changed
- join field type is only JoinType

## Fixed
- DateType  graphql scalar
- Fixed filterConditions problem with some filter on Date type
- Fixed One-to-many relationship problem with nested resource as aggrid type
