---
"@nestjs-yalc/bullmq": minor
---

Add opt-in BullMQ queues with typed NestJS producer and worker registration, stable job IDs, inspectable outcomes, configurable retry and retention, and graceful shutdown.

Send queue diagnostics through the application's Yalc EventManager when configured and export queue metrics through the application's OpenTelemetry provider.

Isolate public job IDs from Redis queue keys, validate fixed and exponential backoff before connecting, and stop reconnecting idle workers on shutdown. Read outcomes with atomic list position checks where supported.
