import path from 'node:path';
import ts from 'typescript';
import {
  getPackageDependencyName,
  getStronglyConnectedComponents,
  readJson,
} from './public-package-manifest.mjs';

const testFile =
  /(^|\/)(__tests__|__mocks__|tests?)\/|\.(spec|test)\.[cm]?[jt]sx?$/;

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

export function scanWorkspaces(root) {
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
    return ts.sys
      .readDirectory(
        ts.sys.directoryExists(src) ? src : dir,
        ['.ts', '.mts', '.cts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'],
        ['node_modules', 'dist', 'var'],
      )
      .filter((file) => owner(file).dir === dir);
  });
  const { compilerOptions } = readJson(path.join(root, 'tsconfig.json'));
  const { options } = ts.convertCompilerOptionsFromJson(compilerOptions, root);
  const imports = [];
  for (const file of files) {
    const text = ts.sys.readFile(file);
    const source = ts.createSourceFile(file, text, options.target);
    const { pkg } = owner(file);
    const relative = path.relative(root, file).split(path.sep).join('/');
    const references = moduleReferences(source);
    if (!references.length) continue;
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
    for (const literal of references) {
      const specifier = literal.text;
      const crossing = specifier.startsWith('.');
      const to = crossing
        ? owner(
            ts.resolveModuleName(specifier, file, options, ts.sys)
              .resolvedModule?.resolvedFileName ??
              path.resolve(path.dirname(file), specifier),
          )?.pkg.name
        : getPackageDependencyName(specifier);
      if (
        !to ||
        to === pkg.name ||
        (!crossing && !to.startsWith('@nestjs-yalc/'))
      )
        continue;
      const test = testFile.test(relative);
      const declared = Boolean(
        pkg.dependencies?.[to] ||
        pkg.peerDependencies?.[to] ||
        (test && pkg.devDependencies?.[to]),
      );
      imports.push({
        from: pkg.name,
        to,
        file: relative,
        specifier,
        test,
        crossing,
        declared,
        runtime: emitted.has(literal.pos),
      });
    }
  }
  return imports;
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
    if (crossing) violations.add(`relative ${file} -> ${specifier}`);
    else if (!declared) violations.add(`undeclared ${edge}`);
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
  if (
    keys.length !== current.baselineCount ||
    keys.length > baseline.baselineCount
  ) {
    errors.push('Invalid exception count');
  }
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
