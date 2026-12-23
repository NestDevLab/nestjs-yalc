import type { YalcDomainError } from './domain.js';
import type { DefaultError } from './default.error.js';
import {
  AdditionalVerificationNeededError,
  InternalServerError,
  NotAcceptableError,
} from './error.class.js';
import { httpStatusCodeToErrors } from './http-status-code-to-errors.js';

export type DomainErrorMapping<C extends string> = Readonly<Record<C, number>>;

// These two subclasses are absent from the legacy errorHttp lookup.
// Keep its fallback unchanged for existing callers.
const domainErrors: Record<number, typeof DefaultError> = {
  ...httpStatusCodeToErrors,
  [NotAcceptableError.defaultStatusCode]: NotAcceptableError,
  [AdditionalVerificationNeededError.defaultStatusCode]:
    AdditionalVerificationNeededError,
};

export function domainHttpOptions<C extends string>(
  error: YalcDomainError<C>,
  mapping: DomainErrorMapping<C>,
) {
  const status = mapping[error.code];
  const errorClass = domainErrors[status] ?? InternalServerError;

  return {
    errorClass,
    cause: error,
    data: error.data,
    response: { message: error.safeMessage },
  };
}

export function toHttpError<C extends string>(
  error: YalcDomainError<C>,
  mapping: DomainErrorMapping<C>,
): DefaultError {
  const { errorClass: HttpError, ...options } = domainHttpOptions(
    error,
    mapping,
  );
  return new HttpError(error.code, options);
}
