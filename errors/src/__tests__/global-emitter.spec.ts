import { expect, jest, test } from '@jest/globals';
import { DefaultError, ON_DEFAULT_ERROR_EVENT } from '../default.error.js';
import {
  createGlobalEventEmitter,
  getYalcGlobalEventEmitter,
  setYalcGlobalEventEmitter,
} from '../global-emitter.js';

test('DefaultError follows global replacements and respects explicit overrides', () => {
  const original = getYalcGlobalEventEmitter();
  try {
    const next = createGlobalEventEmitter();
    const listener = jest.fn();
    next.on(ON_DEFAULT_ERROR_EVENT, listener);
    expect(new DefaultError().eventEmitter).toBe(next);
    new DefaultError('disabled', { eventEmitter: false });
    new DefaultError('explicit', { eventEmitter: original });
    expect(listener).toHaveBeenCalledTimes(1);
    setYalcGlobalEventEmitter(original);
    expect(new DefaultError('reset', { eventEmitter: true }).eventEmitter).toBe(
      original,
    );
  } finally {
    setYalcGlobalEventEmitter(original);
  }
});
