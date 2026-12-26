import { expect, test } from '@jest/globals';
import { getLogLevelByError, getLogLevelByStatus } from '../log-level.js';
import { NotFoundError } from '../error.class.js';

test('status and class lookup preserve the original levels', () => {
  expect(getLogLevelByStatus(200)).toBe('log');
  expect(getLogLevelByStatus(400)).toBe('log');
  expect(getLogLevelByStatus(429)).toBe('warn');
  expect(getLogLevelByStatus(500)).toBe('error');
  expect(getLogLevelByError(NotFoundError)).toBe('log');
  expect(getLogLevelByError(new Error())).toBe('error');
  expect(getLogLevelByError({})).toBe('log');
  class Custom {
    getStatus() {
      return 429;
    }
  }
  expect(getLogLevelByError(Custom)).toBe('warn');
});
