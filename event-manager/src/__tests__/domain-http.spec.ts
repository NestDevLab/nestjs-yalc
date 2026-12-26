import { expect, jest, test } from '@jest/globals';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createMock } from '@golevelup/ts-jest';
import type { ImprovedLoggerService } from '@nestjs-yalc/logger/logger-abstract.service.js';
import { YalcDomainError } from '@nestjs-yalc/errors/domain';
import {
  AdditionalVerificationNeededError,
  DefaultError,
  type IDefaultErrorOptions,
  InternalServerError,
  NotAcceptableError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '@nestjs-yalc/errors';
import type { IEventPayload } from '../event.js';
import { YalcEventService } from '../event.service.js';
import { getYalcGlobalEventEmitter } from '../global-emitter.js';

test.each([
  [406, NotAcceptableError],
  [451, AdditionalVerificationNeededError],
] as const)('HTTP helpers select the class for %i', (status, ErrorClass) => {
  const events = new YalcEventService(
    createMock<ImprovedLoggerService>(),
    new EventEmitter2(),
  );
  const result = events.errorHttp('failed', status, {
    response: { message: 'Unavailable' },
  });
  expect(result).toBeInstanceOf(ErrorClass);
  expect(events.errorHttpResult('failed', status).error).toBeInstanceOf(
    ErrorClass,
  );
  if (status === 451) {
    expect(result.getResponse()).toStrictEqual({
      error: 'Unavailable for legal reasons',
      message: 'Unavailable',
      statusCode: 451,
      statusCodeDescription: '451: Unavailable due to legal reasons.',
    });
  }
});

test('direct errorHttp logs unsupported statuses as internal errors', () => {
  const logger = createMock<ImprovedLoggerService>();
  const events = new YalcEventService(logger, new EventEmitter2());
  const result = events.errorHttp('failed', 418);

  expect(result).toBeInstanceOf(InternalServerError);
  expect(result.getStatus()).toBe(500);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(logger.log).not.toHaveBeenCalled();
  expect(logger.warn).not.toHaveBeenCalled();
});

test('errorHttp preserves custom error data defaults when data is omitted', () => {
  class ErrorWithDefaults extends DefaultError {
    constructor(message?: string, options?: IDefaultErrorOptions) {
      super(message, { ...options, data: options?.data ?? { retry: true } });
    }
  }

  const events = new YalcEventService(
    createMock<ImprovedLoggerService>(),
    new EventEmitter2(),
  );
  const result = events.errorHttp('failed', 500, {
    errorClass: ErrorWithDefaults,
  });
  expect(result).toBeInstanceOf(ErrorWithDefaults);
  expect(result.data).toEqual({ retry: true });
  expect(result.getEventPayload().data).toEqual({ retry: true });
});

test.each([
  [404, 404, NotFoundError, 'log'],
  [406, 406, NotAcceptableError, 'log'],
  [429, 429, TooManyRequestsError, 'warn'],
  [451, 451, AdditionalVerificationNeededError, 'log'],
  [503, 503, ServiceUnavailableError, 'error'],
  [500, 500, InternalServerError, 'error'],
  [418, 500, InternalServerError, 'error'],
  [undefined, 500, InternalServerError, 'error'],
] as const)(
  'domain status %s logs and emits once',
  (status, expected, ErrorClass, level) => {
    const logger = createMock<ImprovedLoggerService>();
    const emitter = new EventEmitter2();
    const events = new YalcEventService(logger, emitter);
    const listen = jest.fn();
    emitter.onAny(listen);
    const global = jest.fn();
    const sink = getYalcGlobalEventEmitter();
    sink.onAny(global);
    try {
      const error = new YalcDomainError('BUSY', 'Try again');
      const result = events.errorFromDomain(error, { BUSY: status });
      expect(result).toBeInstanceOf(ErrorClass);
      expect(result.getStatus()).toBe(expected);
      expect(result.getResponse()).toMatchObject({
        message: 'Try again',
        statusCode: expected,
      });
      for (const method of ['log', 'warn', 'error'] as const) {
        expect(logger[method]).toHaveBeenCalledTimes(method === level ? 1 : 0);
      }
      expect(listen).toHaveBeenCalledTimes(1);
      expect(listen).toHaveBeenCalledWith(
        'BUSY',
        expect.objectContaining({ eventName: 'BUSY', level }),
      );
      expect(global).not.toHaveBeenCalled();
    } finally {
      sink.offAny(global);
    }
  },
);

class Diagnostic {
  #queue = 'orders';
  readonly kind = 'queue';
  toJSON() {
    return this.#queue;
  }
}

test('masks frozen domain data for the logger, event and returned error', () => {
  class V {
    constructor(readonly value: string) {}
  }

  const logger = createMock<ImprovedLoggerService>();
  const emitter = new EventEmitter2();
  const events = new YalcEventService(logger, emitter);
  const listen = jest.fn();
  emitter.on('queue.busy', listen);
  const diagnostic = Object.freeze(new Diagnostic());
  const value = Object.freeze(new V('secret'));
  const data = Object.freeze([Object.freeze({ value, diagnostic })]);
  const error = Object.freeze(new YalcDomainError('BUSY', 'Try again', { data }));
  const result = events.errorFromDomain(error, { BUSY: 429 }, {
    eventName: 'queue.busy',
    mask: ['[0].value.value'],
  });

  const masked = { 0: { value: { value: '[REDACTED]' }, diagnostic: 'orders' } };
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(logger.warn).toHaveBeenCalledWith(
    'queue.busy',
    expect.objectContaining({
      data: expect.objectContaining({ data: expect.objectContaining(masked) }),
    }),
  );
  expect(listen).toHaveBeenCalledTimes(1);
  expect(listen).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining(masked),
      errorInfo: expect.objectContaining({
        data: expect.objectContaining(masked),
      }),
    }),
  );
  expect(result.data).toMatchObject(masked);
  for (const output of [
    jest.mocked(logger.warn).mock.calls,
    listen.mock.calls,
    result,
  ]) {
    expect(JSON.stringify(output)).not.toContain('secret');
  }
  expect(result.toString()).not.toContain('secret');
  expect(error.data).toBe(data);
  expect(data[0]).toEqual({ value, diagnostic });
  expect(value.value).toBe('secret');
  expect(diagnostic.toJSON()).toBe('orders');
});

