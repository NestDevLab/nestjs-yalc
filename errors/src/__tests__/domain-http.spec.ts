import { expect, test } from '@jest/globals';
import { YalcDomainError } from '../domain.js';
import {
  AdditionalVerificationNeededError,
  InternalServerError,
  NotAcceptableError,
  NotFoundError,
  toHttpError,
  MissingArgumentsError,
} from '../index.js';
import { MissingArgumentsError as LegacyError } from '@nestjs-yalc/crud-gen/missing-arguments.error.js';

test('the legacy class keeps its identity', () => {
  expect(MissingArgumentsError).toBe(LegacyError);
});

test.each([
  [404, NotFoundError, 404],
  [406, NotAcceptableError, 406],
  [451, AdditionalVerificationNeededError, 451],
  [599, InternalServerError, 500],
] as const)(
  'maps %i and keeps diagnostics internal',
  (status, ErrorClass, expected) => {
    const data = { value: 'private' };
    const error = new YalcDomainError('MISSING', 'Unavailable', {
      data,
      cause: new Error('private cause'),
    });
    const result = toHttpError(error, { MISSING: status });
    expect(result).toBeInstanceOf(ErrorClass);
    expect(result.data).toBe(data);
    expect(result.getStatus()).toBe(expected);
    expect(result.getResponse()).toMatchObject({
      message: 'Unavailable',
      statusCode: expected,
    });
    expect(JSON.stringify(result.getResponse())).not.toContain('private');
  },
);
