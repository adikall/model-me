import type { Tx } from '../db/tx.ts';
import { newId } from '../ids.ts';
import { OperationError } from '../ops/errors.ts';
import { newestFiles } from './board.ts';
import * as store from './store.ts';

/**
 * Projects: a name and the files that belong to it. A file can be in several, and a character is in a
 * project through its files (decision 0022). A person has an id at hand on the page; an agent says the name
 * (decision 0025).
 *
 * These functions take a transaction that acts for one workspace, like those in store.ts, and that has
 * taken its turn among the writes (store.takeTurn): alone for a rename and a removal, because others may
 * be putting files into that project, and side by side for everything else.
 */
export interface Project { projectId: string; name: string; version: number }
interface ProjectRow { id: string; name: string; version: number }
const toProject = (row: ProjectRow): Project => ({ projectId: row.id, name: row.name, version: row.version });

/** Runs a statement that writes a name. The index decides whether it is free, so two calls at once cannot both have it. */
async function named(write: Promise<{ rows: ProjectRow[] }>): Promise<Project> {
  try {
    return toProject((await write).rows[0] as ProjectRow);
  } catch (error) {
    if ((error as { constraint?: unknown }).constraint === 'projects_name_idx') throw new OperationError('name_taken', { cause: error });
    throw error;
  }
}

export const createProject = (tx: Tx, name: string): Promise<Project> =>
  named(tx.query<ProjectRow>('INSERT INTO model_me.projects (workspace_id, id, name) VALUES (model_me.current_workspace(), $1, $2) RETURNING id, name, version', [newId('prj'), name]));

/** Holds the project until the transaction ends and answers its name, or says why it cannot be changed. */
async function hold(tx: Tx, projectId: string, expectedVersion: number): Promise<string> {
  const [row] = (await tx.query<{ name: string; version: number }>('SELECT name, version FROM model_me.projects WHERE id = $1 FOR UPDATE', [projectId])).rows;
  if (!row) throw new OperationError('not_found', { issues: [{ path: 'projectId', message: 'No such project in this workspace.' }] });
  if (row.version !== expectedVersion) throw new OperationError('version_conflict');
  return row.name;
}

/** Empties the recorded answers that say one of these names, like store.forgetAnswers. Not all of them say an id of the project, and no two projects of a library have one name. */
async function forgetNames(tx: Tx, names: string[]): Promise<void> {
  await tx.query(
    `UPDATE model_me.mutations SET result = NULL
      WHERE (operation = 'project_update' AND result #>> '{project,name}' = ANY ($1::text[])) OR (operation = 'reference_correct' AND result #> '{reference,projects}' ?| $1::text[])
         OR (operation = 'reference_save' AND EXISTS (SELECT 1 FROM jsonb_path_query(result, '$.files[*].projects') p WHERE p ?| $1::text[]))`,
    [names],
  );
}

export async function renameProject(tx: Tx, change: { projectId: string; expectedVersion: number; name: string }): Promise<Project> {
  await forgetNames(tx, [await hold(tx, change.projectId, change.expectedVersion)]);
  return named(tx.query<ProjectRow>('UPDATE model_me.projects SET name = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING id, name, version', [change.projectId, change.name]));
}

/**
 * Its files stay in the library. Each one changed, so each has a new version. A person was told how many there are: with another
 * number, nothing is done. They were counted on the board, so only the files that it shows count.
 */
export async function removeProject(tx: Tx, project: { projectId: string; expectedVersion: number; expectedFiles: number }): Promise<void> {
  const name = await hold(tx, project.projectId, project.expectedVersion);
  const shown = await tx.query('SELECT 1 FROM model_me.project_refs WHERE project_id = $1 AND reference_id = ANY($2)', [project.projectId, await newestFiles(tx)]);
  if (shown.rowCount !== project.expectedFiles) throw new OperationError('version_conflict');
  await forgetNames(tx, [name]);
  await takeProjects(tx, [project.projectId]);
}
/**
 * The removal itself, which a restore does again with the same statements, as store.removeReferences: as the owner of the tables,
 * whom row security may not bind, so they name the workspace.
 */
export async function takeProjects(tx: Tx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const gone = await tx.query<{ reference_id: string }>('DELETE FROM model_me.project_refs WHERE workspace_id = model_me.current_workspace() AND project_id = ANY($1) RETURNING reference_id', [ids]);
  await store.raiseVersions(tx, [...new Set(gone.rows.map((row) => row.reference_id))]);
  await tx.query('DELETE FROM model_me.projects WHERE workspace_id = model_me.current_workspace() AND id = ANY($1)', [ids]);
}

/**
 * The next of all projects of a library whose files are being deleted, with their names. Answers their ids, for the removal log. Like
 * every deletion it needs its turn alone among the writes.
 */
