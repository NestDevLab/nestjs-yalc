import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';

const domain = import.meta.resolve('@nestjs-yalc/interfaces/domain-error');
const source = new URL('.', import.meta.resolve('@nestjs-yalc/sql')).href;
const loaded = new Set();
const hooks = registerHooks({
  load(url, context, next) {
    if (
      url !== domain &&
      url !== source + 'index.js' &&
      url !== 'node:crypto' &&
      !['sql', 'pg'].some((dir) => url.startsWith(source + dir + '/'))
    ) {
      throw Error('Unexpected SQL dependency: ' + url);
    }
    loaded.add(url);
    return next(url, context);
  },
});
try {
  const sql = await import('@nestjs-yalc/sql');
  assert.equal(typeof sql.withTransaction, 'function');
  assert(loaded.has(domain));
  assert(!loaded.has('node:crypto'));
  const pg = await import('@nestjs-yalc/sql/pg');
  assert.equal(typeof pg.postgresPool, 'function');
  console.log(
    'SQL and PostgreSQL imports passed without driver or framework dependencies.',
  );
} finally {
  hooks.deregister();
}
