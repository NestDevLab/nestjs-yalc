import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDistPackageDirs } from './public-package-manifest.mjs';
import { checkEntries, checkBudget } from './package-imports.mjs';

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
      '--input-type=module',
      '-e',
      `
    import { registerHooks } from 'node:module';
    import { fileURLToPath } from 'node:url';
    const files = new Set();
    registerHooks({ resolve(name, context, next) {
      const result = next(name, context);
      if (result.url.startsWith('file:')) files.add(fileURLToPath(result.url));
      return result;
    }});
    const rss = process.memoryUsage.rss();
    const start = performance.now();
    await import('@nestjs-yalc/errors');
    const ms = performance.now() - start;
    const after = process.memoryUsage.rss();
    console.log(JSON.stringify({ ms, rssMB: after / 1e6, deltaMB: (after - rss) / 1e6, files: [...files] }));
  `,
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

// Exercise core entries and the affected roots, plus every optional-peer owner.
const smoke = entries.filter(
  ({ name, optional }) =>
    optional.length ||
    name.split('/').length > 2 ||
    ['errors', 'interfaces', 'auth', 'utils', 'event-manager'].includes(
      name.split('/')[1],
    ),
);
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-imports-'));
try {
  fs.writeFileSync(path.join(cwd, 'package.json'), '{"private":true}');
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
      ...dirs,
    ],
    { cwd, stdio: 'inherit' },
  );
  for (const { name, optional } of smoke) {
    // A different package may require a peer omitted by this one. Deny even
    // hoisted copies and verify each entry in a process with a cold cache.
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { registerHooks } from 'node:module';
      import { fileURLToPath } from 'node:url';
      import path from 'node:path';
      const entry = ${JSON.stringify(name)};
      const installed = path.join(process.cwd(), 'node_modules') + path.sep;
      if (!fileURLToPath(import.meta.resolve(entry)).startsWith(installed))
        throw new Error('Entry resolved outside the consumer: ' + entry);
      const optional = ${JSON.stringify(optional)};
      let attempted;
      registerHooks({resolve(specifier, context, next) {
        if (optional.some(name => specifier === name || specifier.startsWith(name + '/'))) {
          attempted = specifier;
          throw new Error('Optional peer loaded: ' + specifier);
        }
        return next(specifier, context);
      }});
      await import(entry);
      if (attempted) throw new Error('Optional peer requested: ' + attempted);
    `,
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
