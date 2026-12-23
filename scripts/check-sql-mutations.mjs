// Run the real migration specs against isolated copies of the compiled state
// machine. A loader or syntax failure is never counted as a killed mutant.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const sql = 'database/dist/src/sql';
const source = fs.readFileSync(sql + '/migrations.js', 'utf8');
const spec = ts.transpileModule(
  fs.readFileSync('database/src/__tests__/sql-migrations.spec.ts', 'utf8'),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
  },
).outputText;
const variants = [['baseline', source]];
const flip = { '===': '!==', '!==': '===', '>=': '<', '&&': '||', '||': '&&' };
for (const { index, 0: op } of source.matchAll(/===|!==|>=|&&|\|\|/g)) {
  const line = source.slice(0, index).split('\n').length;
  variants.push([
    `line ${line} offset ${index} ${op} -> ${flip[op]}`,
    source.slice(0, index) + flip[op] + source.slice(index + op.length),
  ]);
}
assert(variants.length > 1);
const root = fs.mkdtempSync(path.resolve('var/sql-mutations-'));
try {
  const cases = variants.map(([label, code], i) => {
    const dir = path.join(root, String(i));
    fs.cpSync(sql, path.join(dir, 'sql'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sql/migrations.js'), code);
    const file = path.join(dir, 'tests/state.spec.js');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, spec);
    return { file, label };
  });
  const result = path.join(root, 'result.json');
  const run = spawnSync(
    process.execPath,
    [
      '--experimental-vm-modules',
      'node_modules/jest/bin/jest.js',
      '--runInBand',
      '--config',
      JSON.stringify({ rootDir: root, transform: {}, testEnvironment: 'node' }),
      '--json',
      '--outputFile',
      result,
    ],
    { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
  );
  assert(fs.existsSync(result), run.stderr);
  const { testResults } = JSON.parse(fs.readFileSync(result, 'utf8'));
  const survivors = [];
  for (const { file, label } of cases) {
    const suite = testResults.find((entry) => entry.name === file);
    assert(suite?.assertionResults.length, suite?.message ?? label);
    if (label === 'baseline')
      assert.equal(suite.status, 'passed', suite.message);
    else if (!suite.assertionResults.some((test) => test.status === 'failed'))
      survivors.push(label);
  }
  console.log(
    `Migration mutations killed: ${cases.length - 1 - survivors.length}/${cases.length - 1}`,
  );
  assert.deepEqual(survivors, []);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
