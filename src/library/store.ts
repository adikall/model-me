import { createHash } from 'node:crypto';
import { enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { newId } from '../ids.ts';
import { OperationError } from '../ops/errors.ts';
import type { Character, Reference, Scene, Tag } from './schemas.ts';

/**
 * SQL for the library. Every function takes a transaction that is already acting for one
 * workspace (see db/tx.ts): row level security confines each statement to that workspace, so
 * no statement here names one.
 *
 * Text a person or an agent typed is compared only through model_me.fold, on both sides.
 */

/** At most this many characters or scenes are listed at once; the answer always says when there are more. */
export const LIST_LIMIT = 50;
/** Where a list goes on: the position of the last item that was shown. */
export interface Position { createdAt: string; id: string }
/** `next` is null when nothing was left out. */
export interface Page<T> { items: T[]; next: Position | null }

/** A timestamp as whole microseconds: exact, and any number read back from a cursor is a valid one. */
export const micros = (column: string): string => `(extract(epoch FROM ${column}) * 1000000)::bigint::text`;
export const fromMicros = (parameter: string): string => `(timestamptz 'epoch' + ${parameter}::bigint * interval '1 microsecond')`;

/** Cuts a result fetched with one row more than `limit` to a page. */
function pageOf<R extends { id: string; at: string }, T>(rows: R[], limit: number, map: (row: R) => T): Page<T> {
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return { items: shown.map(map), next: rows.length > limit && last ? { createdAt: last.at, id: last.id } : null };
}

// ── Characters ─────────────────────────────────────────────────────────────────────────────
interface CharacterRow { id: string; name: string; aliases: string[]; version: number }
const toCharacter = (row: CharacterRow): Character => ({ characterId: row.id, name: row.name, aliases: row.aliases, version: row.version });
const CHARACTER_COLUMNS = 'c.id, c.name, c.aliases, c.version';

export const CANDIDATE_LIMIT = 20;

/** Characters whose name or alias is one of `names`: the first few, and how many there are in all. */
export async function charactersNamed(tx: Tx, names: string[], exceptId: string | null = null): Promise<{ matches: Character[]; total: number }> {
  const wanted = 'ARRAY(SELECT model_me.fold(n) FROM unnest($1::text[]) n)';
  const result = await tx.query<CharacterRow & { total: number }>(
    `SELECT ${CHARACTER_COLUMNS}, count(*) OVER ()::int AS total FROM model_me.characters c
      WHERE (model_me.fold(c.name) = ANY(${wanted}) OR EXISTS (SELECT 1 FROM unnest(c.aliases) a WHERE model_me.fold(a) = ANY(${wanted}))) AND c.id IS DISTINCT FROM $2
      ORDER BY c.created_at, c.id LIMIT ${CANDIDATE_LIMIT}`,
    [names, exceptId],
  );
  return { matches: result.rows.map(toCharacter), total: result.rows[0]?.total ?? 0 };
}

/**
 * Lets one transaction at a time define a character in this workspace, until it ends. Two
 * agents defining the same name at once would otherwise both find it free.
 */
export async function lockCharacterNames(tx: Tx): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('model_me.characters:' || model_me.current_workspace(), 0))");
}

export async function charactersById(tx: Tx, ids: string[]): Promise<Map<string, Character>> {
  const result = await tx.query<CharacterRow>(`SELECT ${CHARACTER_COLUMNS} FROM model_me.characters c WHERE c.id = ANY($1)`, [ids]);
  return new Map(result.rows.map((row) => [row.id, toCharacter(row)]));
}

/** An alias that only repeats the name or an earlier alias is left out. */
export async function insertCharacter(tx: Tx, name: string, aliases: string[]): Promise<Character> {
  const result = await tx.query<CharacterRow>(
    `INSERT INTO model_me.characters AS c (workspace_id, id, name, aliases)
     SELECT model_me.current_workspace(), $1, $2, ARRAY(
       SELECT a FROM (SELECT DISTINCT ON (model_me.fold(a)) a, n FROM unnest($3::text[]) WITH ORDINALITY AS given(a, n)
                       WHERE model_me.fold(a) <> model_me.fold($2) ORDER BY model_me.fold(a), n) kept
        ORDER BY n)
     RETURNING ${CHARACTER_COLUMNS}`,
    [newId('chr'), name, aliases],
  );
  return toCharacter(result.rows[0] as CharacterRow);
}

export async function lockCharacter(tx: Tx, id: string): Promise<Character | null> {
  const result = await tx.query<CharacterRow>(`SELECT ${CHARACTER_COLUMNS} FROM model_me.characters c WHERE c.id = $1 FOR UPDATE`, [id]);
  return result.rows[0] ? toCharacter(result.rows[0]) : null;
}

/** Which of `words` are new to this character and already belong to another one, in the order given. */
export async function wordsOfOthers(tx: Tx, id: string, words: string[]): Promise<string[]> {
  const result = await tx.query<{ word: string }>(
    `SELECT w.word FROM unnest($2::text[]) WITH ORDINALITY AS w(word, n)
      WHERE EXISTS (SELECT 1 FROM model_me.characters c WHERE c.id <> $1 AND model_me.fold(w.word) IN (SELECT model_me.fold(x) FROM unnest(c.name || c.aliases) x))
        AND NOT EXISTS (SELECT 1 FROM model_me.characters c WHERE c.id = $1 AND model_me.fold(w.word) IN (SELECT model_me.fold(x) FROM unnest(c.name || c.aliases) x))
      ORDER BY w.n`,
    [id, words],
  );
  return result.rows.map((row) => row.word);
}

/**
 * Changes the name and the aliases together: first `gone` words go, then `added` ones come, each
 * word once, and never the name itself.
 */
export async function renameCharacter(tx: Tx, id: string, change: { name: string; gone: string[]; added: string[] }): Promise<Character> {
  const result = await tx.query<CharacterRow>(
    `UPDATE model_me.characters AS c SET name = $2, version = version + 1, updated_at = now(), aliases = ARRAY(
       SELECT a FROM (SELECT DISTINCT ON (model_me.fold(a)) a, n
                        FROM (SELECT a, n FROM unnest(c.aliases) WITH ORDINALITY AS had(a, n) WHERE model_me.fold(a) <> ALL (ARRAY(SELECT model_me.fold(g) FROM unnest($3::text[]) g))
                              UNION ALL SELECT a, cardinality(c.aliases) + n FROM unnest($4::text[]) WITH ORDINALITY AS more(a, n)) every_word
                       WHERE model_me.fold(a) <> model_me.fold($2) ORDER BY model_me.fold(a), n) kept
        ORDER BY n)
      WHERE c.id = $1 RETURNING ${CHARACTER_COLUMNS}`,
    [id, change.name, change.gone, change.added],
  );
  return toCharacter(result.rows[0] as CharacterRow);
}

// ── Scenes ─────────────────────────────────────────────────────────────────────────────────
interface SceneRow { id: string; name: string; anchor_reference_id: string | null; version: number }
const toScene = (row: SceneRow): Scene => ({ sceneId: row.id, name: row.name, anchorReferenceId: row.anchor_reference_id, version: row.version });

