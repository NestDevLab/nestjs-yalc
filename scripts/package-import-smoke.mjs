import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const { name, optional, requiredBy } = JSON.parse(process.argv[2]);
const installed = path.resolve('node_modules') + path.sep;
const url = import.meta.resolve(
  name,
  pathToFileURL(path.resolve('package.json')),
);
if (!fileURLToPath(url).startsWith(installed))
  throw new Error('Entry resolved outside the consumer: ' + name);

let attempted;
registerHooks({
  resolve(specifier, context, next) {
    const peer = optional.find(
      (key) => specifier === key || specifier.startsWith(key + '/'),
    );
    if (peer) {
      const parent = fileURLToPath(context.parentURL);
      const allowed = requiredBy[peer].some((owner) => {
        const root = path.join(installed, owner) + path.sep;
        return (
          parent.startsWith(root) &&
          !parent.slice(root.length).includes('node_modules' + path.sep)
        );
      });
      if (!allowed) {
        attempted = specifier;
        throw new Error('Optional peer loaded: ' + specifier);
      }
    }
    return next(specifier, context);
  },
});
await import(url);
// Even a dependency that catches the resolver error attempted to load the peer.
if (attempted) throw new Error('Optional peer requested: ' + attempted);
