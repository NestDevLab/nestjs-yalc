import { execFileSync } from 'node:child_process';
import {
  checkExceptions,
  requireGraphRuntime,
  scanWorkspaces,
  graphReport,
} from './package-graph.mjs';
import {
  committedBaseline,
  exceptionsPath,
} from './package-graph-baseline.mjs';
import { checkExports, snapshotExports } from './package-exports.mjs';
import { readJson, repoRoot } from './public-package-manifest.mjs';
import fs from 'node:fs';

const snapshotPath = 'test/fixtures/package-exports.json';
const git = (...args) =>
  execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();

try {
  requireGraphRuntime(process.versions.node);
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exit(1);
}

if (process.argv.includes('--update-exports')) {
  fs.writeFileSync(
    snapshotPath,
    JSON.stringify(snapshotExports(), null, 2) + '\n',
  );
} else {
  const current = readJson(exceptionsPath);
  const report = graphReport(scanWorkspaces(repoRoot), current);
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  const errors = [
    ...checkExceptions(
      report.production.violations,
      current,
      committedBaseline(git, process.env),
    ),
    ...checkExports(readJson(snapshotPath), snapshotExports()),
  ];
  if (errors.length) {
    process.stderr.write(errors.join('\n') + '\n');
    process.exitCode = 1;
  }
}
