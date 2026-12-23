const brand = Symbol.for('yalc.domain-error');

export class YalcDomainError<C extends string = string> extends Error {
  declare readonly data?: unknown;

  constructor(
    readonly code: C,
    readonly safeMessage: string,
    options: { data?: unknown; cause?: unknown } = {},
  ) {
    super(safeMessage, options);
    this.name = new.target.name;
    Object.defineProperty(this, brand, { value: true });
    Object.defineProperty(this, 'data', { value: options.data });
  }
}

export function isYalcDomainError(error: unknown): error is YalcDomainError {
  return (
    error instanceof Error &&
    Object.getOwnPropertyDescriptor(error, brand)?.value === true
  );
}
