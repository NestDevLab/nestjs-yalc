import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const dist = 'sql/dist/src';
const files = ['sql/migrations', 'sql/transaction', 'sql/failure', 'pg/dialect'];
const mutants = [];
for (const file of files) {
  const source = fs.readFileSync(dist + '/' + file + '.js', 'utf8');
  const tree = ts.createSourceFile(
    file + '.js',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const add = (start, end, replacement, kind) => {
    const line = tree.getLineAndCharacterOfPosition(start).line + 1;
    const label =
      file +
      ':' +
      line +
      ' ' +
      kind +
      ' ' +
      source.slice(start, end).replace(/\s+/g, ' ').slice(0, 100);
    mutants.push({
      file,
      label,
      code: source.slice(0, start) + replacement + source.slice(end),
    });
  };
  const operators = {
    '===': '!==',
    '!==': '===',
    '>=': '<',
    '<=': '>',
    '>': '<=',
    '<': '>=',
    '&&': '||',
    '||': '&&',
    '+': '-',
    '-': '+',
  };
  function visit(n) {
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.getText(tree);
      if (Object.hasOwn(operators, op))
        add(
          n.operatorToken.getStart(tree),
          n.operatorToken.end,
          operators[op],
          'operator',
        );
    }
    if (
      n.kind === ts.SyntaxKind.TrueKeyword ||
      n.kind === ts.SyntaxKind.FalseKeyword
    )
      add(
        n.getStart(tree),
        n.end,
        n.kind === ts.SyntaxKind.TrueKeyword ? 'false' : 'true',
        'value',
      );
    if (
      ts.isExpressionStatement(n) &&
      /^(await |emit\(|event\(|check\(|client\.|requireOption\(|dialect\.|committing =|started =|active =)/.test(
        n.getText(tree),
      )
    )
      add(n.getStart(tree), n.end, ';', 'remove');
    if (ts.isBlock(n)) {
      for (let i = 1; i < n.statements.length; i++) {
        const a = n.statements[i - 1],
          b = n.statements[i];
        const operation = (x) =>
          /^(if \(transactional\)|await |committing =|check\(|event\(|emit\()/.test(
            x.getText(tree),
          );
        if (operation(a) && operation(b))
          add(
            a.getStart(tree),
            b.end,
            b.getText(tree) + '\n' + a.getText(tree),
            'reorder',
          );
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(tree);
  for (const [find, replace] of [
    ['AND pid = pg_backend_pid()', ''],
    ['rows[0].held === true', 'true'],
    ["AND (state='running' OR dirty)", ''],
    [
      'location.schema, location.table',
      'location.schema, location.table, location.runnerId',
    ],
    ['checksum=$3,', ''],
    ['pg_try_advisory_lock', 'pg_advisory_lock'],
    ["store.finish(step, 'applied')", "store.finish(step, 'failed')"],
    ['lockWaitMs = 60000', 'lockWaitMs = 0'],
  ]) {
    const start = source.indexOf(find);
    if (start >= 0) add(start, start + find.length, replace, 'protocol');
  }
}
assert.equal(mutants.filter((m) => m.label.includes(' protocol ')).length, 8);
const root = fs.mkdtempSync(path.resolve('var/sql-mutations-'));
const specs = ['migrations', 'transaction'].map(
  (name) =>
    ts.transpileModule(
      fs.readFileSync('sql/src/__tests__/sql-' + name + '.spec.ts', 'utf8'),
      {
        compilerOptions: {
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
        },
      },
    ).outputText,
);
try {
  const cases = [
    { label: 'baseline' },
    { label: 'baseline', file: 'sql/migrations' },
    ...mutants,
  ].map(({ file, label, code }, i) => {
    const dir = path.join(root, String(i));
    for (const part of ['sql', 'pg'])
      fs.cpSync(dist + '/' + part, path.join(dir, part), { recursive: true });
    if (code) fs.writeFileSync(path.join(dir, file + '.js'), code);
    fs.mkdirSync(path.join(dir, 'tests'));
    const test = path.join(dir, 'tests', 'mutation.spec.js');
    fs.writeFileSync(test, file === 'sql/migrations' ? specs[0] : specs[1]);
    return { test, label };
  });
  const result = path.join(root, 'result.json');
  const run = spawnSync(
    process.execPath,
    [
      '--experimental-vm-modules',
      'node_modules/jest/bin/jest.js',
      '--runInBand',
      '--config',
      JSON.stringify({
        rootDir: root,
        transform: {},
        testEnvironment: 'node',
        testTimeout: 1500,
      }),
      '--json',
      '--outputFile',
      result,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  assert(fs.existsSync(result), run.stderr.slice(-2000));
  const { testResults } = JSON.parse(fs.readFileSync(result, 'utf8'));
  const survivors = [];
  for (const { test, label } of cases) {
    const suite = testResults.find((entry) => entry.name === test);
    assert(suite?.assertionResults.length, suite?.message ?? label);
    if (label === 'baseline')
      assert.equal(suite.status, 'passed', suite.message);
    else if (!suite.assertionResults.some((t) => t.status === 'failed'))
      survivors.push(label);
  }
  console.log(
    'SQL generated',
    mutants.length,
    'killed',
    mutants.length - survivors.length,
    'survivors',
    survivors.length,
  );
  console.log(JSON.stringify(survivors, null, 2));
  assert.deepEqual(survivors, []);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
