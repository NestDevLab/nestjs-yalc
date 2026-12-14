import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import { Worker } from 'bullmq';
import { ObservabilityModule } from '@nestjs-yalc/observability';
import {
  BullMqEnqueueUnconfirmedError,
  BullMqInvalidBackoffError,
  BullMqPermanentError,
  YalcBullMqQueue,
} from '../../var/dist/bullmq/src/index.js';
import { createQueue, diagnostics } from './nest-app.mjs';

const run = promisify(execFile);
const docker = async (...args) =>
  (await run('docker', args, { timeout: 60_000 })).stdout.trim();
const image =
  process.env.BULLMQ_TEST_REDIS_IMAGE ??
  'redis:7.4-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe';
const queueName = () => `jobs-${randomUUID()}`;
const jobId = 'stable-job';
let container;
let connection;

async function eventually(check, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  do {
    try {
      return await check();
    } catch (error) {
      lastError = error;
      await sleep(50);
    }
  } while (Date.now() < deadline);
  throw lastError;
}

async function redisReady() {
  await eventually(async () => {
    assert.equal(await docker('exec', container, 'redis-cli', 'ping'), 'PONG');
  });
  const published = await docker('port', container, '6379/tcp');
  const match = /^127\.0\.0\.1:(\d+)$/.exec(published);
  assert.ok(match, `Unexpected Redis test bind: ${published}`);
  connection = { host: '127.0.0.1', port: Number(match[1]) };
}

before(async () => {
  container = await docker(
    'create',
    '--label',
    'org.nestjs-yalc.test=bullmq',
    '--publish',
    '127.0.0.1::6379',
    image,
    'redis-server',
    '--appendonly',
    'yes',
    '--appendfsync',
    'always',
    '--maxmemory-policy',
    'noeviction',
  );
  await docker('start', container);
  await redisReady();
});

after(async () => {
  if (container) await docker('rm', '--force', '--volumes', container);
});

async function queueFor(t, queue, handler, options) {
  const { app, jobs } = await createQueue(
    queue,
    connection,
    handler && { handler: { provide: 'handler', useValue: { run: handler } } },
    options,
  );
  t.after(() => app.close());
  return jobs;
}

async function status(jobs, state) {
  return eventually(async () => {
    const result = await jobs.getOutcome(jobId);
    assert.equal(result?.state, state);
    return result;
  });
}

test('standalone dist is explicit opt-in and the aggregate has no BullMQ dependency', async () => {
  const read = (file) =>
    readFile(new URL(`../../var/dist/${file}`, import.meta.url), 'utf8');
  const standalone = JSON.parse(await read('bullmq/package.json'));
  assert.equal(standalone.name, '@nestjs-yalc/bullmq');
  assert.match(standalone.dependencies.bullmq, /^\^5\./);
  assert.ok(standalone.dependencies['@nestjs-yalc/event-manager']);
  assert.equal(standalone.dependencies['@nestjs-yalc/observability'], undefined);
  assert.equal(standalone.exports['.'], './src/index.js');
  const framework = JSON.parse(await read('framework/package.json'));
  for (const field of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    assert.equal(framework[field]?.['@nestjs-yalc/bullmq'], undefined);
    assert.equal(framework[field]?.bullmq, undefined);
  }
  for (const file of ['index.js', 'index.d.ts']) {
    assert.doesNotMatch(
      await read(`framework/src/${file}`),
      /@nestjs-yalc\/bullmq/,
    );
  }
});

test('producer-only acceptance and duplicate stable ID execute only the original payload', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  await assert.rejects(producer.enqueue('123', 'demo', {}), TypeError);
  const receipts = await eventually(() =>
    Promise.all([
      producer.enqueue(jobId, 'demo', { value: 'original' }),
      producer.enqueue(jobId, 'demo', { value: 'original' }),
    ]),
  );
  assert.deepEqual(receipts, [{ id: jobId }, { id: jobId }]);
  assert.equal((await producer.getOutcome(jobId)).state, 'waiting');

  const invocations = [];
  await queueFor(t, name, async ({ data }) => {
    invocations.push(data.value);
    return data.value.toUpperCase();
  });
  assert.equal((await status(producer, 'completed')).result, 'ORIGINAL');
  assert.deepEqual(
    await producer.enqueue(jobId, 'demo', { value: 'different' }),
    { id: jobId },
  );
  assert.equal((await status(producer, 'completed')).attemptsStarted, 1);
  assert.deepEqual(invocations, ['original']);
});

