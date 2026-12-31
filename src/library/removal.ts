import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type * as z from 'zod';
import { asOwner, enterWorkspace } from '../db/tx.ts';
import type { NoteRemoval } from '../backup/outbox.ts';
import type { Tx } from '../db/tx.ts';
import { OperationError } from '../ops/errors.ts';
import type { InputIssue } from '../ops/errors.ts';
import type { libraryRemoveInput, libraryRemoveOutput } from './schemas.ts';
import * as store from './store.ts';

/**
 * Deleting for good, in two halves (decision 0017). An agent asks: that writes down ids and versions
 * and gives out a link, and nothing of the library changes. The person who has the workspace opens
 * the link, reads what would go, and presses. Only that press deletes.
 */
export const APPROVE_PATH = '/approve';
export const REQUEST_HOURS = 24;
/** So many may wait for one agent. One more ends the oldest, whose call then makes a new link. */
export const WAITING_LIMIT = 20;

/** What should go, as the agent sent it: ids and versions. This is what is kept while it waits. */
export type Wish = Omit<z.output<typeof libraryRemoveInput>, 'mutationKey'>;
type Receipt = Extract<z.input<typeof libraryRemoveOutput>, { outcome: 'removed' }>;
interface Named { id: string; name: string; version: number }

/** What a wish comes to right now. */
export interface Outlook {
  references: { id: string; mediaId: string; mediaType: 'image' | 'video' | 'audio'; description: string; fileName: string | null }[];
  characters: Named[];
  scenes: Named[];
  /** Files outside the wish that show one of its characters or belong to one of its scenes. */
  others: { files: number; withSomebodyElse: number };
  scenesWithoutAnchor: Named[];
  charactersWithoutTrustedFile: Named[];
}
interface Mismatch { code: 'not_found' | 'version_conflict'; issues: InputIssue[] }

/** Reads everything a wish touches. An unknown or changed item is a mismatch, and says which. */
export async function look(tx: Tx, wish: Wish, lock = false): Promise<Outlook | Mismatch> {
  const ids = idsOf(wish);
  const locked = (of: string): string => (lock ? ` FOR UPDATE OF ${of}` : '');
  const references = (await tx.query<{ id: string; version: number; media_id: string; media_type: 'image' | 'video' | 'audio'; description: string; file_name: string | null }>(
    `SELECT r.id, r.version, r.media_id, m.media_type, r.description, r.file_name
       FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE r.id = ANY($1) ORDER BY r.id${locked('r')}`,
    [ids.references],
  )).rows;
  const characters = (await tx.query<Named>(`SELECT c.id, c.name, c.version FROM model_me.characters c WHERE c.id = ANY($1) ORDER BY c.id${locked('c')}`, [ids.characters])).rows;
  const scenes = (await tx.query<Named>(`SELECT s.id, s.name, s.version FROM model_me.scenes s WHERE s.id = ANY($1) ORDER BY s.id${locked('s')}`, [ids.scenes])).rows;

  const versions = new Map([...references, ...characters, ...scenes].map((row) => [row.id, row.version]));
  const items = [
    ...wish.references.map((item, index) => ({ at: `references.${index}`, field: 'referenceId', noun: 'reference', id: item.referenceId, version: item.expectedVersion })),
    ...wish.characters.map((item, index) => ({ at: `characters.${index}`, field: 'characterId', noun: 'character', id: item.characterId, version: item.expectedVersion })),
    ...wish.scenes.map((item, index) => ({ at: `scenes.${index}`, field: 'sceneId', noun: 'scene', id: item.sceneId, version: item.expectedVersion })),
  ];
  const unknown = items.filter((item) => !versions.has(item.id));
  if (unknown.length > 0) return { code: 'not_found', issues: unknown.map((item) => ({ path: `${item.at}.${item.field}`, message: `No such ${item.noun} in this workspace.` })) };
  const stale = items.filter((item) => versions.get(item.id) !== item.version);
  if (stale.length > 0) return { code: 'version_conflict', issues: stale.map((item) => ({ path: `${item.at}.expectedVersion`, message: 'Not its current version.' })) };

  const all = [ids.references, ids.characters, ids.scenes];
  const others = (await tx.query<{ files: number; with_somebody_else: number }>(
    `SELECT count(*)::int AS files, count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id AND l.character_id <> ALL ($2::text[])))::int AS with_somebody_else
       FROM model_me.refs r
      WHERE r.id <> ALL ($1::text[]) AND (r.scene_id = ANY ($3::text[]) OR EXISTS (
              SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id AND l.character_id = ANY ($2::text[])))`,
    all,
  )).rows[0];
  const scenesWithoutAnchor = await tx.query<Named>(
    'SELECT id, name, version FROM model_me.scenes WHERE anchor_reference_id = ANY ($1::text[]) AND id <> ALL ($2::text[]) ORDER BY created_at, id',
    [ids.references, ids.scenes],
  );
  const charactersWithoutTrustedFile = await tx.query<Named>(
    `SELECT c.id, c.name, c.version FROM model_me.characters c
      WHERE c.id <> ALL ($2::text[])
        AND EXISTS (SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = c.workspace_id AND l.character_id = c.id AND l.role = 'primary_identity' AND l.reference_id = ANY ($1::text[]))
        AND NOT EXISTS (SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = c.workspace_id AND l.character_id = c.id AND l.role = 'primary_identity' AND l.reference_id <> ALL ($1::text[]))
      ORDER BY c.created_at, c.id`,
    [ids.references, ids.characters],
  );
  // In the order they were asked for.
  const inOrder = <T extends { id: string }>(rows: T[], order: string[]): T[] => order.flatMap((id) => rows.filter((row) => row.id === id));
  return {
    references: inOrder(references, ids.references).map((row) => ({ id: row.id, mediaId: row.media_id, mediaType: row.media_type, description: row.description, fileName: row.file_name })),
    characters: inOrder(characters, ids.characters),
    scenes: inOrder(scenes, ids.scenes),
    others: { files: others?.files ?? 0, withSomebodyElse: others?.with_somebody_else ?? 0 },
    scenesWithoutAnchor: scenesWithoutAnchor.rows,
    charactersWithoutTrustedFile: charactersWithoutTrustedFile.rows,
  };
}

