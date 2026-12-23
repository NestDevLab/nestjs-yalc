import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

function packageList(values, readManifest) {
  const tags = values['release-tag'];
  if ([tags, values.only, values.all].filter(Boolean).length > 1)
    throw new Error('Choose exactly one of --only, --release-tag or --all.');
  if (tags) {
    if (tags.length !== 1 || !tags[0].trim())
      throw new Error('Specify one release tag.');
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
    return manifest.packages;
  }
  if (values.only) {
    if (values.only.length !== 1) throw new Error('Specify --only once.');
    return values.only[0].split(',');
  }
  if (!values.all && !values['dry-run'])
    throw new Error(
      'Publication requires --only, --release-tag or explicit --all.',
    );
}

function selection(list, packages) {
  if (!packages.length) throw new Error('Run npm run build first.');
  if (!list) return packages;
  const names = new Set();
  for (const token of list) {
    const [short, version, extra] = token
      .trim()
      .replace(/^@nestjs-yalc\//, '')
      .split('@');
    const name = '@nestjs-yalc/' + short;
    const entry = packages.find(({ pkg }) => pkg.name === name);
    if (!entry || extra !== undefined)
      throw new Error(`Unknown or invalid package: "${token}"`);
    if (version !== undefined && version !== entry.pkg.version)
      throw new Error(`Expected ${token}, built ${name}@${entry.pkg.version}`);
    if (names.has(name)) throw new Error(`Duplicate package: ${name}`);
    names.add(name);
  }
  return packages.filter(({ pkg }) => names.has(pkg.name));
}

function registryIntegrity(npm, spec, dir) {
  const { status, stdout, stderr } = npm(['view', spec, 'dist.integrity'], dir);
  if (status === 0 && stdout.trim()) return stdout.trim();
  if (status !== 0 && /\b(?:E404|404 Not Found)\b/i.test(stdout + stderr))
    return null;
  throw new Error(`Unable to verify ${spec} on npm: ${stderr || stdout}`);
}

const digest = (data) =>
  'sha512-' + createHash('sha512').update(data).digest('base64');

function pack(npm, dir, spec, destination) {
  const result = npm(
    ['pack', '--json', '--ignore-scripts', '--pack-destination', destination],
    dir,
  );
  if (result.status !== 0)
    throw new Error(`Cannot pack ${spec}: ${result.stderr}`);
  const [tarball] = JSON.parse(result.stdout);
  if (tarball.id !== spec || !Array.isArray(tarball.files))
    throw new Error(`Unexpected pack result for ${spec}`);
  return {
    filename: tarball.filename,
    integrity: tarball.integrity,
    count: tarball.files.length,
  };
}

function verifyArchive(dir, { filename, integrity }) {
  if (typeof filename !== 'string' || !/^[a-zA-Z0-9_.+-]+\.tgz$/.test(filename))
    throw new Error('Invalid archive filename.');
  const file = join(dir, filename);
  if (digest(readFileSync(file)) !== integrity)
    throw new Error(`Archive integrity mismatch for ${filename}`);
  const entries = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' });
  const testPath = entries
    .split('\n')
    .find((entry) =>
      /(^|\/)(__tests__|__mocks__|__fixtures?__|fixtures?)(\/|$)/i.test(entry),
    );
  if (testPath)
    throw new Error(
      `Archive ${filename} contains a test-only path: ${testPath}`,
    );
  return file;
}

function readStage(destination, expected) {
  const data = readFileSync(join(destination, 'index.json'));
  if (digest(data) !== expected)
    throw new Error('Staged plan differs from validation.');
  const entries = JSON.parse(data);
  for (const { pkg, archive } of entries) {
    const file = verifyArchive(destination, archive);
    const actual = JSON.parse(
      execFileSync('tar', ['-xOf', file, 'package/package.json'], {
        encoding: 'utf8',
      }),
    );
    if (
      actual.name !== pkg.name ||
      actual.version !== pkg.version ||
      !actual.name.startsWith('@nestjs-yalc/')
    )
      throw new Error('Staged package identity mismatch.');
  }
  return entries;
}

export function stagedTarballs(destination, expected) {
  return new Map(
    readStage(destination, expected).map(({ pkg, archive }) => [
      pkg.name,
      join(destination, archive.filename),
    ]),
  );
}

export function publishPackages(args, packages, npm, log, readManifest) {
  const { values } = parseArgs({
    args,
    options: {
      'release-tag': { type: 'string', multiple: true },
      only: { type: 'string', multiple: true },
      all: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      provenance: { type: 'boolean' },
      'skip-existing': { type: 'boolean' },
      stage: { type: 'string' },
      'from-stage': { type: 'string' },
    },
  });
  const list = packageList(values, readManifest);
  const preview = values['dry-run'];
  const expected = values['from-stage'];
  const staged = values.stage !== undefined;
  const invalidStage =
    staged && (!values.stage.trim() || (!preview && !expected));
  const invalidFromStage =
    expected !== undefined && (!expected || !staged || preview);
  if (invalidStage || invalidFromStage)
    throw new Error(
      'Use --stage with --dry-run or with --from-stage and a validation digest.',
    );
  const destination = staged
    ? resolve(values.stage)
    : mkdtempSync(join(tmpdir(), 'publication-'));
  try {
    // Staged entries contain { pkg, errors, archive, skipped } and no build
    // dir. Registry and publish commands use the caller's working directory.
    if (expected) packages = readStage(destination, expected);
    const selected = selection(list, packages);
    if (staged && !expected) mkdirSync(destination);
    const plan = prepare(selected, destination, values, npm, log);
    execute(plan, destination, values, npm, log);
  } finally {
    if (!staged) rmSync(destination, { recursive: true, force: true });
  }
}

function prepare(selected, destination, values, npm, log) {
  const expected = values['from-stage'];
  const archives = [];
  const plan = [];
  for (const { pkg, dir, errors, archive, skipped } of selected) {
    const spec = `${pkg.name}@${pkg.version}`;
    if (errors.length) throw new Error([spec, ...errors].join('\n'));
    const packed = expected ? archive : pack(npm, dir, spec, destination);
    const file = verifyArchive(destination, packed);
    const published = registryIntegrity(npm, spec, dir);
    if (skipped && published === null)
      throw new Error(
        `${spec} was skipped during validation but is now missing.`,
      );
    archives.push({
      pkg: { name: pkg.name, version: pkg.version },
      errors: [],
      archive: packed,
      skipped: published !== null,
    });
    if (published !== null) {
      if (published !== packed.integrity)
        throw new Error(
          `${spec} has different published content. Bump the version.`,
        );
      if (!values['skip-existing']) throw new Error(`${spec} already exists.`);
      log(`Skipping ${spec} (identical content)`);
      continue;
    }
    plan.push({ spec, dir, file, packed });
  }
  if (values.stage && values['dry-run']) {
    const index = JSON.stringify(archives);
    writeFileSync(join(destination, 'index.json'), index);
    log('Plan integrity ' + digest(index));
  }

  return plan;
}

function execute(plan, destination, values, npm, log) {
  const preview = values['dry-run'];
  for (const { spec, dir, file, packed } of plan) {
    log(
      `${preview ? 'Would publish' : 'Publishing'} ${spec} (${packed.count} files) ${packed.integrity}`,
    );
    if (preview) continue;
    verifyArchive(destination, packed);
    const command = ['publish', file, '--ignore-scripts', '--access', 'public'];
    if (values.provenance) command.push('--provenance');
    if (npm(command, dir).status !== 0)
      throw new Error(`Publish failed for ${spec}`);
  }
  if (!plan.length) log('No packages to publish.');
}
