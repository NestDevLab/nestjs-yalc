const { readFileSync } = require('node:fs');

const manifest = (dir) =>
  JSON.parse(readFileSync(`${__dirname}/${dir}/package.json`, 'utf8'));

// A package may import only the packages listed before it.
const order = [
  'types',
  'types-extends',
  'interfaces',
  'jest/src/config',
  'jest',
  'utils',
  'logger',
  'graphql',
  'errors',
  'event-manager',
  'field-middleware',
  'database',
  'data-loader',
  'crud-gen',
  'audit',
  'auth',
  'health',
  'kafka',
  'aws-helpers',
  'app',
  'api-strategy',
  'observability',
  'examples/omnikernel/module',
];
const missing = manifest('.').workspaces.filter((dir) => !order.includes(dir));
if (missing.length) throw new Error(`Add to the package order: ${missing}`);

const packages = order.map((dir) => {
  const { name, dependencies, peerDependencies } = manifest(dir);
  const nested = order
    .filter((other) => other.startsWith(`${dir}/`))
    .map((other) => `(?!${other.slice(dir.length + 1)}/)`);
  return {
    dir,
    name,
    files: `^${dir}/${nested.join('')}`,
    declared: Object.keys({ ...dependencies, ...peerDependencies }),
  };
});
const filesOf = (matching) => matching.map(({ files }) => files);
const tests = ['(^|/)(__tests__|__mocks__)/', '[.](spec|test)[.][cm]?[jt]sx?$'];

module.exports = {
  forbidden: packages.flatMap(({ dir, name, files, declared }, index) => {
    const rule = (kind, comment, to) => ({
      name: `${kind}-${dir}`,
      severity: 'error',
      comment,
      from: { path: files, pathNot: tests },
      to,
    });
    const undeclared = packages.filter(
      (other) => other.name !== name && !declared.includes(other.name),
    );
    const later = packages.slice(index + 1);
    return [
      rule(
        'undeclared-dependency-of',
        'Add the package to dependencies or peerDependencies.',
        { path: filesOf(undeclared) },
      ),
      ...(later.length
        ? [
            rule(
              'package-order-of',
              'Import only packages listed earlier in the package order.',
              { path: filesOf(later), preCompilationOnly: false },
            ),
          ]
        : []),
      rule(
        'package-name-required-in',
        'Import other packages as @nestjs-yalc/<package>.',
        {
          pathNot: files,
          dependencyTypes: ['local'],
          dependencyTypesNot: ['aliased-webpack'],
        },
      ),
    ];
  }),
  options: {
    exclude: {
      path: '(^|/)(dist|node_modules|var)/|^([.]|examples/(?!omnikernel/module/))',
    },
    tsPreCompilationDeps: 'specify',
    tsConfig: { fileName: 'tsconfig.json' },
    webpackConfig: { fileName: '.dependency-cruiser-resolve.cjs' },
  },
};