test('queue keys and public IDs occupy separate namespaces', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  const ids = [...Object.keys(producer.queue.keys).filter(Boolean), 'normal-1'];
  await eventually(() => producer.getOutcome('missing'));
  for (const id of ['-1', '-123', '123', 'yalc.meta']) {
    await assert.rejects(producer.enqueue(id, 'demo', {}), TypeError);
    await assert.rejects(producer.getOutcome(id), TypeError);
  }
  for (const id of ids) {
    assert.deepEqual(await producer.enqueue(id, 'demo', {}), { id });
    assert.equal((await producer.getOutcome(id))?.state, 'waiting', id);
  }
  const deliveries = [];
  await queueFor(t, name, async ({ id }) => {
    deliveries.push(id);
    return id;
  });
  await eventually(async () =>
    assert.equal((await producer.getOutcome('normal-1'))?.state, 'completed'),
  );
  for (const id of ids) {
    const outcome = await producer.getOutcome(id);
    assert.equal(outcome.id, id);
    assert.equal(outcome.result, id);
  }
  assert.deepEqual(deliveries, ids);
});

test('outcome misses use LPOS without copying whole lists on Redis 7', async (t) => {
  const jobs = await queueFor(t, queueName());
  await eventually(() => jobs.enqueue(jobId, 'demo', {}));
  const client = await jobs.queue.client;
  const stats = async () => {
    const info = await client.info('commandstats');
    return ['lpos', 'lrange'].map((command) =>
      Number(
        info.match(new RegExp(`cmdstat_${command}:calls=([0-9]+)`))?.[1] ?? 0,
      ),
    );
  };
  const [positions, ranges] = await stats();
  assert.equal(await jobs.getOutcome('missing'), null);
  assert.deepEqual(await stats(), [positions + 3, ranges]);
});

test('invalid backoff fails before opening a producer or worker connection', (t) => {
  const connect = t.mock.method(net.Socket.prototype, 'connect');
  for (const backoff of [
    { type: 'custom', delay: 20 },
    { type: 'fixed', delay: -1 },
    { type: 'exponential', delay: 20, jitter: 2 },
    { type: 'fixed' },
    NaN,
    null,
  ]) {
    assert.throws(
      () => new YalcBullMqQueue(
        { queue: queueName(), connection, backoff },
        { run: async () => {} },
      ),
      BullMqInvalidBackoffError,
    );
  }
  assert.equal(connect.mock.callCount(), 0);
});

test('supported strategies exhaust three attempts with one definitive failure', async (t) => {
  for (const backoff of [
    20,
    { type: 'fixed', delay: 20 },
    { type: 'exponential', delay: 20 },
  ]) {
    const shared = diagnostics();
    const events = [];
    shared.emitter.onAny((event) => events.push(event));
    let calls = 0;
    const jobs = await queueFor(
      t,
      queueName(),
      async () => {
        calls++;
        throw new Error('Handler failure');
      },
      { attempts: 3, backoff, imports: [shared.module] },
    );
    await eventually(() => jobs.enqueue(jobId, 'demo', {}));
    assert.deepEqual(await status(jobs, 'failed'), {
      id: jobId,
      state: 'failed',
      attemptsStarted: 3,
      attemptsMade: 3,
      failureReason: 'Handler failure',
    });
    assert.equal(calls, 3);
    await eventually(() => assert.deepEqual(events, ['bullmq.job.failed']));
    jobs.worker.emit('error', new Error('Worker error'));
    await eventually(() =>
      assert.deepEqual(events, ['bullmq.job.failed', 'bullmq.worker.error']),
    );
  }
});

test('transient failure retries with backoff and exposes the final outcome', async (t) => {
  const starts = [];
  const jobs = await queueFor(
    t,
    queueName(),
    async ({ attemptsStarted }) => {
      starts.push(Date.now());
      if (attemptsStarted === 1) throw new Error('Try again');
      return 'done';
    },
    { attempts: 3, backoff: { type: 'fixed', delay: 100 } },
  );
  await eventually(() => jobs.enqueue(jobId, 'demo', {}));
  const result = await status(jobs, 'completed');
  assert.equal(result.result, 'done');
  assert.equal(result.attemptsStarted, 2);
  assert.ok(starts[1] - starts[0] >= 100);
});

