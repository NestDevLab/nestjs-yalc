import type { SessionRecord, SessionEvent, TokenEntry } from '../core/index.js';
import type {
  CommandRow,
  ConsentRow,
  EventRow,
  IdentityRow,
} from '../directory/index.js';
import {
  account,
  commandRow,
  identityRow,
  consentRow,
  id,
  integer,
  oneOf,
  text,
  data,
  snapshot,
} from '../directory/directory-validation.js';
import { requireStorage, type Client } from './schema.js';

export interface Records {
  session: SessionRecord;
  token: TokenEntry;
  outbox: SessionEvent;
  identity: IdentityRow;
  revision: { namespace: string; accountId: string; revision: number };
  command: CommandRow;
  consent: ConsentRow;
  event: EventRow;
}
export type Kind = keyof Records;
type PlainKind = Exclude<Kind, 'command' | 'identity' | 'consent'>;
const fields: { [K in PlainKind]: (keyof Records[K])[] } = {
  session: [
    'namespace',
    'sessionId',
    'accountId',
    'issuer',
    'subject',
    'providerId',
    'authTime',
    'methods',
    'transport',
    'createdAt',
    'lastSeenAt',
    'expiresAt',
    'csrfHash',
    'revokedAt',
    'revision',
  ],
  token: ['namespace', 'tokenHash', 'sessionId', 'state'],
  outbox: [
    'eventId',
    'namespace',
    'kind',
    'at',
    'sessionId',
    'revision',
    'reason',
  ],
  revision: ['namespace', 'accountId', 'revision'],
  event: [
    'eventId',
    'namespace',
    'kind',
    'accountId',
    'linkId',
    'providerId',
    'revision',
    'at',
    'commandId',
    'delivery',
  ],
};
const code = 'storage_unavailable';
const hash = /^[a-f0-9]{64}$/;
export function validate<K extends Kind>(
  kind: K,
  input: Records[K],
  namespace: string,
) {
  // The directory parsers already check exact shapes and nested values.
  if (kind === 'identity')
    return identityRow(input, namespace, Number.MAX_SAFE_INTEGER) as Records[K];
  if (kind === 'command')
    return commandRow(input, namespace, Number.MAX_SAFE_INTEGER) as Records[K];
  if (kind === 'consent')
    return consentRow(input, namespace, Number.MAX_SAFE_INTEGER) as Records[K];
  const row = snapshot(
    data(input, fields[kind as PlainKind], code),
    code,
  ) as Records[PlainKind];
  requireStorage(row.namespace === namespace);
  if ('accountId' in row) account(row.accountId, code);
  if ('sessionId' in row) text(row.sessionId, 128, code, true);
  if ('revision' in row) integer(row.revision, code, 1);
  if ('tokenHash' in row) {
    oneOf(row.state, ['current', 'rotated'], code);
    requireStorage(
      typeof row.tokenHash === 'string' && hash.test(row.tokenHash),
    );
  }
  if ('csrfHash' in row) {
    oneOf(row.transport, ['cookie', 'bearer'], code);
    requireStorage(
      row.transport === 'bearer'
        ? row.csrfHash === null
        : typeof row.csrfHash === 'string' && hash.test(row.csrfHash),
    );
    requireStorage(
      Array.isArray(row.methods) &&
        row.methods.length > 0 &&
        row.methods.length <= 16,
    );
    for (const method of row.methods) text(method, 80, code);
    for (const value of [row.providerId, ...row.methods])
      requireStorage(
        typeof value === 'string' &&
          !value.includes('\0') &&
          Buffer.from(value).toString() === value,
      );
    text(row.issuer, 2048, code);
    text(row.subject, 512, code);
    text(row.providerId, 80, code);
    integer(row.authTime, code);
    integer(row.createdAt, code);
    integer(row.lastSeenAt, code);
    integer(row.expiresAt, code);
    if (row.revokedAt !== null) integer(row.revokedAt, code);
  }
  if ('eventId' in row) {
    integer(row.at, code);
    if ('delivery' in row) {
      oneOf(row.delivery, ['pending', 'acknowledged'], code);
      oneOf(
        row.kind,
        ['identity_provisioned', 'identity_linked', 'identity_unlinked'],
        code,
      );
      id(row.eventId, code);
      id(row.linkId, code);
      text(row.commandId, 60, code);
      text(row.providerId, 80, code, true);
    } else {
      oneOf(
        row.kind,
        [
          'session_created',
          'session_refreshed',
          'session_revoked',
          'session_reused',
        ],
        code,
      );
      text(row.eventId, 128, code, true);
      text(row.reason, 128, code, true);
    }
  }
  return row as Records[K];
}