const idsOf = (wish: Wish) => ({
  references: wish.references.map((item) => item.referenceId),
  characters: wish.characters.map((item) => item.characterId),
  scenes: wish.scenes.map((item) => item.sceneId),
});
/** How many files stay without these characters or scenes; null when there are none of either to stay without. */
export const filesThatLoseThem = (wish: Wish, outlook: Outlook): number | null => (wish.characters.length + wish.scenes.length > 0 ? outlook.others.files : null);

/** Everything a person was shown, as one word: ids, versions and a number, none of them readable in it. */
function fingerprint(wish: Wish, outlook: Outlook): string {
  const { scenesWithoutAnchor, charactersWithoutTrustedFile, others } = outlook;
  return createHash('sha256').update(JSON.stringify([idsOf(wish), others.files, [...scenesWithoutAnchor, ...charactersWithoutTrustedFile].map(({ id, version }) => [id, version])])).digest('hex');
}

// ── What the agent does ────────────────────────────────────────────────────────────────────
/** The request this call already made, or a new one, inside the agent's own workspace. */
export async function askFor(tx: Tx, agentId: string, claim: store.Claim, wish: Wish): Promise<{ id: string; expiresAt: string }> {
  const waiting = await waitingFor(tx, agentId, claim);
  if (waiting) return { id: waiting.id, expiresAt: waiting.expires_at.toISOString() };
  const id = randomBytes(16).toString('hex');
  await tx.query(
    `DELETE FROM model_me.removal_requests WHERE agent_id = $1 AND (mutation_key = $2 OR id NOT IN (
       SELECT id FROM model_me.removal_requests WHERE agent_id = $1 ORDER BY created_at DESC, id LIMIT ${WAITING_LIMIT - 1}))`,
    [agentId, claim.key],
  );
  const row = (await tx.query<{ expires_at: Date }>(
    `INSERT INTO model_me.removal_requests (id, workspace_id, agent_id, mutation_key, input_hash, wish, expires_at)
     VALUES ($1, model_me.current_workspace(), $2, $3, $4, $5, now() + interval '${REQUEST_HOURS} hours') RETURNING expires_at`,
    [id, agentId, claim.key, claim.inputHash, JSON.stringify(wish)],
  )).rows[0];
  if (!row) throw new Error('a removal request was not written');
  return { id, expiresAt: row.expires_at.toISOString() };
}

