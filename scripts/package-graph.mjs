import path from 'node:path';
import ts from 'typescript';
import {
  getPackageDependencyName,
  getStronglyConnectedComponents,
  readJson,
} from './public-package-manifest.mjs';

export function requireGraphRuntime(version) {
  if (Number.parseInt(version, 10) < 24)
    throw new Error(
      `Package graph checks require Node.js 24 or later. Found v${version}.`,
    );
}

const testFile = /(^|\/)(__tests__|__mocks__)\/|\.(spec|test)\.[cm]?[jt]sx?$/;

// Keep the original literal's position so two imports from the same module
// can have different classifications, including decorator metadata use.
function moduleReferences(source) {
  const references = [];
  function visit(node) {
    let literal;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      literal = node.moduleSpecifier;
    } else if (ts.isExternalModuleReference(node)) {
      literal = node.expression;
    } else if (ts.isImportTypeNode(node)) {
      literal = node.argument.literal;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      literal = node.arguments[0];
    }
    if (literal && ts.isStringLiteralLike(literal)) references.push(literal);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return references;
}

function discoverWorkspaces(root) {
  const workspaces = readJson(path.join(root, 'package.json'))
    .workspaces.map((dir) => ({
      dir: path.resolve(root, dir),
      pkg: readJson(path.join(root, dir, 'package.json')),
    }))
    .sort((a, b) => b.dir.length - a.dir.length);
  const owner = (file) =>
    workspaces.find(
      ({ dir }) => file === dir || file.startsWith(dir + path.sep),
    );
  const files = workspaces.flatMap(({ dir }) => {
    const src = path.join(dir, 'src');
    const hasSource = ts.sys.directoryExists(src);
    return ts.sys
      .readDirectory(
        hasSource ? src : dir,
        ['.ts', '.mts', '.cts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
        hasSource ? ['**/node_modules'] : ['**/node_modules', 'dist', 'var'],
      )
      .filter((file) => owner(file).dir === dir);
  });
  return { files, owner };
}

function classify(file, options) {
  const text = ts.sys.readFile(file);
  const source = ts.createSourceFile(file, text, options.target);
  const references = moduleReferences(source);
  if (!references.length) return [];
  const emitted = new Set();
  if (!source.isDeclarationFile) {
    ts.transpileModule(text, {
      fileName: file,
      compilerOptions: options,
      transformers: {
        after: [
          () => (output) => {
            for (const ref of moduleReferences(output))
              emitted.add(ts.getOriginalNode(ref).pos);
            return output;
          },
        ],
      },
    });
  }

  return references.map((literal) => ({
    specifier: literal.text,
    runtime: emitted.has(literal.pos),
  }));
}

function targetPackage(specifier, file, options, owner, cache) {
  // Published names are dependencies even when the package isn't installed.
  if (specifier.startsWith('@nestjs-yalc/'))
    return getPackageDependencyName(specifier);
  const resolve = (mode) =>
    ts.resolveModuleName(
      specifier,
      file,
      options,
      ts.sys,
      cache,
      undefined,
      mode,
    ).resolvedModule;
  if (specifier.startsWith('.')) {
    const target =
      resolve()?.resolvedFileName ??
      path.resolve(path.dirname(file), specifier);
    return owner(target)?.pkg.name ?? '<outside workspaces>';
  }
  // Prefer ESM so a built workspace directory cannot shadow an installed
  // package such as graphql. Also check extensionless baseUrl and paths imports.
  const resolved = resolve(ts.ModuleKind.ESNext) ?? resolve();
  // An unresolved bare name has no known workspace owner. Leave missing
  // modules to the compiler instead of guessing from a directory name.
  if (resolved && !resolved.isExternalLibraryImport)
    return owner(resolved.resolvedFileName)?.pkg.name;
}

function isDeclared(pkg, name, test) {
  return Boolean(
    pkg.dependencies?.[name] ||
    pkg.peerDependencies?.[name] ||
    (test && pkg.devDependencies?.[name]),
  );
}

export function scanWorkspaces(root) {
  const { files, owner } = discoverWorkspaces(root);
  const { compilerOptions } = readJson(path.join(root, 'tsconfig.json'));
  const { options } = ts.convertCompilerOptionsFromJson(compilerOptions, root);
  const cache = ts.createModuleResolutionCache(
    root,
    ts.createGetCanonicalFileName(ts.sys.useCaseSensitiveFileNames),
    options,
  );
  const imports = [];
  for (const file of files) {
    const { pkg } = owner(file);
    const relative = path.relative(root, file).split(path.sep).join('/');
    const test = testFile.test(relative);
    for (const { specifier, runtime } of classify(file, options)) {
      const to = targetPackage(specifier, file, options, owner, cache);
      if (!to || to === pkg.name) continue;
      imports.push({
        from: pkg.name,
        to,
        file: relative,
        specifier,
        test,
        // TypeScript leaves baseUrl and paths specifiers in published output.
        crossing: !specifier.startsWith('@nestjs-yalc/'),
        declared: isDeclared(pkg, to, test),
        runtime,
      });
    }
  }
  return imports;
}

export function graphReport(imports, current) {
  return {
    production: summarize(imports.filter((entry) => !entry.test)),
    tests: summarize(imports.filter((entry) => entry.test)),
    exceptions: Object.keys(current.exceptions).length,
  };
}

export function summarize(imports) {
  const runtime = new Set();
  const types = new Set();
  const violations = new Set();
  const graph = new Map();
  for (const {
    from,
    to,
    runtime: value,
    crossing,
    declared,
    file,
    specifier,
  } of imports) {
    const edge = `${from} -> ${to}`;
    if (value) {
      runtime.add(edge);
      if (!graph.has(from)) graph.set(from, new Set());
      graph.get(from).add(to);
    } else {
      types.add(edge);
    }
    if (specifier.startsWith('.')) {
      violations.add(`relative ${file} -> ${specifier}`);
    } else {
      if (crossing) violations.add(`bare ${file} -> ${specifier}`);
      if (!declared) violations.add(`undeclared ${edge}`);
    }
  }
  const cycles = getStronglyConnectedComponents(graph).filter(
    (group) => group.length > 1,
  );
  for (const group of cycles) {
    for (const from of group) {
      for (const to of graph.get(from)) {
        if (group.includes(to)) violations.add(`cycle ${from} -> ${to}`);
      }
    }
  }
  return {
    imports: imports.length,
    runtime: [...runtime].sort(),
    typeOnly: [...types].filter((edge) => !runtime.has(edge)).sort(),
    cycles: cycles.sort(),
    violations: [...violations].sort(),
  };
}

export function checkExceptions(violations, current, baseline) {
  const keys = Object.keys(current.exceptions);
  const errors = [];
  for (const id of keys) {
    if (!Object.hasOwn(baseline.exceptions, id))
      errors.push(`Added exception: ${id}`);
    if (!current.exceptions[id].trim()) errors.push(`Missing reason: ${id}`);
    if (!violations.includes(id)) errors.push(`Stale exception: ${id}`);
  }
  for (const id of violations) {
    if (!keys.includes(id)) errors.push(`Unapproved violation: ${id}`);
  }
  return errors;
}
