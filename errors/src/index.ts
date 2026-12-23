/* istanbul ignore file */

export { MissingArgumentsError } from '@nestjs-yalc/crud-gen/missing-arguments.error.js';
export * from './error.enum.js';
export * from './error.class.js';
export * from './default.error.js';
export * from './result.error.js';
export * from './log-level.js';
export type { Result, PromiseResult } from './result.types.js';
export { toHttpError, type DomainErrorMapping } from './domain-http.js';