test('a permanent failure is inspectable and skips the remaining retries', async (t) => {
  const jobs = await queueFor(
    t,
    queueName(),
    async () => {
      throw new BullMqPermanentError('Unsupported input');
    },
    { attempts: 5 },
  );
  await eventually(() => jobs.enqueue(jobId, 'demo', {}));
  const result = await status(jobs, 'failed');
  assert.equal(result.failureReason, 'Unsupported input');
  assert.equal(result.attemptsStarted, 1);
});

test('Yalc diagnostics report final outcomes and export queue metrics through the app SDK', async (t) => {
  const received = [];
  const collector = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ url: request.url, bytes: Buffer.concat(chunks) });
    response.end();
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  let app;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      collector.close();
    }
  });

  const logs = [];
  const events = [];
  const shared = diagnostics({
    debug: (message) => logs.push(message),
    warn: (message) => logs.push(message),
  });
  shared.emitter.onAny((event, payload) => events.push([event, payload.data]));
  shared.emitter.on('bullmq.job.completed', async () => {
    throw new Error('Broken diagnostic listener');
  });

  const name = queueName();
  const configured = await createQueue(
    name,
    connection,
    {
      handler: {
        provide: 'handler',
        useValue: {
          async run({ data, attemptsStarted }) {
            if (data.permanent) throw new BullMqPermanentError('Internal detail');
            if (attemptsStarted === 1) throw new Error('Retry detail');
            return 'ok';
          },
        },
      },
    },
    { attempts: 2, backoff: { type: 'fixed', delay: 50 } },
    [
      { ...shared.module, global: true },
      ObservabilityModule.forRoot({
        enabled: true,
        serviceName: 'bullmq-test',
        otlpEndpoint: `http://127.0.0.1:${collector.address().port}`,
        metricExportIntervalMillis: 100,
      }),
    ],
  );
  app = configured.app;
  const { jobs } = configured;
  await eventually(() => jobs.enqueue(jobId, 'demo', { private: 'job payload' }));
  assert.equal((await status(jobs, 'completed')).attemptsStarted, 2);
  await jobs.enqueue('invalid-job', 'demo', { permanent: true });

  await eventually(() => {
    assert.deepEqual(events, [
      ['bullmq.job.completed', { queue: name, eventName: 'bullmq.job.completed' }],
      ['bullmq.job.failed', { queue: name, eventName: 'bullmq.job.failed' }],
    ]);
    assert.deepEqual(logs, ['bullmq.job.completed', 'bullmq.job.failed']);
    const metrics = received.filter(({ url }) => url === '/v1/metrics');
    for (const metric of [
      'yalc_bullmq_job_age_ms',
      'yalc_bullmq_attempt_duration_ms',
      'yalc_bullmq_attempt_outcomes_total',
    ]) {
      assert.ok(metrics.some(({ bytes }) => bytes.includes(metric)), metric);
    }
    assert.ok(
      received.some(
        ({ url, bytes }) => url === '/v1/logs' && bytes.includes('bullmq.job.failed'),
      ),
    );
    for (const { bytes } of received) {
      assert.equal(bytes.includes('job payload'), false);
      assert.equal(bytes.includes('Internal detail'), false);
    }
  });
  assert.equal((await jobs.getOutcome('invalid-job')).state, 'failed');
});

test('after retention removes a job, a stable ID can be used again', async (t) => {
  const jobs = await queueFor(t, queueName(), async ({ data }) => data.value, {
    retention: {
      completed: { age: 3600, count: 1 },
      failed: { age: 3600, count: 1 },
    },
  });
  await eventually(() => jobs.enqueue(jobId, 'demo', { value: 'first' }));
  assert.equal((await status(jobs, 'completed')).result, 'first');
  await jobs.enqueue('eviction-trigger', 'demo', { value: 'other' });
  await eventually(async () =>
    assert.equal(await jobs.getOutcome(jobId), null),
  );
  await jobs.enqueue(jobId, 'demo', { value: 'second' });
  assert.equal((await status(jobs, 'completed')).result, 'second');
});

