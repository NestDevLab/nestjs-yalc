import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { metrics } from '@opentelemetry/api';
import { Queue, UnrecoverableError, Worker, type WorkerOptions } from 'bullmq';
import {
  BullMqEnqueueUnconfirmedError,
  BullMqPermanentError,
} from './bullmq.errors.js';
import type {
  BullMqEnqueueReceipt,
  BullMqHandler,
  BullMqJobOutcome,
  BullMqQueueOptions,
} from './bullmq.types.js';

const meter = metrics.getMeter('@nestjs-yalc/bullmq');
const queueAge = meter.createHistogram('yalc_bullmq_job_age_ms', {
  unit: 'ms',
});
const duration = meter.createHistogram('yalc_bullmq_attempt_duration_ms', {
  unit: 'ms',
});
const outcomes = meter.createCounter('yalc_bullmq_attempt_outcomes_total');

export class YalcBullMqQueue<Data, Result>
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly queue: Queue<Data, Result, string, Data, Result, string>;
  private readonly worker?: Worker<Data, Result>;
  private readonly logger = new Logger(YalcBullMqQueue.name);

  constructor(
    options: BullMqQueueOptions,
    handler?: BullMqHandler<Data, Result>,
    workerOptions?: Pick<
      WorkerOptions,
      'concurrency' | 'lockDuration' | 'stalledInterval' | 'maxStalledCount'
    >,
  ) {
    const { attempts = 3, commandTimeoutMs = 5_000 } = options;
    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new RangeError('attempts must be a positive integer');
    }
    if (!Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs < 1) {
      throw new RangeError('commandTimeoutMs must be a positive integer');
    }

    this.queue = new Queue<Data, Result, string, Data, Result, string>(
      options.queue,
      {
        prefix: options.prefix,
        // Avoid a startup INFO command with an offline queue disabled. A
        // producer started during an outage can recover on the same connection.
        skipVersionCheck: true,
        skipWaitingForReady: true,
        connection: {
          ...options.connection,
          enableOfflineQueue: false,
          maxRetriesPerRequest: 0,
          autoResendUnfulfilledCommands: false,
          commandTimeout: commandTimeoutMs,
        },
        defaultJobOptions: {
          attempts,
          backoff: options.backoff ?? { type: 'exponential', delay: 1_000 },
          removeOnComplete: options.retention?.completed ?? {
            age: 3_600,
            count: 1_000,
          },
          removeOnFail: options.retention?.failed ?? {
            age: 86_400,
            count: 5_000,
          },
        },
      },
    );
    this.queue.on('error', (error) =>
      this.logConnectionError('producer', error),
    );

    if (handler) {
      const attributes = { queue: options.queue };
      this.worker = new Worker<Data, Result>(
        options.queue,
        async (job) => {
          const startedAt = performance.now();
          queueAge.record(Math.max(0, Date.now() - job.timestamp), attributes);
          try {
            return await handler.run({
              id: job.id!,
              data: job.data,
              attemptsStarted: job.attemptsStarted,
            });
          } catch (error) {
            if (error instanceof BullMqPermanentError) {
              throw new UnrecoverableError(error.message);
            }
            throw error instanceof Error
              ? error
              : new Error('Job handler failed');
          } finally {
            duration.record(performance.now() - startedAt, attributes);
          }
        },
        {
          ...workerOptions,
          autorun: false,
          prefix: options.prefix,
          connection: { ...options.connection, maxRetriesPerRequest: null },
        },
      );
      this.worker.on('error', (error) =>
        this.logConnectionError('worker', error),
      );
      this.worker.on('completed', () =>
        outcomes.add(1, { ...attributes, outcome: 'completed' }),
      );
      this.worker.on('failed', () =>
        outcomes.add(1, { ...attributes, outcome: 'failed' }),
      );
      this.worker.on('stalled', () =>
        outcomes.add(1, { ...attributes, outcome: 'stalled' }),
      );
    }
  }

  onApplicationBootstrap() {
    void this.worker?.run().catch((error: unknown) => {
      this.logConnectionError('worker', error);
    });
  }

  async enqueue(
    id: string,
    name: string,
    data: Data,
  ): Promise<BullMqEnqueueReceipt> {
    if (!/^[a-zA-Z0-9_-]+$/.test(id) || /^\d+$/.test(id)) {
      throw new TypeError(
        'Job ID must be alphanumeric, dash or underscore, and nonnumeric',
      );
    }

    try {
      await this.queue.add(name, data, { jobId: id });
      return { id };
    } catch (error) {
      throw new BullMqEnqueueUnconfirmedError(id, error);
    }
  }

  async getOutcome(id: string): Promise<BullMqJobOutcome<Result> | null> {
    const state = await this.queue.getJobState(id);
    if (state === 'unknown') return null;
    const job = await this.queue.getJob(id);
    if (!job) return null;
    return {
      id,
      state,
      attemptsStarted: job.attemptsStarted,
      attemptsMade: job.attemptsMade,
      ...(state === 'completed' ? { result: job.returnvalue } : {}),
      ...(state === 'failed' ? { failureReason: job.failedReason } : {}),
    };
  }

  async onModuleDestroy() {
    try {
      await this.worker?.close();
    } finally {
      await this.closeProducer();
    }
  }

  private async closeProducer() {
    const client = await this.queue.client;
    try {
      if (client.status === 'ready') await this.queue.close();
    } catch (error) {
      if (client.status === 'ready') throw error;
    } finally {
      // Stop an offline producer without awaiting an event from its socket.
      client.disconnect();
    }
  }

  private logConnectionError(role: string, error: unknown) {
    const name = error instanceof Error ? error.name : 'Error';
    this.logger.warn(`BullMQ ${role} error (${name})`);
  }
}
