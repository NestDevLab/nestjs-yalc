import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkExceptions,
  requireGraphRuntime,
  graphReport,
  scanWorkspaces,
  summarize,
} from '../scripts/package-graph.mjs';
import {
  committedBaseline,
  exceptionsPath,
} from '../scripts/package-graph-baseline.mjs';
import { checkExports, snapshotExports } from '../scripts/package-exports.mjs';

const a = '@nestjs-yalc/a';
const b = '@nestjs-yalc/b';
const ab = `${a} -> ${b}`;
const ba = `${b} -> ${a}`;

function fixture(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'package-graph-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, value] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  }
  return root;
}

function scan(t, left, right, extra = {}) {
  return scanWorkspaces(
    fixture(t, {
      'package.json': { workspaces: ['a', 'b'] },
      'tsconfig.json': {
        compilerOptions: {
          module: 'NodeNext',
          target: 'ESNext',
          isolatedModules: true,
          emitDecoratorMetadata: true,
          experimentalDecorators: true,
        },
      },
      'a/package.json': { name: a, dependencies: { [b]: '*' } },
      'b/package.json': { name: b, peerDependencies: { [a]: '*' } },
      'a/src/index.ts': left,
      'b/src/index.ts': right,
      ...extra,
    }),
  );
}

test('flags each internal edge of a runtime SCC, including re-exports and lazy imports', (t) => {
  const graph = summarize(
    scan(
      t,
      `export * from '${b}/deep.js'; import('${b}'); import '@nestjs-yalc/c';`,
      `require('${a}');`,
    ),
  );
  assert.deepEqual(graph.cycles, [[a, b]]);
  assert.deepEqual(graph.violations, [
    `cycle ${ab}`,
    `cycle ${ba}`,
    `undeclared ${a} -> @nestjs-yalc/c`,
  ]);
});

test('type-only uses, inline import types and declarations do not close a cycle', (t) => {
  const imports = scan(
    t,
    `import '${b}';`,
    `import { T } from '${a}'; export type U = T;
     import type { V } from '${a}'; export type W = import('${a}/deep.js').W;`,
    { 'b/src/extra.d.ts': `export * from '${a}';` },
  );
  const graph = summarize(imports);
  assert.equal(graph.imports, 5);
  assert.deepEqual(graph.typeOnly, [ba]);
  assert.deepEqual(graph.runtime, [ab]);
  assert.deepEqual(graph.cycles, []);
  assert.deepEqual(graph.violations, []);
});

test('retains decorator metadata and distinguishes imports sharing one specifier', (t) => {
  const refs = scan(
    t,
    `import type { T } from '${b}'; import { B } from '${b}';
    @decorate() class C { constructor(value: B) {} }`,
    '',
  );
  assert.deepEqual(
    refs.map((ref) => ref.runtime),
    [false, true],
  );
  assert.deepEqual(summarize(refs).typeOnly, []);
});

test('dev dependencies only satisfy tests, with tests reported separately', (t) => {
  const refs = scan(
    t,
    `import alias = require('${b}/internal'); alias(); import 'unrelated'; import './local.js';`,
    '',
    {
      'a/package.json': { name: a, devDependencies: { [b]: '*' } },
      'a/src/__tests__/example.ts': `import '${b}';`,
      'a/src/sample.spec.ts': `import '@nestjs-yalc/missing';`,
      'a/src/__mocks__/example.ts': `import '${b}';`,
    },
  );
  assert.deepEqual(summarize(refs.filter((ref) => !ref.test)).violations, [
    `undeclared ${ab}`,
  ]);
  const tests = summarize(refs.filter((ref) => ref.test));
  assert.equal(tests.imports, 3);
  assert.deepEqual(tests.violations, [
    `undeclared ${a} -> @nestjs-yalc/missing`,
  ]);
});

