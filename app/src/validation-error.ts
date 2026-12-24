import { BadRequestException } from '@nestjs/common';
import type { ValidationError } from 'class-validator';

function constraints(error: ValidationError): string[] {
  return [
    ...Object.values(error.constraints ?? {}),
    ...(error.children ?? []).flatMap(constraints),
  ];
}

export function validationException(errors: ValidationError[]) {
  const fields = Object.fromEntries(
    errors.map((error) => [error.property, error]),
  );
  return new BadRequestException({
    // A DTO may itself have a property named message.
    ...(Object.hasOwn(fields, 'message') ? { errors: fields } : fields),
    message: errors.flatMap(constraints).join(', ') || 'Invalid request',
  });
}
