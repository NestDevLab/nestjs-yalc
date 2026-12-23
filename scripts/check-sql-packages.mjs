import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const entry = path.resolve('var/dist/framework/src/index.d.ts');
const api = path.resolve('var/dist/sql/src/index.d.ts');
const pgApi = path.resolve('var/dist/sql/src/pg/index.d.ts');
const baseline = JSON.parse(fs.readFileSync('test/fixtures/sql-package.json'));
const pkg = JSON.parse(fs.readFileSync('var/dist/sql/package.json'));
assert.deepEqual(Object.keys(pkg.dependencies).sort(), baseline.dependencies);
assert.deepEqual(pkg.peerDependencies, baseline.optionalPeer);
assert(pkg.peerDependenciesMeta.pg.optional);
assert.deepEqual(Object.keys(pkg.exports).sort(), baseline.exports);
assert.deepEqual(
  Object.keys(await import('@nestjs-yalc/sql')),
  baseline.runtime,
);
assert.deepEqual(Object.keys(await import('@nestjs-yalc/sql/pg')), baseline.pg);
const outcomes = path.resolve('test/fixtures/sql-outcomes.mts');
const program = ts.createProgram([entry, api, pgApi, outcomes], {
  strict: true,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  noEmit: true,
  types: [],
});
const checker = program.getTypeChecker();
assert.deepEqual(
  program
    .getSemanticDiagnostics(program.getSourceFile(outcomes))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
  [],
);
for (const [file, names] of [
  [api, baseline.declarations],
  [pgApi, baseline.pg],
]) {
  assert.deepEqual(
    checker
      .getExportsOfModule(
        checker.getSymbolAtLocation(program.getSourceFile(file)),
      )
      .map((s) => s.name)
      .sort(),
    names,
  );
}
const source = program.getSourceFile(entry);
assert(source.text.includes("export * from '@nestjs-yalc/sql'"));
// Preserve the two existing field-middleware vs utils conflicts. They have different semantics.
const errors = program
  .getSemanticDiagnostics(source)
  .filter(
    (d) =>
      !(
        d.code === 2308 &&
        /^Module '@nestjs-yalc\/field-middleware' has already exported a member named 'stringIsInEnum(OrThrow)?'\./.test(
          String(d.messageText),
        )
      ),
  );
assert.deepEqual(
  errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' ')),
  [],
);
const root = fs.mkdtempSync(path.resolve('var/sql-consumer-'));
try {
  const packs = {};
  const npm = (args, cwd = root) =>
    execFileSync('npm', args, { cwd, encoding: 'utf8' }).trim();
  for (const name of ['interfaces', 'sql', 'auth', 'authorization']) {
    const dir = path.resolve('var/dist', name);
    if (name === 'authorization' && !fs.existsSync(dir)) continue;
    const tar = npm(
      ['pack', '--silent', '--ignore-scripts', '--pack-destination', root],
      dir,
    );
    packs['@nestjs-yalc/' + name] = 'file:' + path.join(root, tar);
  }
  for (const name of ['sql', 'auth', 'authorization']) {
    const key = '@nestjs-yalc/' + name;
    if (!packs[key]) continue;
    const cwd = path.join(root, name);
    fs.mkdirSync(cwd);
    fs.writeFileSync(
      path.join(cwd, 'package.json'),
      JSON.stringify({
        private: true,
        dependencies: { [key]: packs[key] },
        overrides: packs,
      }),
    );
    npm(
      [
        'install',
        '--prefer-offline',
        '--no-audit',
        '--ignore-scripts',
        '--no-fund',
      ],
      cwd,
    );
    const installed = Object.keys(
      JSON.parse(fs.readFileSync(path.join(cwd, 'package-lock.json'))).packages,
    ).filter(Boolean);
    assert(
      !installed.some((id) =>
        /node_modules\/(typeorm|reflect-metadata|pg)$/.test(id),
      ),
      installed.join(', '),
    );
    const expected = ['@nestjs-yalc/interfaces', 'tslib', key];
    if (
      name === 'auth' ||
      (name === 'authorization' &&
        fs.existsSync(path.join(cwd, 'node_modules/@nestjs-yalc/sql')))
    )
      expected.push('@nestjs-yalc/sql');
    assert.deepEqual(
      installed.sort(),
      expected.map((n) => 'node_modules/' + n).sort(),
    );
    console.log(name, installed.length, 'installed packages');
    if (name === 'sql') {
      fs.copyFileSync(
        'scripts/check-sql-entries.mjs',
        path.join(cwd, 'check.mjs'),
      );
      execFileSync(process.execPath, ['check.mjs'], { cwd, stdio: 'inherit' });
    }
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
