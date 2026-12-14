---
"@nestjs-yalc/bullmq": minor
---

Add opt-in BullMQ queues with typed NestJS producer and worker registration, stable job IDs, inspectable outcomes, configurable retry and retention, and graceful shutdown.

Send queue diagnostics through the application's Yalc EventManager when configured and export queue metrics through the application's OpenTelemetry provider.

Isolate public job IDs from Redis queue keys, validate fixed and exponential backoff before connecting, and stop admission at shutdown while draining active jobs on healthy Redis. Use BullMQ 5.81.6 stalled recovery with a positive stalled limit. Leave progress to applications and isolate handler errors from worker control signals. Read outcomes with atomic list position checks where supported.

When upgrading an earlier preview, drain unprefixed jobs with the old worker and retain the old reader for historical results. Switch all participants to a fresh queue or prefix. Use explicit integer backoff delays, including zero for immediate retries.