test('reports relative crossings even for types and tracks nested workspace ownership', (t) => {
  const refs = scan(
    t,
    `import type { X } from '../../b/src/index.js'; import './index.js';`,
    '',
    {
      'package.json': { workspaces: ['a', 'b', 'b/src/nested'] },
      'b/src/nested/package.json': { name: '@nestjs-yalc/nested' },
      'b/src/nested/index.ts': "import '../index.js';",
    },
  );
  assert.deepEqual(summarize(refs).violations, [
    'relative a/src/index.ts -> ../../b/src/index.js',
    'relative b/src/nested/index.ts -> ../index.js',
  ]);
  assert.deepEqual(summarize(refs).typeOnly, [ab]);
});

const baseline = { exceptions: { [ab]: 'Known dependency' } };
const empty = { exceptions: {} };
test('requires removal of stale exceptions and allows a smaller baseline', () => {
  assert.deepEqual(checkExceptions([], baseline, baseline), [
    `Stale exception: ${ab}`,
  ]);
  assert.deepEqual(checkExceptions([], empty, baseline), []);
  assert.deepEqual(checkExceptions([ab], empty, baseline), [
    `Unapproved violation: ${ab}`,
  ]);
});

test('rejects additions, count increases, substitutions and undocumented entries', () => {
  assert.deepEqual(checkExceptions([ab], baseline, empty), [
    `Added exception: ${ab}`,
  ]);
  assert.deepEqual(
    checkExceptions([ba], { exceptions: { [ba]: ' ' } }, baseline),
    [`Added exception: ${ba}`, `Missing reason: ${ba}`],
  );
});

test('follows dist export stars, wildcards, declarations and explicit subpaths', (t) => {
  const root = fixture(t, {
    'a/package.json': {
      name: a,
      type: 'module',
      types: './index.d.ts',
      exports: {
        '.': './index.js',
        './feature': './src/value.js',
        './*': './src/*',
      },
    },
    'a/index.js': `export * from './src/value.js'; export * from '${b}'; import 'external';`,
    'a/index.d.ts': 'export type T = number;',
    'a/src/value.js': 'export const value = 42;',
    'b/package.json': {
      name: b,
      type: 'module',
      types: './index.d.ts',
      exports: { '.': './index.js' },
    },
    'b/index.js': 'export const other = 1;',
    'b/index.d.ts': 'export declare const other: number;',
    'c/package.json': {
      name: '@nestjs-yalc/c',
      types: './index.d.ts',
      exports: { '.': './index.d.ts' },
    },
    'c/index.d.ts': 'export type C = number;',
    'd/package.json': {
      name: '@nestjs-yalc/d',
      types: './index.d.ts',
      exports: { '.': './index.cjs' },
    },
    'd/index.d.ts': 'export declare const x: number;',
    'd/index.cjs': 'exports.x = 1;',
  });
  const dirs = ['a', 'b', 'c', 'd'].map((dir) => path.join(root, dir));
  const result = snapshotExports(dirs);
  assert.deepEqual(result[a], {
    runtime: ['other', 'value'],
    declarations: ['T'],
    paths: ['./feature', './value.js'],
  });
  assert.deepEqual(result['@nestjs-yalc/c'].runtime, []);
  assert.deepEqual(result['@nestjs-yalc/d'].runtime, ['x']);
  assert.deepEqual(checkExports(result, result), []);
  assert.deepEqual(
    checkExports(
      { [a]: result[a], [b]: result[b] },
      {
        [a]: { runtime: ['value'], declarations: [], paths: ['./feature'] },
      },
    ),
    [
      `Missing runtime in ${a}: other`,
      `Missing declarations in ${a}: T`,
      `Missing paths in ${a}: ./value.js`,
      `Missing package: ${b}`,
    ],
  );
  fs.unlinkSync(path.join(root, 'a/src/value.js'));
  assert.throws(() => snapshotExports(dirs), /Missing dist export/);
  assert.throws(() => snapshotExports([]), /npm run build/);
});

