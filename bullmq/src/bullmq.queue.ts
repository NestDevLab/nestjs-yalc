import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { metrics } from '@opentelemetry/api';
import {
  isRedisVersionLowerThan,
  Job,
  Queue,
  UnrecoverableError,
  Worker,
  type JobJsonRaw,
  type WorkerOptions,
} from 'bullmq';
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

const outcomeCommand = 'yalcBullMqReadOutcomeV1';
const stateKeys = [
  'completed',
  'failed',
  'delayed',
  'prioritized',
  'active',
  'wait',
  'paused',
  'waiting-children',
] as const;

// Match the BullMQ 5 queue state order and read the job hash in the same
// Redis operation. After retention, the same ID may name a different job.
const outcomeScript = `
local id = ARGV[1]
local states = {'completed', 'failed', 'delayed', 'prioritized',
  'active', 'waiting', 'waiting', 'waiting-children'}

local function contains(key, index)
  if index <= 4 or index == 8 then
    return redis.call('ZSCORE', key, id)
  end
  if ARGV[2] == '1' then
    return redis.call('LPOS', key, id)
  end
  for _, candidate in ipairs(redis.call('LRANGE', key, 0, -1)) do
    if candidate == id then return true end
  end
  return false
end

for index, state in ipairs(states) do
  if contains(KEYS[index], index) then
    local fields = redis.call('HGETALL', KEYS[9])
    if #fields > 0 then return {state, fields} end
    return false
  end
end
return false
`;

export class YalcBullMqQueue<Data, Result>
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly queue: Queue<Data, Result, string, Data, Result, string>;
  private readonly worker?: Worker<Data, Result>;
  private readonly logger = new Logger(YalcBullMqQueue.name);
  private outcomeCommandRegistered = false;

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
    const client = await this.queue.client;
    if (!this.outcomeCommandRegistered) {
      client.defineCommand(outcomeCommand, {
        numberOfKeys: stateKeys.length + 1,
        lua: outcomeScript,
      });
      this.outcomeCommandRegistered = true;
    }
    const supportsListPosition = !isRedisVersionLowerThan(
      this.queue.redisVersion,
      '6.0.6',
      this.queue.databaseType,
    );
    const snapshot = (await client.runCommand(outcomeCommand, [
      ...stateKeys.map((key) => this.queue.toKey(key)),
      this.queue.toKey(id),
      id,
      supportsListPosition ? '1' : '0',
    ])) as [BullMqJobOutcome<Result>['state'], string[]] | null;
    if (!snapshot) return null;

    const [state, entries] = snapshot;
    const fields: Record<string, string> = {};
    for (let index = 0; index < entries.length; index += 2) {
      fields[entries[index]] = entries[index + 1];
    }
    const job = Job.fromJSON<Data, Result>(
      this.queue,
      fields as unknown as JobJsonRaw,
      id,
    );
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
