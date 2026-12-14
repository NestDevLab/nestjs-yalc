export class BullMqEnqueueUnconfirmedError extends Error {
  constructor(
    public readonly jobId: string,
    cause: unknown,
  ) {
    super(`Redis did not confirm enqueue of job ${jobId}`, { cause });
    this.name = 'BullMqEnqueueUnconfirmedError';
  }
}

export class BullMqPermanentError extends Error {
  override readonly name = 'BullMqPermanentError';
}

export class BullMqInvalidBackoffError extends TypeError {
  override readonly name = 'BullMqInvalidBackoffError';
}

export class BullMqInvalidStalledCountError extends RangeError {
  override readonly name = 'BullMqInvalidStalledCountError';
}
