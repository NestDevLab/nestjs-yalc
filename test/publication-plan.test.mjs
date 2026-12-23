import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishPackages, stagedTarballs } from '../scripts/publication-plan.mjs';

const packages = ['database', 'auth', 'crud-gen'].map((dir) => ({
  pkg: { name: '@nestjs-yalc/' + dir, version: '1.0.0' },
  dir,
  errors: [],
}));
const hash = (data) =>
  'sha512-' + createHash('sha512').update(data).digest('base64');
const missing = { status: 1, stdout: '', stderr: 'npm error code E404' };
const live = ['--only', 'crud-gen@1.0.0, @nestjs-yalc/database@1.0.0'];
function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'selector-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'package'));
  const calls = [],
    output = [];
  const files = new Map();
  function npm(args, dir) {
    const [cmd] = args;
    calls.push([dir, ...args]);
    const override = overrides[dir + ':' + cmd];
    if (override) return override;
    if (cmd === 'pack') {
      const pkg = packages.find((p) => p.dir === dir).pkg;
      const filename = dir + '.tgz';
      const path = join(args.at(-1), filename);
      writeFileSync(join(root, 'package/package.json'), JSON.stringify(pkg));
      const paths = ['package/package.json'];
      if (overrides.extraPath && dir === 'crud-gen') {
        const tests = 'package/src/' + overrides.extraPath;
        mkdirSync(join(root, tests), { recursive: true });
        writeFileSync(join(root, tests, 'sample.js'), 'export {};');
        paths.push(tests);
      }
      execFileSync('tar', ['-czf', path, '-C', root, ...paths]);
      const integrity = hash(readFileSync(path));
      files.set(pkg.name, { integrity, path });
      return {
        status: 0,
        stdout: JSON.stringify([
          {
            id: pkg.name + '@' + pkg.version,
            filename,
            integrity,
            files: [{}],
          },
        ]),
      };
    }
    if (cmd === 'view') {
      assert.equal(args[2], 'dist.integrity');
      if (overrides.identical)
        return { status: 0, stdout: files.get(args[1].slice(0, -6)).integrity };
      return missing;
    }
    assert.equal(cmd, 'publish');
    assert.ok(
      [...files.values()].some(
        (file) =>
          file.path === args[1] &&
          file.integrity === hash(readFileSync(args[1])),
      ),
    );
    return { status: 0 };
  }
  return {
    calls,
    output,
    files,
    stage: join(root, 'stage'),
    run: (args, list = packages, readManifest) =>
      publishPackages(
        args,
        list,
        npm,
        (line) => output.push(line),
        readManifest,
      ),
  };
}

test('live publication requires one explicit selection before any npm command', (t) => {
  const f = fixture(t);
  for (const args of [
    [],
    ['--provenance', '--skip-existing'],
    ['--only'],
    ['--only='],
    ['--only', ' '],
    ['--only', 'database,'],
    ['--only', 'database,missing'],
    ['--only', 'database,@nestjs-yalc/database@1.0.0'],
    ['--only', 'database@'],
    ['--only', 'database@1.0.0@other'],
    ['--only', 'database@2.0.0'],
    ['--only', 'database', '--only', 'auth'],
    ['--only', '@other/database'],
    ['--olny', 'auth'],
    ['database'],
    ['--all', ...live],
    ['--all', '--release-tag', 'x'],
    ['--release-tag', 'x', ...live],
  ])
    assert.throws(() => f.run(args));
  assert.throws(() => f.run(['--all'], []), /build/);
  assert.throws(
    () => f.run(['--all'], [{ ...packages[0], errors: ['private'] }]),
    /private/,
  );
  assert.deepEqual(f.calls, []);
});

test('unfiltered dry run previews all packages without publishing', (t) => {
  const f = fixture(t);
  f.run(['--dry-run']);
  assert.equal(f.output.length, 3);
  assert.match(
    f.output[0],
    /^Would publish @nestjs-yalc\/database@1.0.0 \(1 files\) sha512-/,
  );
  assert.ok(f.calls.every(([, cmd]) => cmd !== 'publish'));
});

test('explicit --all stops on the first failure', (t) => {
  const f = fixture(t, { 'auth:publish': { status: 1 } });
  assert.throws(() => f.run(['--all']), /Publish failed/);
  assert.deepEqual(
    f.calls.filter(([, cmd]) => cmd === 'publish').map(([dir]) => dir),
    ['database', 'auth'],
  );
});

