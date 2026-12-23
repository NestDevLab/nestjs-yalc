import path from 'node:path';
import {
  getRuntimeDependencyClosure,
  readJson,
} from './public-package-manifest.mjs';

export function checkEntries(dirs) {
  const entries = [];
  for (const dir of dirs) {
    const pkg = readJson(path.join(dir, 'package.json'));
    const optional = Object.keys(pkg.peerDependenciesMeta ?? {}).filter(
      (name) => pkg.peerDependenciesMeta[name].optional,
    );
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (!['.', './core', './domain', './domain-error'].includes(key))
        continue;
      if (typeof target === 'string' && target.endsWith('.d.ts')) continue;

      const name = pkg.name + key.slice(1);
      const closure = getRuntimeDependencyClosure(pkg.name, key.slice(2), dirs);
      // The dependency graph owns undeclared imports, including its legacy exceptions.
      if (closure.unresolved.length)
        throw new Error(closure.unresolved.join('\n'));
      for (const peer of optional) {
        if (closure.imports.includes(peer))
          throw new Error(`${name} reaches optional peer ${peer}`);
      }
      entries.push({ name, optional });
    }
  }
  return entries;
}

export function checkBudget(files) {
  if (files.length > 1600)
    throw new Error(`Errors loaded ${files.length} files (limit 1600)`);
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