export async function insertScene(tx: Tx, name: string): Promise<Scene> {
  const id = newId('scn');
  await tx.query(`INSERT INTO model_me.scenes (workspace_id, id, name) VALUES (model_me.current_workspace(), $1, $2)`, [id, name]);
  return { sceneId: id, name, anchorReferenceId: null, version: 1 };
}

export async function sceneById(tx: Tx, id: string, lock = false): Promise<Scene | null> {
  const result = await tx.query<SceneRow>(
    `SELECT id, name, anchor_reference_id, version FROM model_me.scenes WHERE id = $1${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  const row = result.rows[0];
  return row ? toScene(row) : null;
}

/** Which of these scenes there are. */
export async function scenesThere(tx: Tx, ids: string[]): Promise<Set<string>> {
  return new Set((await tx.query<{ id: string }>('SELECT id FROM model_me.scenes WHERE id = ANY($1)', [ids])).rows.map((row) => row.id));
}

export async function setSceneAnchor(tx: Tx, id: string, referenceId: string | null): Promise<Scene> {
  const result = await tx.query<SceneRow>(
    `UPDATE model_me.scenes SET anchor_reference_id = $2, version = version + 1, updated_at = now() WHERE id = $1
     RETURNING id, name, anchor_reference_id, version`,
    [id, referenceId],
  );
  return toScene(result.rows[0] as SceneRow);
}

export async function renameScene(tx: Tx, id: string, name: string): Promise<Scene> {
  const result = await tx.query<SceneRow>(
    `UPDATE model_me.scenes SET name = $2, version = version + 1, updated_at = now() WHERE id = $1 RETURNING id, name, anchor_reference_id, version`,
    [id, name],
  );
  return toScene(result.rows[0] as SceneRow);
}

/** Whether the file `r` is in a project. */
const IN_PROJECT = (project: string): string =>
  `EXISTS (SELECT 1 FROM model_me.project_refs x WHERE x.workspace_id = r.workspace_id AND x.reference_id = r.id AND x.project_id = ${project})`;

export interface SceneSummary { sceneId: string; name: string; anchorReferenceId: string | null; characterIds: string[]; version: number }

/** LIKE patterns for search words, folded like the text they are compared with. Computed once per statement. */
export const patterns = (parameter: string): string =>
  `ARRAY(SELECT '%' || regexp_replace(model_me.fold(w), '([\\\\%_])', '\\\\\\1', 'g') || '%' FROM unnest(${parameter}::text[]) w)`;

const SCENE_CHARACTERS = `ARRAY(SELECT DISTINCT l.character_id FROM model_me.refs r
    JOIN model_me.ref_labels l ON l.workspace_id = r.workspace_id AND l.reference_id = r.id
   WHERE r.workspace_id = s.workspace_id AND r.scene_id = s.id ORDER BY 1)`;

export async function findScenes(tx: Tx, filter: { terms: string[]; characterIds: string[]; sceneId: string | undefined; projectId: string | undefined; after: Position | undefined }): Promise<Page<SceneSummary>> {
  const result = await tx.query<{ id: string; at: string; name: string; anchor_reference_id: string | null; character_ids: string[]; version: number }>(
    `SELECT s.id, ${micros('s.created_at')} AS at, s.name, s.anchor_reference_id, ${SCENE_CHARACTERS} AS character_ids, s.version
       FROM model_me.scenes s
      WHERE ($1::text IS NULL OR s.id = $1)
        AND (cardinality($2::text[]) = 0 OR model_me.fold(s.name) LIKE ANY(${patterns('$2')}))
        AND $3::text[] <@ ${SCENE_CHARACTERS}
        AND ($4::text IS NULL OR (s.created_at, s.id) < (${fromMicros('$4')}, $5::text))
        AND ($6::text IS NULL OR EXISTS (SELECT 1 FROM model_me.refs r WHERE r.workspace_id = s.workspace_id AND r.scene_id = s.id AND ${IN_PROJECT('$6')}))
      ORDER BY s.created_at DESC, s.id DESC LIMIT ${LIST_LIMIT + 1}`,
    [filter.sceneId ?? null, filter.terms, filter.characterIds, filter.after?.createdAt ?? null, filter.after?.id ?? null, filter.projectId ?? null],
  );
  return pageOf(result.rows, LIST_LIMIT, (row) => ({ sceneId: row.id, name: row.name, anchorReferenceId: row.anchor_reference_id, characterIds: row.character_ids, version: row.version }));
}

/** With a scene and a project, one file of the character has to be in both. */
export async function findCharacters(tx: Tx, filter: { terms: string[]; characterIds: string[]; sceneId: string | undefined; projectId: string | undefined; after: Position | undefined }): Promise<Page<Character>> {
  const result = await tx.query<CharacterRow & { at: string }>(
    `SELECT ${CHARACTER_COLUMNS}, ${micros('c.created_at')} AS at FROM model_me.characters c
      WHERE (cardinality($1::text[]) = 0 OR c.id = ANY($1))
        AND (cardinality($2::text[]) = 0 OR model_me.fold(c.name || ' ' || array_to_string(c.aliases, ' ')) LIKE ANY(${patterns('$2')}))
        AND ($3::text IS NULL OR (c.created_at, c.id) > (${fromMicros('$3')}, $4::text))
        AND (($5::text IS NULL AND $6::text IS NULL) OR EXISTS (
              SELECT 1 FROM model_me.ref_labels l JOIN model_me.refs r ON r.workspace_id = l.workspace_id AND r.id = l.reference_id
               WHERE l.workspace_id = c.workspace_id AND l.character_id = c.id AND ($5 IS NULL OR r.scene_id = $5) AND ($6 IS NULL OR ${IN_PROJECT('$6')})))
      ORDER BY c.created_at, c.id LIMIT ${LIST_LIMIT + 1}`,
    [filter.characterIds, filter.terms, filter.after?.createdAt ?? null, filter.after?.id ?? null, filter.sceneId ?? null, filter.projectId ?? null],
  );
  return pageOf(result.rows, LIST_LIMIT, toCharacter);
}

// ── References ─────────────────────────────────────────────────────────────────────────────
export async function referenceExists(tx: Tx, id: string): Promise<boolean> {
  return ((await tx.query(`SELECT 1 FROM model_me.refs WHERE id = $1`, [id])).rowCount ?? 0) > 0;
}

/** Always locked in the order of their ids, so that two calls about the same files do not wait for each other. */
export async function lockReferences(tx: Tx, ids: string[]): Promise<Map<string, { version: number; description: string; fileName: string | null; mediaType: string }>> {
  const result = await tx.query<{ id: string; version: number; description: string; fileName: string | null; mediaType: string }>(
    `SELECT r.id, r.version, r.description, r.file_name AS "fileName", m.media_type AS "mediaType"
       FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE r.id = ANY($1) ORDER BY r.id FOR UPDATE OF r`,
    [ids],
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

/**
 * `place` is where the file stands among those saved in one call. now() is the same for all of them, and
 * ids of one millisecond are in no order, so each is a microsecond younger than the one before it.
 */
export async function insertReference(
  tx: Tx,
  input: { mediaId: string; origin: string; description: string; fileName: string | null; sceneId: string | null; createdBy: string; place: number },
): Promise<string> {
  const id = newId('ref');
  await tx.query(
    `INSERT INTO model_me.refs (workspace_id, id, media_id, origin, description, scene_id, created_by, file_name, created_at)
     VALUES (model_me.current_workspace(), $1, $2, $3, $4, $5, $6, $7, now() + $8::int * interval '1 microsecond')`,
    [id, input.mediaId, input.origin, input.description, input.sceneId, input.createdBy, input.fileName, input.place],
  );
  return id;
}

export interface ReferenceChange { referenceId: string; description?: string | undefined; fileName?: string | null | undefined; origin?: string | undefined; sceneId?: string | null | undefined }
/** Each of these files has a new version afterwards, also one with nothing to change in its own row. */
export async function updateReferences(tx: Tx, changes: ReferenceChange[]): Promise<void> {
  await tx.query(
    `UPDATE model_me.refs r SET
        description = COALESCE(c.description, r.description),
        origin = COALESCE(c.origin, r.origin),
        scene_id = CASE WHEN c.moves THEN c.scene_id ELSE r.scene_id END,
        file_name = CASE WHEN c.renames THEN c.file_name ELSE r.file_name END,
        version = r.version + 1,
        updated_at = now()
       FROM unnest($1::text[], $2::text[], $3::text[], $4::boolean[], $5::text[], $6::boolean[], $7::text[]) AS c(id, description, origin, moves, scene_id, renames, file_name)
      WHERE r.id = c.id`,
    [
      changes.map((change) => change.referenceId),
      changes.map((change) => change.description ?? null),
      changes.map((change) => change.origin ?? null),
      changes.map((change) => change.sceneId !== undefined),
      changes.map((change) => change.sceneId ?? null),
      changes.map((change) => change.fileName !== undefined),
      changes.map((change) => change.fileName ?? null),
    ],
  );
}

/** Something about these files changed that is not in their own row. Answers the version each has now. */
export async function raiseVersions(tx: Tx, ids: string[]): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const raised = await tx.query<{ id: string; version: number }>('UPDATE model_me.refs SET version = version + 1, updated_at = now() WHERE workspace_id = model_me.current_workspace() AND id = ANY($1) RETURNING id, version', [ids]);
  return new Map(raised.rows.map((row) => [row.id, row.version]));
}

/** One character in one file. */
export interface Mark { referenceId: string; characterId: string }
const both = (marks: Mark[]): string[][] => [marks.map((mark) => mark.referenceId), marks.map((mark) => mark.characterId)];

/** Adds characters to files, or changes the role of those already there. A missing role keeps the current one. */
export async function setLabels(tx: Tx, labels: (Mark & { role?: string | undefined })[]): Promise<void> {
  const given = labels.filter((label) => label.role !== undefined);
  const left = labels.filter((label) => label.role === undefined);
  const insert = `INSERT INTO model_me.ref_labels (workspace_id, reference_id, character_id, role) SELECT model_me.current_workspace()`;
  if (given.length > 0) {
    await tx.query(
      `${insert}, r, c, role FROM unnest($1::text[], $2::text[], $3::text[]) AS given(r, c, role) ON CONFLICT (workspace_id, reference_id, character_id) DO UPDATE SET role = EXCLUDED.role`,
      [...both(given), given.map((label) => label.role)],
    );
  }
  if (left.length > 0) await tx.query(`${insert}, r, c, 'secondary_context' FROM unnest($1::text[], $2::text[]) AS given(r, c) ON CONFLICT DO NOTHING`, both(left));
}
export const setLabel = (tx: Tx, referenceId: string, characterId: string, role: string | undefined): Promise<void> => setLabels(tx, [{ referenceId, characterId, role }]);

export async function removeLabels(tx: Tx, marks: Mark[]): Promise<void> {
  if (marks.length > 0) await tx.query('DELETE FROM model_me.ref_labels l USING unnest($1::text[], $2::text[]) AS given(r, c) WHERE l.reference_id = given.r AND l.character_id = given.c', both(marks));
}

/** Which role each character of these references has and for which media type the file is their main one, by both ids with a space between them. */
export async function labelsOn(tx: Tx, referenceIds: string[]): Promise<Map<string, { role: string; mainOf: string | null }>> {
  const result = await tx.query<{ reference_id: string; character_id: string; role: string; main_of: string | null }>('SELECT reference_id, character_id, role, main_of FROM model_me.ref_labels WHERE reference_id = ANY($1)', [referenceIds]);
  return new Map(result.rows.map((row) => [`${row.reference_id} ${row.character_id}`, { role: row.role, mainOf: row.main_of }]));
}

/**
 * Makes each of these files the main one of its media type for that character, and takes the mark off whichever
 * file had it. That file has a new version afterwards, one for all marks it lost, and is returned with it. The
 * caller holds the turn of the workspace alone: two calls that mark each other's files would wait for each other.
 */
export async function markMain(tx: Tx, marks: Mark[]): Promise<(Mark & { version: number })[]> {
  if (marks.length === 0) return [];
  const wanted = `SELECT w.n, w.character_id, w.reference_id, m.media_type
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS w(reference_id, character_id, n)
       JOIN model_me.refs r ON r.id = w.reference_id
       JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id`;
  const values = both(marks);
  const lost = await tx.query<{ character_id: string; reference_id: string; version: number }>(
    `WITH wanted AS (${wanted}), lost AS (
       UPDATE model_me.ref_labels l SET main_of = NULL FROM wanted w
        WHERE l.character_id = w.character_id AND l.main_of = w.media_type AND l.reference_id <> w.reference_id
        RETURNING w.n, l.character_id, l.reference_id
     ), changed AS (
       UPDATE model_me.refs SET version = version + 1, updated_at = now() WHERE id IN (SELECT reference_id FROM lost) RETURNING id, version
     )
     SELECT lost.character_id, lost.reference_id, changed.version FROM lost JOIN changed ON changed.id = lost.reference_id ORDER BY lost.n`,
    values,
  );
  await tx.query(`UPDATE model_me.ref_labels l SET main_of = w.media_type FROM (${wanted}) w WHERE l.reference_id = w.reference_id AND l.character_id = w.character_id`, values);
  return lost.rows.map((row) => ({ characterId: row.character_id, referenceId: row.reference_id, version: row.version }));
}

/**
 * Makes each of these files the main one of its media type for that character where no other file is, and changes no
 * other file. Of two for the same place the first gets it. The caller holds the turn of the workspace alone.
 */
export async function markMainIfFree(tx: Tx, marks: Mark[]): Promise<void> {
  if (marks.length === 0) return;
  await tx.query(
    `UPDATE model_me.ref_labels l SET main_of = w.media_type
       FROM (SELECT DISTINCT ON (given.c, m.media_type) given.r, given.c, m.media_type
               FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS given(r, c, n)
               JOIN model_me.refs r ON r.id = given.r
               JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
              ORDER BY given.c, m.media_type, given.n) w
      WHERE l.reference_id = w.r AND l.character_id = w.c
        AND NOT EXISTS (SELECT 1 FROM model_me.ref_labels o WHERE o.character_id = w.c AND o.main_of = w.media_type AND o.reference_id <> w.r)`,
    both(marks),
  );
}

export async function unmarkMain(tx: Tx, marks: Mark[]): Promise<void> {
  if (marks.length > 0) await tx.query('UPDATE model_me.ref_labels l SET main_of = NULL FROM unnest($1::text[], $2::text[]) AS given(r, c) WHERE l.reference_id = given.r AND l.character_id = given.c', both(marks));
}

/** A tag and where it belongs. `characterId` null means that it is about the file as a whole. */
export interface PlacedTag extends Tag { referenceId: string; characterId: string | null }
const TAG_ROWS = 'jsonb_to_recordset($1::jsonb) AS t("referenceId" text, "characterId" text, category text, value text)';
/** The tags of files and those of characters lie in two tables. Each gets one statement, if there is anything for it. */
async function eachKind(tags: PlacedTag[], write: (rows: string, ofCharacters: boolean) => Promise<unknown>): Promise<void> {
  for (const ofCharacters of [false, true]) {
    const some = tags.filter((tag) => (tag.characterId !== null) === ofCharacters);
    if (some.length > 0) await write(JSON.stringify(some), ofCharacters);
  }
}

export const putTags = (tx: Tx, tags: PlacedTag[]): Promise<void> =>
  eachKind(tags, (rows, ofCharacters) =>
    tx.query(
      `INSERT INTO ${ofCharacters ? 'model_me.ref_character_tags (character_id, ' : 'model_me.ref_tags ('}workspace_id, reference_id, category, value)
       SELECT ${ofCharacters ? 't."characterId", ' : ''}model_me.current_workspace(), t."referenceId", model_me.fold(t.category), model_me.fold(t.value) FROM ${TAG_ROWS}
       ON CONFLICT DO NOTHING`,
      [rows],
    ));
export const addTags = (tx: Tx, referenceId: string, characterId: string | null, tags: Tag[]): Promise<void> => putTags(tx, tags.map((tag) => ({ ...tag, referenceId, characterId })));

export const removeTags = (tx: Tx, tags: PlacedTag[]): Promise<void> =>
  eachKind(tags, (rows, ofCharacters) =>
    tx.query(
      `DELETE FROM model_me.${ofCharacters ? 'ref_character_tags' : 'ref_tags'} x USING ${TAG_ROWS}
        WHERE x.reference_id = t."referenceId"${ofCharacters ? ' AND x.character_id = t."characterId"' : ''} AND x.reference_id = ANY($2)
          AND model_me.fold(x.category) = model_me.fold(t.category) AND model_me.fold(x.value) = model_me.fold(t.value)`,
      [rows, [...new Set(tags.map((tag) => tag.referenceId))]],
    ));

/** The number of labels, of shared tags and of the most tags one character has, on each of these references, to enforce the limits after a patch. */
export async function referenceSizes(tx: Tx, referenceIds: string[]): Promise<Map<string, { labels: number; tags: number; characterTags: number }>> {
  const result = await tx.query<{ id: string; labels: number; tags: number; characterTags: number }>(
    `SELECT given.id, (SELECT count(*)::int FROM model_me.ref_labels WHERE reference_id = given.id) AS labels,
            (SELECT count(*)::int FROM model_me.ref_tags WHERE reference_id = given.id) AS tags,
            COALESCE((SELECT max(n) FROM (SELECT count(*)::int AS n FROM model_me.ref_character_tags WHERE reference_id = given.id GROUP BY character_id) c), 0) AS "characterTags"
       FROM unnest($1::text[]) AS given(id)`,
    [referenceIds],
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

interface ReferenceRow {
  id: string; origin: Reference['origin']; description: string; file_name: string | null; version: number; created_at: Date;
  media_type: Reference['mediaType']; format: Reference['format']; width: number | null; height: number | null;
  duration_ms: string | null; size_bytes: string; scene_id: string | null; scene_name: string | null;
  created_by: string; picture: 'made' | 'not_yet' | 'none'; colour: number | null; hue: number | null;
}
/** A file, the projects it is in, which agents see by name and the board by id, and what only the board shows: who saved it and its small picture. */
export interface Loaded { reference: Omit<Reference, 'projects'>; projects: { projectId: string; name: string }[]; createdBy: string; picture: ReferenceRow['picture']; colour: number | null; hue: number | null }

/**
 * One of the ids in $1, for a list that may hold thousands. Given plainly, the planner compares every one of them with its
 * statistics, which takes longer than reading the rows.
 */
export const ONE_OF = 'ANY (ARRAY(SELECT unnest($1::text[])))';

/** Full records for the given ids, in the order given. Ids that do not exist (here) are left out. */
export const loadReferences = async (tx: Tx, ids: string[]): Promise<Reference[]> => (await loadFiles(tx, ids)).map(({ reference, projects }) => ({ ...reference, projects: projects.map((project) => project.name) }));

export async function loadFiles(tx: Tx, ids: string[]): Promise<Loaded[]> {
  if (ids.length === 0) return [];
  const [rows, labels, tags, characterTags, memberships] = [
    await tx.query<ReferenceRow>(
      `SELECT r.id, r.origin, r.description, r.file_name, r.version, r.created_at, m.media_type, m.format, m.width, m.height, m.duration_ms, m.size_bytes,
              r.created_by, m.picture, m.colour, m.hue, s.id AS scene_id, s.name AS scene_name
         FROM model_me.refs r
         JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
         LEFT JOIN model_me.scenes s ON s.workspace_id = r.workspace_id AND s.id = r.scene_id
        WHERE r.id = ANY($1)`,
      [ids],
    ),
    await tx.query<{ reference_id: string; character_id: string; role: Reference['characters'][number]['role']; main: boolean; name: string }>(
      `SELECT l.reference_id, l.character_id, l.role, l.main_of IS NOT NULL AS main, c.name
         FROM model_me.ref_labels l JOIN model_me.characters c ON c.workspace_id = l.workspace_id AND c.id = l.character_id
        WHERE l.reference_id = ANY($1) ORDER BY c.created_at, c.id`,
      [ids],
    ),
    await tx.query<{ reference_id: string; category: string; value: string }>(
      `SELECT reference_id, category, value FROM model_me.ref_tags WHERE reference_id = ${ONE_OF} ORDER BY reference_id, category, value`,
      [ids],
    ),
    await tx.query<{ reference_id: string; character_id: string; category: string; value: string }>(
      `SELECT reference_id, character_id, category, value FROM model_me.ref_character_tags WHERE reference_id = ${ONE_OF} ORDER BY reference_id, character_id, category, value`,
      [ids],
    ),
    await tx.query<{ reference_id: string; id: string; name: string }>(
      `SELECT x.reference_id, p.id, p.name FROM model_me.project_refs x JOIN model_me.projects p ON p.workspace_id = x.workspace_id AND p.id = x.project_id
        WHERE x.reference_id = ${ONE_OF} ORDER BY p.created_at, p.id`,
      [ids],
    ),
  ];
  const files = new Map<string, Loaded>();
  for (const row of rows.rows) {
    const reference: Loaded['reference'] = {
      referenceId: row.id,
      mediaType: row.media_type,
      format: row.format,
      width: row.width,
      height: row.height,
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
      sizeBytes: Number(row.size_bytes),
      origin: row.origin,
      description: row.description,
      fileName: row.file_name,
      tags: [],
      characters: [],
      scene: row.scene_id !== null && row.scene_name !== null ? { sceneId: row.scene_id, name: row.scene_name } : null,
      createdAt: row.created_at.toISOString(),
      version: row.version,
    };
    files.set(row.id, { reference, projects: [], createdBy: row.created_by, picture: row.picture, colour: row.colour, hue: row.hue });
  }
  const recordOf = (id: string): Loaded['reference'] | undefined => files.get(id)?.reference;
  for (const row of tags.rows) recordOf(row.reference_id)?.tags.push({ category: row.category, value: row.value });
  for (const row of labels.rows) {
    recordOf(row.reference_id)?.characters.push({ characterId: row.character_id, name: row.name, role: row.role, ...(row.main && { main: true as const }), tags: [] });
  }
  for (const row of characterTags.rows) {
    recordOf(row.reference_id)?.characters.find((item) => item.characterId === row.character_id)?.tags.push({ category: row.category, value: row.value });
  }
  for (const row of memberships.rows) files.get(row.reference_id)?.projects.push({ projectId: row.id, name: row.name });
  return ids.flatMap((id) => {
    const found = files.get(id);
    return found ? [found] : [];
  });
}

// ── Exporting ──────────────────────────────────────────────────────────────────────────────
/** Everything here goes through the library in the order of saving, from one place up to another. */
export interface StoredFile { at: Position; referenceId: string; mediaId: string; format: string; sizeBytes: number; sha256: string; createdAt: Date }
const within = (first: number): string =>
  `($${first}::text IS NULL OR (r.created_at, r.id) > (${fromMicros(`$${first}`)}, $${first + 1}::text)) AND (r.created_at, r.id) <= (${fromMicros(`$${first + 2}`)}, $${first + 3}::text)`;
const ends = (range: { after: Position | null; through: Position | null }): (string | null)[] => [range.after?.createdAt ?? null, range.after?.id ?? null, range.through?.createdAt ?? null, range.through?.id ?? null];

export async function sizesInOrder(tx: Tx, after: Position | null, limit: number): Promise<{ at: Position; bytes: number }[]> {
  const result = await tx.query<{ id: string; at: string; size_bytes: string }>(
    `SELECT r.id, ${micros('r.created_at')} AS at, m.size_bytes FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE ($1::text IS NULL OR (r.created_at, r.id) > (${fromMicros('$1')}, $2::text)) ORDER BY r.created_at, r.id LIMIT $3`,
    [after?.createdAt ?? null, after?.id ?? null, limit],
  );
  return result.rows.map((row) => ({ at: { createdAt: row.at, id: row.id }, bytes: Number(row.size_bytes) }));
}

/** A range without an end holds nothing. */
export async function storedFiles(tx: Tx, range: { after: Position | null; through: Position | null }, limit: number): Promise<StoredFile[]> {
  const result = await tx.query<{ id: string; at: string; media_id: string; format: string; size_bytes: string; sha256: string; created_at: Date }>(
    `SELECT r.id, ${micros('r.created_at')} AS at, r.media_id, m.format, m.size_bytes, encode(m.sha256, 'hex') AS sha256, r.created_at
       FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE ${within(1)} ORDER BY r.created_at, r.id LIMIT $5`,
    [...ends(range), limit],
  );
  return result.rows.map((row) => ({
    at: { createdAt: row.at, id: row.id }, referenceId: row.id, mediaId: row.media_id, format: row.format, sizeBytes: Number(row.size_bytes), sha256: row.sha256, createdAt: row.created_at,
  }));
}

/** How many files a range holds, and what they take in a tar file: a block of 512 bytes before each, and whole blocks of content. */
export async function archiveSize(tx: Tx, range: { after: Position | null; through: Position | null }): Promise<{ files: number; bytes: number }> {
  const result = await tx.query<{ files: number; bytes: string }>(
    `SELECT count(*)::int AS files, COALESCE(sum(512 + (m.size_bytes + 511) / 512 * 512), 0)::text AS bytes
       FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id WHERE ${within(1)}`,
    ends(range),
  );
  return { files: result.rows[0]?.files ?? 0, bytes: Number(result.rows[0]?.bytes ?? 0) };
}

export async function* charactersInOrder(tx: Tx, limit: number): AsyncGenerator<object[]> {
  let after: string | null = null;
  for (;;) {
    const result: { rows: (CharacterRow & { created_at: Date })[] } = await tx.query<CharacterRow & { created_at: Date }>(
      `SELECT ${CHARACTER_COLUMNS}, c.created_at FROM model_me.characters c WHERE $1::text IS NULL OR c.id > $1 ORDER BY c.id LIMIT $2`, [after, limit]);
    yield result.rows.map((row) => ({ ...toCharacter(row), createdAt: row.created_at.toISOString() }));
    after = result.rows.at(-1)?.id ?? null;
    if (result.rows.length < limit) return;
  }
}

/** An anchor saved after the end of the export is left out like the file itself. */
export async function* scenesInOrder(tx: Tx, through: Position | null, limit: number): AsyncGenerator<object[]> {
  let after: string | null = null;
  for (;;) {
    const result: { rows: (SceneRow & { created_at: Date })[] } = await tx.query<SceneRow & { created_at: Date }>(
      `SELECT s.id, s.name, s.version, s.created_at,
              (SELECT r.id FROM model_me.refs r WHERE r.workspace_id = s.workspace_id AND r.id = s.anchor_reference_id AND (r.created_at, r.id) <= (${fromMicros('$2')}, $3::text)) AS anchor_reference_id
         FROM model_me.scenes s WHERE $1::text IS NULL OR s.id > $1 ORDER BY s.id LIMIT $4`,
      [after, through?.createdAt ?? null, through?.id ?? null, limit]);
    yield result.rows.map((row) => ({ ...toScene(row), createdAt: row.created_at.toISOString() }));
    after = result.rows.at(-1)?.id ?? null;
    if (result.rows.length < limit) return;
  }
}

// ── Removing ───────────────────────────────────────────────────────────────────────────────
/**
 * The foreign keys would clear an anchor, a label or a scene by themselves, but without a new
 * version on the record that changed. So everything a removal changes is changed here by name first.
 *
 * Deletes these references with their labels, tags, one-time addresses and media rows. Their stored
 * files go on the cleanup list with a time long past, which makes them due at the very next sweep.
 *
 * This and `removeOwners` name the workspace although row security does as well: a restore does the same removals
 * again with them, as the owner of the tables, whom row security may not bind.
 */
export async function removeReferences(tx: Tx, ids: string[], mediaIds: string[]): Promise<{ scenes: { sceneId: string; name: string; version: number }[]; characters: { characterId: string; name: string; version: number }[] }> {
  const defined = await tx.query<{ character_id: string }>(`SELECT DISTINCT character_id FROM model_me.ref_labels WHERE workspace_id = model_me.current_workspace() AND reference_id = ANY($1) AND role = 'primary_identity'`, [ids]);
  const scenes = await tx.query<{ id: string; name: string; version: number }>(
    `UPDATE model_me.scenes SET anchor_reference_id = NULL, version = version + 1, updated_at = now() WHERE workspace_id = model_me.current_workspace() AND anchor_reference_id = ANY($1) RETURNING id, name, version`,
    [ids],
  );
  await tx.query(`DELETE FROM model_me.refs WHERE workspace_id = model_me.current_workspace() AND id = ANY($1)`, [ids]);
  await tx.query(`DELETE FROM model_me.media WHERE workspace_id = model_me.current_workspace() AND id = ANY($1)`, [mediaIds]);
  // A recent file may still have the entry of its upload.
  await tx.query(`DELETE FROM model_me.media_cleanup WHERE workspace_id = model_me.current_workspace() AND media_id = ANY($1)`, [mediaIds]);
  await tx.query(`INSERT INTO model_me.media_cleanup (workspace_id, media_id, created_at) SELECT model_me.current_workspace(), m, 'epoch' FROM unnest($1::text[]) m`, [mediaIds]);
  const characters = await tx.query<{ id: string; name: string; version: number }>(
    `SELECT c.id, c.name, c.version FROM model_me.characters c
      WHERE c.workspace_id = model_me.current_workspace() AND c.id = ANY($1) AND NOT EXISTS (SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = c.workspace_id AND l.character_id = c.id AND l.role = 'primary_identity')
      ORDER BY c.created_at, c.id`,
    [defined.rows.map((row) => row.character_id)],
  );
  return {
    scenes: scenes.rows.map((row) => ({ sceneId: row.id, name: row.name, version: row.version })),
    characters: characters.rows.map((row) => ({ characterId: row.id, name: row.name, version: row.version })),
  };
}

/** Deletes these characters and scenes. Files that stay lose those labels, their tags and the scene, each at one new version. */
export async function removeOwners(tx: Tx, characterIds: string[], sceneIds: string[]): Promise<void> {
  await tx.query(
    `UPDATE model_me.refs r SET scene_id = CASE WHEN r.scene_id = ANY ($2::text[]) THEN NULL ELSE r.scene_id END, version = version + 1, updated_at = now()
      WHERE r.workspace_id = model_me.current_workspace()
        AND (r.scene_id = ANY ($2::text[]) OR EXISTS (SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id AND l.character_id = ANY ($1::text[])))`,
    [characterIds, sceneIds],
  );
  await tx.query(`DELETE FROM model_me.ref_labels WHERE workspace_id = model_me.current_workspace() AND character_id = ANY ($1::text[])`, [characterIds]);
  await tx.query(`DELETE FROM model_me.characters WHERE workspace_id = model_me.current_workspace() AND id = ANY ($1::text[])`, [characterIds]);
  await tx.query(`DELETE FROM model_me.scenes WHERE workspace_id = model_me.current_workspace() AND id = ANY ($1::text[])`, [sceneIds]);
}

export interface ReferenceFilter {
  terms: string[];
  /** Ids that stood in the query. A file has one of them, or is named after one because it was made from it. */
  referenceIds: string[];
  characterIds: string[];
  sceneId: string | undefined;
  projectId: string | undefined;
  role: string | undefined;
  origin: string | undefined;
  mediaType: string | undefined;
  tags: { category: string; value?: string | undefined }[];
  unlabelled: boolean;
  after: Position | undefined;
  limit: number;
}

/** Everything about a reference that a search word may match, as one folded string. */
const HAYSTACK = `model_me.fold(concat_ws(' ', r.description, r.file_name, r.origin, m.media_type, m.format, s.name,
  (SELECT string_agg(concat_ws(' ', c.name, array_to_string(c.aliases, ' '), l.role, replace(l.role, '_', ' ')), ' ')
     FROM model_me.ref_labels l JOIN model_me.characters c ON c.workspace_id = l.workspace_id AND c.id = l.character_id
    WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id),
  (SELECT string_agg(t.category || ' ' || t.value, ' ') FROM model_me.ref_tags t WHERE t.workspace_id = r.workspace_id AND t.reference_id = r.id),
  (SELECT string_agg(t.category || ' ' || t.value, ' ') FROM model_me.ref_character_tags t WHERE t.workspace_id = r.workspace_id AND t.reference_id = r.id)))`;

/** Nobody has said anything about the file. The same rule as isNew in web/src/lib/board/groups.ts, which puts it under New: being in a project does not count. */
const UNLABELLED = `(r.origin = 'unknown' AND r.scene_id IS NULL AND r.description = ''
  AND NOT EXISTS (SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id)
  AND NOT EXISTS (SELECT 1 FROM model_me.ref_tags t WHERE t.workspace_id = r.workspace_id AND t.reference_id = r.id))`;

/** Matching reference ids, newest first, with the keyset position of each for paging. */
export async function findReferenceIds(tx: Tx, filter: ReferenceFilter): Promise<Page<string>> {
  const result = await tx.query<{ id: string; at: string }>(
    `SELECT r.id, ${micros('r.created_at')} AS at
       FROM model_me.refs r
       JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
       LEFT JOIN model_me.scenes s ON s.workspace_id = r.workspace_id AND s.id = r.scene_id
      WHERE ($1::text IS NULL OR r.scene_id = $1)
        AND ($2::text IS NULL OR r.origin = $2)
        AND ($3::text IS NULL OR m.media_type = $3)
        AND $4::text[] <@ ARRAY(SELECT l.character_id FROM model_me.ref_labels l WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id)
        AND ($5::text IS NULL OR EXISTS (
              SELECT 1 FROM model_me.ref_labels l
               WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id AND l.role = $5
                 AND (cardinality($4::text[]) = 0 OR l.character_id = ANY($4))))
        AND NOT EXISTS (
              SELECT 1 FROM jsonb_to_recordset($6::jsonb) AS f(category text, value text)
               WHERE NOT EXISTS (
                     SELECT 1 FROM model_me.ref_tags t
                      WHERE t.workspace_id = r.workspace_id AND t.reference_id = r.id AND model_me.fold(t.category) = model_me.fold(f.category) AND (f.value IS NULL OR model_me.fold(t.value) = model_me.fold(f.value)))
                 AND NOT EXISTS (
                     SELECT 1 FROM model_me.ref_character_tags t
                      WHERE t.workspace_id = r.workspace_id AND t.reference_id = r.id AND model_me.fold(t.category) = model_me.fold(f.category) AND (f.value IS NULL OR model_me.fold(t.value) = model_me.fold(f.value))))
        AND ${HAYSTACK} LIKE ALL(${patterns('$7')})
        AND (cardinality($11::text[]) = 0 OR r.id = ANY($11) OR model_me.fold(r.file_name) LIKE ANY(${patterns('$11')}))
        AND ($8::text IS NULL OR (r.created_at, r.id) < (${fromMicros('$8')}, $9::text))
        AND ($12::text IS NULL OR ${IN_PROJECT('$12')})
        AND (NOT $13 OR ${UNLABELLED})
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $10`,
    [
      filter.sceneId ?? null,
      filter.origin ?? null,
      filter.mediaType ?? null,
      filter.characterIds,
      filter.role ?? null,
      JSON.stringify(filter.tags.map((item) => ({ category: item.category, value: item.value ?? null }))),
      filter.terms,
      filter.after?.createdAt ?? null,
      filter.after?.id ?? null,
      filter.limit + 1,
      filter.referenceIds,
      filter.projectId ?? null,
      filter.unlabelled,
    ],
  );
  return pageOf(result.rows, filter.limit, (row) => row.id);
}

/**
 * Primary identity references of one character, at most `perType` for each media type: the main one
 * first, then the newest. With `plainFirst`, of the others those that belong to no scene come first, and one that belongs to a
 * scene only takes a place they leave.
 */
export async function identityReferenceIds(tx: Tx, characterId: string, perType: number, plainFirst: boolean): Promise<string[]> {
  const result = await tx.query<{ id: string }>(
    `SELECT id FROM (
       SELECT r.id, r.created_at, l.main_of IS NULL AS other, ($3 AND r.scene_id IS NOT NULL) AS later,
              row_number() OVER (PARTITION BY m.media_type ORDER BY l.main_of IS NULL, ($3 AND r.scene_id IS NOT NULL), r.created_at DESC, r.id DESC) AS n
         FROM model_me.ref_labels l
         JOIN model_me.refs r ON r.workspace_id = l.workspace_id AND r.id = l.reference_id
         JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
        WHERE l.character_id = $1 AND l.role = 'primary_identity') ranked
      WHERE n <= $2 ORDER BY other, later, created_at DESC, id DESC`,
    [characterId, perType, plainFirst],
  );
  return result.rows.map((row) => row.id);
}

/** How a file came into a scene, for whether it or the anchor says what somebody wears. */
export interface Latest {
  referenceId: string;
  /** An old choice has no time and counts as earlier. */
  anchorChosenAfter: boolean;
  /** By a person on their library page, and not by an agent. */
  addedByUser: boolean;
}
/**
 * The newest picture or video of a scene, or the newest that shows this character. A recording shows nobody, so it is only given when it is asked for.
 * When the anchor shows the character, a file that takes hair and clothes over from it goes before all others: one that an agent saved after the choice.
 */
export async function latestReferenceInScene(tx: Tx, sceneId: string, characterId: string | null = null, recordings = false): Promise<Latest | null> {
  const result = await tx.query<{ id: string; later: boolean; by_user: boolean }>(
    `SELECT r.id, COALESCE(s.anchor_set_at > r.created_at, false) AS later, ${BY_USER} AS by_user
       FROM model_me.refs r JOIN model_me.scenes s ON s.workspace_id = r.workspace_id AND s.id = r.scene_id
       JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE r.scene_id = $1 AND (m.media_type = 'audio') = $3 AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM model_me.ref_labels l WHERE l.workspace_id = r.workspace_id AND l.reference_id = r.id AND l.character_id = $2))
      ORDER BY (COALESCE(s.anchor_set_at > r.created_at, false) OR ${BY_USER}) AND EXISTS (
                 SELECT 1 FROM model_me.ref_labels l JOIN model_me.refs a ON a.workspace_id = l.workspace_id AND a.id = l.reference_id
                   JOIN model_me.media am ON am.workspace_id = a.workspace_id AND am.id = a.media_id
                  WHERE a.workspace_id = s.workspace_id AND a.id = s.anchor_reference_id AND l.character_id = $2 AND am.media_type <> 'audio'),
            r.created_at DESC, r.id DESC LIMIT 1`,
    [sceneId, characterId, recordings],
  );
  const [row] = result.rows;
  return row ? { referenceId: row.id, anchorChosenAfter: row.later, addedByUser: row.by_user } : null;
}
/** created_by is the id of an agent, or the one the sign-in gave a person. */
const BY_USER = "r.created_by NOT LIKE 'agt\\_%'";

export const SCENES_OF_CHARACTER_LIMIT = 200;

/** Newest first, one more than the limit when there are more. */
export async function scenesOfCharacter(tx: Tx, characterId: string): Promise<{ sceneId: string; name: string; anchorReferenceId: string | null; version: number }[]> {
  const result = await tx.query<{ id: string; name: string; anchor_reference_id: string | null; version: number }>(
    `SELECT s.id, s.name, s.anchor_reference_id, s.version FROM model_me.scenes s
      WHERE EXISTS (SELECT 1 FROM model_me.refs r JOIN model_me.ref_labels l ON l.workspace_id = r.workspace_id AND l.reference_id = r.id
                     WHERE r.workspace_id = s.workspace_id AND r.scene_id = s.id AND l.character_id = $1)
      ORDER BY s.created_at DESC, s.id DESC LIMIT ${SCENES_OF_CHARACTER_LIMIT + 1}`,
    [characterId],
  );
  return result.rows.map((row) => ({ sceneId: row.id, name: row.name, anchorReferenceId: row.anchor_reference_id, version: row.version }));
}

export async function roleCounts(tx: Tx, characterId: string): Promise<{ primaryIdentity: number; secondaryContext: number }> {
  const result = await tx.query<{ role: string; n: number }>(`SELECT role, count(*)::int AS n FROM model_me.ref_labels WHERE character_id = $1 GROUP BY role`, [characterId]);
  const count = (role: string): number => result.rows.find((row) => row.role === role)?.n ?? 0;
  return { primaryIdentity: count('primary_identity'), secondaryContext: count('secondary_context') };
}

export interface TrustedFiles { image: number; video: number; audio: number }

/** How many trusted files one character has of each media type, and how many files show it without defining it. */
export async function filesShowing(tx: Tx, characterId: string): Promise<{ trusted: TrustedFiles; others: number }> {
  const result = await tx.query<{ media_type: keyof TrustedFiles; trusted: number; others: number }>(
    `SELECT m.media_type, count(*) FILTER (WHERE l.role = 'primary_identity')::int AS trusted, count(*) FILTER (WHERE l.role <> 'primary_identity')::int AS others
       FROM model_me.ref_labels l
       JOIN model_me.refs r ON r.workspace_id = l.workspace_id AND r.id = l.reference_id
       JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE l.character_id = $1 GROUP BY m.media_type`,
    [characterId],
  );
  const trusted = { image: 0, video: 0, audio: 0 };
  let others = 0;
  for (const row of result.rows) {
    trusted[row.media_type] = row.trusted;
    others += row.others;
  }
  return { trusted, others };
}

export interface TermUse { category: string; value: string | null; count: number }

/** How many references use each category, and each value within it. A null value is the category's own total. */
export async function termsInUse(tx: Tx, characterId: string | undefined): Promise<TermUse[]> {
  const result = await tx.query<{ category: string; value: string | null; n: number }>(
    `WITH used AS (
       SELECT t.reference_id, t.category, t.value FROM model_me.ref_tags t
        WHERE $1::text IS NULL OR EXISTS (SELECT 1 FROM model_me.ref_labels l
               WHERE l.workspace_id = t.workspace_id AND l.reference_id = t.reference_id AND l.character_id = $1)
       UNION
       SELECT t.reference_id, t.category, t.value FROM model_me.ref_character_tags t WHERE $1::text IS NULL OR t.character_id = $1
     )
     SELECT category, value, count(DISTINCT reference_id)::int AS n FROM used
      GROUP BY GROUPING SETS ((category), (category, value))
      ORDER BY n DESC, category, value NULLS FIRST`,
    [characterId ?? null],
  );
  return result.rows.map((row) => ({ category: row.category, value: row.value, count: row.n }));
}

// ── Safe retries ───────────────────────────────────────────────────────────────────────────
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The stored file of each of these references. Those that do not exist here are left out. */
export async function filesOf(tx: Tx, referenceIds: string[]): Promise<Map<string, { mediaType: 'image' | 'video' | 'audio'; format: string; sizeBytes: number; sha256: string }>> {
  const result = await tx.query<{ id: string; media_type: 'image' | 'video' | 'audio'; format: string; size_bytes: string; sha256: string }>(
    `SELECT r.id, m.media_type, m.format, m.size_bytes, encode(m.sha256, 'hex') AS sha256
       FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
      WHERE r.id = ANY($1::text[]) AND m.status = 'ready'`,
    [referenceIds],
  );
  return new Map(result.rows.map((row) => [row.id, { mediaType: row.media_type, format: row.format, sizeBytes: Number(row.size_bytes), sha256: row.sha256 }]));
}

/**
 * A key often names what it was for, so only its hash is kept. A caller's key cannot contain '#':
 * the hash of one never looks like another.
 */
const hidden = (mutationKey: string): string => `#${createHash('sha256').update(mutationKey).digest('hex')}`;