export async function removeNextProjects(tx: Tx, atMost: number): Promise<string[]> {
  const { rows } = await tx.query<{ id: string; name: string }>('SELECT id, name FROM model_me.projects ORDER BY id LIMIT $1', [atMost]);
  if (rows.length === 0) return [];
  await forgetNames(tx, rows.map((row) => row.name));
  const ids = rows.map((row) => row.id);
  await takeProjects(tx, ids);
  return ids;
}

/** Which of these projects there are. */
export async function projectsThere(tx: Tx, ids: string[]): Promise<Set<string>> {
  return new Set((await tx.query<{ id: string }>('SELECT id FROM model_me.projects WHERE id = ANY($1)', [ids])).rows.map((row) => row.id));
}

export interface Membership { projectId: string; referenceId: string }
const columns = (items: Membership[]): string[][] => [items.map((item) => item.projectId), items.map((item) => item.referenceId)];

/** Leaves the versions of the files to the caller, and answers which files were not in that project before. Every project has to be there. */
export async function addToProjects(tx: Tx, items: Membership[]): Promise<string[]> {
  if (items.length === 0) return [];
  const added = await tx.query<{ reference_id: string }>(
    `INSERT INTO model_me.project_refs (workspace_id, project_id, reference_id)
     SELECT model_me.current_workspace(), p, r FROM unnest($1::text[], $2::text[]) AS given(p, r) ON CONFLICT DO NOTHING RETURNING reference_id`,
    columns(items),
  );
  return added.rows.map((row) => row.reference_id);
}

/** Leaves the versions of the files to the caller, like addToProjects, and answers which files were in that project. */
export async function takeFromProjects(tx: Tx, items: Membership[]): Promise<string[]> {
  if (items.length === 0) return [];
  const taken = await tx.query<{ reference_id: string }>(
    'DELETE FROM model_me.project_refs x USING unnest($1::text[], $2::text[]) AS given(p, r) WHERE x.project_id = given.p AND x.reference_id = given.r RETURNING x.reference_id',
    columns(items),
  );
  return taken.rows.map((row) => row.reference_id);
}

/** Puts files into a project. Those that were not in it have a new version afterwards. False, and nothing is done, when the project is gone. */
export async function joinProject(tx: Tx, projectId: string, referenceIds: string[]): Promise<boolean> {
  if (!(await projectsThere(tx, [projectId])).has(projectId)) return false;
  await store.raiseVersions(tx, await addToProjects(tx, referenceIds.map((referenceId) => ({ projectId, referenceId }))));
  return true;
}

// ── By name, for agents ────────────────────────────────────────────────────────────────────
/** The project each of these names means, under the name as it was given. A name that no project has is left out. */
export async function projectsNamed(tx: Tx, names: string[]): Promise<Map<string, Project>> {
  if (names.length === 0) return new Map();
  const found = await tx.query<ProjectRow & { given: string }>(
    'SELECT given, p.id, p.name, p.version FROM unnest($1::text[]) given JOIN model_me.projects p ON model_me.fold(p.name) = model_me.fold(given)', [names]);
  return new Map(found.rows.map((row) => [row.given, toProject(row)]));
}

/** Makes a project of this name, or answers null when there is one, also one that somebody else is making at this moment. */
export async function createIfFree(tx: Tx, name: string): Promise<Project | null> {
  const [row] = (await tx.query<ProjectRow>(
    'INSERT INTO model_me.projects (workspace_id, id, name) VALUES (model_me.current_workspace(), $1, $2) ON CONFLICT (workspace_id, model_me.fold(name)) DO NOTHING RETURNING id, name, version', [newId('prj'), name])).rows;
  return row ? toProject(row) : null;
}

export interface Listed { name: string; filesInAll: number }
export interface Listing { projects: Listed[]; more: number }
/** Projects as agents see them, newest first: all of them, or those that every part of the filter leaves. */
export async function findProjects(tx: Tx, filter: { terms?: string[]; characterIds?: string[]; sceneId?: string | undefined; projectId?: string | undefined } = {}): Promise<Listing> {
  const { rows } = await tx.query<Listed & { total: number }>(
    `SELECT p.name, (SELECT count(*)::int FROM model_me.project_refs x WHERE x.workspace_id = p.workspace_id AND x.project_id = p.id) AS "filesInAll", count(*) OVER ()::int AS total
       FROM model_me.projects p
      WHERE ($1::text IS NULL OR p.id = $1)
        AND (cardinality($2::text[]) = 0 OR model_me.fold(p.name) LIKE ANY(${store.patterns('$2')}))
        AND $3::text[] <@ ARRAY(SELECT l.character_id FROM model_me.project_refs x JOIN model_me.ref_labels l ON l.workspace_id = x.workspace_id AND l.reference_id = x.reference_id
                                 WHERE x.workspace_id = p.workspace_id AND x.project_id = p.id)
        AND ($4::text IS NULL OR EXISTS (SELECT 1 FROM model_me.project_refs x JOIN model_me.refs r ON r.workspace_id = x.workspace_id AND r.id = x.reference_id
                                          WHERE x.workspace_id = p.workspace_id AND x.project_id = p.id AND r.scene_id = $4))
      ORDER BY p.created_at DESC, p.id DESC LIMIT ${store.LIST_LIMIT}`,
    [filter.projectId ?? null, filter.terms ?? [], filter.characterIds ?? [], filter.sceneId ?? null],
  );
  return { projects: rows.map(({ name, filesInAll }) => ({ name, filesInAll })), more: (rows[0]?.total ?? 0) - rows.length };
}

