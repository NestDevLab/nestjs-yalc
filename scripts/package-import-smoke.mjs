import { existsSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { requiresPackage } from './package-requirement.mjs';

const { name, optional, requiredBy } = JSON.parse(process.argv[2]);
const installed = path.resolve('node_modules') + path.sep;
const url = import.meta.resolve(
  name,
  pathToFileURL(path.resolve('package.json')),
);
if (!fileURLToPath(url).startsWith(installed))
  throw new Error('Entry resolved outside the consumer: ' + name);

function canLoad(peer, parentURL) {
  const parent = fileURLToPath(parentURL);
  const parts = parent.split(path.sep);
  const start = parts.lastIndexOf('node_modules') + 1;
  const end = start + (parts[start].startsWith('@') ? 2 : 1);
  const root = parts.slice(0, end).join(path.sep);
  const manifest = path.join(root, 'package.json');
  if (!root.startsWith(installed) || !existsSync(manifest)) return false;
  if (requiredBy[peer].some((owner) => root === path.join(installed, owner)))
    return true;

  // Third-party and nested importers are outside the built workspace graph.
  // Check their own contract, never a containing package's permissions.
  return requiresPackage(JSON.parse(readFileSync(manifest, 'utf8')), peer);
}

let attempted;
registerHooks({
  resolve(specifier, context, next) {
    const peer = optional.find(
      (key) => specifier === key || specifier.startsWith(key + '/'),
    );
    if (peer && !canLoad(peer, context.parentURL)) {
      attempted = specifier;
      throw new Error('Optional peer loaded: ' + specifier);
    }
    return next(specifier, context);
  },
});
await import(url);
// Even a dependency that catches the resolver error attempted to load the peer.
if (attempted) throw new Error('Optional peer requested: ' + attempted);
