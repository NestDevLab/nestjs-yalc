import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getDistPackageDirs,
  readJson,
  distRoot,
} from './public-package-manifest.mjs';
import { checkEntries, checkBudget, smokeEntries } from './package-imports.mjs';

const dirs = getDistPackageDirs();
if (!dirs.length) throw new Error('Build packages before checking imports');
const entries = checkEntries(dirs);
console.log('Built runtime closures checked:', entries.length);

// Measure the actual workspace import in seven independent Node processes.
const samples = [];
for (let i = 0; i < 7; i++) {
  const start = performance.now();
  const output = execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('./package-import-budget.mjs', import.meta.url)),
      '@nestjs-yalc/errors',
    ],
    { encoding: 'utf8' },
  );
  const wallMs = performance.now() - start;
  const sample = JSON.parse(output);
  checkBudget(sample.files);
  samples.push({ ...sample, files: sample.files.length, wallMs });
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
console.log('Errors import median:', median);
if (median.ms > 600 || median.rssMB > 125)
  console.warn('Errors import above reference budget (600 ms, 125 MB RSS)');

// The local build includes workspaces awaiting their Changesets bump.
// Resolve internal optional peers against this build, never against npm.
const dependencies = Object.fromEntries(
  dirs.map((dir) => [
    readJson(path.join(dir, 'package.json')).name,
    'file:' + dir,
  ]),
);
const overrides = Object.fromEntries(
  entries.flatMap(({ optional }) =>
    optional
      .filter((peer) => dependencies[peer])
      .map((peer) => [peer, '$' + peer]),
  ),
);
const smoke = smokeEntries(
  entries,
  readJson(path.join(distRoot, 'framework/package.json')),
);
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-imports-'));
try {
  fs.writeFileSync(
    path.join(cwd, 'package.json'),
    JSON.stringify({ private: true, dependencies, overrides }),
  );
  execFileSync(
    'npm',
    [
      'install',
      '--install-links',
      '--omit=optional',
      '--ignore-scripts',
      '--prefer-offline',
      '--no-audit',
      '--no-fund',
    ],
    { cwd, stdio: 'inherit' },
  );
  // Health loads the native SQLite driver. Keep other install scripts disabled.
  execFileSync('npm', ['rebuild', 'sqlite3'], { cwd, stdio: 'inherit' });
  for (const entry of smoke) {
    execFileSync(
      process.execPath,
      [
        '--experimental-import-meta-resolve',
        fileURLToPath(new URL('./package-import-smoke.mjs', import.meta.url)),
        JSON.stringify(entry),
      ],
      { cwd, stdio: 'inherit' },
    );
  }
  console.log(
    'Isolated imports passed:',
    smoke.map((item) => item.name).join(', '),
  );
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