/** While a request waits, its key belongs to it, as to a write that was carried out. */
export async function waitingFor(tx: Tx, agentId: string, claim: store.Claim): Promise<{ id: string; expires_at: Date } | undefined> {
  const row = (await tx.query<{ id: string; input_hash: Buffer; expires_at: Date }>(
    'SELECT id, input_hash, expires_at FROM model_me.removal_requests WHERE agent_id = $1 AND mutation_key = $2 AND expires_at > now()',
    [agentId, claim.key],
  )).rows[0];
  if (row && !row.input_hash.equals(claim.inputHash)) throw new OperationError('mutation_key_reused');
  return row;
}

// ── What the person does ───────────────────────────────────────────────────────────────────
interface Request { workspace_id: string; workspace: string; agent_id: string; agent: string; mutation_key: string; input_hash: Buffer; wish: Wish; expires_at: Date }

/** Row security shows a person the requests of their own workspaces only, so any other id is simply not there. */
async function open(tx: Tx, id: string): Promise<Request | undefined> {
  const request = (await tx.query<Request>(
    `SELECT q.workspace_id, w.name AS workspace, q.agent_id, a.name AS agent, q.mutation_key, q.input_hash, q.wish, q.expires_at
       FROM model_me.removal_requests q
       JOIN model_me.workspaces w ON w.id = q.workspace_id AND w.owner_user_id = model_me.current_owner()
       JOIN model_me.agents a ON a.workspace_id = q.workspace_id AND a.id = q.agent_id
      WHERE q.id = $1 AND q.expires_at > now() AND a.revoked_at IS NULL AND 'library:write' = ANY (a.scopes)`,
    [id],
  )).rows[0];
  if (request) await enterWorkspace(tx, request.workspace_id);
  return request;
}

/** Whether the wish still is what the agent asked for: nothing changed or gone, and no file that nobody decided about. */
const stillStands = (wish: Wish, found: Outlook | Mismatch): found is Outlook => !('code' in found) && (wish.keepFiles || found.others.files === 0);

export interface Shown { request: Request; outlook: Outlook; seen: string }

/** What the page shows. Reads only. */
export function showRemoval(pool: pg.Pool, userId: string, id: string): Promise<Shown | 'ended' | 'changed'> {
  return asOwner(pool, userId, async (tx) => {
    const request = await open(tx, id);
    if (!request) return 'ended';
    const outlook = await look(tx, request.wish);
    return stillStands(request.wish, outlook) ? { request, outlook, seen: fingerprint(request.wish, outlook) } : 'changed';
  });
}

/** Leaves the agent its answer, under the key it asked with, and ends the request. False when somebody was quicker. */
async function end(tx: Tx, id: string): Promise<boolean> {
  return ((await tx.query('DELETE FROM model_me.removal_requests WHERE id = $1 AND expires_at > now()', [id])).rowCount ?? 0) === 1;
}
const leave = (tx: Tx, request: Request, answer: object) =>
  tx.query(
    `INSERT INTO model_me.mutations (workspace_id, agent_id, operation, mutation_key, input_hash, result) VALUES (model_me.current_workspace(), $1, 'library_remove', $2, $3, $4)`,
    [request.agent_id, request.mutation_key, request.input_hash, JSON.stringify(answer)],
  );

export const DECLINED = 'The user chose to keep everything, so nothing was deleted. This link is over. Only when the user wants it after all, ask again with a new mutationKey.';

export function keepEverything(pool: pg.Pool, userId: string, id: string): Promise<'ended' | 'kept'> {
  return asOwner(pool, userId, async (tx) => {
    const request = await open(tx, id);
    if (!request) return 'ended';
    if (!(await store.turnIn(tx))) return 'ended';
    if (!(await end(tx, id))) return 'ended';
    await leave(tx, request, { outcome: 'declined', nextStep: DECLINED });
    return 'kept';
  });
}

/** Everything that goes with these records, in a transaction that has its turn alone. The stored files may go once it is committed. */
async function carryOut(tx: Tx, wish: Wish, outlook: Outlook) {
  const ids = idsOf(wish);
  const storedFiles = outlook.references.map((item) => item.mediaId);
  const changed = await store.removeReferences(tx, ids.references, storedFiles);
  await store.removeOwners(tx, ids.characters, ids.scenes);
  await store.forgetAnswers(tx, [...ids.references, ...ids.characters, ...ids.scenes]);
  return { ids, storedFiles, ...changed };
}