test('exact pins, dependency order, one pack and exact tarball publication', (t) => {
  const f = fixture(t);
  f.run([...live, '--provenance']);
  assert.deepEqual(
    f.calls.map(([dir, cmd]) => [dir, cmd]),
    [
      ['database', 'pack'],
      ['database', 'view'],
      ['crud-gen', 'pack'],
      ['crud-gen', 'view'],
      ['database', 'publish'],
      ['crud-gen', 'publish'],
    ],
  );
  assert.deepEqual(f.calls[0].slice(1, -1), [
    'pack',
    '--json',
    '--ignore-scripts',
    '--pack-destination',
  ]);
  assert.deepEqual(f.calls.at(-1).slice(3), [
    '--ignore-scripts',
    '--access',
    'public',
    '--provenance',
  ]);
});

test('rejects missing or invalid tag manifests and wrong version pins', (t) => {
  const f = fixture(t),
    args = ['--release-tag', 'v1'];
  for (const invalid of [['--release-tag='], [...args, ...args]])
    assert.throws(() => f.run(invalid), /one release tag/);
  assert.throws(
    () =>
      f.run(args, packages, () => {
        throw new Error('missing');
      }),
    /missing/,
  );
  assert.throws(() => f.run(args, packages, () => '{'), SyntaxError);
  for (const manifest of [
    null,
    { tag: 'old', packages: ['auth'] },
    ...[
      undefined,
      [],
      [''],
      [1],
      ['database,auth'],
      ['auth', 'auth'],
      ['unknown'],
      ['auth@1.0.1'],
    ].map((packages) => ({ tag: 'v1', packages })),
  ])
    assert.throws(() => f.run(args, packages, () => JSON.stringify(manifest)));
  assert.deepEqual(f.calls, []);
});

test('legacy 404 is absent, other registry and pack failures block the whole batch', (t) => {
  const f = fixture(t, {
    'database:view': { ...missing, stderr: '404 Not Found' },
  });
  f.run(['--only=database']);
  assert.equal(f.calls.at(-1)[1], 'publish');
  for (const [key, result] of [
    ['view', { ...missing, stderr: 'network' }],
    ['view', { status: 0, stdout: '', stderr: '' }],
    ['pack', { status: 1, stderr: 'invalid' }],
    ...[
      {},
      { id: '@nestjs-yalc/crud-gen@1.0.0' },
      ...[null, '../wrong.tgz'].map((filename) => ({
        id: '@nestjs-yalc/crud-gen@1.0.0',
        filename,
        files: [],
      })),
    ].map((record) => [
      'pack',
      { status: 0, stdout: JSON.stringify([record]) },
    ]),
  ]) {
    const failed = fixture(t, { ['crud-gen:' + key]: result });
    assert.throws(() => failed.run(live));
    assert.ok(!failed.calls.some(([, cmd]) => cmd === 'publish'));
  }
});

test('existing different bytes stop preview and live batches, even with skip-existing', (t) => {
  for (const flags of [
    [],
    ['--skip-existing'],
    ['--dry-run', '--skip-existing'],
  ]) {
    const f = fixture(t, {
      'crud-gen:view': { status: 0, stdout: hash('published') },
    });
    assert.throws(
      () => f.run([...live, ...flags]),
      /different published content/,
    );
    assert.ok(!f.calls.some(([, cmd]) => cmd === 'publish'));
  }
});

test('only identical content may be skipped', (t) => {
  const f = fixture(t, { identical: true });
  assert.throws(() => f.run(live), /already exists/);
  f.run([...live, '--skip-existing']);
  assert.deepEqual(f.output, [
    'Skipping @nestjs-yalc/database@1.0.0 (identical content)',
    'Skipping @nestjs-yalc/crud-gen@1.0.0 (identical content)',
    'No packages to publish.',
  ]);
});

