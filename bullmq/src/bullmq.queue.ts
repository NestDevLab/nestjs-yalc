import { setTimeout as sleep } from 'node:timers/promises';
import {
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { YalcEventService } from '@nestjs-yalc/event-manager/event.service.js';
import { metrics, type MeterProvider } from '@opentelemetry/api';
import {
  isNotConnectionError,
  Job,
  Queue,
  UnrecoverableError,
  WaitingError,
  Worker,
  type JobJsonRaw,
  type RedisClient,
  type WorkerOptions,
} from 'bullmq';
import {
  BullMqEnqueueUnconfirmedError,
  BullMqInvalidBackoffError,
  BullMqPermanentError,
} from './bullmq.errors.js';
import type {
  BullMqEnqueueReceipt,
  BullMqHandler,
  BullMqJobOutcome,
  BullMqQueueOptions,
} from './bullmq.types.js';

function createInstruments(provider: MeterProvider) {
  const meter = provider.getMeter('@nestjs-yalc/bullmq');
  return {
    queueAge: meter.createHistogram('yalc_bullmq_job_age_ms', { unit: 'ms' }),
    duration: meter.createHistogram('yalc_bullmq_attempt_duration_ms', {
      unit: 'ms',
    }),
    outcomes: meter.createCounter('yalc_bullmq_attempt_outcomes_total'),
  };
}

let activeProvider: MeterProvider | undefined;
let instruments: ReturnType<typeof createInstruments>;

function queueInstruments() {
  // The host can register its SDK after importing this module.
  const provider = metrics.getMeterProvider();
  if (provider !== activeProvider) {
    instruments = createInstruments(provider);
    activeProvider = provider;
  }
  return instruments;
}

function normalizeBackoff(
  backoff: BullMqQueueOptions['backoff'] = {
    type: 'exponential',
    delay: 1_000,
  },
) {
  const strategy: Exclude<BullMqQueueOptions['backoff'], number | undefined> =
    typeof backoff === 'number' ? { type: 'fixed', delay: backoff } : backoff;
  if (
    !strategy ||
    (strategy.type !== 'fixed' && strategy.type !== 'exponential')
  ) {
    throw new BullMqInvalidBackoffError(
      'Expected fixed or exponential backoff',
    );
  }
  const { type, delay, jitter = 0 } = strategy;
  if (
    !Number.isSafeInteger(delay) ||
    delay < 0 ||
    !Number.isFinite(jitter) ||
    jitter < 0 ||
    jitter > 1
  ) {
    throw new BullMqInvalidBackoffError(
      'Expected a nonnegative integer delay and jitter between 0 and 1',
    );
  }

  return { type, delay, jitter };
}

// The separator is outside the public ID alphabet and BullMQ's queue keys.
const jobPrefix = 'yalc.';

function redisJobId(id: string) {
  if (
    typeof id !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(id) ||
    /^-?\d+$/.test(id)
  ) {
    throw new TypeError(
      'Job ID must be alphanumeric, dash or underscore, and nonnumeric',
    );
  }
  return jobPrefix + id;
}

const outcomeCommand = 'yalcBullMqReadOutcomeV2';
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
  -- Offline startup skips INFO, so probe the command on the actual server.
  local pos = redis.pcall('LPOS', key, id)
  if type(pos) ~= 'table' or not pos.err then return pos end
  if not string.find(string.lower(pos.err), 'unknown.*command') then
    error(pos.err)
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

// The blocking socket can disappear with a claim still in the fetch FIFO.
// In that case drain only actual processing (including its terminal write)
// and return any undispatched locks without waiting for the FIFO to wake up.
class QueueWorker<Data, Result> extends Worker<Data, Result> {
  private readonly retryDelay = new AbortController();
  private readonly claims = new Map<
    Job<Data, Result>,
    Promise<unknown> | undefined
  >();

  constructor(...args: ConstructorParameters<typeof Worker<Data, Result>>) {
    super(...args);
    this.on('active', (job) => this.claims.set(job, undefined));
    this.once('closing', () => this.retryDelay.abort());
    this.once('closed', () => {
      // BullMQ 5.81 can schedule one final sleep after an in-flight
      // stalled check returns, even after clearing its timer. Only shorten
      // that last sleep on the closed instance, never the live check period.
      this.opts.stalledInterval = 1;
    });
  }

  // BullMQ supplies no controller for an early fetch retry. Keep its
  // normal retry interval, but release the timer when closing.
  override async delay(
    ms?: number,
    controller?: Parameters<Worker['delay']>[1],
  ) {
    if (controller || !ms) return super.delay(ms, controller);
    const { signal } = this.retryDelay;
    try {
      await sleep(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }

  override async processJob(
    job: Job<Data, Result>,
    token: string,
    fetchNext?: () => boolean,
  ) {
    if (!this.claims.has(job)) return; // Already returned during shutdown.
    const task = super.processJob(job, token, fetchNext);
    this.claims.set(job, task);
    try {
      return await task;
    } finally {
      this.claims.delete(job);
    }
  }

  async drainClaims() {
    const pending = Array.from(this.claims, ([job, task]) => {
      if (task) return task;
      this.claims.delete(job);
      return job.moveToWait(job.token);
    });
    for (const result of await Promise.allSettled(pending)) {
      if (result.status === 'rejected') this.emit('error', result.reason);
    }
  }
}

export class YalcBullMqQueue<Data, Result>
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly queue: Queue<Data, Result, string, Data, Result, string>;
  private readonly worker?: QueueWorker<Data, Result>;
  private closing?: Promise<void>;
  private blockingClient?: RedisClient;
  private loop?: Promise<void>;
  private readonly logger = new Logger(YalcBullMqQueue.name);
  private outcomeCommandRegistered = false;

  constructor(
    options: BullMqQueueOptions,
    handler?: BullMqHandler<Data, Result>,
    workerOptions?: Pick<
      WorkerOptions,
      'concurrency' | 'lockDuration' | 'stalledInterval' | 'maxStalledCount'
    >,
    private readonly events?: YalcEventService,
  ) {
    const { attempts = 3, commandTimeoutMs = 5_000 } = options;
    if (!Number.isSafeInteger(attempts) || attempts < 1) {
      throw new RangeError('attempts must be a positive integer');
    }
    if (!Number.isSafeInteger(commandTimeoutMs) || commandTimeoutMs < 1) {
      throw new RangeError('commandTimeoutMs must be a positive integer');
    }

    const maxStalledCount = workerOptions?.maxStalledCount ?? 1;
    if (!Number.isSafeInteger(maxStalledCount) || maxStalledCount < 0) {
      throw new RangeError('maxStalledCount must be a nonnegative integer');
    }
    const backoff = normalizeBackoff(options.backoff);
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
          backoff,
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
    this.queue.on('error', () => this.logConnectionError('producer'));

    if (handler) {
      const attributes = { queue: options.queue };
      this.worker = new QueueWorker<Data, Result>(
        options.queue,
        async (job, token) => {
          // A fetch (including one piggybacked on completion) can beat pause.
          // Relinquish its lock without completing or consuming a retry.
          if (this.closing) {
            try {
              await job.moveToWait(token);
            } catch (error) {
              this.logWorkerError(error);
            }
            throw new WaitingError();
          }
          if (!job.id?.startsWith(jobPrefix)) {
            throw new UnrecoverableError('Expected a Yalc queue job ID');
          }
          const id = job.id.slice(jobPrefix.length);
          const startedAt = performance.now();
          const { queueAge, duration } = queueInstruments();
          queueAge.record(Math.max(0, Date.now() - job.timestamp), attributes);
          // A lost fetch reply cannot be returned while Redis is offline.
          // Count handler entries, not claims, against the stalled limit.
          const admitted = Math.max(
            job.attemptsMade,
            typeof job.progress === 'number' ? job.progress : 0,
          );
          if (admitted - job.attemptsMade > maxStalledCount) {
            throw new UnrecoverableError(
              'job stalled more than allowable limit',
            );
          }
          void job
            .updateProgress(admitted + 1)
            .catch((error: unknown) => this.logWorkerError(error));
          try {
            return await handler.run({
              id,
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
          // BullMQ recovers every abandoned lock. Only the processor can
          // distinguish a stalled handler from a claim without an invocation.
          maxStalledCount: Number.MAX_SAFE_INTEGER,
          autorun: false,
          prefix: options.prefix,
          connection: { ...options.connection, maxRetriesPerRequest: null },
        },
      );
      this.worker.on('error', (error) => this.logWorkerError(error));
      this.worker.on('completed', () => {
        queueInstruments().outcomes.add(1, {
          ...attributes,
          outcome: 'completed',
        });
        void this.report('bullmq.job.completed', 'debug');
      });
      this.worker.on('failed', (job) => {
        queueInstruments().outcomes.add(1, {
          ...attributes,
          outcome: 'failed',
        });
        // BullMQ sets finishedOn when moving to failed, including immediate removal.
        if (job?.finishedOn !== undefined) {
          void this.report('bullmq.job.failed', 'warn');
        }
      });
      this.worker.on('stalled', () => {
        queueInstruments().outcomes.add(1, {
          ...attributes,
          outcome: 'stalled',
        });
        void this.report('bullmq.job.stalled', 'warn');
      });
    }
  }

  onApplicationBootstrap() {
    const worker = this.worker;
    if (!worker || this.closing) return;
    void worker
      .waitUntilReady()
      .then((client) => {
        if (this.closing || this.loop) return;
        this.blockingClient = client;
        this.loop = worker
          .run()
          .catch((error: unknown) => this.logWorkerError(error));
      })
      .catch((error: unknown) => this.logWorkerError(error));
  }

  async enqueue(
    id: string,
    name: string,
    data: Data,
  ): Promise<BullMqEnqueueReceipt> {
    const jobId = redisJobId(id);
    try {
      await this.queue.add(name, data, { jobId });
      return { id };
    } catch (error) {
      throw new BullMqEnqueueUnconfirmedError(id, error);
    }
  }

  async getOutcome(id: string): Promise<BullMqJobOutcome<Result> | null> {
    const jobId = redisJobId(id);
    const client = await this.queue.client;
    if (!this.outcomeCommandRegistered) {
      client.defineCommand(outcomeCommand, {
        numberOfKeys: stateKeys.length + 1,
        lua: outcomeScript,
      });
      this.outcomeCommandRegistered = true;
    }
    const snapshot = (await client.runCommand(outcomeCommand, [
      ...stateKeys.map((key) => this.queue.toKey(key)),
      this.queue.toKey(jobId),
      jobId,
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
      jobId,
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

  onModuleDestroy() {
    // Publish the admission boundary before any asynchronous cleanup or events.
    return (this.closing ??= Promise.resolve().then(() => this.shutdown()));
  }

  private async shutdown() {
    const worker = this.worker;
    try {
      if (!worker) return;
      await worker.pause(true);
      const blocking = this.blockingClient;
      if (!blocking || !this.loop) return;
      const client = await worker.client;
      if (client.status !== 'ready') return;

      const offline = new Promise<void>((resolve) =>
        client.once('close', resolve),
      );
      if (blocking.status === 'ready') {
        blocking.disconnect();
        await Promise.race([this.loop, offline]);
      } else {
        await Promise.race([worker.drainClaims(), offline]);
      }
    } finally {
      // Intake and processing are already stopped, or Redis went away.
      // Never wait for an end event from a socketless reconnect.
      await worker?.close(true);
      await this.closeProducer();
    }
  }

  private async closeProducer() {
    const client = await this.queue.client;
    try {
      if (client.status === 'ready') {
        await this.queue.close();
      }
    } catch {
      // The socket may stop accepting QUIT before its status changes.
      this.logConnectionError('producer');
    } finally {
      // Stop an offline producer without awaiting an event from its socket.
      client.disconnect();
    }
  }

  private logWorkerError(error: unknown) {
    if (error instanceof Error && !isNotConnectionError(error)) {
      this.logConnectionError('worker');
    } else {
      void this.report('bullmq.worker.error', 'warn', 'worker');
    }
  }

  private logConnectionError(role: 'producer' | 'worker') {
    void this.report('bullmq.connection.error', 'warn', role);
  }

  private async report(event: string, level: 'debug' | 'warn', role?: string) {
    const data = { queue: this.queue.name, ...(role && { role }) };
    try {
      if (this.events) {
        await this.events.emitAsync(event, { data, logger: level });
      } else {
        this.logger[level]({ event, ...data });
      }
    } catch {
      // Logging and listeners cannot change the Redis transition or retry.
    }
  }
}
