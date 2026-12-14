import assert from 'node:assert/strict';
import { once } from 'node:events';
import { YalcBullMqQueue } from '../../var/dist/bullmq/src/index.js';
import { createQueue } from './nest-app.mjs';

const [queue, port] = process.argv.slice(2);
const connection = { host: '127.0.0.1', port: Number(port) };
const start = (name, concurrency, run) =>
  createQueue(`${queue}-${name}-${concurrency}`, connection, {
    handler: { provide: 'handler', useValue: { run } },
    options: { concurrency },
  });

async function enqueue(jobs, id) {
  const producer = await jobs.queue.client;
  if (producer.status !== 'ready') await once(producer, 'ready');
  await jobs.enqueue(id, 'demo', {});
}

const checks = [];
for (const concurrency of [1, 2]) {
  // Hold a real stalled-check reply until after close has cleared its
  // timers. A late reply must not keep the process alive for another check.
  const ready = new YalcBullMqQueue(
    { queue: `${queue}-ready-${concurrency}`, connection },
    { run: async () => assert.fail() },
    { concurrency },
  );
  let checked;
  let release;
  const started = new Promise((resolve) => {
    checked = resolve;
  });
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const { scripts } = ready.worker;
  const check = scripts.moveStalledJobsToWait.bind(scripts);
  scripts.moveStalledJobsToWait = async () => {
    const reply = await check();
    checked();
    await held;
    return reply;
  };
  ready.onApplicationBootstrap();
  await started;
  await ready.onModuleDestroy();
  release();

  // Drop both sockets as the first fetch starts. Its connection retry
  // must be cancelled even if no rate-limit controller exists yet.
  const lost = await start('lost', concurrency, async () => assert.fail());
  const worker = lost.jobs.worker;
  const clients = [await worker.waitUntilReady(), await worker.client];
  await Promise.all(
    clients.map(async (client) => {
      const end = once(client, 'end');
      client.disconnect();
      await end;
    }),
  );
  await lost.jobs.onModuleDestroy();
  await lost.app.close();

  const { app, jobs } = await start('idle', concurrency, async () => 'done');
  const blocking = await jobs.worker.waitUntilReady();
  const completed = once(jobs.worker, 'completed');
  await enqueue(jobs, 'idle-job');
  await completed;
  const reconnecting = once(blocking, 'reconnecting');

  // Lose Redis after draining has started. The command connection can
  // no longer record a result and the handler promise holds no handles.
  let entered;
  const active = new Promise((resolve) => {
    entered = resolve;
  });
  const draining = await start('draining', concurrency, async () => {
    entered();
    return new Promise(() => {});
  });
  await draining.jobs.worker.waitUntilReady();
  await enqueue(draining.jobs, 'active-job');
  await active;
  const paused = once(draining.jobs.worker, 'paused');
  const close = draining.app.close();
  await paused;

  checks.push(async () => {
    await reconnecting;
    assert.equal(blocking.status, 'reconnecting');
    const cold = await start('cold', concurrency, async () => assert.fail());
    await Promise.all([close, app.close(), cold.app.close()]);
  });
}

process.send('idle');
await Promise.all(checks.map((check) => check()));
process.send('closed');
process.disconnect();