/**
 * The write lock of a workspace, held until the transaction ends. `alone` waits for every other write in
 * this workspace, and they wait for it.
 *
 * Whoever waited may have waited behind the press that deletes the workspace (account/close.ts), so it is
 * looked at again with the lock held, in a statement of its own that sees what was committed meanwhile.
 * False when the workspace is not there any more: then nothing may be written in it.
 */
export async function turnIn(tx: Tx, alone = false): Promise<boolean> {
  await tx.query(`SELECT pg_advisory_xact_lock${alone ? '' : '_shared'}(hashtextextended('model_me.writes:' || model_me.current_workspace(), 0))`);
  return (await tx.query('SELECT 1 FROM model_me.workspaces WHERE id = model_me.current_workspace()')).rowCount === 1;
}

/** The same for an agent, which is told that nothing was saved. */
export async function takeTurn(tx: Tx, alone = false): Promise<void> {
  if (!(await turnIn(tx, alone))) throw new OperationError('workspace_deleted');
}

/** The same for a person's own page, which enters the workspace by this. False also for one that is not theirs. */
export async function turnInOwn(tx: Tx, workspaceId: string, alone = false): Promise<boolean> {
  if ((await tx.query('SELECT 1 FROM model_me.workspaces WHERE id = $1 AND owner_user_id = model_me.current_owner()', [workspaceId])).rowCount !== 1) return false;
  await enterWorkspace(tx, workspaceId);
  return turnIn(tx, alone);
}

