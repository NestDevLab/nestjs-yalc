import { expect, test } from '@jest/globals';
import {
  createErrorEmitter,
  defaultErrorEmitter,
  getErrorSink,
  registerErrorSink,
} from '../error-sink.js';

test('standalone errors use the default emitter until a sink registers', () => {
  expect(getErrorSink()).toBe(defaultErrorEmitter);
  const sink = createErrorEmitter();
  registerErrorSink(() => sink);
  expect(getErrorSink()).toBe(sink);
});