test('the checked-in list must fit the committed base, even after a same-count replacement', async () => {
  const current = JSON.parse(
    fs.readFileSync('scripts/package-graph-exceptions.json', 'utf8'),
  );
  const keys = Object.keys(current.exceptions);
  const base = committedBaseline(gitAt(process.cwd()), process.env);
  assert.deepEqual(checkExceptions(keys, current, base), []);
  const changed = structuredClone(current);
  delete changed.exceptions[keys[0]];
  changed.exceptions[ab] = 'Proposed replacement';
  assert.ok(
    checkExceptions(Object.keys(changed.exceptions), changed, base).includes(
      `Added exception: ${ab}`,
    ),
  );
});

test('ESM export stars omit conflicting names and keep shared bindings and explicit overrides', (t) => {
  const dir = fixture(t, {
    'package.json': {
      name: a,
      type: 'module',
      types: './index.d.ts',
      exports: { '.': './index.js' },
    },
    'index.js':
      "export * from './barrel.js'; export {override} from './one.js';",
    'barrel.js':
      "export * from './one.js'; export * from './two.js'; export * from './index.js';",
    'one.js': 'export const clash=1, override=1, shared=1; export default 1;',
    'two.js':
      "export const clash=2, override=2; export {shared} from './one.js';",
    'index.d.ts': 'export declare const shared: number;',
  });
  assert.deepEqual(snapshotExports([dir])[a].runtime, ['override', 'shared']);
  fs.writeFileSync(path.join(dir, 'index.js'), "export * from './missing.js';");
  assert.throws(() => snapshotExports([dir]), /Unresolved star export/);
});

