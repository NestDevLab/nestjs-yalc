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
import { ObservabilityModule } from '@nestjs-yalc/observability';
import {
  BullMqEnqueueUnconfirmedError,
  BullMqInvalidBackoffError,
  BullMqPermanentError,
  BullMqInvalidStalledCountError,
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
  assert.equal(standalone.dependencies.bullmq, '5.81.6');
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

async function redisRelay(t) {
  const sockets = new Set();
  let dropReplies = false;
  let dropClaim = false;
  const clients = new Set();
  const proxy = net.createServer((client) => {
    const upstream = net.createConnection(connection);
    clients.add(client);
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.on('data', (data) => {
      if (dropClaim && data.includes(`yalc.${jobId}`)) dropReplies = true;
      if (!dropReplies) client.write(data);
    });
    client.on('close', () => {
      clients.delete(client);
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
  return {
    connection: { ...connection, port: proxy.address().port },
    hold() {
      for (const client of clients) client.pause();
    },
    release() {
      for (const client of clients) client.resume();
    },
    drop() {
      dropReplies = true;
    },
    dropClaim() {
      dropClaim = true;
    },
    reconnect() {
      for (const socket of sockets) socket.destroy();
      dropReplies = false;
    },
  };
}

for (const [initial, progress] of [
  [50, 75],
  [0, 50],
  [0, { step: 'uploaded' }],
]) {
  test(`application progress ${JSON.stringify(progress)} survives admission and retries`, async (t) => {
    const name = queueName();
    const producer = await queueFor(t, name, undefined, {
      attempts: 3,
      backoff: 0,
    });
    const key = `yalc.${jobId}`;
    await eventually(() => producer.enqueue(jobId, 'demo', {}));
    if (initial) await producer.queue.updateJobProgress(key, initial);
    const observed = [];
    await queueFor(t, name, async () => {
      observed.push((await producer.queue.getJob(key)).progress);
      if (observed.length === 1) {
        await producer.queue.updateJobProgress(key, progress);
        throw new Error('Try again');
      }
      return 'done';
    });
    const job = await terminal(producer);
    assert.deepEqual(observed, [initial, progress]);
    assert.equal(job.result, 'done');
    assert.equal(job.attemptsMade, 2);
    assert.deepEqual((await producer.queue.getJob(key)).progress, progress);
  });
}

async function terminal(producer) {
  return eventually(async () => {
    const job = await producer.getOutcome(jobId);
    assert.ok(['completed', 'failed'].includes(job?.state));
    return job;
  }, 5_000);
}

const permanentSignal = new BullMqPermanentError('bullmq:rateLimitExceeded');
for (const error of [
  permanentSignal,
  new Proxy(new Error('Proxied failure'), {
    getPrototypeOf() {
      throw Object.assign(new Error('Prototype failure'), { name: 'WaitingError' });
    },
  }),
  new Error('bullmq:rateLimitExceeded:application message'),
  new Error('bullmq:rateLimitExceeded'),
  ...[
    'WaitingError',
    'DelayedError',
    'WaitingChildrenError',
    'UnrecoverableError',
  ].map((name) => Object.assign(new Error('Retry me'), { name })),
]) {
  test(`application error cannot control BullMQ: ${error.name} ${error.message}`, async (t) => {
    const shared = diagnostics();
    const events = [];
    shared.emitter.onAny((event) => events.push(event));
    const permanent = error === permanentSignal;
    let calls = 0;
    const jobs = await queueFor(
      t,
      queueName(),
      async () => {
        if (++calls === 2 && permanent) return 'unexpected';
        throw error;
      },
      { attempts: 3, backoff: 0, imports: [shared.module] },
    );
    const failures = [];
    jobs.worker.on('failed', (_, err) => failures.push(err.cause));
    await eventually(() => jobs.enqueue(jobId, 'demo', {}));
    const job = await terminal(jobs);
    assert.equal(calls, permanent ? 1 : 3);
    assert.equal(job.state, 'failed');
    assert.equal(job.attemptsStarted, calls);
    assert.equal(job.attemptsMade, calls);
    assert.equal(job.failureReason, error.message);
    await eventually(() => assert.deepEqual(events, ['bullmq.job.failed']));
    assert.equal(failures.length, calls);
    for (const cause of failures) assert.equal(cause, error);
  });
}

test('late worker traffic after lock loss and eviction cannot affect a reused ID', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name, undefined, {
    attempts: 3,
    backoff: 0,
    retention: { completed: { age: 3600, count: 0 } },
  });
  const relay = await redisRelay(t);
  const entered = gate();
  const finish = gate();
  const options = { lockDuration: 600, stalledInterval: 150 };
  let calls = 0;
  const old = await createQueue(
    name,
    relay.connection,
    {
      handler: {
        provide: 'handler',
        useValue: {
          async run() {
            if (++calls === 1) throw new Error('Retry');
            relay.hold();
            entered.open();
            await finish.wait;
            return 'stale';
          },
        },
      },
      options,
    },
    { commandTimeoutMs: 5_000 },
  );
  let close;
  try {
    await eventually(() => producer.enqueue(jobId, 'demo', { version: 1 }));
    await bounded(entered.wait, 'Missing retry');
    close = old.app.close();
    const recovered = [];
    const replacement = await createQueue(name, connection, {
      handler: {
        provide: 'handler',
        useValue: {
          async run({ data }) {
            recovered.push(data.version);
            return 'recovered';
          },
        },
      },
      options,
    });
    try {
      await eventually(
        async () => assert.equal(await producer.getOutcome(jobId), null),
        5_000,
      );
      assert.deepEqual(recovered, [1]);
    } finally {
      await replacement.app.close();
    }
    await producer.enqueue(jobId, 'demo', { version: 2 });
    assert.equal((await old.jobs.worker.client).status, 'ready');
  } finally {
    relay.release();
    finish.open();
    await bounded(close ?? old.app.close(), 'Old worker did not close');
  }
  assert.equal(calls, 2);
  const waiting = await producer.getOutcome(jobId);
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.attemptsStarted, 0);
  assert.equal(waiting.attemptsMade, 0);
  const progress = (await producer.queue.getJob(`yalc.${jobId}`)).progress;
  const deliveries = [];
  await queueFor(t, name, async ({ data }) => deliveries.push(data.version));
  await eventually(async () => {
    const job = await producer.getOutcome(jobId);
    assert.ok(!job || job.state === 'failed');
  }, 5_000);
  assert.equal(progress, 0);
  assert.deepEqual(deliveries, [2]);
  assert.equal(await producer.getOutcome(jobId), null);
});

test('Redis accepted an enqueue whose reply never reached the producer', async (t) => {
  const name = queueName();
  const observer = await queueFor(t, name);
  const relay = await redisRelay(t);
  const { app, jobs } = await createQueue(name, relay.connection);
  t.after(() => app.close());
  await eventually(async () =>
    assert.equal(await jobs.getOutcome(jobId), null),
  );
  relay.drop();
  const unconfirmed = assert.rejects(jobs.enqueue(jobId, 'demo', {}), {
    name: 'BullMqEnqueueUnconfirmedError',
    jobId,
  });
  await eventually(async () =>
    assert.equal((await observer.getOutcome(jobId))?.state, 'waiting'),
  );
  relay.reconnect();
  await unconfirmed;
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

test('shutdown during start, idle reconnect and active drain exits without Redis', async () => {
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

function gate() {
  let open;
  const wait = new Promise((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

function bounded(promise, message, ms = 3_000) {
  return Promise.race([
    promise,
    sleep(ms, undefined, { ref: false }).then(() => assert.fail(message)),
  ]);
}

function workerFor(name, concurrency, run) {
  return createQueue(name, connection, {
    handler: { provide: 'handler', useValue: { run } },
    options: {
      concurrency,
      lockDuration: 1_000,
      stalledInterval: 250,
    },
  });
}

async function verifyReplacement(name, producer, concurrency) {
  const calls = [];
  const { app } = await workerFor(name, concurrency, async ({ id }) => {
    calls.push(id);
    return 'replacement';
  });
  try {
    const outcome = await terminal(producer);
    assert.equal(outcome.state, 'completed', outcome.failureReason);
    assert.equal(outcome.result, 'replacement');
    assert.equal(outcome.attemptsMade, 1);
  } finally {
    await app.close();
  }
  assert.deepEqual(calls, [jobId]);
}

for (const concurrency of [1, 2]) {
  test(`shutdown drains admitted work only (concurrency ${concurrency})`, async (t) => {
    const name = queueName();
    const producer = await queueFor(t, name);
    const started = gate();
    const finish = gate();
    const late = gate();
    const calls = [];
    const { app, jobs } = await workerFor(name, concurrency, async ({ id }) => {
      calls.push(id);
      if (id === jobId) return late.wait;
      started.open();
      await finish.wait;
      return 'settled';
    });
    let close;
    try {
      await eventually(() => producer.enqueue('first', 'demo', {}));
      await bounded(started.wait, 'First job never started');
      if (concurrency > 1) {
        const client = await producer.queue.client;
        await eventually(async () => {
          assert.match(await client.info('clients'), /blocked_clients:1\b/);
        });
      }
      const paused = once(jobs.worker, 'paused');
      const closed = once(jobs.worker, 'closed');
      close = app.close();
      await bounded(paused, 'Missing pause');
      await sleep(100);
      await producer.enqueue(jobId, 'demo', {});
      const pending = Symbol();
      assert.equal(await Promise.race([close, sleep(150, pending)]), pending);
      assert.deepEqual(calls, ['first']);
      finish.open();
      await bounded(close, 'Close waited for the late job');
      await bounded(closed, 'Worker did not close');
      assert.equal((await producer.getOutcome('first')).result, 'settled');
      assert.equal((await producer.getOutcome(jobId)).state, 'waiting');
      assert.deepEqual(calls, ['first']);
    } finally {
      late.open();
      finish.open();
      await (close ?? app.close());
    }
    await verifyReplacement(name, producer, concurrency);
  });

  test(`shutdown records active failures (concurrency ${concurrency})`, async (t) => {
    const name = queueName();
    const producer = await queueFor(t, name);
    const finish = gate();
    const ids = Array.from({ length: concurrency }, (_, i) => `active-${i}`);
    const calls = [];
    const { app, jobs } = await workerFor(name, concurrency, async ({ id }) => {
      calls.push(id);
      await finish.wait;
      throw new BullMqPermanentError(id);
    });
    try {
      for (const id of ids)
        await eventually(() => producer.enqueue(id, 'demo', {}));
      await eventually(() => assert.deepEqual([...calls].sort(), ids));
      const paused = once(jobs.worker, 'paused');
      const close = app.close();
      await bounded(paused, 'Missing pause');
      finish.open();
      await bounded(close, 'Active jobs did not finish');
      for (const id of ids) {
        const job = await producer.getOutcome(id);
        assert.equal(job.state, 'failed');
        assert.equal(job.failureReason, id);
        assert.equal(job.attemptsMade, 1);
      }
    } finally {
      finish.open();
      await app.close();
    }
  });

  test(`shutdown drains handlers while only the blocking client reconnects (concurrency ${concurrency})`, async (t) => {
    const name = queueName();
    const producer = await queueFor(t, name);
    const started = gate();
    const finish = gate();
    const { app, jobs } = await workerFor(name, concurrency, async () => {
      started.open();
      await finish.wait;
      return 'settled';
    });
    let close;
    try {
      await eventually(() => producer.enqueue(jobId, 'demo', {}));
      await bounded(started.wait, 'Missing admission');
      const blocking = await jobs.worker.waitUntilReady();
      const reconnecting = once(blocking, 'reconnecting');
      blocking.disconnect(true);
      await bounded(reconnecting, 'Missing reconnect');
      const paused = once(jobs.worker, 'paused');
      close = app.close();
      await bounded(paused, 'Missing pause');
      finish.open();
      await bounded(close, 'Close waited for the disconnected blocking socket');
      assert.equal((await producer.getOutcome(jobId)).result, 'settled');
    } finally {
      finish.open();
      await (close ?? app.close());
    }
  });

  for (const outage of ['none', 'blocking', 'all']) {
    test(`shutdown returns a claimed job (concurrency ${concurrency}, offline: ${outage})`, async (t) => {
      const name = queueName();
      const producer = await queueFor(t, name);
      const held = gate();
      const calls = [];
      const { app, jobs } = await workerFor(
        name,
        concurrency,
        async ({ id }) => {
          calls.push(id);
        },
      );
      const { worker } = jobs;
      const blocking = await worker.waitUntilReady();
      const fetch = worker.moveToActive.bind(worker);
      t.mock.method(worker, 'moveToActive', async (...args) => {
        const job = await fetch(...args);
        if (job) await held.wait;
        return job;
      });
      let close;
      try {
        const active = once(worker, 'active');
        await eventually(() => producer.enqueue(jobId, 'demo', {}));
        await bounded(active, 'No claim');
        if (outage !== 'none') {
          const clients = [blocking];
          if (outage === 'all')
            clients.push(await worker.client, await jobs.queue.client);
          await Promise.all(
            clients.map(async (client) => {
              const end = once(client, 'end');
              client.disconnect();
              await end;
            }),
          );
        }
        const paused = once(worker, 'paused');
        close = app.close();
        await bounded(paused, 'Missing pause');
        if (outage === 'all') await bounded(close, 'Offline close hung');
        held.open();
        await bounded(close, 'Close hung after release');
        await eventually(() => assert.equal(worker.isRunning(), false));
        assert.deepEqual(calls, []);
        if (outage !== 'all') {
          const job = await producer.getOutcome(jobId);
          assert.equal(job.state, 'waiting');
          assert.equal(job.attemptsMade, 0);
        }
      } finally {
        held.open();
        await (close ?? app.close());
      }
      await verifyReplacement(name, producer, concurrency);
    });
  }

  test(`shutdown returns a claim fetched by completion (concurrency ${concurrency})`, async (t) => {
    const name = queueName();
    const producer = await queueFor(t, name);
    const calls = [];
    const held = gate();
    const claimed = gate();
    const finish = gate();
    const finishOthers = gate();
    const { app, jobs } = await workerFor(name, concurrency, async ({ id }) => {
      calls.push(id);
      await (id === 'first-0' ? finish.wait : finishOthers.wait);
      return id;
    });
    let close;
    try {
      // Occupy every slot, so only the atomic completion can claim the next job.
      const ids = Array.from({ length: concurrency }, (_, i) => `first-${i}`);
      const active = once(jobs.worker, 'active');
      for (const id of ids)
        await eventually(() => producer.enqueue(id, 'demo', {}));
      const [first] = await bounded(active, 'No claim');
      await eventually(() => assert.deepEqual([...calls].sort(), ids));
      const complete = first.moveToCompleted.bind(first);
      t.mock.method(first, 'moveToCompleted', async (...args) => {
        const result = await complete(...args);
        claimed.open(result?.[1]);
        await held.wait;
        return result;
      });
      await producer.enqueue(jobId, 'demo', {});
      finish.open();
      assert.equal(
        await bounded(claimed.wait, 'Missing fetch'),
        `yalc.${jobId}`,
      );
      const paused = once(jobs.worker, 'paused');
      close = app.close();
      await bounded(paused, 'Missing pause');
      finishOthers.open();
      held.open();
      await bounded(close, 'Close waited for the next claim');
      assert.deepEqual([...calls].sort(), ids);
      assert.equal((await producer.getOutcome(jobId)).state, 'waiting');
      for (const id of ids)
        assert.equal((await producer.getOutcome(id)).result, id);
    } finally {
      finish.open();
      finishOthers.open();
      held.open();
      await (close ?? app.close());
    }
    await verifyReplacement(name, producer, concurrency);
  });

  test(`shutdown during startup joins repeated closes (concurrency ${concurrency})`, async (t) => {
    const name = queueName();
    const producer = await queueFor(t, name);
    await eventually(() => producer.enqueue(jobId, 'demo', {}));
    for (const start of [false, true]) {
      const calls = [];
      const jobs = new YalcBullMqQueue(
        { queue: name, connection },
        { run: async ({ id }) => calls.push(id) },
        { concurrency },
      );
      if (start) jobs.onApplicationBootstrap();
      const first = jobs.onModuleDestroy();
      const second = jobs.onModuleDestroy();
      jobs.onApplicationBootstrap();
      await bounded(Promise.all([first, second]), 'Close blocked on startup');
      assert.equal(first, second);
      assert.equal(jobs.onModuleDestroy(), first);
      assert.deepEqual(calls, []);
    }
    await verifyReplacement(name, producer, concurrency);
  });
}

test('zero or invalid stalled allowance fails before opening Redis connections', (t) => {
  const connect = t.mock.method(net.Socket.prototype, 'connect');
  for (const maxStalledCount of [0, -1, 0.5, NaN]) {
    assert.throws(
      () =>
        new YalcBullMqQueue(
          { queue: queueName(), connection },
          { run: async () => {} },
          { maxStalledCount },
        ),
      BullMqInvalidStalledCountError,
    );
  }
  assert.equal(connect.mock.callCount(), 0);
});

test('BullMQ fails a second lost lock at the default stalled limit', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  await eventually(() => producer.enqueue(jobId, 'demo', {}));
  for (const claim of [1, 2]) {
    const entered = gate();
    const finish = gate();
    const { app, jobs } = await workerFor(
      name,
      1,
      async ({ attemptsStarted }) => {
        entered.open(attemptsStarted);
        await finish.wait;
      },
    );
    try {
      assert.equal(await bounded(entered.wait, 'Missing claim', 5_000), claim);
      const client = await jobs.worker.client;
      const end = once(client, 'end');
      client.disconnect();
      await end;
      await bounded(app.close(), 'Offline close hung');
    } finally {
      finish.open();
      await app.close();
    }
  }
  const calls = [];
  const { app } = await workerFor(name, 1, async ({ id }) => calls.push(id));
  try {
    const job = await terminal(producer);
    assert.equal(job.state, 'failed');
    assert.match(job.failureReason, /stalled/);
    assert.deepEqual(calls, []);
  } finally {
    await app.close();
  }
});

test('shutdown bounds a lost claim reply on a silent Redis connection', async (t) => {
  const name = queueName();
  const producer = await queueFor(t, name);
  const relay = await redisRelay(t);
  const calls = [];
  const { app, jobs } = await createQueue(name, relay.connection, {
    handler: {
      provide: 'handler',
      useValue: { run: async ({ id }) => calls.push(id) },
    },
    options: { concurrency: 7, lockDuration: 600, stalledInterval: 150 },
  });
  let close;
  try {
    await jobs.worker.waitUntilReady();
    const client = await producer.queue.client;
    await eventually(async () => {
      assert.match(await client.info('clients'), /blocked_clients:1\b/);
    });
    relay.dropClaim();
    await producer.enqueue(jobId, 'demo', {});
    await status(producer, 'active');
    close = app.close();
    await bounded(close, 'Cannot close on a silent socket', 4_000);
    assert.deepEqual(calls, []);
  } finally {
    relay.reconnect();
    await (close ?? app.close());
  }
  await verifyReplacement(name, producer, 7);
});
