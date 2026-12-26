import { expect, test } from '@jest/globals';
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import * as domain from '../domain.js';

test('the lightweight entry preserves constructor identity', () => {
  expect(domain.YalcDomainError).toBe(YalcDomainError);
  expect(
    domain.isYalcDomainError(new YalcDomainError('busy', 'Try again')),
  ).toBe(true);
});