function gitAt(cwd) {
  return (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('resolves an explicit base, origin/dev merge base or local HEAD and guards PRs', (t) => {
  const dir = fixture(t, { 'README.md': 'start' });
  const git = gitAt(dir);
  git('init', '-q');
  function commit(message) {
    git('add', '.');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.org',
      'commit',
      '--no-gpg-sign',
      '-qm',
      message,
    );
    return git('rev-parse', 'HEAD');
  }
  const first = commit('initial');
  assert.throws(() => committedBaseline(git, {}), /Missing .*exceptions.json/);
  const pr = { GITHUB_EVENT_NAME: 'pull_request' };
  assert.throws(() => committedBaseline(git, pr), /differ from HEAD/);
  fs.mkdirSync(path.join(dir, 'scripts'));
  const save = (data) =>
    fs.writeFileSync(path.join(dir, exceptionsPath), JSON.stringify(data));
  save(baseline);
  const base = commit('baseline');
  assert.deepEqual(committedBaseline(git, {}), baseline);
  git('update-ref', 'refs/remotes/origin/dev', base);
  save(empty);
  const head = commit('reduce');
  assert.deepEqual(committedBaseline(git, pr), baseline);
  assert.deepEqual(committedBaseline(git, { PACKAGE_GRAPH_BASE: head }), empty);
  assert.throws(
    () => committedBaseline(git, { ...pr, PACKAGE_GRAPH_BASE: head }),
    /differ from HEAD/,
  );
  assert.throws(
    () => committedBaseline(git, { ...pr, PACKAGE_GRAPH_BASE: first }),
    /Missing .*exceptions.json/,
  );
});

test('rejects paths outside any workspace and keeps test and tests directories in production', (t) => {
  const refs = scan(t, "import '../../shared/file.js';", '', {
    'shared/file.ts': 'export {}',
    'a/src/test/one.ts': "import '@nestjs-yalc/c';",
    'a/src/tests/two.ts': "import '@nestjs-yalc/d';",
    'a/src/nested/unit.test.ts': "import '@nestjs-yalc/e';",
  });
  const report = graphReport(refs, baseline);
  assert.equal(report.exceptions, 1);
  assert.deepEqual(report.production.violations, [
    'relative a/src/index.ts -> ../../shared/file.js',
    'undeclared @nestjs-yalc/a -> @nestjs-yalc/c',
    'undeclared @nestjs-yalc/a -> @nestjs-yalc/d',
  ]);
  assert.equal(report.tests.imports, 1);
});

test('follows sibling deep stars through built exports and preserves third-party stars in both modes', (t) => {
  const star = `export * from '${b}/graphql/index.js'; export * from 'external/deep';`;
  const root = fixture(t, {
    'a/package.json': {
      name: a,
      type: 'module',
      types: './index.d.ts',
      exports: { '.': './index.js' },
    },
    'a/index.js': star,
    'a/index.d.ts': star,
    'b/package.json': {
      name: b,
      type: 'module',
      types: './index.d.ts',
      exports: { '.': './index.js', './*.js': './src/*.js' },
    },
    'b/index.js': 'export const root = 1;',
    'b/index.d.ts': 'export type Root = number;',
    'b/src/graphql/index.js':
      "export const field = 1; export * from 'third-party';",
    'b/src/graphql/index.d.ts':
      "export type Field = number; export * from 'third-party';",
  });
  const dirs = ['a', 'b'].map((dir) => path.join(root, dir));
  const result = snapshotExports(dirs)[a];
  const opaque = ["* from 'external/deep'", "* from 'third-party'"];
  assert.deepEqual(result.runtime, [...opaque, 'field']);
  assert.deepEqual(result.declarations, [...opaque, 'Field']);
  fs.writeFileSync(
    path.join(root, 'a/index.d.ts'),
    "export * from './missing.js';",
  );
  assert.throws(() => snapshotExports(dirs), /Unresolved star export/);
});

test('a declared dependency still requires a published specifier across workspaces', (t) => {
  const refs = scan(
    t,
    `import 'b/src/class.helper.js';
     import '${b}/class.helper.js';
     import 'unresolved-external';`,
    '',
    {
      'tsconfig.json': {
        compilerOptions: { baseUrl: '.', module: 'NodeNext', target: 'ESNext' },
      },
      'b/src/class.helper.ts': 'export {};',
    },
  );
  assert.equal(refs.length, 2);
  assert.ok(refs.every((ref) => ref.declared));
  const graph = summarize(refs);
  assert.deepEqual(graph.runtime, [ab]);
  assert.deepEqual(graph.violations, [
    'bare a/src/index.ts -> b/src/class.helper.js',
  ]);
  assert.deepEqual(checkExceptions(graph.violations, empty, empty), [
    'Unapproved violation: bare a/src/index.ts -> b/src/class.helper.js',
  ]);
});

test('resolves bare baseUrl imports across source files and runtime forms', (t) => {
  const refs = scan(
    t,
    `import 'b/src/index.js';
     export { run } from 'b/src/index.js';
     import('b/src/index.js');
     require('b/src/index.js');
     import alias = require('b/src/index.js'); alias.run();
     import 'a/src/local.js';
     import 'external';`,
    "import 'a/src/index.js';",
    {
      'tsconfig.json': {
        compilerOptions: { baseUrl: '.', module: 'NodeNext', target: 'ESNext' },
      },
      'a/package.json': { name: a },
      'a/src/local.ts': 'export {}',
      'node_modules/external/index.d.ts': 'export {}',
    },
  );
  const graph = summarize(refs);
  assert.equal(graph.imports, 6);
  assert.deepEqual(graph.cycles, [[a, b]]);
  assert.deepEqual(graph.violations, [
    'bare a/src/index.ts -> b/src/index.js',
    'bare b/src/index.ts -> a/src/index.js',
    `cycle ${ab}`,
    `cycle ${ba}`,
    `undeclared ${ab}`,
  ]);
  assert.ok(refs.every((ref) => ref.runtime));
});

test('maps exact and wildcard aliases to the owning workspace, including erased types', (t) => {
  const refs = scan(
    t,
    `import type { T } from 'nestjs-yalc';
     export type { U } from 'nestjs-yalc/deep.js';
     export type Pair = [T, import('nestjs-yalc').T];`,
    "import 'a/src/index.js';",
    {
      'tsconfig.json': {
        compilerOptions: {
          baseUrl: '.',
          module: 'NodeNext',
          target: 'ESNext',
          paths: {
            'nestjs-yalc': ['./b/src/index.d.ts'],
            'nestjs-yalc/*': ['./b/src/*'],
          },
        },
      },
      'a/package.json': { name: a },
      'b/src/index.d.ts': 'export type T = number;',
      'b/src/deep.ts': 'export type U = number;',
      'a/src/unit.spec.ts': "require('nestjs-yalc/deep.js');",
    },
  );
  const { production, tests } = graphReport(refs, empty);
  assert.equal(production.imports, 4);
  assert.deepEqual(production.typeOnly, [ab]);
  assert.deepEqual(production.violations, [
    'bare a/src/index.ts -> nestjs-yalc',
    'bare a/src/index.ts -> nestjs-yalc/deep.js',
    'bare b/src/index.ts -> a/src/index.js',
    `undeclared ${ab}`,
  ]);
  assert.deepEqual(tests.violations, [
    'bare a/src/unit.spec.ts -> nestjs-yalc/deep.js',
    `undeclared ${ab}`,
  ]);
  assert.deepEqual(tests.runtime, [ab]);
});

test('includes source directories named dist and var but omits generated workspace output', (t) => {
  const refs = scan(t, '', '', {
    'a/src/dist/value.ts': "import '@nestjs-yalc/c';",
    'a/src/var/value.ts': "import '@nestjs-yalc/d';",
    'a/dist/generated.js': "import '@nestjs-yalc/e';",
    'a/var/generated.js': "import '@nestjs-yalc/f';",
    'a/src/node_modules/other/index.ts': "import '@nestjs-yalc/g';",
  });
  assert.deepEqual(summarize(refs).runtime, [
    `${a} -> @nestjs-yalc/c`,
    `${a} -> @nestjs-yalc/d`,
  ]);
});

test('omits test-only deep paths while preserving production lookalikes', (t) => {
  const dir = fixture(t, {
    'package.json': {
      name: a,
      type: 'module',
      types: './index.d.ts',
      exports: {
        '.': './index.js',
        './*': './src/*',
        './fixtures/example': './src/fixtures/example.js',
        './example': './src/fixtures/example.js',
      },
    },
    'index.js': 'export {};',
    'index.d.ts': 'export {};',
    'src/__tests__/example.js': '',
    'src/fixtures/example.js': '',
    'src/fixture/data.js': '',
    'src/__mocks__/service.js': '',
    'src/__fixtures__/data.json': '',
    'src/nested/service.spec.d.ts': '',
    'src/service.test.js.map': '',
    'src/test/service.js': '',
    'src/fixtures-helper.js': '',
    'src/service.testing.js': '',
  });
  assert.deepEqual(snapshotExports([dir])[a].paths, [
    './example',
    './fixture/data.js',
    './fixtures-helper.js',
    './fixtures/example',
    './fixtures/example.js',
    './service.testing.js',
    './test/service.js',
  ]);
});

test('ESM resolution keeps an installed dependency distinct from a built workspace of the same basename', (t) => {
  const refs = scan(t, "import 'b'; import 'b/src/index';", '', {
    'tsconfig.json': {
      compilerOptions: {
        baseUrl: '.',
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ESNext',
      },
    },
    'a/package.json': { name: a, type: 'module' },
    'b/package.json': { name: b, type: 'module', types: './dist/index.d.ts' },
    'b/dist/index.d.ts': 'export {}',
    'node_modules/b/package.json': { name: 'b', types: './index.d.ts' },
    'node_modules/b/index.d.ts': 'export {}',
  });
  assert.deepEqual(
    refs.map((ref) => ref.specifier),
    ['b/src/index'],
  );
});

test('requires Node 24 for the graph CLI', () => {
  assert.throws(
    () => requireGraphRuntime('20.20.2'),
    /Node.js 24 or later.*20.20.2/,
  );
  assert.doesNotThrow(() => requireGraphRuntime('24.0.0'));
});
