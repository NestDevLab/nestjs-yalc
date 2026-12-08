import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';
import {
  BullMqEnqueueUnconfirmedError,
  BullMqPermanentError,
} from '../../var/dist/bullmq/src/index.js';
import { createQueue } from './nest-app.mjs';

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
  const producer = await queueFor(t, name);
  await eventually(() =>
    producer.enqueue(jobId, 'demo', { value: 'persisted' }),
  );
  const originalPort = connection.port;
  await docker('stop', '--time', '5', container);
  await assert.rejects(
    producer.enqueue('outage-job', 'demo', {}),
    BullMqEnqueueUnconfirmedError,
  );
  const coldStart = await queueFor(t, name);
  await assert.rejects(
    coldStart.enqueue('outage-job', 'demo', {}),
    BullMqEnqueueUnconfirmedError,
  );
  const closingWhileOffline = await createQueue(queueName(), connection);
  await closingWhileOffline.app.close();
  await docker('start', container);
  await redisReady();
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
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL');
    await exit;
  });
  const [message] = await once(child, 'message', {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(message, 'ready');
  return { child, exit };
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