test.each([false, true])(
  'unmasked diagnostics remain intact (frozen: %s)',
  (freeze) => {
    const emitter = new EventEmitter2();
    const events = new YalcEventService(
      createMock<ImprovedLoggerService>(),
      emitter,
    );
    const listen = jest.fn<(payload: IEventPayload) => void>();
    emitter.on('BUSY', listen);
    const diagnostic = Object.freeze(new Diagnostic());
    const data = { diagnostic };
    if (freeze) Object.freeze(data);
    const error = new YalcDomainError('BUSY', 'Try again', { data });
    const result = events.errorFromDomain(error, {});

    expect(error.data).toBe(data);
    expect(data).toStrictEqual({ diagnostic });
    expect(result.data).toBe(data);
    expect(listen).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { diagnostic, eventName: 'BUSY' },
        errorInfo: expect.objectContaining({ data }),
      }),
    );
    expect(listen.mock.calls[0][0].errorInfo?.data).toBe(data);
  },
);

test.each([
  ['secret', { message: '[REDACTED]' }],
  [undefined, undefined],
] as const)(
  'handles domain diagnostics with mask and data %s',
  (data, expected) => {
    const events = new YalcEventService(
      createMock<ImprovedLoggerService>(),
      new EventEmitter2(),
    );
    const error = new YalcDomainError('BUSY', 'Try again', { data });
    const result = events.errorFromDomain(error, {}, { mask: ['message'] });
    expect(result.data).toEqual(expected);
  },
);

test('the mapping and domain cause win when reusing HTTP options', () => {
  const events = new YalcEventService(
    createMock<ImprovedLoggerService>(),
    new EventEmitter2(),
  );
  const cause = new Error('Unrelated cause');
  const response = { message: 'Retry later', retryAfter: 30, statusCode: 404 };
  const data = { source: 'other' };
  const options = { cause, data, response, logger: false as const };
  expect(events.errorNotFound('missing', options)).toBeInstanceOf(NotFoundError);
  const error = new YalcDomainError('BUSY', 'Try again', {
    cause: new Error('Queue full'),
  });
  const result = events.errorFromDomain(error, { BUSY: 503 }, options);

  expect(result).toBeInstanceOf(ServiceUnavailableError);
  expect(result.getStatus()).toBe(503);
  expect(result.getResponse()).toMatchObject({
    message: 'Retry later',
    retryAfter: 30,
    statusCode: 503,
  });
  expect(result.data).toBeUndefined();
  expect(result.cause).toMatchObject({
    message: 'Try again',
    parentCause: { message: 'Queue full' },
  });
  expect(options).toMatchObject({ cause, data, response, errorClass: NotFoundError });
});

test('the configured formatter receives the full domain code', () => {
  const emitter = new EventEmitter2();
  const formatter = jest.fn((code: string) => `on${code}`);
  const events = new YalcEventService(
    createMock<ImprovedLoggerService>(),
    emitter,
    { formatter },
  );
  const listen = jest.fn();
  emitter.on('onBUSY', listen);
  const error = new YalcDomainError('BUSY', 'Try again');
  const result = events.errorFromDomain(error, { BUSY: 429 });
  expect(formatter).toHaveBeenCalledWith('BUSY');
  expect(result.eventName).toBe('onBUSY');
  expect(listen).toHaveBeenCalledTimes(1);
});

test.each(['constructor', 'toString'] as const)(
  'ignores inherited mappings for %s',
  (code) => {
    const events = new YalcEventService(
      createMock<ImprovedLoggerService>(),
      new EventEmitter2(),
    );
    const error = new YalcDomainError(code, 'Try again');
    const mapping = Object.create({ [code]: 404 });
    expect(events.errorFromDomain(error, mapping)).toBeInstanceOf(
      InternalServerError,
    );
  },
);
