import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

const files = new Set();
registerHooks({
  resolve(name, context, next) {
    const result = next(name, context);
    if (result.url.startsWith('file:')) files.add(fileURLToPath(result.url));
    return result;
  },
});
const rss = process.memoryUsage.rss();
const start = performance.now();
await import(process.argv[2]);
const ms = performance.now() - start;
const after = process.memoryUsage.rss();
console.log(
  JSON.stringify({
    ms,
    rssMB: after / 1e6,
    deltaMB: (after - rss) / 1e6,
    files: [...files],
  }),
);
