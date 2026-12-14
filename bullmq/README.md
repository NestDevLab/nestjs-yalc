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

## Delivery and recovery

- **Acceptance.** `enqueue(id, name, data)` returns `{ id }` when Redis
  acknowledges submission. The receipt can refer to an existing job with
  the same queue and ID. IDs use letters, digits, dashes, or underscores
  and cannot be integers (including negative integers). Invalid IDs reject
  with `TypeError` before submission or lookup. BullMQ queue keys such as
  `meta` and `wait` are valid public IDs. The adapter prefixes every stored
  ID with `yalc.` and returns the original ID in receipts, deliveries and
  outcomes. Use a dedicated queue. Drain any earlier unprefixed jobs with
  their original worker before switching to a fresh queue or prefix.
  A duplicate leaves the original payload intact.
  Use the same ID only for the same intent. A producer command has a
  default 5-second timeout, configurable via `commandTimeoutMs`. The client
  rejects disconnected commands and disables automatic resending of
  unanswered commands. `BullMqEnqueueUnconfirmedError` means acceptance
  could not be established. Retry with the same ID after reconnecting.
- **Execution.** Returning a JSON-serializable value completes the job.
  Throw an ordinary `Error` for a retryable failure and
  `BullMqPermanentError` to skip remaining attempts. The worker starts at
  Nest application bootstrap. Redis reconnects automatically. If a
  worker stops renewing its lock, BullMQ can redeliver the job, subject to
  the stalled limit. Handlers should make effects idempotent by recording
  the stable ID atomically with the effect or using the destination's
  idempotency mechanism. If the destination cannot confirm a write,
  reconcile its outcome before trying the write again.
- **Retries.** The default is three attempts with exponential backoff
  starting at 1,000 ms. Set `backoff` to a nonnegative integer delay in
  milliseconds for fixed backoff, or use `{ type, delay, jitter? }` with
  `fixed` or `exponential` and optional jitter from 0 to 1. Unsupported
  strategies and invalid values throw `BullMqInvalidBackoffError` before
  opening Redis connections.
- **Inspection.** `getOutcome(id)` reads state and job data in one atomic
  Redis operation. List membership uses `LPOS` when available and falls
  back to a list scan on servers without that command. The snapshot includes attempt counters, a result for a
  completed job, or a reason for a failed job. If retention removes a job
  and the ID is reused, the response represents one execution.
  An absent or evicted job returns `null`. Redis errors surface to the
  caller. Keep sensitive data out of payloads, result values and failure
  messages.
- **Retention.** Completed jobs default to one hour or 1,000 jobs, failed
  jobs to one day or 5,000 jobs. Supply `retention.completed` and
  `retention.failed` to change those bounds. BullMQ evaluates removal
  when jobs finish. Once removed, the same ID can be enqueued again. Use
  a durable application store if the deduplication window must outlast
  Redis retention. Persist an enqueue intent transactionally with
  business data when the two need to survive an interrupted handoff.
- **Shutdown and Redis.** Enable Nest shutdown hooks for process signals.
  Closing the app waits for current work before closing worker and
  producer connections. If the blocking client is offline, shutdown stops
  reconnecting after active handlers settle. An unacknowledged result may
  be redelivered. An external process deadline may interrupt this
  wait and allow stalled recovery. Use Redis persistence with a durability
  policy appropriate to the application, typically AOF, and
  `maxmemory-policy noeviction`. A Redis receipt reflects its configured
  persistence policy and does not establish handler completion.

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
and graceful shutdown, including process exit during an outage. The test also checks Yalc events and logging and
sends queue metrics through the application SDK to a loopback OTLP endpoint.
The stalled case records a synthetic effect once
by stable ID and observes two deliveries. The suite removes its
container and anonymous volume on completion. Set
`BULLMQ_TEST_REDIS_IMAGE` to qualify another Redis image.
