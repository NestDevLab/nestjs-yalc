const { readFileSync } = require('node:fs');
const path = require('node:path');

const { paths } = JSON.parse(
  readFileSync(path.join(__dirname, 'tsconfig.json'), 'utf8'),
).compilerOptions;

// Resolve published names to source, even after a build has created dist.
module.exports = {
  resolve: {
    alias: Object.fromEntries(
      Object.entries(paths)
        .filter(([name]) => name.startsWith('@nestjs-yalc/'))
        .map(([name, [target]]) => [
          name.endsWith('/*') ? name.slice(0, -2) : `${name}$`,
          path.resolve(__dirname, target.replace('/*', '')),
        ]),
    ),
  },
};
