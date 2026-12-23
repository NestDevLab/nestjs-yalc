import { materializeLocalPackageDists } from './local-package-dist.mjs';

const packages = materializeLocalPackageDists();
console.log(`Materialized local package boundaries: ${packages.join(', ')}`);

// Synchronous module hooks are available on the Node 24 CI runtime.
if (Number(process.versions.node.split('.')[0]) >= 24) {
  await import('./check-domain-entries.mjs');
  await import('./check-sql-entries.mjs');
} else {
  console.log(
    'Skipping domain entry checks: Node 24 or later is required for synchronous loader hooks.',
  );
}
