import type { TestDatabase } from './postgres.ts';

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';
const WORDS = 'mina stands under a paper lantern beside the window and looks past camera while rain runs down glass behind her soft light from left warm skin quiet street wet stone green coat silver ring hands in pockets half smile shallow focus grain blue hour neon sign reflected puddle bicycle leaning wall steam rising cup morning train platform empty bench scarf wind hair across face'.split(' ');
const TAGS = { shot: ['close-up', 'half body', 'full body', 'wide'], lighting: ['golden hour', 'neon', 'overcast', 'studio'], location: ['rooftop', 'kitchen', 'station', 'gallery', 'harbour'], mood: ['calm', 'tense', 'playful'], outfit: ['cream dress', 'green coat', 'black suit', 'denim jacket'], view: ['front', 'left profile', 'right profile', 'back'] };

/** The same numbers in every run. */
function numbers(): (below: number) => number {
  let state = 20_261_229;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

/**
 * Writes `count` files into a library, each with two characters, a scene, a description of about 200 letters and eight tags,
 * straight into the tables: a library as large as the board has to be quick with, without sending a file.
 */
export async function writeManyFiles(database: TestDatabase, workspaceId: string, people: [string, string], sceneId: string, count: number): Promise<void> {
  const next = numbers();
  const id = (at: number): string => `01kde${at.toString().padStart(5, '0')}${Array.from({ length: 16 }, () => CROCKFORD.charAt(next(32))).join('')}`;
  const pick = (from: readonly string[]): string => from[next(from.length)] ?? '';
  const files = Array.from({ length: count }, (_, at) => {
    const words: string[] = [];
    while (words.join(' ').length < 195) words.push(pick(WORDS));
    const tag = (category: keyof typeof TAGS) => ({ category, value: pick(TAGS[category]) });
    return {
      ref: `ref_${id(at)}`, media: `mh_${id(at)}`, at, description: words.join(' '), file_name: `IMG_${2_000 + at}.HEIC`, width: 1_000 + next(3_000), height: 1_000 + next(3_000),
      size: 100_000 + next(8_000_000), colour: next(16_777_216), hue: next(360), tags: [tag('shot'), tag('lighting'), tag('location'), tag('mood')], worn: people.map((person) => ({ person, tags: [tag('outfit'), tag('view')] })),
    };
  });
  const given = `jsonb_to_recordset($2::jsonb) AS f(ref text, media text, at int, description text, file_name text, width int, height int, size bigint, colour int, hue int, tags jsonb, worn jsonb)`;
  const write = (sql: string, more: unknown[] = []) => database.query(sql, [workspaceId, JSON.stringify(files), ...more]);
  await write(`INSERT INTO model_me.media (workspace_id, id, status, media_type, format, size_bytes, sha256, width, height, created_by, completed_at, picture, colour, hue)
    SELECT $1, media, 'ready', 'image', 'jpeg', size, sha256(media::bytea), width, height, 'agt', now(), 'made', colour, hue FROM ${given}`);
  await write(`INSERT INTO model_me.refs (workspace_id, id, media_id, origin, description, file_name, scene_id, created_by, created_at)
    SELECT $1, ref, media, 'captured', description, file_name, $3, 'agt', now() - at * interval '1 minute' FROM ${given}`, [sceneId]);
  await write(`INSERT INTO model_me.ref_labels (workspace_id, reference_id, character_id, role) SELECT $1, ref, w->>'person', 'primary_identity' FROM ${given}, jsonb_array_elements(worn) w`);
  await write(`INSERT INTO model_me.ref_tags (workspace_id, reference_id, category, value) SELECT $1, ref, t->>'category', t->>'value' FROM ${given}, jsonb_array_elements(tags) t`);
  await write(`INSERT INTO model_me.ref_character_tags (workspace_id, reference_id, character_id, category, value)
    SELECT $1, ref, w->>'person', t->>'category', t->>'value' FROM ${given}, jsonb_array_elements(worn) w, jsonb_array_elements(w->'tags') t`);
}