test('outcome remains consistent when retention evicts and replaces the same ID during the read', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  const worker = await queueFor(t, name, async ({ data }) => data.value, {
    retention: {
      completed: { age: 3600, count: 1 },
      failed: { age: 3600, count: 1 },
    },
  });
  await eventually(() => producer.enqueue(jobId, 'demo', { value: 'first' }));
  const completed = await status(producer, 'completed');
  assert.equal(completed.result, 'first');

  const queue = producer.queue;
  const client = await queue.client;
  let replaced = false;
  const interleavedClient = new Proxy(client, {
    get(target, property) {
      if (property !== 'runCommand') return Reflect.get(target, property);
      return async (command, args) => {
        const reply = await target.runCommand(command, args);
        if (!replaced) {
          replaced = true;
          await worker.enqueue('eviction-trigger', 'demo', { value: 'other' });
          await eventually(async () =>
            assert.equal(await worker.getOutcome(jobId), null),
          );
          await worker.worker.pause();
          await producer.enqueue(jobId, 'demo', { value: 'second' });
        }
        return reply;
      };
    },
  });
  t.mock.getter(queue, 'client', () => Promise.resolve(interleavedClient));
  assert.deepEqual(await producer.getOutcome(jobId), completed);
  assert.equal(replaced, true);
  assert.deepEqual(await producer.getOutcome(jobId), {
    id: jobId,
    state: 'waiting',
    attemptsStarted: 0,
    attemptsMade: 0,
  });
});

