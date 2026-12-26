import type { ApolloFederationDriverConfig } from '@nestjs/apollo';
import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import {
  isDefaultErrorMixin,
  type IBetterResponseInterface,
} from '@nestjs-yalc/errors/default.error.js';
import { isYalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { GqlError } from '@nestjs-yalc/graphql/plugins/gql.error.js';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';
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

// GraphQLError inherits the extensions object of its cause unless it sets its own.
function publicGraphQLCode(error: GraphQLError) {
  const { code } = error.extensions;
  if (!validGraphQLCode(code) || code === 'INTERNAL_SERVER_ERROR') return;
  const cause = error.originalError as Partial<GraphQLError> | undefined;
  return error.extensions !== cause?.extensions ? code : undefined;
}

function unwrapGraphQLError(error: unknown) {
  const seen = new Set<GraphQLError>();
  let coded: GraphQLError | undefined;
  while (error instanceof GraphQLError && error.originalError) {
    if (seen.has(error)) return undefined;
    seen.add(error);
    if (!coded && publicGraphQLCode(error)) coded = error;
    error = error.originalError;
  }
  return coded ?? error;
}

function isGraphQLRequestError(error: GraphQLError) {
  return (
    !error.path &&
    Boolean(error.nodes || error.source) &&
    graphQLRequestErrorCodes.has(error.extensions.code)
  );
}

function validGraphQLCode(code: unknown): code is string {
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

function getPublicErrorResponse(error: unknown, gql?: GraphQLError) {
  if (isYalcDomainError(error))
    return { message: error.safeMessage, code: 'INTERNAL_SERVER_ERROR' };
  if (error instanceof GqlError) return { message: error.message };
  // Apollo's pathless request message includes the variable name and applies
  // its suggestion policy, even when a scalar raised an ordinary Error.
  if (gql && isGraphQLRequestError(gql)) return { message: gql.message };
  if (error instanceof GraphQLError) {
    const code = publicGraphQLCode(error);
    if (code) return { message: error.message, code };
  }
  if (!(error instanceof HttpException)) return;
  const status = error.getStatus();
  const isDefaultError = isDefaultErrorMixin(error);
  if (!isDefaultError && (status < 400 || status >= 500)) return;
  const code = statusCode(status);
  if (!isDefaultError && error instanceof BadRequestException) {
    const summary = validationMessage(error);
    if (summary) return { message: summary, code };
  }
  const response = isDefaultError
    ? (error.getResponse() as IBetterResponseInterface)
    : error.getResponse();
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

export function createGraphQLErrorFormatter(production: boolean) {
  return (
    formatted: GraphQLFormattedError,
    error: unknown,
  ): GraphQLFormattedError => {
    const gql = error instanceof GraphQLError ? error : undefined;
    if (!production) {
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
    const code = formatted.extensions?.code;
    const path = formatted.path;
    return {
      message: client?.message ?? 'Internal server error',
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

type ApolloPlugin = NonNullable<
  ApolloFederationDriverConfig['plugins']
>[number];
const logger = new Logger('GraphQL');

export const graphQLContextErrorLogger: ApolloPlugin = {
  async contextCreationDidFail({ error }) {
    const original = unwrapGraphQLError(error);
    if (original instanceof Error && !getPublicErrorResponse(original)) {
      logger.error(original.message, original.stack);
    }
  },
};
