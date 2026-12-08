import { RedisConnection } from 'bullmq';
import { createQueue, diagnostics } from './nest-app.mjs';

const [queue, port] = process.argv.slice(2);
const connection = { host: '127.0.0.1', port: Number(port) };
const ledger = new RedisConnection(connection);
const redis = await ledger.client;
const shared = diagnostics();
shared.emitter.on('bullmq.job.stalled', ({ data }) =>
  process.send({ event: 'bullmq.job.stalled', data }),
);

// The stable ID is also the key of the synthetic side effect. Only the first
// delivery inserts it, even when the worker dies before acknowledging the job.
const { app } = await createQueue(queue, connection, {
  handler: {
    provide: 'handler',
    useValue: {
      async run({ id }) {
        const created = await redis.set(
          `${queue}:effect:${id}`,
          'applied',
          'NX',
        );
        if (created !== 'OK') return 'already-applied';
        process.send('effect-applied');
        return new Promise(() => {});
      },
    },
  },
  options: { lockDuration: 1_000, stalledInterval: 500 },
}, { imports: [shared.module] });

process.on('message', async (message) => {
  if (message !== 'shutdown') return;
  await app.close();
  await ledger.close();
  process.disconnect();
});
process.send('ready');
