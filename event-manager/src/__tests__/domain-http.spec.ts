import { expect, jest, test } from '@jest/globals';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createMock } from '@golevelup/ts-jest';
import type { ImprovedLoggerService } from '@nestjs-yalc/logger/logger-abstract.service.js';
import { YalcDomainError } from '@nestjs-yalc/errors/domain';
import {
  DefaultError,
  ON_DEFAULT_ERROR_EVENT,
  toHttpError,
} from '@nestjs-yalc/errors';
import { YalcEventService } from '../event.service.js';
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

test.each([
  [404, 'log'],
  [406, 'log'],
  [451, 'log'],
  [429, 'warn'],
  [500, 'error'],
] as const)('domain error %i logs and emits once', (status, level) => {
  const logger = createMock<ImprovedLoggerService>();
  const emitter = new EventEmitter2();
  const service = new YalcEventService(logger, emitter);
  const error = new YalcDomainError('UNAVAILABLE', 'Try again', {
    data: { id: 'secret' },
  });
  const map = { UNAVAILABLE: status };
  const expected = toHttpError(error, map);
  const listen = jest.fn();
  emitter.on(error.code, listen);
  const global = jest.fn();
  const sink = getYalcGlobalEventEmitter();
  sink.on(ON_DEFAULT_ERROR_EVENT, global);
  try {
    const result = service.errorFromDomain(error, map);
    expect(result).toBeInstanceOf(expected.constructor);
    expect(result.getResponse()).toEqual(expected.getResponse());
    expect(JSON.stringify(result.getResponse())).not.toContain('secret');
    expect(logger[level]).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledTimes(1);
    expect(listen).toHaveBeenCalledWith(
      expect.objectContaining({
        level,
        errorInfo: expect.objectContaining({ data: error.data }),
      }),
    );
    expect(global).not.toHaveBeenCalled();
  } finally {
    sink.off(ON_DEFAULT_ERROR_EVENT, global);
  }
});

test('domain adapters accept frozen diagnostics and circular references', () => {
  const logger = createMock<ImprovedLoggerService>();
  const service = new YalcEventService(logger, new EventEmitter2());
  const cause = new Error('private');
  cause.cause = cause;
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const map = { MISSING: 404 };
  for (const data of [Object.freeze({ id: 42 }), circular]) {
    const error = new YalcDomainError('MISSING', 'Unavailable', {
      data,
      cause,
    });
    const direct = toHttpError(error, map);
    const reported = service.errorFromDomain(error, map);
    expect(reported.data).toBe(data);
    expect(reported.getResponse()).toEqual(direct.getResponse());
    expect(reported.cause?.parentCause?.message).toBe('private');
    expect(reported.cause?.parentCause?.parentCause).toBeUndefined();
  }
  expect(logger.log).toHaveBeenCalledTimes(2);
});
