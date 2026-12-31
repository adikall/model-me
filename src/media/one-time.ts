import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { PERSON, personIn } from '../auth/admission.ts';
import type { Admitted, PersonRow } from '../auth/admission.ts';
import { liveAgent, livePerson } from '../auth/agents.ts';
import type { Principal } from '../auth/principal.ts';
import { inWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { fromMicros, micros } from '../library/store.ts';
import type { Position } from '../library/store.ts';
import type { Place } from '../library/uploads.ts';

/**
 * One-time file addresses: for one transfer, once, within ten minutes, they stand in for the
 * credential of the agent they were given to, so that it can run a plain curl command, or for the
 * session of the person whose browser sends files here, past the website.
 *
 * The address holds 256 random bits and the database only their SHA-256. Using it deletes the
 * row, in one statement, so two at once cannot both have it. It acts as its agent or person and is
 * good for nothing once they may not act there any more: a person's ends with the session that asked for it.
 */
export const ONE_TIME_PATH = '/v1/files/once';
export const ONE_TIME_MINUTES = 10;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const hash = (token: string): Buffer => createHash('sha256').update(token).digest();

export interface OneTimeAddress {
  url: string;
  expiresAt: string;
}

/** Gives out one address inside the agent's own workspace transaction: for one file of an upload, or for the download of one reference. */
export async function giveOneTimeAddress(tx: Tx, publicUrl: string, agentId: string, target: { referenceId: string } | Place): Promise<OneTimeAddress> {
  const { referenceId, uploadId, position } = { referenceId: null, uploadId: null, position: null, ...target };
  // A file has one address at a time: a new one takes the place of one that was not used.
  if (uploadId !== null) await tx.query('DELETE FROM model_me.file_addresses WHERE workspace_id = model_me.current_workspace() AND upload_id = $1 AND upload_position = $2', [uploadId, position]);
  const token = randomBytes(32).toString('base64url');
  const row = (await tx.query<{ expires_at: Date }>(
    `INSERT INTO model_me.file_addresses (token_hash, workspace_id, agent_id, reference_id, upload_id, upload_position, expires_at)
     VALUES ($1, model_me.current_workspace(), $2, $3, $4, $5, ${LASTS}) RETURNING expires_at`,
    [hash(token), agentId, referenceId, uploadId, position],
  )).rows[0];
  if (!row) throw new Error('a file address was not written');
  return { url: `${publicUrl}${ONE_TIME_PATH}/${token}`, expiresAt: row.expires_at.toISOString() };
}

/** Gives a person one address for each file of a new upload, all with one statement: they are waiting for it. */
export async function giveUploadAddresses(tx: Tx, publicUrl: string, sessionId: string, uploadId: string, positions: number[]): Promise<OneTimeAddress[]> {
  const tokens = positions.map(() => randomBytes(32).toString('base64url'));
  const given = await tx.query<{ expires_at: Date }>(
    `INSERT INTO model_me.file_addresses (token_hash, workspace_id, session_id, upload_id, upload_position, expires_at)
     SELECT hash, model_me.current_workspace(), $2, $3, position, ${LASTS} FROM unnest($1::bytea[], $4::int[]) AS given(hash, position) RETURNING expires_at`,
    [tokens.map(hash), sessionId, uploadId, positions],
  );
  const expiresAt = given.rows[0]?.expires_at.toISOString() ?? '';
  return tokens.map((token) => ({ url: `${publicUrl}${ONE_TIME_PATH}/${token}`, expiresAt }));
}

/**
 * While one file of an upload arrives, the addresses that wait for the others are good for ten more
 * minutes from now: the last of many large videos is not refused because the first ones took long. An
 * address that ran out stays out, and none lasts longer than the upload it belongs to.
 */
export async function keepWaiting(tx: Tx, uploadId: string): Promise<void> {
  // One that is being used right now is skipped, so that nobody waits for anybody.
  await tx.query(
    `UPDATE model_me.file_addresses a SET expires_at = LEAST(${LASTS}, u.expires_at) FROM model_me.upload_files u
      WHERE u.workspace_id = a.workspace_id AND u.upload_id = a.upload_id AND u.position = a.upload_position
        AND a.token_hash IN (SELECT token_hash FROM model_me.file_addresses WHERE workspace_id = model_me.current_workspace() AND upload_id = $1 AND expires_at > now() FOR UPDATE SKIP LOCKED)`,
    [uploadId],
  );
}

/** One part of an export: the files after one place in the order of saving, up to another. */
export interface ExportAddress {
  part: number;
  parts: number;
  range: { after: Position | null; through: Position | null };
  /** Where the whole export ends. */
  libraryEnd: Position | null;
}

const LASTS = `now() + interval '${ONE_TIME_MINUTES} minutes'`;

/**
 * Gives out one address for each part of an export, all in one table that knows nothing of single
 * files: to the agent that asked, or to the person who pressed for it on their own page. A person has
 * one set of a workspace at a time.
 */
export async function giveExportAddresses(tx: Tx, publicUrl: string, holder: string | { userId: string }, ranges: ExportAddress['range'][]): Promise<{ urls: string[]; expiresAt: string }> {
  const tokens = ranges.map(() => randomBytes(32).toString('base64url'));
  const end = ranges.at(-1)?.through ?? null;
  let expiresAt = '';
  const [agentId, userId] = typeof holder === 'string' ? [holder, null] : [null, holder.userId];
  if (userId !== null) await tx.query('DELETE FROM model_me.export_addresses WHERE workspace_id = model_me.current_workspace() AND user_id = $1', [userId]);
  for (const [index, { after, through }] of ranges.entries()) {
    const row = (await tx.query<{ expires_at: Date }>(
      `INSERT INTO model_me.export_addresses (token_hash, workspace_id, agent_id, part, parts, after_at, after_id, through_at, through_id, library_at, library_id, user_id, expires_at)
       VALUES ($1, model_me.current_workspace(), $2, $3, $4, ${fromMicros('$5')}, $6, ${fromMicros('$7')}, $8, ${fromMicros('$9')}, $10, $11, ${LASTS}) RETURNING expires_at`,
      [hash(tokens[index] ?? ''), agentId, index + 1, ranges.length, after?.createdAt ?? null, after?.id ?? null, through?.createdAt ?? null, through?.id ?? null, end?.createdAt ?? null, end?.id ?? null, userId],
    )).rows[0];
    if (!row) throw new Error('an export address was not written');
    expiresAt = row.expires_at.toISOString();
  }
  return { urls: tokens.map((token) => `${publicUrl}${ONE_TIME_PATH}/${token}`), expiresAt };
}

/** What an address is for. Which table it is in decides that, and nothing about the request does. */
export type Purpose = ({ kind: 'upload' } & Place) | { kind: 'download'; referenceId: string } | ({ kind: 'export' } & ExportAddress);

export interface FoundAddress {
  /** The agent it acts as, or the person, with the one scope it needs. */
  principal: Principal;
  byPerson: boolean;
  /** Whether whoever it was given to may still act. Asked again while a long transfer runs and when it has ended, in a transaction of its workspace. */
  still: (tx: Tx) => Promise<boolean>;
  purpose: Purpose;
  /** Uses it up. False when somebody else was first. */
  claim: () => Promise<boolean>;
}

/** What an address is good for right now, without using it. Undefined for every address that does not work, whatever the reason. */
export async function findOneTimeAddress(pool: pg.Pool, token: unknown, admitted: Admitted): Promise<FoundAddress | undefined> {
  if (typeof token !== 'string' || !TOKEN.test(token)) return undefined;
  const key = hash(token);
  const found = (await fileAddress(pool, key)) ?? (await exportAddress(pool, key));
  if (!found) return undefined;
  const { workspaceId, agentId, sessionId, userId, purpose, table } = found;
  // It was given out to somebody who was allowed to do this, and does this one thing only.
  const scope = purpose.kind === 'upload' ? 'library:write' : 'library:read';
  /** Who it is now: the agent, or the person by their session or, for an export, by themselves. Null once they may not act there any more. */
  const holderIn = async (tx: Tx): Promise<{ id: string; scopes: readonly string[]; bySignIn: boolean } | null> => {
    if (agentId !== null) {
      const agent = await liveAgent(tx, agentId, admitted);
      return agent && { ...agent, id: agentId };
    }
    const id = sessionId !== null ? await personOf(tx, sessionId, admitted) : userId !== null && (await livePerson(tx, userId, admitted)) ? userId : null;
    return id === null ? null : { id, scopes: [scope], bySignIn: false };
  };
  const holder = await inWorkspace(pool, workspaceId, holderIn);
  if (!holder?.scopes.includes(scope)) return undefined;
  return {
    principal: { id: holder.id, workspaceId, scopes: [scope], bySignIn: holder.bySignIn },
    byPerson: agentId === null,
    purpose,
    still: async (tx) => (await holderIn(tx)) !== null,
    claim: async () => ((await pool.query(`DELETE FROM model_me.${table} WHERE token_hash = $1 AND expires_at > now()`, [key])).rowCount ?? 0) === 1,
  };
}

/** Whose session this is, if it is still good, they are still let in, and they still have the workspace the transaction acts for. */
async function personOf(tx: Tx, sessionId: string, admitted: Admitted): Promise<string | null> {
  const person = (await tx.query<PersonRow & { id: string }>(
    `SELECT u."id", ${PERSON} FROM model_me_auth."session" s
       JOIN model_me_auth."user" u ON u."id" = s."userId" JOIN model_me.workspaces w ON w.owner_user_id = u."id"
      WHERE s."id" = $1 AND s."expiresAt" > now() AND w.id = model_me.current_workspace()`,
    [sessionId],
  )).rows[0];
  return person && admitted(personIn(person)) ? person.id : null;
}

/** An upload in the browser belongs to a session and ends with it. An export belongs to the person, whose download may outlast one. */
interface Row { workspaceId: string; agentId: string | null; sessionId: string | null; userId: string | null; purpose: Purpose; table: 'file_addresses' | 'export_addresses' }

async function fileAddress(pool: pg.Pool, key: Buffer): Promise<Row | undefined> {
  const row = (await pool.query<{ workspace_id: string; agent_id: string | null; session_id: string | null; reference_id: string | null; upload_id: string | null; upload_position: number | null }>(
    'SELECT workspace_id, agent_id, session_id, reference_id, upload_id, upload_position FROM model_me.file_addresses WHERE token_hash = $1 AND expires_at > now()',
    [key],
  )).rows[0];
  if (!row) return undefined;
  const purpose: Purpose | undefined =
    row.reference_id !== null ? { kind: 'download', referenceId: row.reference_id }
    : row.upload_id !== null && row.upload_position !== null ? { kind: 'upload', uploadId: row.upload_id, position: row.upload_position }
    : undefined;
  // Given out by the version before, which knew no names: no file sent to it could ever be saved.
  if (!purpose) return undefined;
  return { workspaceId: row.workspace_id, agentId: row.agent_id, sessionId: row.session_id, userId: null, purpose, table: 'file_addresses' };
}

async function exportAddress(pool: pg.Pool, key: Buffer): Promise<Row | undefined> {
  const row = (await pool.query<{ workspace_id: string } & Record<'agent_id' | 'user_id' | 'after_at' | 'after_id' | 'through_at' | 'through_id' | 'library_at' | 'library_id', string | null> & { part: number; parts: number }>(
    `SELECT workspace_id, agent_id, user_id, part, parts, ${micros('after_at')} AS after_at, after_id, ${micros('through_at')} AS through_at, through_id, ${micros('library_at')} AS library_at, library_id
       FROM model_me.export_addresses WHERE token_hash = $1 AND expires_at > now()`,
    [key],
  )).rows[0];
  if (!row) return undefined;
  const place = (createdAt: string | null, id: string | null): Position | null => (createdAt === null || id === null ? null : { createdAt, id });
  const range = { after: place(row.after_at, row.after_id), through: place(row.through_at, row.through_id) };
  return {
    workspaceId: row.workspace_id,
    agentId: row.agent_id,
    sessionId: null,
    userId: row.user_id,
    purpose: { kind: 'export', part: row.part, parts: row.parts, range, libraryEnd: place(row.library_at, row.library_id) },
    table: 'export_addresses',
  };
}

/** Removes addresses nobody used in time. */
export async function sweepOneTimeAddresses(pool: pg.Pool): Promise<void> {
  await pool.query('DELETE FROM model_me.file_addresses WHERE expires_at < now()');
  await pool.query('DELETE FROM model_me.export_addresses WHERE expires_at < now()');
}
