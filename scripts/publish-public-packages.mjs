import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  getPublishOrderedDistPackageDirs,
  validateDistPackage,
} from './public-package-manifest.mjs';
import { publishPackages } from './publication-plan.mjs';

const packages = getPublishOrderedDistPackageDirs().map((dir) => ({
  dir,
  ...validateDistPackage(dir),
}));

function npm(args, cwd) {
  const result = spawnSync('npm', args, {
    cwd,
    encoding: 'utf8',
    stdio: args[0] === 'publish' ? 'inherit' : 'pipe',
  });
  if (result.error) throw result.error;
  return result;
}

try {
  publishPackages(process.argv.slice(2), packages, npm, console.log, () =>
    readFileSync(new URL('../release-packages.json', import.meta.url), 'utf8'),
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
