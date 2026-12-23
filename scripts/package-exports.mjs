import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { getDistPackageDirs, readJson } from './public-package-manifest.mjs';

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
    if (key === '.') continue;
    if (!key.includes('*')) {
      paths.add(key);
      continue;
    }
    const [prefix, suffix] = target.split('*');
    for (const file of files) {
      if (file.startsWith(prefix) && file.endsWith(suffix)) {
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

// ESM omits ambiguous star exports. TypeScript's getExportsOfModule
// keeps the first such symbol, so compare the actual binding identities.
function runtimeBindings(checker, symbol, ancestors = new Set()) {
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
    const target = checker.getSymbolAtLocation(star.moduleSpecifier);
    if (!target)
      throw new Error(`Unresolved star export: ${star.moduleSpecifier.text}`);
    for (const [name, binding] of runtimeBindings(checker, target, ancestors)) {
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

// Keep the compiler inside dist. In particular, framework's export stars
// must see these built packages, never the source workspace symlinks.
function rootExports(entries, runtime) {
  const options = {
    allowJs: true,
    noLib: true,
    types: [],
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  const host = ts.createCompilerHost(options);
  host.fileExists = (file) =>
    (!runtime || !file.endsWith('.d.ts')) && ts.sys.fileExists(file);
  host.resolveModuleNames = (names, file) =>
    names.map((name) => {
      if (entries.has(name)) return { resolvedFileName: entries.get(name) };
      if (name.startsWith('.'))
        return ts.resolveModuleName(name, file, options, host).resolvedModule;
    });
  const program = ts.createProgram([...entries.values()], options, host);
  const checker = program.getTypeChecker();
  return new Map(
    [...entries].map(([name, file]) => {
      const symbol = checker.getSymbolAtLocation(program.getSourceFile(file));
      const names = runtime
        ? [...runtimeBindings(checker, symbol)]
            .filter(([, binding]) => binding)
            .map(([key]) => key)
        : checker.getExportsOfModule(symbol).map((item) => item.name);
      return [name, names.sort()];
    }),
  );
}

export function snapshotExports(dirs = getDistPackageDirs()) {
  if (!dirs.length)
    throw new Error('Run npm run build before checking package exports');
  const js = new Map();
  const commonJS = new Map();
  const declarations = new Map();
  const deep = new Map();
  for (const dir of dirs) {
    const pkg = readJson(path.join(dir, 'package.json'));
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
  const runtime = rootExports(js, true);
  const types = rootExports(declarations, false);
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
