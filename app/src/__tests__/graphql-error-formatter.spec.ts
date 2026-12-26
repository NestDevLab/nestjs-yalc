import { expect, test } from '@jest/globals';
import { BadRequestException, HttpException } from '@nestjs/common';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';
import { newDefaultError } from '@nestjs-yalc/errors/default.error.js';
import { YalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { GqlError } from '@nestjs-yalc/graphql/plugins/gql.error.js';
import { createGraphQLErrorFormatter } from '../graphql-error-formatter.js';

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

const format = createGraphQLErrorFormatter(true);

test('production only renders the public response', () => {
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
});

test('keeps detailed responses outside production', () => {
  const formatDetailed = createGraphQLErrorFormatter(false);
  const error = new GraphQLError('detail', {
    extensions: { exception: { response: { message: 'development' } } },
  });
  expect(formatDetailed(formatted, error)).toEqual({
    ...formatted,
    message: 'development',
  });
  expect(formatDetailed(formatted, new GraphQLError('detail'))).toEqual({
    ...formatted,
    message: 'detail',
  });
  expect(formatDetailed(formatted, new Error('ignored'))).toEqual(formatted);
});

test('direct and wrapped unmapped domain errors keep their safe message', () => {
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
});

test('production uses a generic fallback for unexpected errors and non-scalar metadata', () => {
  const original = new Error('internal detail');
  original.cause = original;
  const error = new GraphQLError('internal', {
    originalError: original,
    extensions: {
      code: 'INTERNAL_SERVER_ERROR',
      exception: { response: { message: 'internal' } },
    },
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
  [
    newDefaultError(
      BadRequestException,
      { eventEmitter: false },
      { message: ['first', 'second'] },
    ),
    'first, second',
  ],
  [new HttpException('internal', 500), 'Internal server error'],
  [new HttpException('internal', 302), 'Internal server error'],
])('uses only client-facing text for %s', (error, expected) => {
  expect(format(formatted, error).message).toBe(expected);
});

test('keeps the supplied GraphQL code for a query limit', () => {
  const limit = new GqlError('Limit reached', 'internal');
  const input = { ...formatted, extensions: { code: 'QUERY_LIMIT' } };
  expect(format(input, limit).extensions?.code).toBe('QUERY_LIMIT');
});

test('maps HTTP statuses without copying diagnostic codes', () => {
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

test('keeps the rewritten message when a resolver reuses the upstream code', () => {
  const upstream = new GraphQLError('private upstream', {
    extensions: { code: 'NOT_FOUND' },
  });
  const rewritten = new GraphQLError('Item not found', {
    originalError: upstream,
    extensions: { code: 'NOT_FOUND' },
  });
  const located = new GraphQLError('Item not found', {
    originalError: rewritten,
    path: ['item'],
  });
  expect(format(formatted, located)).toMatchObject({
    message: 'Item not found',
    extensions: { code: 'NOT_FOUND' },
  });
});

test('uses the explicitly coded resolver message through GraphQL wrappers', () => {
  const cause = new Error('internal cause');
  const original = new GraphQLError('Choose another name', {
    originalError: cause,
    extensions: { code: 'NAME_TAKEN' },
  });
  const wrapper = new GraphQLError('wrapper', { originalError: original });
  expect(format(formatted, wrapper)).toEqual({
    message: original.message,
    extensions: { code: 'NAME_TAKEN', path: ['items', 0, 'id'] },
  });
  Object.defineProperty(wrapper, 'originalError', { value: wrapper });
  expect(format(formatted, wrapper).message).toBe('Internal server error');
});
