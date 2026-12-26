import type { HttpStatusCodes } from '@nestjs-yalc/utils/http.helper.js';

export type DomainErrorMapping<C extends string> = Readonly<
  Partial<Record<C, Extract<HttpStatusCodes, number>>>
>;
