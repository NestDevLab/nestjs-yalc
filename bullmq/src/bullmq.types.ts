import type { ModuleMetadata, Provider } from '@nestjs/common';
import type { Job, RedisOptions, WorkerOptions } from 'bullmq';

export interface BullMqDelivery<Data> {
  readonly id: string;
  readonly data: Data;
  readonly attemptsStarted: number;
}

export interface BullMqHandler<Data, Result> {
  run(delivery: BullMqDelivery<Data>): Promise<Result>;
}

export interface BullMqQueueOptions {
  queue: string;
  connection: Pick<
    RedisOptions,
    'host' | 'port' | 'username' | 'password' | 'db' | 'tls'
  >;
  prefix?: string;
  commandTimeoutMs?: number;
  attempts?: number;
  backoff?:
    | number
    | { type: 'fixed' | 'exponential'; delay: number; jitter?: number };
  retention?: {
    completed: { age: number; count: number };
    failed: { age: number; count: number };
  };
}

export interface BullMqModuleOptions<Data, Result> extends BullMqQueueOptions {
  imports?: ModuleMetadata['imports'];
  worker?: {
    handler: Extract<
      Provider<BullMqHandler<Data, Result>>,
      { provide: unknown }
    >;
    options?: Pick<
      WorkerOptions,
      'concurrency' | 'lockDuration' | 'stalledInterval' | 'maxStalledCount'
    >;
  };
}

export interface BullMqEnqueueReceipt {
  readonly id: string;
}

export interface BullMqJobOutcome<Result> {
  readonly id: string;
  readonly state: Awaited<ReturnType<Job['getState']>>;
  readonly attemptsStarted: number;
  readonly attemptsMade: number;
  readonly result?: Result | null;
  readonly failureReason?: string;
}
