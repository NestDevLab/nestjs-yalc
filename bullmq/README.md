# BullMQ job queues

Install `@nestjs-yalc/bullmq` explicitly in a NestJS 11 application running
Node.js 20 or later. The aggregate `@nestjs-yalc/framework` package can be
installed independently. Import `YalcBullMqModule` only in processes that
enqueue jobs, read outcomes, or run a worker.

## NestJS example

A producer-only process imports the same module configuration without
`worker`. Keep the queue name, prefix, and Redis address consistent between
producer and worker. Import one registration per consumer module to give
the `YalcBullMqQueue` injection token a single meaning in that module.

```ts
import { Injectable, Module } from "@nestjs/common";
import {
  BullMqPermanentError,
  YalcBullMqModule,
  YalcBullMqQueue,
  type BullMqDelivery,
  type BullMqHandler,
} from "@nestjs-yalc/bullmq";

type Preview = { title: string };

@Injectable()
class PreviewHandler implements BullMqHandler<Preview, string> {
  async run({ data }: BullMqDelivery<Preview>): Promise<string> {
    if (!data.title.trim()) {
      throw new BullMqPermanentError("A title is required");
    }
    return data.title.trim().toUpperCase();
  }
}

@Injectable()
class PreviewRequests {
  constructor(private readonly jobs: YalcBullMqQueue<Preview, string>) {}

  submit(requestId: string, title: string) {
    return this.jobs.enqueue(`preview-${requestId}`, "render", { title });
  }

  status(requestId: string) {
    return this.jobs.getOutcome(`preview-${requestId}`);
  }
}

@Module({
  imports: [
    YalcBullMqModule.register<Preview, string>({
      queue: "previews",
      connection: { host: "127.0.0.1", port: 6379 },
      attempts: 3,
      backoff: { type: "exponential", delay: 1_000 },
      worker: {
        handler: { provide: PreviewHandler, useClass: PreviewHandler },
        options: { concurrency: 2 },
      },
    }),
  ],
  providers: [PreviewRequests],
})
export class PreviewModule {}
```

The handler is a Nest provider and can inject dependencies from modules
listed in `register({ imports: [...] })`. Each queue has one handler. The
job name labels the BullMQ job. Use a typed payload to dispatch variants
inside that handler if required.

## Upgrading an earlier preview

Stop old producers and drain unprefixed jobs with the original worker.
Keep its reader available for retained outcomes. The new reader returns
`null` for an unprefixed key and the new worker permanently rejects an
unprefixed job. Switch producers, workers and readers together to a fresh
queue or prefix. Use a positive stalled limit. Drain workers that used
progress for handler accounting before switching versions.

Use a nonnegative safe integer for a numeric backoff, replacing fractional
values such as `1.5`. Give both built-in strategies an explicit integer
`delay`, including `0` for immediate retries. Custom strategies are unsupported.

## Delivery contract

- **At least once.** Use idempotent handlers. A lost lock or acknowledgment
  can cause redelivery, even after an effect succeeds. An enqueue receipt
  confirms Redis acceptance. Deduplication ends when the job is evicted.
- **IDs.** Use letters, digits, dashes and underscores. Integer IDs,
  including negative ones, fail locally. Queue keys such as `meta`, `wait`
  and `completed` are safe because Redis IDs have a private `yalc.` prefix.
- **Retries.** Return a JSON-serializable result or throw an error. Only
  `BullMqPermanentError` skips remaining attempts. The default is three
  attempts with exponential backoff from 1,000 ms. Use a nonnegative integer
  delay in ms or `{ type: 'fixed' | 'exponential', delay, jitter? }` with
  jitter from 0 to 1. Invalid backoff throws `BullMqInvalidBackoffError`
  before connecting. Application progress never controls retries.
- **Shutdown.** Enable Nest shutdown hooks. Destruction stops handler entry
  immediately and drains active work while Redis responds. A claimed job
  that has not started returns to the queue or awaits stalled recovery.
  If Redis disconnects or stops replying, shutdown can finish without
  recording the result. Set a process deadline for handlers that never settle.
- **Stalls.** BullMQ recovers expired locks on a subsequent stalled check.
  Each lost claim counts, even before handler entry. Exceeding
  `maxStalledCount` (default 1) fails the job. Zero and other invalid limits
  throw `BullMqInvalidStalledCountError` before connecting. Claims
  (`attemptsStarted`) can outnumber calls and recorded attempts (`attemptsMade`).

**Concurrent recovery in BullMQ 5.81.6.** If the same worker starts a
second delivery while the first is still running, the first can stop lock
renewal for the second when it finishes. This can cause a second stall and
terminal failure. To avoid this overlap, use concurrency 1 per worker and
scale with separate workers.

## Acceptance and outcomes

