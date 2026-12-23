import { requireStorage, type Client, type Settings } from './schema.js';

export interface PruneResult {
  sessions: number;
  tokens: number;
  commands: number;
  tombstones: number;
  acknowledgedEvents: number;
  oldestPendingAt: number | null;
}

// A command owns at most one consent and one event. Token histories can
// be arbitrarily long, so claim them separately before deleting sessions.
export async function pruneBatch(
  client: Client,
  settings: Settings,
): Promise<PruneResult> {
  const { namespace, limits } = settings;
  const now = settings.now();
  requireStorage(Number.isSafeInteger(now) && now >= 0);
  const batch = limits.pruneBatchSize;
  const cutoff =
    now - Math.max(limits.maxSessionLifetimeMs, limits.replayWindowMs);
  async function remove(sql: string, cutoff: number) {
    const { rowCount } = await client.query(sql, [namespace, batch, cutoff]);
    requireStorage(rowCount !== null);
    return rowCount;
  }
  const tokens = await remove(
    `WITH due AS (
    SELECT t.token_hash FROM yalc_auth.sessions s JOIN yalc_auth.tokens t USING(namespace,session_id)
    WHERE s.namespace=$1 AND s.expires_at<=$3
    ORDER BY s.expires_at LIMIT $2 FOR UPDATE OF s,t SKIP LOCKED)
    DELETE FROM yalc_auth.tokens t USING due
    WHERE t.namespace=$1 AND t.token_hash=due.token_hash`,
    now,
  );
  const sessions = await remove(
    `WITH due AS (
    SELECT session_id FROM yalc_auth.sessions s WHERE namespace=$1 AND expires_at<=$3
      AND NOT EXISTS (SELECT 1 FROM yalc_auth.tokens t WHERE t.namespace=$1 AND t.session_id=s.session_id)
    ORDER BY expires_at LIMIT $2 FOR UPDATE SKIP LOCKED)
    DELETE FROM yalc_auth.sessions s USING due
    WHERE s.namespace=$1 AND s.session_id=due.session_id`,
    now,
  );

  const commands = await remove(
    `WITH due AS (
    SELECT c.command_id FROM yalc_auth.commands c JOIN yalc_auth.directory_events e
      USING(namespace,command_id,event_id)
    WHERE c.namespace=$1 AND c.settled AND c.expires_at<$3 AND e.delivery='acknowledged'
    ORDER BY c.expires_at LIMIT $2 FOR UPDATE OF c,e SKIP LOCKED)
    DELETE FROM yalc_auth.commands c USING due
    WHERE c.namespace=$1 AND c.command_id=due.command_id`,
    cutoff,
  );

  const tombstones = await remove(
    `WITH due AS (
    SELECT link_id FROM yalc_auth.identities i WHERE namespace=$1 AND status='unlinked'
      AND unlinked_at<$3 AND NOT EXISTS (
        SELECT 1 FROM yalc_auth.commands c WHERE c.namespace=$1 AND c.link_id=i.link_id)
    ORDER BY unlinked_at LIMIT $2 FOR UPDATE SKIP LOCKED),
    retired AS (DELETE FROM yalc_auth.identities i USING due
      WHERE i.namespace=$1 AND i.link_id=due.link_id
      RETURNING i.issuer,i.subject,i.account_id,i.link_id)
    INSERT INTO yalc_auth.retired_identities(namespace,issuer_digest,subject_digest,owner_digest,last_link_id)
    SELECT $1,sha256(issuer),sha256(subject),sha256(account_id),link_id FROM retired
    ON CONFLICT(namespace,issuer_digest,subject_digest) DO UPDATE SET last_link_id=excluded.last_link_id`,
    cutoff,
  );

  const acknowledgedEvents = await remove(
    `WITH due AS (
    SELECT event_id FROM yalc_auth.auth_session_outbox WHERE namespace=$1 AND acknowledged AND at<=$3
    ORDER BY at,event_id LIMIT $2 FOR UPDATE SKIP LOCKED)
    DELETE FROM yalc_auth.auth_session_outbox e USING due
    WHERE e.namespace=$1 AND e.event_id=due.event_id`,
    now,
  );

  const oldest = await client.query(
    `SELECT at FROM yalc_auth.auth_session_outbox
    WHERE namespace=$1 AND NOT acknowledged ORDER BY at,event_id LIMIT 1`,
    [namespace],
  );
  const oldestPendingAt = oldest.rows.length ? Number(oldest.rows[0].at) : null;
  return {
    sessions,
    tokens,
    commands,
    tombstones,
    acknowledgedEvents,
    oldestPendingAt,
  };
}
