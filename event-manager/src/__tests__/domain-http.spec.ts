import { expect, jest, test } from '@jest/globals';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createMock } from '@golevelup/ts-jest';
import type { ImprovedLoggerService } from '@nestjs-yalc/logger/logger-abstract.service.js';
import { YalcDomainError } from '@nestjs-yalc/errors/domain';
import {
  DefaultError,
  ON_DEFAULT_ERROR_EVENT,
  AdditionalVerificationNeededError,
  InternalServerError,
  NotAcceptableError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
  getHttpStatusNameByCode,
} from '@nestjs-yalc/errors';
import { getHttpStatusDescription } from '@nestjs-yalc/utils/http.helper.js';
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
  [406, NotAcceptableError],
  [451, AdditionalVerificationNeededError],
] as const)('HTTP helpers select the class for %i', (status, ErrorClass) => {
  const events = new YalcEventService(
    createMock<ImprovedLoggerService>(),
    new EventEmitter2(),
  );
  expect(events.errorHttp('failed', status)).toBeInstanceOf(ErrorClass);
  expect(events.errorHttpResult('failed', status).error).toBeInstanceOf(
    ErrorClass,
  );
  if (status === 406) {
    expect(events.errorNotAcceptable('failed')).toBeInstanceOf(ErrorClass);
  }
});

test.each([
  [404, NotFoundError, 'log'],
  [406, NotAcceptableError, 'log'],
  [429, TooManyRequestsError, 'warn'],
  [451, AdditionalVerificationNeededError, 'log'],
  [503, ServiceUnavailableError, 'error'],
  [500, InternalServerError, 'error'],
  [418, InternalServerError, 'error'],
  [undefined, InternalServerError, 'error'],
] as const)(
  'domain status %s logs and emits once',
  (status, ErrorClass, level) => {
    const logger = createMock<ImprovedLoggerService>();
    const emitter = new EventEmitter2();
    const service = new YalcEventService(logger, emitter);
    const error = new YalcDomainError('UNAVAILABLE', 'Try again', {
      data: { id: 'secret' },
      cause: new Error('private cause'),
    });
    const listen = jest.fn();
    emitter.onAny(listen);
    const global = jest.fn();
    const sink = getYalcGlobalEventEmitter();
    sink.onAny(global);
    try {
      const result = service.errorFromDomain(
        error,
        status ? { UNAVAILABLE: status } : {},
      );
      const expected = status === 418 ? 500 : (status ?? 500);
      expect(result).toBeInstanceOf(ErrorClass);
      expect(result.getStatus()).toBe(expected);
      expect(result.getResponse()).toStrictEqual({
        message: 'Try again',
        error: getHttpStatusNameByCode(expected),
        statusCode: expected,
        statusCodeDescription: getHttpStatusDescription(expected),
      });
      expect(result.data).toBe(error.data);
      expect(result.cause?.parentCause?.message).toBe('private cause');
      for (const method of [
        'log',
        'warn',
        'error',
        'debug',
        'verbose',
        'fatal',
      ] as const) {
        expect(logger[method]).toHaveBeenCalledTimes(method === level ? 1 : 0);
      }
      expect(listen).toHaveBeenCalledTimes(1);
      expect(listen).toHaveBeenCalledWith(
        error.code,
        expect.objectContaining({
          eventName: error.code,
          level,
          errorInfo: expect.objectContaining({ data: error.data }),
        }),
      );
      expect(global).not.toHaveBeenCalled();
    } finally {
      sink.offAny(global);
    }
  },
);

test('call options override the event name and mask log and event data', () => {
  const logger = createMock<ImprovedLoggerService>();
  const emitter = new EventEmitter2();
  const service = new YalcEventService(logger, emitter);
  const listen = jest.fn();
  emitter.onAny(listen);
  const data = Object.freeze({ id: 'secret', retry: true });
  const error = new YalcDomainError('BUSY', 'Try again', { data });
  const result = service.errorFromDomain(
    error,
    { BUSY: 429 },
    {
      eventName: 'queue.busy',
      mask: ['id'],
      config: { alert: true },
    },
  );
  const masked = expect.objectContaining({ id: '[REDACTED]', retry: true });
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    'queue.busy',
    expect.objectContaining({
      data: expect.objectContaining({ data: masked }),
    }),
  );
  expect(listen).toHaveBeenCalledTimes(1);
  expect(listen).toHaveBeenCalledWith(
    'queue.busy',
    expect.objectContaining({
      data: masked,
      errorInfo: expect.objectContaining({ data: masked }),
      config: { alert: true },
    }),
  );
  expect(result.getResponse().message).toBe('Try again');
  expect(data.id).toBe('secret');
});

test('logger opt-out, alternate emitter and aliases follow HTTP options', () => {
  const logger = createMock<ImprovedLoggerService>();
  const emitter = new EventEmitter2();
  const service = new YalcEventService(logger, emitter);
  const alternate = new EventEmitter2();
  const primary = jest.fn();
  const alias = jest.fn();
  const original = jest.fn();
  emitter.onAny(original);
  alternate.on('BUSY', primary);
  alternate.on('retry', alias);
  const error = new YalcDomainError('BUSY', 'Try again');
  const result = service.errorFromDomain(
    error,
    { BUSY: 503 },
    {
      logger: false,
      event: { emitter: alternate },
      eventAliases: ['retry'],
      response: { retryAfter: 30 },
    },
  );
  expect(result.getResponse()).toMatchObject({
    message: 'Try again',
    retryAfter: 30,
  });
  expect(logger.error).not.toHaveBeenCalled();
  expect(original).not.toHaveBeenCalled();
  expect(primary).toHaveBeenCalledTimes(1);
  expect(alias).toHaveBeenCalledTimes(1);
});

test('domain adapters accept frozen diagnostics and circular references', () => {
  const logger = createMock<ImprovedLoggerService>();
  const service = new YalcEventService(logger, new EventEmitter2());
  const cause = new Error('private');
  cause.cause = cause;
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const map = { MISSING: 404 } as const;
  for (const data of [Object.freeze({ id: 42 }), circular]) {
    const error = new YalcDomainError('MISSING', 'Unavailable', {
      data,
      cause,
    });
    const reported = service.errorFromDomain(error, map);
    expect(reported.data).toBe(data);
    expect(reported.getResponse()).toMatchObject({
      message: 'Unavailable',
      statusCode: 404,
    });
    expect(JSON.stringify(reported.getResponse())).not.toContain('private');
    expect(reported.cause?.parentCause?.message).toBe('private');
    expect(reported.cause?.parentCause?.parentCause).toBeUndefined();
  }
  expect(logger.log).toHaveBeenCalledTimes(2);
});
