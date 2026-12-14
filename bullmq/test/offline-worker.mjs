import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createQueue } from './nest-app.mjs';

const [queue, port] = process.argv.slice(2);
const { app, jobs } = await createQueue(
  queue,
  { host: '127.0.0.1', port: Number(port) },
  { handler: { provide: 'handler', useValue: { run: async () => 'done' } } },
);
const blocking = await jobs.worker.waitUntilReady();
const completed = once(jobs.worker, 'completed');
await jobs.enqueue('idle-job', 'demo', {});
await completed;
const reconnecting = once(blocking, 'reconnecting');
process.send('idle');
await reconnecting;
assert.equal(blocking.status, 'reconnecting');
await app.close();
process.send('closed');
process.disconnect();
