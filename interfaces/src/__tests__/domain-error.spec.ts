import { expect, test } from '@jest/globals';
import { isYalcDomainError, YalcDomainError } from '../domain-error.js';

test('preserves codes, subclass identity and non-enumerable diagnostics', () => {
  class Missing extends YalcDomainError<'missing'> {}
  const cause = new Error('internal');
  const data = { detail: 'internal' };
  const error = new Missing('missing', 'Unavailable', { data, cause });
  expect(isYalcDomainError(error)).toBe(true);
  expect(error.name).toBe('Missing');
  expect(error.message).toBe(error.safeMessage);
  expect(error.code).toBe('missing');
  expect(error.cause).toBe(cause);
  expect(error.data).toBe(data);
  expect(JSON.stringify(error)).not.toContain('internal');
  expect(isYalcDomainError({ ...error })).toBe(false);
  expect(isYalcDomainError(null)).toBe(false);
  expect(new YalcDomainError('missing', 'Unavailable').data).toBeUndefined();
});

test('recognizes independent installations while preserving instanceof', () => {
  const local = new YalcDomainError('test', 'message');
  expect(local).toBeInstanceOf(YalcDomainError);
  expect(isYalcDomainError(new Error())).toBe(false);
  const external = Object.defineProperty(
    new Error(),
    Symbol.for('yalc.domain-error'),
    { value: true },
  );
  expect(external).not.toBeInstanceOf(YalcDomainError);
  expect(isYalcDomainError(external)).toBe(true);
});
