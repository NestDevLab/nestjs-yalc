import type { BadRequestException } from '@nestjs/common';
import { ValidationError } from 'class-validator';

function constraints(error: ValidationError): string[] {
  return [
    ...Object.values(error.constraints ?? {}),
    ...(error.children ?? []).flatMap(constraints),
  ];
}

export function validationMessage(error: BadRequestException) {
  const response = error.getResponse();
  if (!response || typeof response !== 'object') return;
  const fields: unknown[] = Object.values(response);
  if (
    fields.length &&
    fields.every((field) => field instanceof ValidationError)
  ) {
    return fields.flatMap(constraints).join(', ') || 'Invalid request';
  }
  return undefined;
}