/**
 * Empties every recorded answer that mentions one of these records: the names, descriptions and tags
 * in it go, and that the call was made stays on record. The version before 0.9.0 kept the callers'
 * keys as they were, so those still there are hashed now, unless the hash is there already.
 */
export async function forgetAnswers(tx: Tx, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.query(
    `DELETE FROM model_me.mutations m WHERE mutation_key NOT LIKE '#%' AND EXISTS (
       SELECT 1 FROM model_me.mutations h WHERE h.agent_id = m.agent_id AND h.operation = m.operation AND h.mutation_key = ${HASHED})`,
  );
  await tx.query(`UPDATE model_me.mutations m SET mutation_key = ${HASHED} WHERE mutation_key NOT LIKE '#%'`);
  await tx.query(`UPDATE model_me.mutations SET result = NULL WHERE result::text ~ $1`, [ids.join('|')]);
}
const HASHED = "'#' || encode(sha256(convert_to(m.mutation_key, 'UTF8')), 'hex')";

/** Empties the answers of reference_correct from before 0.15.0, which held the whole record, for these references. A correction does it, so it goes by an index and not by the text. */
export const FORGET_WORDS = 'UPDATE model_me.mutations SET result = NULL WHERE reference_id = ANY($1)';
export async function forgetWords(tx: Tx, referenceIds: string[]): Promise<void> {
  if (referenceIds.length > 0) await tx.query(FORGET_WORDS, [referenceIds]);
}

