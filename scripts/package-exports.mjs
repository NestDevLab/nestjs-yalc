import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  getDistPackageDirs,
  getPackageDependencyName,
  readJson,
} from './public-package-manifest.mjs';

// Resolve from inside each built package so Node uses its own exports map.
// import.meta.resolve alone also returns URLs for missing files.
function resolve(dir, specifier) {
  const url = import.meta.resolve(
    specifier,
    pathToFileURL(path.join(dir, 'package.json')),
  );
  const file = fileURLToPath(url);
  if (
    !file.startsWith(dir + path.sep) ||
    !fs.statSync(file, { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`Missing dist export: ${specifier}`);
  }
  return file;
}

const testPath =
  /(^|\/)(__tests__|__mocks__|__fixtures?__|fixtures?)(\/|$)|\.(spec|test)\.[^/]+$/i;

function deepPaths(dir, pkg) {
  const paths = new Set();
  const files = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(
      (entry) =>
        './' +
        path
          .relative(dir, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join('/'),
    );
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (key === '.' || testPath.test(key)) continue;
    if (!key.includes('*')) {
      if (!testPath.test(target)) paths.add(key);
      continue;
    }
    const [prefix, suffix] = target.split('*');
    for (const file of files) {
      if (
        !testPath.test(file) &&
        file.startsWith(prefix) &&
        file.endsWith(suffix)
      ) {
        paths.add(
          key.replace(
            '*',
            file.slice(prefix.length, file.length - suffix.length),
          ),
        );
      }
    }
  }
  for (const key of paths) resolve(dir, pkg.name + key.slice(1));
  return [...paths].sort();
}

const opaqueStarPrefix = "* from '";

// ESM omits ambiguous star exports. TypeScript's getExportsOfModule
// keeps the first such symbol, so compare the actual binding identities.
function starBindings(checker, symbol, packages, ancestors = new Set()) {
  const bindings = new Map();
  if (ancestors.has(symbol)) return bindings;
  ancestors.add(symbol);
  for (const item of checker.getExportsOfModule(symbol)) {
    if (symbol.exports.has(item.escapedName)) {
      bindings.set(
        item.name,
        item.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(item)
          : item,
      );
    }
  }
  for (const star of symbol.exports.get(ts.InternalSymbolName.ExportStar)
    ?.declarations ?? []) {
    const name = star.moduleSpecifier.text;
    if (
      !name.startsWith('.') &&
      !packages.has(getPackageDependencyName(name))
    ) {
      const opaque = `${opaqueStarPrefix}${name}'`;
      bindings.set(opaque, opaque);
      continue;
    }
    const target = checker.getSymbolAtLocation(star.moduleSpecifier);
    if (!target)
      throw new Error(`Unresolved star export: ${star.moduleSpecifier.text}`);
    for (const [name, binding] of starBindings(
      checker,
      target,
      packages,
      ancestors,
    )) {
      if (
        name === 'default' ||
        symbol.exports.has(ts.escapeLeadingUnderscores(name))
      )
        continue;
      if (bindings.has(name) && bindings.get(name) !== binding)
        bindings.set(name, null);
      else bindings.set(name, binding);
    }
  }
  ancestors.delete(symbol);
  return bindings;
}

function runtimeExports(entries, packages) {
  return collectExports(entries, packages, {
    accepts: (file) => !file.endsWith('.d.ts'),
    resolveSubpath: (dir, name) => ({ resolvedFileName: resolve(dir, name) }),
    names: (bindings) =>
      [...bindings].filter(([, binding]) => binding).map(([name]) => name),
  });
}

function declarationExports(entries, packages) {
  return collectExports(entries, packages, {
    accepts: () => true,
    // Resolve as a self-reference to honor the built package's types condition.
    resolveSubpath: (dir, name, options, host) =>
      ts.resolveModuleName(name, path.join(dir, 'index.d.ts'), options, host)
        .resolvedModule,
    names(bindings, checker, symbol) {
      // TypeScript lists declared names, including type-only exports, but
      // omits unresolved stars. We still walk starBindings to reject broken
      // local re-exports and retain third-party stars through nested barrels.
      const names = checker.getExportsOfModule(symbol).map((item) => item.name);
      return names.concat(
        [...bindings.keys()].filter((name) =>
          name.startsWith(opaqueStarPrefix),
        ),
      );
    },
  });
}

function collectExports(entries, packages, { accepts, resolveSubpath, names }) {
  const options = {
    allowJs: true,
    noLib: true,
    types: [],
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  const dirs = [...packages.values()];
  host.fileExists = (file) =>
    accepts(file) &&
    dirs.some((dir) => file.startsWith(dir + path.sep)) &&
    ts.sys.fileExists(file);
  host.resolveModuleNames = (names, file) =>
    names.map((name) => {
      if (name.startsWith('.'))
        return ts.resolveModuleName(name, file, options, host).resolvedModule;
      const dir = packages.get(getPackageDependencyName(name));
      if (!dir) return;
      if (entries.has(name)) return { resolvedFileName: entries.get(name) };
      return resolveSubpath(dir, name, options, host);
    });
  const program = ts.createProgram([...entries.values()], options, host);
  const checker = program.getTypeChecker();
  return new Map(
    [...entries].map(([name, file]) => {
      const symbol = checker.getSymbolAtLocation(program.getSourceFile(file));
      const bindings = starBindings(checker, symbol, packages);
      return [name, names(bindings, checker, symbol).sort()];
    }),
  );
}

export function snapshotExports(dirs = getDistPackageDirs()) {
  if (!dirs.length)
    throw new Error('Run npm run build before checking package exports');
  const packages = new Map();
  const js = new Map();
  const commonJS = new Map();
  const declarations = new Map();
  const deep = new Map();
  for (const dir of dirs) {
    const pkg = readJson(path.join(dir, 'package.json'));
    packages.set(pkg.name, dir);
    const root = resolve(dir, pkg.name);
    if (!root.endsWith('.d.ts')) {
      if (pkg.type === 'module') js.set(pkg.name, root);
      // TypeScript emits __exportStar helpers for CommonJS barrels.
      else
        commonJS.set(
          pkg.name,
          Object.keys(createRequire(import.meta.url)(root)).sort(),
        );
    }
    declarations.set(pkg.name, path.resolve(dir, pkg.types));
    deep.set(pkg.name, deepPaths(dir, pkg));
  }
  const runtime = runtimeExports(js, packages);
  const types = declarationExports(declarations, packages);
  return Object.fromEntries(
    [...deep.keys()].sort().map((name) => [
      name,
      {
        runtime: runtime.get(name) ?? commonJS.get(name) ?? [],
        declarations: types.get(name),
        paths: deep.get(name),
      },
    ]),
  );
}

export function checkExports(expected, actual) {
  const errors = [];
  for (const [name, groups] of Object.entries(expected)) {
    if (!actual[name]) {
      errors.push(`Missing package: ${name}`);
      continue;
    }
    for (const [group, items] of Object.entries(groups)) {
      for (const item of items) {
        if (!actual[name][group].includes(item))
          errors.push(`Missing ${group} in ${name}: ${item}`);
      }
    }
  }
  return errors;
}
