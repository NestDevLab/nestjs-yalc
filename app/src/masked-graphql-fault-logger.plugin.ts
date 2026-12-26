import type { ApolloFederationDriverConfig } from '@nestjs/apollo';
import { HttpException, Logger } from '@nestjs/common';
import { GraphQLError } from 'graphql';
import {
  getPublicErrorResponse,
  unwrapGraphQLError,
  validGraphQLCode,
} from './graphql-error-formatter.js';

type ApolloPlugin = NonNullable<
  ApolloFederationDriverConfig['plugins']
>[number];

const logger = new Logger('GraphQL');

export const maskedGraphQLFaultLogger: ApolloPlugin = {
  async contextCreationDidFail({ error }) {
    const original = unwrapGraphQLError(error);
    if (
      original instanceof Error &&
      !(original instanceof HttpException) &&
      !getPublicErrorResponse(original)
    ) {
      logger.error(original.message, original.stack);
    }
  },

  async requestDidStart() {
    return {
      async didEncounterErrors({ errors }) {
        for (const error of errors) {
          if (!error.path) continue;
          const original = unwrapGraphQLError(error);
          // An uncoded resolver GraphQLError looks like output coercion.
          if (
            original instanceof GraphQLError &&
            !validGraphQLCode(original.extensions.code)
          ) {
            logger.error(original.message, original.stack);
          }
        }
      },
    };
  },
};
