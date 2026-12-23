import { inspect } from 'node:util';
import { HttpException, Logger } from '@nestjs/common';
import { isYalcDomainError } from '@nestjs-yalc/interfaces/domain-error';
import { GqlError } from '@nestjs-yalc/graphql/plugins/gql.error.js';
import { GraphQLError, type GraphQLFormattedError } from 'graphql';
import type { IServiceConf } from './conf.type.js';

const graphQLName = /^[_a-zA-Z][_a-zA-Z0-9]*$/;

function publicMessage(error: unknown): string | undefined {
  if (isYalcDomainError(error)) return error.safeMessage;
  if (error instanceof GqlError) return error.message;
  if (error instanceof HttpException) {
    const status = error.getStatus();
    if (status < 400 || status >= 500) return undefined;
    const response = error.getResponse();
    if (typeof response === 'string') return response;
    if (
      !(response instanceof Error) &&
      'message' in response &&
      typeof response.message === 'string'
    )
      return response.message;
  }
  return undefined;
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

    const original = gql?.originalError ?? error;
    const code = formatted.extensions?.code;
    const path = Array.isArray(formatted.path)
      ? [...formatted.path]
      : undefined;
    const message = publicMessage(original);
    // Bootstrap routes Nest's logger to the YALC system logger. Inspect the
    // resolver error directly so causes survive even with JSON loggers.
    Logger.error(
      'GraphQL request failed',
      inspect(original, { customInspect: false }),
    );
    return {
      message: typeof message === 'string' ? message : 'Internal server error',
      extensions: {
        code:
          typeof code === 'string' && graphQLName.test(code)
            ? code
            : 'INTERNAL_SERVER_ERROR',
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
