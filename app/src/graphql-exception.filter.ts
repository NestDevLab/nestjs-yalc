import { Catch, type ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { SystemExceptionFilter } from '@nestjs-yalc/errors/filters/index.js';

// Only contexts using the production formatter opt into its logging.
export const formatterLogs = Symbol('formatterLogs');

function usesFormatter(host: ArgumentsHost) {
  return (
    host.getType<string>() === 'graphql' &&
    host.getArgByIndex(2)?.[formatterLogs]
  );
}

@Catch(Error)
export class GraphQLExceptionFilter extends BaseExceptionFilter {
  override catch(error: Error, host: ArgumentsHost) {
    if (usesFormatter(host)) throw error;
    if (host.getType() === 'http') return super.catch(error, host);
    // Other Nest transports run their default handler on an empty result.
  }
}

// Preserve the system filter's catch list and the priority of application filters.
export class AppSystemExceptionFilter extends SystemExceptionFilter {
  override catch(error: Error, host?: ArgumentsHost) {
    if (host && usesFormatter(host)) throw error;
    return super.catch(error);
  }
}
