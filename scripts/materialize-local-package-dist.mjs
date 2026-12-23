import {execFileSync} from 'node:child_process';
import { materializeLocalPackageDists } from './local-package-dist.mjs';

const packages = materializeLocalPackageDists();
console.log(`Materialized local package boundaries: ${packages.join(', ')}`);

// Synchronous module hooks are available on the Node 24 CI runtime.
if (Number(process.versions.node.split('.')[0]) >= 24) {
  await import('./check-domain-entries.mjs');
  execFileSync(process.execPath,['scripts/check-sql-entries.mjs'],{stdio:'inherit'});
} else {
  console.log(
    'Skipping domain entry checks: Node 24 or later is required for synchronous loader hooks.',
  );
}
