import assert from 'node:assert/strict';
import test from 'node:test';
import { publishPackages } from '../scripts/publication-plan.mjs';

const packages = ['database', 'auth', 'crud-gen'].map((dir) => ({
  pkg: { name: '@nestjs-yalc/' + dir, version: '1.0.0' },
  dir,
  errors: [],
}));

function fixture(overrides = {}) {
  const calls = [];
  const output = [];
  function npm(args, dir) {
    calls.push([dir, ...args]);
    const id = '@nestjs-yalc/' + dir + '@1.0.0';
    return (
      overrides[dir + ':' + args[0]] ??
      {
        view: { status: 1, stdout: '', stderr: 'npm error code E404' },
        pack: { status: 0, stdout: JSON.stringify([{ id, files: [{}, {}] }]) },
        publish: { status: 0 },
      }[args[0]]
    );
  }
  return {
    calls,
    output,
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

test('dry run packs only selected releases, in dependency order', () => {
  const f = fixture();
  f.run([
    '--dry-run',
    '--skip-existing',
    '--only',
    'crud-gen, @nestjs-yalc/database',
  ]);
  assert.deepEqual(f.output, [
    'Would publish @nestjs-yalc/database@1.0.0 (2 files)',
    'Would publish @nestjs-yalc/crud-gen@1.0.0 (2 files)',
  ]);
  assert.deepEqual(
    f.calls.map(([dir, cmd]) => [dir, cmd]),
    [
      ['database', 'view'],
      ['database', 'pack'],
      ['crud-gen', 'view'],
      ['crud-gen', 'pack'],
    ],
  );
  assert.deepEqual(f.calls[1].slice(1), [
    'pack',
    '--dry-run',
    '--json',
    '--ignore-scripts',
  ]);
});

test('live selection never expands to unselected packages', () => {
  const f = fixture();
  f.run(['--only=crud-gen', '--provenance']);
  assert.deepEqual(
    f.calls.map(([dir]) => dir),
    ['crud-gen', 'crud-gen'],
  );
  assert.deepEqual(f.calls[1], [
    'crud-gen',
    'publish',
    '--access',
    'public',
    '--provenance',
  ]);
});

test('rejects bad selections before any npm command', () => {
  for (const args of [
    ['--only'],
    ['--only='],
    ['--only', '  '],
    ['--only', 'database,'],
    ['--only', 'database,missing'],
    ['--only', 'database,@nestjs-yalc/database'],
    ['--only', 'database', '--only', 'auth'],
    ['--only', '@other/database'],
    ['--olny', 'auth'],
    ['database'],
  ]) {
    const f = fixture();
    assert.throws(() => f.run(args));
    assert.deepEqual(f.calls, []);
  }
  assert.throws(() => fixture().run([], []), /build/);
});

test('already released versions are skipped without packing', () => {
  const f = fixture({ 'database:view': { status: 0, stdout: '1.0.0\n' } });
  f.run(['--only', 'database', '--skip-existing']);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.output, [
    'Skipping @nestjs-yalc/database@1.0.0 (already published)',
    'No packages to publish.',
  ]);
});

test('registry, metadata and pack errors prevent the entire publication', () => {
  for (const [key, result] of [
    ['view', { status: 1, stderr: 'network', stdout: '' }],
    ['view', { status: 0, stdout: 'different' }],
    ['pack', { status: 1, stderr: 'invalid' }],
    ['pack', { status: 0, stdout: '[{}]' }],
    ['pack', { status: 0, stdout: '[{"id":"@nestjs-yalc/crud-gen@1.0.0"}]' }],
  ]) {
    const f = fixture({ ['crud-gen:' + key]: result });
    assert.throws(() => f.run(['--skip-existing']));
    assert.ok(!f.calls.some(([, cmd]) => cmd === 'publish'));
  }
  const f = fixture();
  assert.throws(
    () => f.run([], [{ ...packages[0], errors: ['private'] }]),
    /private/,
  );
});

test('unfiltered runs keep normal order and stop at first failed publish', () => {
  const f = fixture({ 'auth:publish': { status: 1 } });
  assert.throws(() => f.run([]), /Publish failed/);
  assert.deepEqual(
    f.calls.filter(([, cmd]) => cmd === 'publish').map(([dir]) => dir),
    ['database', 'auth'],
  );
});

test('release preview and publication use only the tagged selection', () => {
  for (const flags of [[], ['--dry-run']]) {
    const f = fixture();
    f.run(['--release-tag', 'v1', ...flags], packages, () =>
      JSON.stringify({ tag: 'v1', packages: ['crud-gen', 'database'] }),
    );
    assert.deepEqual(
      f.calls.map(([dir, cmd]) => [dir, cmd]),
      [
        ['database', 'pack'],
        ['crud-gen', 'pack'],
        ...(flags.length
          ? []
          : [
              ['database', 'publish'],
              ['crud-gen', 'publish'],
            ]),
      ],
    );
  }
});

test('release events fail closed before npm for missing or invalid selections', () => {
  const args = ['--release-tag', 'v1'];
  const f = fixture();
  for (const invalid of [
    ['--release-tag='],
    [...args, ...args],
    [...args, '--only', 'auth'],
  ])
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
    ].map((packages) => ({ tag: 'v1', packages })),
  ])
    assert.throws(() => f.run(args, packages, () => JSON.stringify(manifest)));
  assert.deepEqual(f.calls, []);
});