const tables = {
  session: 'sessions',
  token: 'tokens',
  outbox: 'auth_session_outbox',
  revision: 'account_revisions',
  identity: 'identities',
  command: 'commands',
  consent: 'consents',
  event: 'directory_events',
};
const keys = {
  session: 'sessionId',
  token: 'tokenHash',
  outbox: 'eventId',
  revision: 'accountId',
  identity: 'linkId',
  command: 'commandId',
  consent: 'consentId',
  event: 'eventId',
} as const;
const bytes = new Set(['issuer', 'subject', 'accountId']);
const numbers = new Set([
  'authTime',
  'createdAt',
  'lastSeenAt',
  'expiresAt',
  'revokedAt',
  'revision',
  'at',
  'generation',
  'linkedAt',
  'unlinkedAt',
]);
const column = (key: string) =>
  key.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
export const binary = (value: string) => Buffer.from(value, 'utf16le');

function flatten(row: Records[Kind]): Record<string, unknown> {
  if (!('result' in row)) return { ...row };
  const { result, ...receipt } = row;
  return { ...receipt, linkId: result.linkId, revision: result.revision };
}
function decode<K extends Kind>(
  kind: K,
  raw: Record<string, unknown>,
  namespace: string,
) {
  const row: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(raw)) {
    const key = name.replace(/_([a-z])/g, (_, letter: string) =>
      letter.toUpperCase(),
    );
    if (bytes.has(key)) {
      requireStorage(Buffer.isBuffer(value) && value.length % 2 === 0);
      row[key] = value.toString('utf16le');
    } else
      row[key] = numbers.has(key) && value !== null ? Number(value) : value;
  }
  if (kind === 'command') {
    delete row.settled;
    const { linkId, revision, ...receipt } = row;
    const status = {
      provision: 'provisioned',
      link: 'linked',
      unlink: 'unlinked',
    }[row.action as string];
    return validate(
      kind,
      {
        ...receipt,
        result: {
          linkId,
          revision,
          accountId: row.accountId,
          status,
          replay: false,
        },
      } as Records[K],
      namespace,
    );
  }
  return validate(kind, row as unknown as Records[K], namespace);
}

// Identifiers come only from the fixed table map and validated record fields.
export async function save<K extends Kind>(
  client: Client,
  kind: K,
  row: Records[K],
  update: boolean,
) {
  const flat = flatten(row);
  const fields = Object.keys(flat);
  const values = fields.map((k) =>
    bytes.has(k) ? binary(flat[k] as string) : flat[k],
  );
  const table = 'yalc_auth.' + tables[kind];
  const params = fields.map((_, i) => '$' + (i + 1));
  const assignments = fields.map((key, i) => column(key) + '=' + params[i]);
  const sql = update
    ? `UPDATE ${table} SET ${assignments.join(',')} WHERE namespace=$${fields.indexOf('namespace') + 1} AND ${column(keys[kind])}=$${fields.indexOf(keys[kind]) + 1}`
    : `INSERT INTO ${table} (${fields.map(column).join(',')}) VALUES (${params.join(',')}) ON CONFLICT DO NOTHING`;
  const result = await client.query(sql, values);
  requireStorage(result.rowCount === 0 || result.rowCount === 1);
  return result.rowCount === 1;
}

export async function select<K extends Kind>(
  client: Client,
  namespace: string,
  kind: K,
  where: string,
  args: unknown[],
  lock = true,
) {
  const result = await client.query(
    `SELECT * FROM yalc_auth.${tables[kind]} WHERE namespace=$1 AND ${where}${lock ? ' FOR UPDATE' : ''}`,
    [namespace, ...args],
  );
  requireStorage(result.rowCount === result.rows.length);
  return result.rows.map((row) => decode(kind, row, namespace));
}

export async function byId<K extends Kind>(
  client: Client,
  namespace: string,
  kind: K,
  id: string,
  lock: boolean,
) {
  const rows = await select(
    client,
    namespace,
    kind,
    column(keys[kind]) + '=$2',
    [kind === 'revision' ? binary(id) : id],
    lock,
  );
  return rows[0] ?? null;
}
