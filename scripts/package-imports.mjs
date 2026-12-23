import path from 'node:path';
import { requiresPackage } from './package-requirement.mjs';
import {
  getRuntimeDependencyClosure,
  readJson,
  unwrapExportTarget,
} from './public-package-manifest.mjs';

function peerPolicy(packages, packageNames) {
  const members = packageNames.map((name) => packages.get(name));
  const optional = [
    ...new Set(
      members.flatMap((pkg) =>
        Object.keys(pkg.peerDependenciesMeta ?? {}).filter(
          (name) => pkg.peerDependenciesMeta[name].optional,
        ),
      ),
    ),
  ].sort();

  // Both checks grant access to the declaring importer only, including
  // when the peer is external to the workspace.
  const requiredBy = Object.fromEntries(
    optional.map((peer) => [
      peer,
      members
        .filter((pkg) => requiresPackage(pkg, peer))
        .map((pkg) => pkg.name),
    ]),
  );
  return { optional, requiredBy };
}

export function checkEntries(dirs) {
  const packages = new Map(
    dirs.map((dir) => {
      const pkg = readJson(path.join(dir, 'package.json'));
      return [pkg.name, pkg];
    }),
  );
  const entries = [];
  for (const pkg of packages.values()) {
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (key.includes('*')) continue;
      const file = unwrapExportTarget(target);
      if (!file || file.endsWith('.d.ts')) continue;

      const name = pkg.name + key.slice(1);
      const closure = getRuntimeDependencyClosure(pkg.name, key.slice(2), dirs);
      // The dependency graph owns undeclared imports, including legacy exceptions.
      if (closure.resolutionErrors.length)
        throw new Error(closure.resolutionErrors.join('\n'));
      const policy = peerPolicy(packages, closure.packageNames);
      for (const { importer, dependencyName } of closure.runtimeImports) {
        if (
          policy.optional.includes(dependencyName) &&
          !policy.requiredBy[dependencyName].includes(importer)
        )
          throw new Error(
            `${name} reaches optional peer ${dependencyName} via ${importer}`,
          );
      }
      entries.push({ name, ...policy });
    }
  }
  return entries;
}

// Framework excludes test tooling that needs a Jest runtime. Always exercise
// explicit subpaths and optional integrations, including standalone packages.
export function smokeEntries(entries, framework) {
  return entries.filter(
    ({ name, optional }) =>
      optional.length ||
      name.split('/').length > 2 ||
      name === framework.name ||
      Object.hasOwn(framework.dependencies, name),
  );
}

// Ratchet down as imports shrink. Never raise this ceiling.
export function checkBudget(files) {
  if (files.length > 1520)
    throw new Error(`Errors loaded ${files.length} files (limit 1520)`);
  for (const file of files) {
    const normalized = file.replaceAll('\\', '/');
    if (
      /\/node_modules\/(@nestjs\/(graphql|swagger)|graphql|typeorm)\//.test(
        normalized,
      )
    )
      throw new Error(`Forbidden errors dependency: ${file}`);
    // Remove this narrow allowance when the class moves into errors.
    if (
      /\/crud-gen\/(dist\/)?src\//.test(normalized) &&
      !/\/crud-gen\/(dist\/)?src\/(missing-arguments\.error|strings\.enum)\.js$/.test(
        normalized,
      )
    )
      throw new Error(`Unexpected CrudGen module: ${file}`);
  }
}
