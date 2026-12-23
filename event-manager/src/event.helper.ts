import { LogLevelEnum } from '@nestjs-yalc/logger/logger.enum.js';
import { getLogLevelByError } from '@nestjs-yalc/errors/log-level.js';
import type { IErrorEventOptions } from './event.js';

export {
  getLogLevelByError,
  getLogLevelByStatus,
} from '@nestjs-yalc/errors/log-level.js';

/**
 * Check if the event will trigger an error log
 */
export function isErrorEvent(options: IErrorEventOptions) {
  if (
    typeof options.logger === 'object' &&
    options.logger.level === LogLevelEnum.ERROR
  ) {
    return true;
  }

  if (!options.errorClass) {
    return false;
  }

  if (options.errorClass === true) {
    return true;
  }

  const logLevel = getLogLevelByError(options.errorClass);
  return logLevel === LogLevelEnum.ERROR;
}
