import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import {
  BadRequestException,
  type ArgumentsHost,
  HttpException,
  Logger,
} from '@nestjs/common';
import { GraphQLModule } from '@nestjs/graphql';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { GqlError } from '@nestjs-yalc/graphql/plugins/gql.error.js';
import {
  AppSystemExceptionFilter,
  GraphQLExceptionFilter,
} from '../graphql-exception.filter.js';
import { validationException } from '../validation-error.js';
import { AppDependencyFactory } from '../app-imports.factory.js';

beforeEach(() => {
  jest.spyOn(Logger, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

async function formatter(config?: { isDev?: boolean; isTest?: boolean }) {
  const registration = jest.spyOn(GraphQLModule, 'forRootAsync');
  AppDependencyFactory('test', [], [], [class ExampleModule {}]);
  const options = registration.mock.calls[0][0];
  const graphql = await options.useFactory!({ get: () => config }, {}, {}, []);
  return graphql.formatError!;
}

const formatted: GraphQLFormattedError = {
  message: 'internal diagnostic',
  path: ['items', 0, 'id'],
  extensions: {
    code: 'BAD_USER_INPUT',
    exception: { stack: 'internal stack' },
    stacktrace: ['internal trace'],
    originalError: { cause: 'internal cause' },
    debug: 'internal data',
  },
};

test('production returns only the public response and logs the full failure', async () => {
  const format = await formatter({ isDev: false, isTest: false });
  const log = jest.spyOn(Logger, 'warn').mockImplementation(() => {});
  const original = new BadRequestException(
    { message: 'Invalid value', diagnostic: 'internal data' },
    { cause: new Error('internal cause') },
  );
  const error = new GraphQLError('internal message', {
    originalError: original,
  });
  const result = format(formatted, error);
  expect(result).toStrictEqual({
    message: 'Invalid value',
    extensions: { code: 'BAD_REQUEST', path: ['items', 0, 'id'] },
  });
  expect(JSON.stringify(result)).not.toMatch(
    /internal|stack|cause|originalError/,
  );
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0][1]).toContain('internal cause');
  expect(log.mock.calls[0][1]).toContain(original.stack!.split('\n')[0]);
});

test.each([{ isDev: true }, { isTest: true }])(
  'keeps detailed responses in %j',
  async (config) => {
    const format = await formatter(config);
    const error = new GraphQLError('detail', {
      extensions: { exception: { response: { message: 'development' } } },
    });
    expect(format(formatted, error)).toEqual({
      ...formatted,
      message: 'development',
    });
    expect(format(formatted, new GraphQLError('detail'))).toEqual({
      ...formatted,
      message: 'detail',
    });
    expect(format(formatted, new Error('ignored'))).toEqual(formatted);
  },
);

test('direct and wrapped unmapped domain errors keep their safe message', async () => {
  const format = await formatter();
  jest.spyOn(Logger, 'error').mockImplementation(() => {});
  const domain = new YalcDomainError('INTERNAL_CODE', 'Unavailable', {
    data: { id: 'private' },
    cause: new Error('internal cause'),
  });
  domain.message = 'internal diagnostic';
  for (const error of [
    domain,
    new GraphQLError('wrapper', { originalError: domain }),
  ]) {
    expect(format(formatted, error)).toStrictEqual({
      message: 'Unavailable',
      extensions: { code: 'INTERNAL_SERVER_ERROR', path: ['items', 0, 'id'] },
    });
  }
  expect(Logger.error).toHaveBeenCalledTimes(2);
  expect(Logger.warn).not.toHaveBeenCalled();
});

test('production uses a generic fallback for unexpected errors and non-scalar metadata', async () => {
  const format = await formatter({});
  jest.spyOn(Logger, 'error').mockImplementation(() => {});
  const original = new Error('internal detail');
  original.cause = original;
  const error = new GraphQLError('internal', {
    originalError: original,
    extensions: { exception: { response: { message: 'internal' } } },
  });
  const malformed = {
    message: 'internal',
    extensions: { code: { stack: 'internal' } },
    path: [{ cause: 'internal' }],
  } as unknown as GraphQLFormattedError;
  for (const input of [
    malformed,
    { message: 'internal', path: ['invalid path'] },
    { message: 'internal', path: [-1] },
    { message: 'internal' },
    { message: 'internal', extensions: { code: 'not a code' } },
  ]) {
    expect(JSON.parse(JSON.stringify(format(input, error)))).toEqual({
      message: 'Internal server error',
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
    });
  }
});

test.each([
  [new GqlError('Limit reached', 'internal'), 'Limit reached'],
  [new HttpException('Invalid item', 400), 'Invalid item'],
  [new HttpException(new Error('internal'), 400), 'Internal server error'],
  [new HttpException({}, 404), 'Internal server error'],
  [new HttpException({ message: ['first', 'second'] }, 422), 'first, second'],
  [new HttpException('internal', 500), 'Internal server error'],
  [new HttpException('internal', 302), 'Internal server error'],
])('uses only client-facing text for %s', async (error, expected) => {
  const format = await formatter({});
  jest.spyOn(Logger, 'error').mockImplementation(() => {});
  expect(format(formatted, error).message).toBe(expected);
});

test('keeps the supplied GraphQL code for a query limit', async () => {
  const format = await formatter({});
  const limit = new GqlError('Limit reached', 'internal');
  const input = { ...formatted, extensions: { code: 'QUERY_LIMIT' } };
  expect(format(input, limit).extensions?.code).toBe('QUERY_LIMIT');
});

test('uses constraint text recursively and preserves structured validation fields', () => {
  const field = {
    property: 'input',
    value: 'sample',
    target: { name: 'sample' },
    children: [
      { property: 'name', constraints: { minLength: 'Enter a longer name' } },
    ],
  };
  expect(validationException([field]).getResponse()).toEqual({
    input: field,
    message: 'Enter a longer name',
  });
  const message = { ...field, property: 'message' };
  expect(validationException([message]).getResponse()).toEqual({
    errors: { message },
    message: 'Enter a longer name',
  });
  expect(validationException([]).getResponse()).toEqual({
    message: 'Invalid request',
  });
});

test('maps HTTP and domain statuses without copying diagnostic codes', async () => {
  const format = await formatter({});
  const mapped = Object.assign(new YalcDomainError('DETAIL', 'Item missing'), {
    getStatus: () => 404,
  });
  expect(format(formatted, mapped).extensions?.code).toBe('NOT_FOUND');
  for (const [status, code] of [
    [400, 'BAD_REQUEST'],
    [401, 'UNAUTHENTICATED'],
    [403, 'FORBIDDEN'],
    [409, 'CONFLICT'],
    [422, 'BAD_USER_INPUT'],
    [429, 'TOO_MANY_REQUESTS'],
    [499, 'BAD_REQUEST'],
  ] as const) {
    expect(
      format(formatted, new HttpException('Try again', status)).extensions
        ?.code,
    ).toBe(code);
  }
  for (const message of [[], ['first', 42]]) {
    expect(format(formatted, new HttpException({ message }, 400)).message).toBe(
      'Internal server error',
    );
  }
});

test('uses the resolver message and terminates repeated GraphQL wrappers', async () => {
  const format = await formatter({});
  const report = jest.spyOn(Logger, 'error').mockImplementation(() => {});
  const original = new GraphQLError('Choose another name');
  const wrapper = new GraphQLError('wrapper', { originalError: original });
  expect(format(formatted, wrapper).message).toBe(original.message);
  Object.defineProperty(wrapper, 'originalError', { value: wrapper });
  expect(format(formatted, wrapper).message).toBe('Internal server error');
  expect(report).toHaveBeenCalledTimes(1);
});

test.each(['graphql', 'rpc'])(
  'unmarked %s contexts retain Nest and system filter handling',
  (type) => {
    const host = {
      getType: () => type,
      getArgByIndex: () => ({}),
    } as unknown as ArgumentsHost;
    const error = new BadRequestException('Bad request');
    expect(new GraphQLExceptionFilter().catch(error, host)).toBeUndefined();
    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const system = new AppSystemExceptionFilter(logger);
    const failure = new TypeError('diagnostic');
    expect(system.catch(failure, host)).toBe(failure);
    expect(logger.error).toHaveBeenCalledTimes(1);
  },
);
