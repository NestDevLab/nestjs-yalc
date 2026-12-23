import { parseArgs } from 'node:util';

function selection(only, packages) {
  if (!only) return packages;
  if (only.length !== 1) throw new Error('Specify --only once.');
  const names = new Set();
  for (const token of only[0].split(',')) {
    const short = token.trim().replace(/^@nestjs-yalc\//, '');
    const name = '@nestjs-yalc/' + short;
    if (!short || !packages.some(({ pkg }) => pkg.name === name))
      throw new Error(`Unknown or empty package in --only: "${token}"`);
    if (names.has(name)) throw new Error(`Duplicate package: ${name}`);
    names.add(name);
  }
  // The manifest supplies dependency order, regardless of command-line order.
  return packages.filter(({ pkg }) => names.has(pkg.name));
}

function exists(npm, spec, dir) {
  const { status, stdout, stderr } = npm(['view', spec, 'version'], dir);
  if (status === 0 && stdout.trim() === spec.split('@').at(-1)) return true;
  if (status !== 0 && /\bE404\b/.test(stdout + stderr)) return false;
  throw new Error(`Unable to verify ${spec} on npm: ${stderr || stdout}`);
}

function packageList(values, readManifest) {
  const tags = values['release-tag'];
  if (!tags) return values.only;
  if (values.only || tags.length !== 1 || !tags[0].trim())
    throw new Error('Specify one release tag without --only.');
  const manifest = JSON.parse(readManifest());
  if (
    manifest?.tag !== tags[0] ||
    !Array.isArray(manifest.packages) ||
    !manifest.packages.length ||
    manifest.packages.some(
      (name) => typeof name !== 'string' || name.includes(','),
    )
  )
    throw new Error(
      'Expected release-packages.json with the current tag and a package list.',
    );
  return [manifest.packages.join(',')];
}

export function publishPackages(args, packages, npm, log, readManifest) {
  const { values } = parseArgs({
    args,
    options: {
      'release-tag': { type: 'string', multiple: true },
      only: { type: 'string', multiple: true },
      'dry-run': { type: 'boolean' },
      provenance: { type: 'boolean' },
      'skip-existing': { type: 'boolean' },
    },
  });
  if (!packages.length) throw new Error('Run npm run build first.');
  const selected = selection(packageList(values, readManifest), packages);
  const plan = [];
  for (const { pkg, dir, errors } of selected) {
    const spec = `${pkg.name}@${pkg.version}`;
    if (errors.length) throw new Error([spec, ...errors].join('\n'));
    if (values['skip-existing'] && exists(npm, spec, dir)) {
      log(`Skipping ${spec} (already published)`);
      continue;
    }
    const pack = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], dir);
    if (pack.status !== 0)
      throw new Error(`Cannot pack ${spec}: ${pack.stderr}`);
    const [tarball] = JSON.parse(pack.stdout);
    if (tarball.id !== spec || !Array.isArray(tarball.files))
      throw new Error(`Unexpected pack result for ${spec}`);
    plan.push({ spec, dir, count: tarball.files.length });
  }

  for (const { spec, dir, count } of plan) {
    log(
      `${values['dry-run'] ? 'Would publish' : 'Publishing'} ${spec} (${count} files)`,
    );
    if (values['dry-run']) continue;
    const command = ['publish', '--access', 'public'];
    if (values.provenance) command.push('--provenance');
    const result = npm(command, dir);
    if (result.status !== 0) throw new Error(`Publish failed for ${spec}`);
  }
  if (!plan.length) log('No packages to publish.');
}
