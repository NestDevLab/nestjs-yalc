import { expect, test } from '@jest/globals';
import { MissingArgumentsError } from '../index.js';
import { MissingArgumentsError as LegacyError } from '@nestjs-yalc/crud-gen/missing-arguments.error.js';

test('the legacy class keeps its identity', () => {
  expect(MissingArgumentsError).toBe(LegacyError);
});
