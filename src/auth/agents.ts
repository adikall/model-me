import type pg from 'pg';
import { asOwner } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { turnInOwn } from '../library/store.ts';
import { OperationError } from '../ops/errors.ts';
import { HAS_PASSWORD, PERSON, personIn } from './admission.ts';
import type { Admitted, PersonRow } from './admission.ts';

/** What the owner's list says about an agent right now. */
export interface LiveAgent {
  scopes: string[];
  /** The person who owns the workspace. */
  ownerId: string;
  /** True for an agent that connected by signing in, false for one with a key. */
  bySignIn: boolean;
}

/**
 * The agent as it is now, or null when it is not to be served any more. Asked inside the
 * agent's own workspace on every request, whatever the credential says, so disconnecting it
 * counts from the next request on. An agent that connected by signing in acts for a person,
 * and is let in only while that person is; a key does not (decision 0013). An account that is shut
 * out or being closed has neither (decision 0027).
 *
 * Being asked about is being seen. That is kept to the minute, so reading does not turn into
 * a write on every request.
 */
export async function liveAgent(tx: Tx, agentId: string, admitted: Admitted): Promise<LiveAgent | null> {
  const agent = await findAgent(tx, agentId, admitted);
  return agent === 'blocked' ? null : agent;
}

/**
 * The same for whoever presents a credential, who is told when it is their account that is shut out:
 * "sign in again" would send an agent round in circles. Only a credential that is good gets that far.
 */
export async function agentWithCredential(tx: Tx, agentId: string, admitted: Admitted): Promise<LiveAgent | null> {
  const agent = await findAgent(tx, agentId, admitted);
  if (agent === 'blocked') throw new OperationError('account_blocked');
  return agent;
}

async function findAgent(tx: Tx, agentId: string, admitted: Admitted): Promise<LiveAgent | 'blocked' | null> {
  // A workspace that is being deleted is not there any more, and neither are its agents (row security).
  const agent = (await tx.query<PersonRow & { scopes: string[]; owner_id: string; by_sign_in: boolean; stale: boolean }>(
    `SELECT a.scopes, w.owner_user_id AS owner_id, ${PERSON}, a.program IS NOT NULL AS by_sign_in,
            (a.last_seen_at IS NULL OR a.last_seen_at < now() - interval '1 minute') AS stale
       FROM model_me.agents a
       JOIN model_me.workspaces w ON w.id = a.workspace_id
       JOIN model_me_auth."user" u ON u."id" = w.owner_user_id
      WHERE a.workspace_id = model_me.current_workspace() AND a.id = $1 AND a.revoked_at IS NULL`,
    [agentId],
  )).rows[0];
  if (!agent) return null;
  const person = personIn(agent);
  if (person.standing !== 'open') return person.standing === 'blocked' ? 'blocked' : null;
  if (agent.by_sign_in && !admitted(person)) return null;
  if (agent.stale) await tx.query('UPDATE model_me.agents SET last_seen_at = now() WHERE id = $1', [agentId]);
  return { scopes: agent.scopes, ownerId: agent.owner_id, bySignIn: agent.by_sign_in };
}

/** Whether this person still has the workspace a transaction acts in, and is still let in. For an address they were given themselves. */
export async function livePerson(tx: Tx, userId: string, admitted: Admitted): Promise<boolean> {
  const person = (await tx.query<PersonRow>(
    `SELECT ${PERSON} FROM model_me.workspaces w JOIN model_me_auth."user" u ON u."id" = w.owner_user_id WHERE w.id = model_me.current_workspace() AND u."id" = $1`,
    [userId],
  )).rows[0];
  return person !== undefined && admitted(personIn(person));
}

/**
 * Takes away everything an agent could come back with: its key, its refresh tokens and what
 * was allowed, the file addresses it was given and the links it asked with. An access token is only as good as the
 * agent's row, which the caller has marked as revoked.
 */
export async function forgetCredentials(tx: Tx, workspaceId: string, agentIds: readonly string[]): Promise<void> {
  await tx.query('DELETE FROM model_me.agent_keys WHERE workspace_id = $1 AND agent_id = ANY($2::text[])', [workspaceId, agentIds]);
  await tx.query('DELETE FROM model_me.file_addresses WHERE workspace_id = $1 AND agent_id = ANY($2::text[])', [workspaceId, agentIds]);
  await tx.query('DELETE FROM model_me.export_addresses WHERE workspace_id = $1 AND agent_id = ANY($2::text[])', [workspaceId, agentIds]);
  await tx.query('DELETE FROM model_me.removal_requests WHERE workspace_id = $1 AND agent_id = ANY($2::text[])', [workspaceId, agentIds]);
  await tx.query('DELETE FROM model_me_auth."oauthAccessToken" WHERE "referenceId" = ANY($1::text[])', [agentIds]);
  await tx.query('DELETE FROM model_me_auth."oauthRefreshToken" WHERE "referenceId" = ANY($1::text[])', [agentIds]);
  await tx.query('DELETE FROM model_me_auth."oauthConsent" WHERE "referenceId" = ANY($1::text[])', [agentIds]);
}

/**
 * Disconnects the agents that people who are no longer invited had connected by signing in. Not
 * those of an owner with a password: their way in may be off for a while, and nobody took it away.
 */
export async function disconnectUninvited(pool: pg.Pool, invited: (email: string) => boolean): Promise<number> {
  const people = await pool.query<{ id: string; email: string }>(
    `SELECT DISTINCT u."id", u."email" FROM model_me_auth."user" u JOIN model_me_auth."oauthConsent" c ON c."userId" = u."id" WHERE NOT ${HAS_PASSWORD}`,
  );
  let ended = 0;
  for (const { id } of people.rows.filter((person) => !invited(person.email))) {
    ended += await asOwner(pool, id, async (tx) => {
      let count = 0;
      // In the order in which closing the account takes the same locks (account/close.ts).
      for (const workspace of (await tx.query<{ id: string }>('SELECT id FROM model_me.workspaces WHERE owner_user_id = model_me.current_owner() ORDER BY created_at, id')).rows) {
        // One that is being deleted takes its agents along.
        if (!(await turnInOwn(tx, workspace.id))) continue;
        const agents = (await tx.query<{ id: string }>('UPDATE model_me.agents SET revoked_at = now() WHERE workspace_id = $1 AND program IS NOT NULL AND revoked_at IS NULL RETURNING id', [workspace.id])).rows;
        await forgetCredentials(tx, workspace.id, agents.map((agent) => agent.id));
        count += agents.length;
      }
      return count;
    });
  }
  return ended;
}
