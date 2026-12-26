import ts from 'typescript';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Follow npm's actual resolution, including nested versions and workspace links.
function closure(root) {
  const seen = new Set();
  const names = [];
  function visit(file) {
    if (seen.has(file)) return;
    seen.add(file);
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    names.push(pkg.name);
    const peers = Object.keys(pkg.peerDependencies ?? {}).filter(
      (name) => !pkg.peerDependenciesMeta?.[name]?.optional,
    );
    for (const name of new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...peers,
    ])) {
      const filePath = createRequire(file)
        .resolve.paths(`${name}/package.json`)
        .map((dir) => path.join(dir, name, 'package.json'))
        .find((candidate) => fs.existsSync(candidate));
      assert(filePath, `Unresolved dependency of ${pkg.name}: ${name}`);
      visit(fs.realpathSync(filePath));
    }
  }
  visit(path.resolve(root, 'package.json'));
  return names.slice(1);
}

const baseline = JSON.parse(
  fs.readFileSync(new URL('./domain-closure.json', import.meta.url)),
);
for (const root of ['interfaces', 'errors', 'database']) {
  const installed = closure(root);
  console.log(
    root,
    'installed dependency closure:',
    new Set(installed).size,
    'names,',
    installed.length,
    'installations',
  );
  const remaining = [...baseline[root]];
  for (const name of installed) {
    const index = remaining.indexOf(name);
    assert(index >= 0, root + ' closure grew: ' + name);
    remaining.splice(index, 1);
  }
}
const base = '@nestjs-yalc/interfaces/domain-error';
function scan(file, source, allowed) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  assert.equal(tree.parseDiagnostics.length, 0, file);
  assert.doesNotMatch(source, /^\s*\/\/\/\s*<reference\b/m);
  function visit(node) {
    if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      assert.equal(node.moduleSpecifier.text, allowed, file);
    }
    assert(
      !(
        ts.isImportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isImportTypeNode(node) ||
        node.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isCallExpression(node) &&
          node.expression.getText(tree) === 'require')
      ),
      file,
    );
    ts.forEachChild(node, visit);
  }
  visit(tree);
}
for (const file of [
  'interfaces/src/domain-error.ts',
  'interfaces/dist/src/domain-error.d.ts',
  'errors/src/domain.ts',
]) {
  scan(
    file,
    fs.readFileSync(file, 'utf8'),
    file.startsWith('errors/') ? base : null,
  );
}
for (const bad of [
  "import type {X} from './nestjs.type.js'",
  '/// <reference types="node" />',
  "type X = import('./x.js').X",
  "function load(){return import('./index.js')}",
])
  assert.throws(() => scan('sample.d.ts', bad, null));
const local = await import(base);
const copy = await import(import.meta.resolve(base) + '?duplicate');
const duplicate = new copy.YalcDomainError('test', 'message');
assert(
  duplicate instanceof copy.YalcDomainError &&
    !(duplicate instanceof local.YalcDomainError) &&
    local.isYalcDomainError(duplicate),
);
for (const entry of [base, '@nestjs-yalc/errors/domain']) {
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    const result = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { registerHooks } from 'node:module';
      const allowed = new Set([import.meta.resolve('${base}'), import.meta.resolve('${entry}')]);
      const loaded = new Set();
      registerHooks({ load(url, context, next) {
        if (!allowed.has(url)) throw new Error('Unexpected domain dependency: ' + url);
        loaded.add(url);
        return next(url, context);
      } });
      const rss = process.memoryUsage.rss();
      const start = performance.now();
      const api = await import('${entry}');
      const ms = performance.now() - start;
      const after = process.memoryUsage.rss();
      if (!api.isYalcDomainError(new api.YalcDomainError('test', 'test'))) throw Error('Bad entry');
      console.log(JSON.stringify({ms, rssMB: after / 1e6, deltaMB: (after - rss) / 1e6, files: loaded.size}));
    `,
      ],
      { encoding: 'utf8' },
    );
    samples.push({ ...JSON.parse(result), wallMs: performance.now() - start });
  }
  const median = Object.fromEntries(
    Object.keys(samples[0]).map((key) => [
      key,
      +samples
        .map((sample) => sample[key])
        .sort((a, b) => a - b)[3]
        .toFixed(2),
    ]),
  );
  console.log(entry, median);
}
