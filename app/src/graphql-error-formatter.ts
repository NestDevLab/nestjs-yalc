import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { isDefaultErrorMixin } from '@nestjs-yalc/errors/default.error.js';
import { isYalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { GqlError } from '@nestjs-yalc/graphql/plugins/gql.error.js';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';
import type { IServiceConf } from './conf.type.js';
import { validationMessage } from './validation-error.js';

const graphQLName = /^[_a-zA-Z][_a-zA-Z0-9]*$/;

const graphQLRequestErrorCodes = new Set<unknown>([
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'BAD_USER_INPUT',
  'BAD_REQUEST',
  'OPERATION_RESOLUTION_FAILURE',
  'PERSISTED_QUERY_NOT_FOUND',
  'PERSISTED_QUERY_NOT_SUPPORTED',
]);

// Schema transforms can wrap a resolver exception more than once.
export function unwrapGraphQLError(error: unknown) {
  const seen = new Set<GraphQLError>();
  while (error instanceof GraphQLError && error.originalError) {
    if (seen.has(error)) return undefined;
    seen.add(error);
    error = error.originalError;
  }
  return error;
}

function isGraphQLRequestError(error: GraphQLError) {
  return !error.path && graphQLRequestErrorCodes.has(error.extensions.code);
}

export function validGraphQLCode(code: unknown): code is string {
  return typeof code === 'string' && graphQLName.test(code);
}

function statusCode(status: number) {
  if (status === 422) return 'BAD_USER_INPUT';
  if (status === 401) return 'UNAUTHENTICATED';
  return (
    HttpStatus[status] ??
    (status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'BAD_REQUEST')
  );
}

export function getPublicErrorResponse(error: unknown, gql?: GraphQLError) {
  if (isYalcDomainError(error))
    return { message: error.safeMessage, code: 'INTERNAL_SERVER_ERROR' };
  if (error instanceof GqlError) return { message: error.message };
  // Apollo's pathless request message includes the variable name and applies
  // its suggestion policy, even when a scalar raised an ordinary Error.
  if (gql && isGraphQLRequestError(gql)) return { message: gql.message };
  if (error instanceof GraphQLError) {
    const code = error.extensions.code;
    if (validGraphQLCode(code)) return { message: error.message, code };
  }
  if (!(error instanceof HttpException)) return;
  const status = error.getStatus();
  if (isDefaultErrorMixin(error))
    return { message: error.getResponse().message, code: statusCode(status) };
  if (status < 400 || status >= 500) return;
  const code = statusCode(status);
  if (error instanceof BadRequestException) {
    const summary = validationMessage(error);
    if (summary) return { message: summary, code };
  }
  const response = error.getResponse();
  const message =
    typeof response === 'string'
      ? response
      : response && !(response instanceof Error) && 'message' in response
        ? response.message
        : undefined;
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

    const client = getPublicErrorResponse(unwrapGraphQLError(error), gql);
    const message = client?.message;
    const code = formatted.extensions?.code;
    const path = formatted.path;
    return {
      message: typeof message === 'string' ? message : 'Internal server error',
      extensions: {
        code:
          client?.code ??
          (client && validGraphQLCode(code) ? code : 'INTERNAL_SERVER_ERROR'),
        path:
          Array.isArray(path) &&
          path.every((part) =>
            typeof part === 'string'
              ? graphQLName.test(part)
              : Number.isSafeInteger(part) && part >= 0,
          )
            ? [...path]
            : undefined,
      },
    };
  };
}