test('Redis accepted an enqueue whose reply never reached the producer', async (t) => {
  const name = queueName();
  const observer = await queueFor(t, name);
  const sockets = new Set();
  let dropReplies = false;
  const proxy = net.createServer((client) => {
    const upstream = net.createConnection(connection);
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.on('data', (data) => {
      if (!dropReplies) client.write(data);
    });
    client.on('close', () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    client.on('error', () => client.destroy());
    upstream.on('error', () => upstream.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => proxy.close(resolve));
  });
  const { app, jobs } = await createQueue(name, {
    ...connection,
    port: proxy.address().port,
  });
  t.after(() => app.close());
  await eventually(async () =>
    assert.equal(await jobs.getOutcome(jobId), null),
  );
  dropReplies = true;
  const unconfirmed = assert.rejects(jobs.enqueue(jobId, 'demo', {}), {
    name: 'BullMqEnqueueUnconfirmedError',
    jobId,
  });
  await eventually(async () =>
    assert.equal((await observer.getOutcome(jobId))?.state, 'waiting'),
  );
  for (const socket of sockets) socket.destroy();
  await unconfirmed;
  dropReplies = false;
  assert.deepEqual(await eventually(() => jobs.enqueue(jobId, 'demo', {})), {
    id: jobId,
  });
  await queueFor(t, name, async () => 'done');
  assert.equal((await status(observer, 'completed')).attemptsStarted, 1);
});

test('Redis outage rejects enqueue and the AOF volume survives stop/start', async (t) => {
  const name = queueName();
  const shared = diagnostics();
  const errors = [];
  shared.emitter.on('bullmq.connection.error', ({ data }) => errors.push(data));
  const producer = await queueFor(t, name, undefined, { imports: [shared.module] });
  await eventually(() =>
    producer.enqueue(jobId, 'demo', { value: 'persisted' }),
  );
  const originalPort = connection.port;
  await docker('stop', '--time', '5', container);
  let coldStart;
  try {
    await assert.rejects(
      producer.enqueue('outage-job', 'demo', {}),
      BullMqEnqueueUnconfirmedError,
    );
    coldStart = await queueFor(t, name);
    await assert.rejects(
      coldStart.enqueue('outage-job', 'demo', {}),
      BullMqEnqueueUnconfirmedError,
    );
    const closingWhileOffline = await createQueue(queueName(), connection);
    await closingWhileOffline.app.close();
    await eventually(() =>
      assert.deepEqual(errors[0], {
        queue: name,
        role: 'producer',
        eventName: 'bullmq.connection.error',
      }),
    );
  } finally {
    await docker('start', container);
    await redisReady();
  }
  // Docker may assign a new host port when restarting a dynamic bind. The
  // same container and data volume must still supply the original queued job.
  const recovered =
    originalPort === connection.port ? coldStart : await queueFor(t, name);
  assert.deepEqual(
    await eventually(() => recovered.enqueue('outage-job', 'demo', {})),
    {
      id: 'outage-job',
    },
  );
  await queueFor(t, name, async ({ data }) => data.value ?? 'recovered');
  assert.equal((await status(recovered, 'completed')).result, 'persisted');
  await eventually(async () => {
    assert.equal(
      (await recovered.getOutcome('outage-job'))?.result,
      'recovered',
    );
  });
});

async function startWorker(t, queue) {
  const child = fork(
    fileURLToPath(new URL('./crash-worker.mjs', import.meta.url)),
    [queue, String(connection.port)],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
  );
  const exit = once(child, 'exit');
  const events = [];
  child.on('message', (message) => {
    if (message?.event === 'bullmq.job.stalled') events.push(message);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await exit;
  });
  const [message] = await once(child, 'message', {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(message, 'ready');
  return { child, exit, events };
}

test('a SIGKILL after the effect causes stalled redelivery without a second effect', async (t) => {
  const name = queueName();
  const jobs = await queueFor(t, name);
  const first = await startWorker(t, name);
  const effect = once(first.child, 'message', {
    signal: AbortSignal.timeout(10_000),
  });
  await eventually(() => jobs.enqueue(jobId, 'demo', {}));
  const [message] = await effect;
  assert.equal(message, 'effect-applied');
  first.child.kill('SIGKILL');
  assert.deepEqual(await first.exit, [null, 'SIGKILL']);

  const replacement = await startWorker(t, name);
  const result = await status(jobs, 'completed');
  assert.equal(result.attemptsStarted, 2);
  assert.equal(result.result, 'already-applied');
  await eventually(() => assert.deepEqual(replacement.events, [
    {
      event: 'bullmq.job.stalled',
      data: { queue: name, eventName: 'bullmq.job.stalled' },
    },
  ]));
  assert.equal(
    await docker(
      'exec',
      container,
      'redis-cli',
      'GET',
      `${name}:effect:${jobId}`,
    ),
    'applied',
  );
  replacement.child.send('shutdown');
  assert.deepEqual(await replacement.exit, [0, null]);
});

test('an idle worker closes and exits while Redis stays offline', async () => {
  const child = fork(
    fileURLToPath(new URL('./offline-worker.mjs', import.meta.url)),
    [queueName(), String(connection.port)],
    { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
  );
  const exit = once(child, 'exit');
  try {
    const [ready] = await once(child, 'message', {
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(ready, 'idle');
    const messages = [];
    child.on('message', (message) => messages.push(message));
    await docker('stop', '--time', '5', container);
    await eventually(() => assert.deepEqual(messages, ['closed']), 3_000);
    assert.deepEqual(
      await Promise.race([
        exit,
        sleep(8_000, undefined, { ref: false }).then(() =>
          assert.fail('Worker retained open handles'),
        ),
      ]),
      [0, null],
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await exit;
    await docker('start', container);
    await redisReady();
  }
});

test('a late fetch cannot start a handler after offline shutdown', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  let calls = 0;
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const fetch = Worker.prototype.moveToActive;
  t.mock.method(Worker.prototype, 'moveToActive', async function (...args) {
    const job = await fetch.apply(this, args);
    if (job) await held;
    return job;
  });
  const { app, jobs } = await createQueue(name, connection, {
    handler: {
      provide: 'handler',
      useValue: {
        async run() {
          calls++;
        },
      },
    },
  });
  const worker = jobs.worker;
  const blocking = await worker.waitUntilReady();
  try {
    const active = once(worker, 'active', {
      signal: AbortSignal.timeout(10_000),
    });
    await eventually(() => producer.enqueue(jobId, 'demo', {}));
    await active;
    const disconnected = once(blocking, 'end');
    blocking.disconnect();
    await disconnected;
    await app.close();
  } finally {
    release();
    await eventually(() => assert.equal(worker.isRunning(), false));
  }
  assert.equal(calls, 0);
});

test('Nest shutdown waits for an active handler to settle', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  let unblock;
  let started;
  const active = new Promise((resolve) => {
    started = resolve;
  });
  const { app } = await createQueue(name, connection, {
    handler: {
      provide: 'handler',
      useValue: {
        async run() {
          started();
          await new Promise((resolve) => {
            unblock = resolve;
          });
          return 'settled';
        },
      },
    },
  });
  let close;
  try {
    await eventually(() => producer.enqueue(jobId, 'demo', {}));
    await Promise.race([
      active,
      sleep(10_000, undefined, { ref: false }).then(() =>
        assert.fail('Handler did not start'),
      ),
    ]);
    close = app.close();
    const stillActive = Symbol();
    assert.equal(
      await Promise.race([close, sleep(200, stillActive)]),
      stillActive,
    );
    unblock();
    await close;
    assert.equal((await status(producer, 'completed')).result, 'settled');
  } finally {
    unblock?.();
    await (close ?? app.close());
  }
});