Use a dedicated queue. `enqueue(id, name, data)` returns `{ id }` for a new
or retained job. A duplicate leaves the original payload intact. Use the
same ID only for the same intent. After `BullMqEnqueueUnconfirmedError`,
retry with that ID once connected. The producer rejects disconnected
commands and disables automatic resending of unanswered commands.
`commandTimeoutMs` (default 5,000) bounds producer commands and the wait for
worker command replies during shutdown.

`getOutcome(id)` reads state, counters and the result or original failure
message in one atomic Redis snapshot. List lookup uses `LPOS` or a scan on
servers without it. An absent or evicted job returns `null`. Invalid IDs
throw `TypeError` before submission or lookup. Redis read errors propagate.
The handler error is available as the worker failure's `cause`. BullMQ
control messages are escaped in storage. Keep sensitive data out of payloads,
results and exceptions.

Completed jobs default to one hour or 1,000 jobs, failed jobs to one day
or 5,000 jobs. Configure `retention.completed` and `retention.failed`.
BullMQ evaluates removal when jobs finish. Use Redis persistence appropriate
to the application, typically AOF and `maxmemory-policy noeviction`.
For stronger guarantees, persist enqueue intent with business data and
record the stable ID atomically with the effect. Reconcile uncertain external
writes before repeating them.

## Yalc diagnostics and HTTP errors

The queue uses an existing `YalcEventService` when the service is visible to
the registration. Use a global event module or include the module exporting
the service in `YalcBullMqModule.register({ imports: [...] })`. The service
uses the application logger and emits `bullmq.connection.error`,
`bullmq.worker.error` (other worker errors), `bullmq.job.stalled`,
`bullmq.job.completed`, and `bullmq.job.failed`.
The last event signals a definitive failure. A failed attempt with a retry
still pending only contributes to the attempt metric. Diagnostics contain
the queue name and, for connection and worker errors, the connection role. A failing
listener has no effect on the worker or on responses to producers.

An application that already configures Yalc EventManager and observability
can use those same modules. For a new application, the following configuration
makes the event service visible to both the queue and the exporter.

```ts
import { Module } from "@nestjs/common";
import { EventEmitterModule } from "@nestjs/event-emitter";
import { EventModule } from "@nestjs-yalc/event-manager";
import {
  ObservabilityModule,
  createObservabilityOptionsFromEnv,
} from "@nestjs-yalc/observability";

@Module({
  imports: [
    {
      ...EventModule.forRootAsync({ imports: [EventEmitterModule.forRoot()] }),
      global: true,
    },
    ObservabilityModule.forRoot(() =>
      createObservabilityOptionsFromEnv("preview-worker"),
    ),
    PreviewModule,
  ],
})
export class AppModule {}
```

Set `YALC_OBSERVABILITY_ENABLED=true` and configure `YALC_OTEL_ENDPOINT` to
export metrics and logs through that module. A Nest application without an
event service uses its configured Nest logger. The queue uses the active
OpenTelemetry meter provider and leaves SDK configuration to the host app.
Worker telemetry includes
`yalc_bullmq_job_age_ms` measured on each start from enqueue time,
`yalc_bullmq_attempt_duration_ms`, and
`yalc_bullmq_attempt_outcomes_total` with `completed`, `failed` and
`stalled` events. Failed events include retryable attempts. Metrics are
labelled by queue and omit IDs and payloads.

At an HTTP boundary, use the EventManager error helper to map an unconfirmed
enqueue to the Yalc `ServiceUnavailableError` with a safe response. Keep
the same job ID when retrying the request.

```ts
import { BullMqEnqueueUnconfirmedError } from "@nestjs-yalc/bullmq";

// Inside a controller with the queue and YalcEventService injected.
try {
  return await jobs.enqueue(requestId, "render", data);
} catch (error) {
  if (error instanceof BullMqEnqueueUnconfirmedError) {
    throw events.errorServiceUnavailable("preview.enqueue.unconfirmed", {
      response: { message: "Enqueue could not be confirmed. Retry with the same request ID." },
    });
  }
  throw error;
}
```

## Redis integration proof

From the repository root with Node.js 20 or later, npm, and Docker:

```sh
npm ci
npm run build
npm run test:bullmq:redis
npm run pack:dry-run
```

The suite starts a disposable Redis 7.4 container bound to a dynamic
loopback port, using its own storage with AOF and `appendfsync always`.
It verifies an acknowledged duplicate, an accepted command with a lost
reply, retry and permanent failure, retention, outage recovery and
restart on the same storage, stalled takeover after a killed worker,
and shutdown at concurrency 1 and 2. It checks admission after pause,
terminal writes, lost claim replies, repeated destruction, and natural process
exit during an outage. It also covers delayed traffic after ID reuse,
application progress and error collisions, checks events and logging, and
sends queue metrics through the application SDK to a loopback OTLP endpoint.
The stalled case records a synthetic effect once
by stable ID and observes two deliveries. The suite removes its
container and anonymous volume on completion. Set
`BULLMQ_TEST_REDIS_IMAGE` to qualify another Redis image.
