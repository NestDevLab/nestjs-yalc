const { readFileSync } = require('node:fs');

const manifest = (dir) =>
  JSON.parse(readFileSync(`${__dirname}/${dir}/package.json`, 'utf8'));
const packages = manifest('.').workspaces.map((dir) => {
  const { name, dependencies, peerDependencies } = manifest(dir);
  return {
    dir,
    name,
    dependencies: Object.keys({ ...dependencies, ...peerDependencies }),
  };
});
const directories = (matching) =>
  `^(${matching.map(({ dir }) => dir).join('|')})/`;

const dependsOn = (from, to, seen = new Set()) => {
  if (seen.has(from)) return false;
  seen.add(from);
  const names = packages.find(({ name }) => name === from)?.dependencies ?? [];
  return names.some((name) => name === to || dependsOn(name, to, seen));
};

const source = ({ dir }) => ({
  path: `^${dir}/`,
  pathNot: [
    '(^|/)(__tests__|__mocks__)/',
    '[.](spec|test)[.][cm]?[jt]sx?$',
    ...packages
      .filter((nested) => nested.dir.startsWith(`${dir}/`))
      .map((nested) => `^${nested.dir}/`),
  ],
});

module.exports = {
  forbidden: packages.flatMap((from) => {
    const others = packages.filter(({ name }) => name !== from.name);
    const outside = { pathNot: `^${from.dir}/` };
    return [
      {
        name: `undeclared-dependency-of-${from.dir}`,
        severity: 'error',
        comment: 'Add the package to dependencies or peerDependencies.',
        from: source(from),
        to: {
          ...outside,
          path: directories(
            others.filter(({ name }) => !from.dependencies.includes(name)),
          ),
        },
      },
      {
        name: `dependency-cycle-of-${from.dir}`,
        severity: 'error',
        comment: 'The imported package already depends on this one.',
        from: source(from),
        to: {
          ...outside,
          path: directories(
            others.filter(({ name }) => dependsOn(name, from.name)),
          ),
          preCompilationOnly: false,
        },
      },
      {
        name: `package-name-required-in-${from.dir}`,
        severity: 'error',
        comment: 'Import other packages as @nestjs-yalc/<package>.',
        from: source(from),
        to: {
          ...outside,
          path: directories(others),
          dependencyTypesNot: ['aliased-webpack'],
        },
      },
    ];
  }),
  options: {
    exclude: {
      path: '(^|/)(dist|node_modules|var)/|^([.]|examples/(?!omnikernel/module/))',
    },
    tsPreCompilationDeps: 'specify',
    tsConfig: { fileName: 'tsconfig.json' },
    webpackConfig: { fileName: '.dependency-cruiser-resolve.cjs' },
    enhancedResolveOptions: {
      extensions: [
        '.ts',
        '.tsx',
        '.mts',
        '.cts',
        '.js',
        '.mjs',
        '.cjs',
        '.d.ts',
      ],
    },
  },
};