const moreOf = (more: number, where = 'library_search with '): string => (more === 0 ? '' : ` There ${more === 1 ? 'is 1 more project' : `are ${more} more projects`}: ${where}a word of the name as query finds ${more === 1 ? 'it' : 'them'}.`);

/** What a search says beside the projects it lists: how to get at their files, when words of the query found them, and that there are more. Empty when there is nothing to say. */
export const besideProjects = ({ projects: [first], more }: Listing, byWord: boolean): string =>
  `${byWord && first ? `The files of a project come only with project, such as project: "${first.name}".` : ''}${moreOf(more, '')}`.trim();

/** Where the user sees a project. Always with the library, because somebody can have several (openIn in web/src/lib/library/address.ts). */
export const boardUrl = (siteUrl: string, workspaceId: string, projectId: string): string => `${siteUrl}/library?library=${workspaceId}&project=${projectId}`;

/** What a refusal says of a name that no project has: which ones there are, so that a typing mistake shows at once. */
export const projectsThatAre = ({ projects, more }: Listing): string =>
  projects.length === 0 ? 'There is no project yet.' : `The projects there are: ${projects.map((project) => `"${project.name}"`).join(', ')}.${moreOf(more)}`;

/** What to do when project_update found no project of that name. `adds` says whether files were to go in: only then can a new project be what the user wants. */
export function noSuchProject(name: string, { projects, more }: Listing, adds: boolean): string {
  const create = 'call again with create=true';
  const next = projects.length === 0
    ? `There is no project yet.${adds ? ` If the user wants a new one of this name, ${create}. Otherwise ask them.` : ' Ask the user what they mean.'}`
    : `If only one of these projects can be meant, such as after a typo, call again with its name and tell the user.${adds ? ` If they want a new one, ${create}.` : ''} If you cannot tell, ask them.`;
  return `Nothing was changed. No project is called "${name}". ${next}${moreOf(more)}`;
}

export interface ProjectChange { name: string; create?: boolean | undefined; add: string[]; remove: string[]; rename?: string | undefined }
interface FileNow { referenceId: string; version: number }
export interface Changed { projectId: string; project: Listed; created: boolean; added: FileNow[]; removed: FileNow[] }

/**
 * Everything project_update does, all of it or nothing, in as many statements for a hundred files as for one. Null, and
 * nothing is done, when there is no project of that name. The project comes before the files, so that two calls that
 * make the same one never wait for each other's files.
 */
export async function changeProject(tx: Tx, { name, create, add, remove, rename }: ProjectChange): Promise<Changed | null> {
  const made = create === true ? await createIfFree(tx, name) : null;
  const project = made ?? (await projectsNamed(tx, [name])).get(name);
  if (!project) return null;
  const { projectId } = project;
  const there = await store.lockReferences(tx, [...add, ...remove]);
  const issues = Object.entries({ add, remove }).flatMap(([field, ids]) => ids.flatMap((id, index) => (there.has(id) ? [] : [{ path: `${field}.${index}`, message: 'No such reference in this workspace.' }])));
  if (issues.length > 0) throw new OperationError('not_found', { issues });

  const of = (ids: string[]): Membership[] => ids.map((referenceId) => ({ projectId, referenceId }));
  const changed = [...(await addToProjects(tx, of(add))), ...(await takeFromProjects(tx, of(remove)))];
  const versions = await store.raiseVersions(tx, changed);
  // In the order of the call, each once.
  const really = (ids: string[]): FileNow[] => [...new Set(ids)].flatMap((referenceId) => { const version = versions.get(referenceId); return version === undefined ? [] : [{ referenceId, version }]; });
  if (rename !== undefined) await renameProject(tx, { projectId, expectedVersion: project.version, name: rename });
  const [now] = (await findProjects(tx, { projectId })).projects;
  if (!now) throw new Error('a project that was just changed could not be read back');
  return { projectId, project: now, created: made !== null, added: really(add), removed: really(remove) };
}

/** For an export: what it takes to make them again, without an id, which means nothing elsewhere. Their files say which ones they are in. */
export async function* projectsInOrder(tx: Tx): AsyncGenerator<object[]> {
  yield (await tx.query<{ name: string; created_at: Date }>('SELECT name, created_at FROM model_me.projects ORDER BY created_at, id')).rows.map((row) => ({ name: row.name, createdAt: row.created_at.toISOString() }));
}
