import { inspect } from 'node:util';
import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { isDefaultErrorMixin } from '@nestjs-yalc/errors/default.error.js';
import { isYalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { GqlError } from '@nestjs-yalc/graphql/plugins/gql.error.js';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';
import type { IServiceConf } from './conf.type.js';

const graphQLName = /^[_a-zA-Z][_a-zA-Z0-9]*$/;

const requestCodes = new Set<unknown>([
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'BAD_USER_INPUT',
]);

// Schema transforms can wrap a resolver exception more than once.
function originalError(error: unknown) {
  const seen = new Set<GraphQLError>();
  while (error instanceof GraphQLError && error.originalError) {
    if (seen.has(error)) return undefined;
    seen.add(error);
    error = error.originalError;
  }
  return error;
}

function statusCode(status: number) {
  if (status === 400 || status === 422) return 'BAD_USER_INPUT';
  if (status === 401) return 'UNAUTHENTICATED';
  return HttpStatus[status] ?? 'BAD_REQUEST';
}

function clientResponse(error: unknown, gql?: GraphQLError) {
  if (isYalcDomainError(error)) {
    const status =
      'getStatus' in error && typeof error.getStatus === 'function'
        ? error.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;
    return {
      message: error.safeMessage,
      code: statusCode(status),
      serverError: status >= 500,
    };
  }
  if (error instanceof GqlError)
    return { message: error.message, code: 'BAD_USER_INPUT' };
  // Apollo's pathless request message includes the variable name and applies
  // its suggestion policy, even when a scalar raised an ordinary Error.
  if (gql && !gql.path && requestCodes.has(gql.extensions.code))
    return { message: gql.message };
  if (error instanceof GraphQLError) return { message: error.message };
  if (!(error instanceof HttpException)) return;
  const status = error.getStatus();
  if (status < 400 || status >= 500) return;
  const response = error.getResponse();
  const message =
    typeof response === 'string'
      ? response
      : !(response instanceof Error) && 'message' in response
        ? response.message
        : undefined;
  const code = statusCode(status);
  if (typeof message === 'string') return { message, code };
  if (
    Array.isArray(message) &&
    message.length &&
    message.every((item) => typeof item === 'string')
  )
    return { message: message.join(', '), code };
  return { code, message: undefined };
}

export function createGraphQLErrorFormatter(
  conf: Pick<IServiceConf, 'isDev' | 'isTest'> | undefined,
) {
  return (
    formatted: GraphQLFormattedError,
    error: unknown,
  ): GraphQLFormattedError => {
    const gql = error instanceof GraphQLError ? error : undefined;
    if (conf?.isDev || conf?.isTest) {
      const exception = gql?.extensions.exception as
        | { response?: { message?: string } }
        | undefined;
      return {
        ...formatted,
        message:
          exception?.response?.message || gql?.message || formatted.message,
      };
    }

    const original = originalError(error);
    const code = formatted.extensions?.code;
    const path = Array.isArray(formatted.path)
      ? [...formatted.path]
      : undefined;
    const client = clientResponse(original, gql);
    const message = client?.message;
    const fallback = typeof message !== 'string';
    if (
      !(
        original instanceof HttpException &&
        isDefaultErrorMixin(original) &&
        original.logger
      )
    ) {
      const detail = inspect(original, { customInspect: false });
      if (!client || client.serverError)
        Logger.error('GraphQL request failed', detail);
      else Logger.warn('GraphQL request rejected', detail);
    }
    return {
      message: fallback ? 'Internal server error' : message,
      extensions: {
        code:
          client?.code ??
          (typeof code === 'string' && graphQLName.test(code)
            ? code
            : 'INTERNAL_SERVER_ERROR'),
        path: path?.every((part) =>
          typeof part === 'string'
            ? graphQLName.test(part)
            : Number.isSafeInteger(part) && part >= 0,
        )
          ? path
          : undefined,
      },
    };
  };
}