/**
 * Deletes exactly what the person was shown, in one transaction, or nothing. It takes its turn alone
 * among the writes of the workspace, so what is looked at here is what is deleted, and of two presses
 * the second finds the request gone. `note` writes down in the same transaction what still has to go
 * into the removal log (decision 0026).
 */
export function deleteForGood(pool: pg.Pool, userId: string, id: string, seen: string, note?: NoteRemoval): Promise<'ended' | 'changed' | { workspaceId: string; storedFiles: string[]; noted: boolean }> {
  return asOwner(pool, userId, async (tx) => {
    const request = await open(tx, id);
    if (!request) return 'ended';
    if (!(await store.turnIn(tx, true))) return 'ended';
    const { wish } = request;
    const outlook = await look(tx, wish, true);
    const stands = stillStands(wish, outlook) && fingerprint(wish, outlook) === seen;
    // After another press everything is gone, which is not a change but the end.
    if (!stands) return (await open(tx, id)) ? 'changed' : 'ended';
    if (!(await end(tx, id))) return 'ended';
    const { ids, storedFiles, scenes, characters } = await carryOut(tx, wish, outlook);
    const receipt: Receipt = {
      outcome: 'removed',
      removed: ids,
      filesThatLoseThem: filesThatLoseThem(wish, outlook),
      scenesWithoutAnchor: scenes.filter((item) => !ids.scenes.includes(item.sceneId)),
      charactersWithoutTrustedFile: characters.filter((item) => !ids.characters.includes(item.characterId)),
    };
    await leave(tx, request, receipt);
    const noted = await note?.(tx, { removalId: id, workspaceId: request.workspace_id, recordIds: [...ids.references, ...ids.characters, ...ids.scenes], mediaIds: storedFiles, wholeWorkspace: false });
    return { workspaceId: request.workspace_id, storedFiles, noted: noted === true };
  });
}

/** Deleting files a person chose on the board takes the same two steps: first what would happen, then exactly that (decision 0022). */
type Files = Wish['references'];
async function lookAtFiles(tx: Tx, files: Files, lock: boolean): Promise<{ wish: Wish; outlook: Outlook; seen: string }> {
  const given = files.map((item) => item.referenceId);
  const again = files.flatMap((item, index) => (given.indexOf(item.referenceId) === index ? [] : [{ path: `files.${index}.referenceId`, message: 'It is listed more than once.' }]));
  if (again.length > 0) throw new OperationError('invalid_input', { issues: again });
  const wish: Wish = { references: files, characters: [], scenes: [], keepFiles: false };
  const outlook = await look(tx, wish, lock);
  if ('code' in outlook) throw new OperationError(outlook.code, { issues: outlook.issues.map(({ path, message }) => ({ path: path.replace(/^references/, 'files'), message })) });
  return { wish, outlook, seen: fingerprint(wish, outlook) };
}

/** What deleting these files would change in others. Reads only. `seen` stands for exactly that. */
export async function showFileRemoval(tx: Tx, files: Files): Promise<{ seen: string; scenes: Named[]; characters: Named[] }> {
  const { outlook, seen } = await lookAtFiles(tx, files, false);
  return { seen, scenes: outlook.scenesWithoutAnchor, characters: outlook.charactersWithoutTrustedFile };
}

/** Deletes exactly what was shown, or nothing, in a transaction that has its turn alone. The caller notes it for the removal log. */
export async function removeFiles(tx: Tx, files: Files, seen: string): Promise<{ removed: string[]; storedFiles: string[] }> {
  const { wish, outlook, seen: now } = await lookAtFiles(tx, files, true);
  if (now !== seen) throw new OperationError('version_conflict');
  const { ids, storedFiles } = await carryOut(tx, wish, outlook);
  return { removed: ids.references, storedFiles };
}

/** Removes requests nobody answered in time. */
export async function sweepRemovalRequests(pool: pg.Pool): Promise<void> {
  await pool.query('DELETE FROM model_me.removal_requests WHERE expires_at < now()');
}