/** The caller's key and input, as they are kept. */
export interface Claim { key: string; inputHash: Buffer }

/**
 * Runs a mutation at most once per (agent, operation, mutationKey).
 *
 * The key is claimed inside the same transaction as the change. A second call with the same
 * key waits for the first to commit and then gets its stored result back with replayed=true;
 * if the first failed, its claim was rolled back with it and the retry simply runs. `work`
 * returns `record: false` for an answer that changed nothing (a question back to the caller),
 * which leaves the key free.
 *
 * The caller has taken its turn (takeTurn) already, alone where the call changes records that others are pointing at.
 *
 * An answer that was emptied (forgetAnswers, forgetWords) is not given again: its call did happen, so it is not
 * applied twice either.
 */
export async function once<T>(
  tx: Tx,
  caller: { agentId: string; operation: string; mutationKey: string; input: unknown },
  work: (claim: Claim) => Promise<{ result: object; record: boolean }>,
): Promise<T> {
  const rest: Record<string, unknown> = { ...(caller.input as Record<string, unknown>) };
  delete rest.mutationKey;
  const hash = createHash('sha256').update(canonical(rest)).digest();
  const key = [caller.agentId, caller.operation, hidden(caller.mutationKey)];
  // The version before 0.9.0 kept keys as they were. A call it carried out is still known by its key.
  const claimed = await tx.query(
    `INSERT INTO model_me.mutations (workspace_id, agent_id, operation, mutation_key, input_hash)
     SELECT model_me.current_workspace(), $1, $2, $3, $4
      WHERE NOT EXISTS (SELECT 1 FROM model_me.mutations WHERE agent_id = $1 AND operation = $2 AND mutation_key = $5)
     ON CONFLICT DO NOTHING`,
    [...key, hash, caller.mutationKey],
  );
  if (claimed.rowCount === 0) {
    const earlier = await tx.query<{ input_hash: Buffer; result: object | null }>(
      `SELECT input_hash, result FROM model_me.mutations WHERE agent_id = $1 AND operation = $2 AND mutation_key IN ($3, $4)`,
      [...key, caller.mutationKey],
    );
    const row = earlier.rows[0];
    if (!row?.input_hash.equals(hash)) throw new OperationError('mutation_key_reused');
    if (!row.result) throw new OperationError('already_done');
    return { ...row.result, replayed: true } as T;
  }
  const { result, record } = await work({ key: hidden(caller.mutationKey), inputHash: hash });
  if (record) {
    await tx.query(`UPDATE model_me.mutations SET result = $4 WHERE agent_id = $1 AND operation = $2 AND mutation_key = $3`, [...key, JSON.stringify(result)]);
    return { ...result, replayed: false } as T;
  }
  await tx.query(`DELETE FROM model_me.mutations WHERE agent_id = $1 AND operation = $2 AND mutation_key = $3`, key);
  return result as T;
}