test('tag validation passes the exact archives to publication without rebuilding', (t) => {
  const f = fixture(t);
  const args = ['--release-tag', 'v1', '--stage', f.stage];
  const manifest = () =>
    JSON.stringify({
      tag: 'v1',
      packages: ['crud-gen@1.0.0', '@nestjs-yalc/database'],
    });
  f.run([...args, '--dry-run'], packages, manifest);
  const digest = f.output[0].split(' ').at(-1);
  assert.deepEqual([...stagedTarballs(f.stage, digest)], [
    ['@nestjs-yalc/database', join(f.stage, 'database.tgz')],
    ['@nestjs-yalc/crud-gen', join(f.stage, 'crud-gen.tgz')],
  ]);
  f.calls.length = 0;
  f.run([...args, '--from-stage', digest], [], manifest);
  assert.deepEqual(
    f.calls.map(([, cmd]) => cmd),
    ['view', 'view', 'publish', 'publish'],
  );
  assert.deepEqual(
    f.calls.slice(2).map((c) => c[2]),
    ['database', 'crud-gen'].map((n) => join(f.stage, n + '.tgz')),
  );
});

test('staged entries need no build directory for registry or publish commands', (t) => {
  const f = fixture(t);
  const args = ['--only=database', '--stage', f.stage];
  f.run([...args, '--dry-run']);
  const data = readFileSync(join(f.stage, 'index.json'));
  const [entry] = JSON.parse(data);
  assert.deepEqual(Object.keys(entry).sort(), [
    'archive',
    'errors',
    'pkg',
    'skipped',
  ]);
  f.calls.length = 0;
  f.run([...args, '--from-stage', hash(data)], []);
  assert.deepEqual(
    f.calls.map(([dir, cmd]) => [dir, cmd]),
    [
      [undefined, 'view'],
      [undefined, 'publish'],
    ],
  );
});

test('rejects invalid stage options, swapped plans, wrong identities and changed bytes', (t) => {
  const f = fixture(t);
  for (const options of [
    ['--stage='],
    ['--stage', f.stage],
    ['--from-stage='],
    ['--from-stage', 'x'],
    ['--stage', f.stage, '--dry-run', '--from-stage', 'x'],
  ])
    assert.throws(() => f.run([...live, ...options]), /Use --stage/);
  const args = [...live, '--stage', f.stage];
  f.run([...args, '--dry-run']);
  const index = join(f.stage, 'index.json'),
    data = readFileSync(index, 'utf8');
  const publish = () =>
    f.run([...args, '--from-stage', hash(readFileSync(index))]);
  assert.throws(() => f.run([...args, '--from-stage', 'wrong']), /differs/);
  for (const changed of [
    data.replace('/database', '/auth'),
    data.replace('1.0.0', '1.0.1'),
  ]) {
    writeFileSync(index, changed);
    assert.throws(publish, /identity/);
  }
  writeFileSync(index, data);
  writeFileSync(join(f.stage, 'crud-gen.tgz'), 'changed');
  assert.throws(publish, /integrity mismatch/);
  assert.ok(!f.calls.some(([, cmd]) => cmd === 'publish'));
});

test('a registry disappearance cannot widen a staged publication plan', (t) => {
  const options = { identical: true };
  const f = fixture(t, options);
  const args = [...live, '--stage', f.stage, '--skip-existing'];
  f.run([...args, '--dry-run']);
  options.identical = false;
  const digest = hash(readFileSync(join(f.stage, 'index.json')));
  assert.throws(() => f.run([...args, '--from-stage', digest]), /was skipped/);
  assert.ok(!f.calls.some(([, cmd]) => cmd === 'publish'));
});

for (const extraPath of [
  '__tests__/fixtures',
  '__TeStS__',
  '__mocks__',
  'nested/__MOCKS__',
  'fixtures',
  'Fixture',
  '__fixtures__',
  'nested/__FiXtUrE__',
]) {
  test(`rejects ${extraPath} in the archive even when pack metadata omits it`, (t) => {
    const f = fixture(t, { extraPath });
    const blocked = /crud-gen.*test-only path/;
    assert.throws(
      () => f.run([...live, '--dry-run', '--stage', f.stage]),
      blocked,
    );
    assert.throws(() => f.run(live), blocked);
    assert.ok(!f.calls.some(([, cmd]) => cmd === 'publish'));
  });
}

test('allows production segments that only contain a test directory name', (t) => {
  const f = fixture(t, {
    extraPath: 'fixture-tools/my__tests__/__mocks__-api',
  });
  f.run([...live, '--dry-run']);
  assert.equal(f.output.length, 2);
});
