import { createHash } from 'node:crypto';
import type pg from 'pg';
import { asOwner, enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { OperationError } from '../ops/errors.ts';
import { fileNameOf } from './file-names.ts';
import type { Reference } from './schemas.ts';
import * as store from './store.ts';

/**
 * What a person sees of their library: everything the page needs to lay out, sort, search and open every
 * file, in one answer (decision 0022).
 */
export interface BoardFile extends Omit<Reference, 'characters' | 'scene' | 'projects'> {
  name: string;
  picture: 'made' | 'not_yet' | 'none';
  colour: string | null;
  hue: number | null;
  savedBy: string | null;
  sceneId: string | null;
  projectIds: string[];
  characters: Omit<Reference['characters'][number], 'name'>[];
}
export interface Board {
  workspaces: { workspaceId: string; name: string }[];
  workspaceId: string | null;
  characters: { characterId: string; name: string; version: number }[];
  scenes: { sceneId: string; name: string; anchorReferenceId: string | null; version: number }[];
  projects: { projectId: string; name: string; version: number }[];
  files: BoardFile[];
  fileCount: number;
  /** Deletions the removal log does not have yet. Absent where none was ever begun (decision 0026). */
  removalsWaiting?: number;
  /** Only once files are being deleted after a trial or plan ended (decision 0032): the same as the plan page says. */
  afterPlan?: { keepDays: number; files: { state: 'kept' | 'being_deleted' | 'deleted'; at: string } | null };
  /** Only while this person still has to be asked about the terms (decision 0027). */
  askTerms?: true;
}

export const BOARD_LIMIT = 5_000;
/** The files that the board shows, the newest first. */
export const newestFiles = async (tx: Tx): Promise<string[]> =>
  (await tx.query<{ id: string }>(`SELECT id FROM model_me.refs ORDER BY created_at DESC, id DESC LIMIT ${BOARD_LIMIT}`)).rows.map((row) => row.id);

/** These files as the board shows them, in the order given, in a transaction that stands in their workspace. Always six statements. */
export async function boardFiles(tx: Tx, referenceIds: string[]): Promise<BoardFile[]> {
  if (referenceIds.length === 0) return [];
  const files = await store.loadFiles(tx, referenceIds);
  // Not joined to the files: whose agents a person may see would be asked for every one of them, which takes longer than everything else together.
  const agents = await tx.query<{ id: string; name: string }>('SELECT id, name FROM model_me.agents WHERE workspace_id = model_me.current_workspace()');

  const nameOf = new Map(agents.rows.map((row) => [row.id, row.name]));
  return files.map(({ reference, projects, createdBy, picture, colour, hue }) => {
    const { scene, characters, ...rest } = reference;
    return {
      ...rest,
      name: fileNameOf(reference),
      picture: reference.mediaType === 'audio' ? 'none' : picture,
      colour: colour === null ? null : `#${colour.toString(16).padStart(6, '0')}`,
      hue,
      savedBy: nameOf.get(createdBy) ?? null,
      sceneId: scene?.sceneId ?? null,
      projectIds: projects.map((project) => project.projectId),
      characters: characters.map(({ characterId, role, main, tags }) => ({ characterId, role, ...(main && { main }), tags })),
    };
  });
}

/**
 * One word for everything the board shows, and how many files there are. Every change of a file raises its
 * version, and so does every change of a character, a scene or a project; only a small picture comes without one.
 */
async function stampOf(tx: Tx): Promise<{ stamp: string; fileCount: number; removalsWaiting?: number }> {
  const of = (...columns: string[]): string => `bit_xor(hashtextextended(concat_ws(' ', ${columns.join(', ')}), 0))::text`;
  const [row] = (await tx.query<{ files: number; stamp: string; waiting: number | null }>(
    `SELECT f.files, l.waiting, concat_ws(' ', f.files, f.stamp,
            (SELECT ${of('id', 'version')} FROM model_me.characters), (SELECT ${of('id', 'version')} FROM model_me.scenes), (SELECT ${of('id', 'version')} FROM model_me.projects), l.waiting) AS stamp
       FROM (SELECT count(*)::int AS files, ${of('r.id', 'r.version', 'm.picture', 'm.colour', 'm.hue')} AS stamp
               FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id) f
       LEFT JOIN (SELECT (SELECT count(*)::int FROM model_me.removal_outbox WHERE workspace_id = model_me.current_workspace() AND logged_at IS NULL) AS waiting FROM model_me.removal_log) l ON true`,
  )).rows;
  return { stamp: row?.stamp ?? '', fileCount: row?.files ?? 0, ...(row && row.waiting !== null ? { removalsWaiting: row.waiting } : {}) };
}

export interface BoardRequest {
  userId: string;
  /** Without one the oldest library of this person. */
  workspaceId: string | undefined;
  /** Goes into the tag. An answer another service gave, such as the version before this one, may show the same rows differently. */
  servedBy: string;
  /** Whether the caller has the answer with this tag already. */
  known: (etag: string) => boolean;
  /** What the board says beside the rows, of the person: that their files are being deleted, or were (decision 0032). */
  afterPlan?: ((tx: Tx) => Promise<Board['afterPlan'] | null>) | undefined;
  /** The same way, and only where the operator asks: whether this person agreed to the terms. */
  hasAgreed?: ((tx: Tx) => Promise<boolean>) | undefined;
}

/** The board of one library, all of it from one moment. `board` is null when the caller has it already: then no file was read. */
export function readBoard(pool: pg.Pool, { userId, workspaceId: wanted, servedBy, known, afterPlan, hasAgreed }: BoardRequest): Promise<{ etag: string; board: Board | null }> {
  return asOwner(pool, userId, async (tx) => {
    const workspaces = (await tx.query<{ workspaceId: string; name: string }>('SELECT id AS "workspaceId", name FROM model_me.workspaces ORDER BY created_at, id')).rows;
    const workspaceId = wanted ?? workspaces[0]?.workspaceId ?? null;
    if (workspaceId !== null) {
      if (!workspaces.some((item) => item.workspaceId === workspaceId)) throw new OperationError('not_found');
      await enterWorkspace(tx, workspaceId);
    }
    const gone = await afterPlan?.(tx);
    const asks = hasAgreed !== undefined && !(await hasAgreed(tx));
    const { stamp, ...rest } = workspaceId === null ? { stamp: '', fileCount: 0 } : await stampOf(tx);
    const counts = { ...rest, ...(gone ? { afterPlan: gone } : {}), ...(asks ? { askTerms: true as const } : {}) };
    // Weak, because the same answer is sent compressed in more than one way.
    const etag = `W/"${createHash('sha256').update(JSON.stringify([servedBy, workspaces, workspaceId, stamp, gone ?? null, asks])).digest('base64url')}"`;
    if (known(etag)) return { etag, board: null };
    if (workspaceId === null) return { etag, board: { workspaces, workspaceId, characters: [], scenes: [], projects: [], files: [], ...counts } };

    const characters = (await tx.query<Board['characters'][number]>('SELECT id AS "characterId", name, version FROM model_me.characters ORDER BY created_at, id')).rows;
    const scenes = (await tx.query<Board['scenes'][number]>('SELECT id AS "sceneId", name, anchor_reference_id AS "anchorReferenceId", version FROM model_me.scenes ORDER BY created_at, id')).rows;
    const projects = (await tx.query<Board['projects'][number]>('SELECT id AS "projectId", name, version FROM model_me.projects ORDER BY created_at, id')).rows;
    return { etag, board: { workspaces, workspaceId, characters, scenes, projects, files: await boardFiles(tx, await newestFiles(tx)), ...counts } };
  }, { snapshot: true });
}
