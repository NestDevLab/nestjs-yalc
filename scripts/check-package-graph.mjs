import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  checkExceptions,
  scanWorkspaces,
  summarize,
} from './package-graph.mjs';
import { checkExports, snapshotExports } from './package-exports.mjs';
import { readJson, repoRoot } from './public-package-manifest.mjs';
import fs from 'node:fs';

const exceptionsPath = 'scripts/package-graph-exceptions.json';
const snapshotPath = 'test/fixtures/package-exports.json';
const git = (...args) =>
  execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();

export function committedBaseline(current) {
  const base =
    process.env.PACKAGE_GRAPH_BASE ||
    (git('branch', '-r', '--list', 'origin/dev')
      ? git('merge-base', 'HEAD', 'origin/dev')
      : 'HEAD');
  if (git('ls-tree', '--name-only', base, '--', exceptionsPath)) {
    return JSON.parse(git('show', `${base}:${exceptionsPath}`));
  }
  // Only the introducing change has a base without an exceptions file.
  const keys = Object.keys(current.exceptions).sort();
  const digest = createHash('sha256')
    .update(JSON.stringify(keys))
    .digest('hex');
  if (
    digest !==
    '374987d43e22fa51c740af024f9da498ad5996e95c0bb0cdd4410197cc06bc1b'
  ) {
    throw new Error('Unrecognized initial exception list');
  }
  return current;
}

if (import.meta.main) {
  if (process.argv.includes('--update-exports')) {
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify(snapshotExports(), null, 2) + '\n',
    );
  } else {
    const imports = scanWorkspaces(repoRoot);
    const production = summarize(imports.filter((entry) => !entry.test));
    const tests = summarize(imports.filter((entry) => entry.test));
    const current = readJson(exceptionsPath);
    console.log(
      JSON.stringify(
        { production, tests, exceptions: current.baselineCount },
        null,
        2,
      ),
    );
    const errors = [
      ...checkExceptions(
        production.violations,
        current,
        committedBaseline(current),
      ),
      ...checkExports(readJson(snapshotPath), snapshotExports()),
    ];
    if (errors.length) {
      console.error(errors.join('\n'));
      process.exitCode = 1;
    }
  }
}
