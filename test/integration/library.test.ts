import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { inWorkspace } from '../../src/db/tx.ts';
import { NO_SUCH_NAME } from '../../src/library/operations.ts';
import { createLogger } from '../../src/logger.ts';
import { correct as correctFor, correction, recordsOf } from '../support/asking.ts';
import type { Corrected } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';

interface Tag { category: string; value: string }
interface Reference {
  referenceId: string; mediaType: string; format: string; width: number | null; height: number | null; durationMs: number | null; sizeBytes: number;
  origin: string; description: string; tags: Tag[]; scene: { sceneId: string; name: string } | null; createdAt: string; version: number;
  characters: { characterId: string; name: string; role: string; tags: Tag[] }[];
}
interface Scene { sceneId: string; name: string; anchorReferenceId: string | null; version: number }
interface Search { characters: { characterId: string; name: string; aliases: string[]; version: number }[]; scenes: { sceneId: string; name: string; anchorReferenceId: string | null; characterIds: string[]; version: number }[]; references: Reference[]; nextCursor: string | null }
interface Saved { outcome: string; reference: Reference; defaultedRoles: string[]; notice: string | null; replayed: boolean }

let service: TestService;
let agent: TestAgent;
let mina: string;
let tom: string;
let rooftop: Scene;
let studio: Scene;
const refs: Record<string, Reference> = {};

const ok = async <T>(name: string, input: unknown = {}): Promise<T> => {
  const response = await agent.op<T>(name, input);
  assert.equal(response.status, 200, `${name}: ${JSON.stringify(response.error)}`);
  return response.result;
};
const define = async (name: string, aliases: string[] = []): Promise<string> =>
  (await ok<{ character: { characterId: string } }>('character_define', { mutationKey: agent.nextKey(), name, aliases })).character.characterId;
/** One file, saved by the call, together with what a search shows of it right after. */
const savedBy = async (who: TestAgent, input: object): Promise<Saved> => {
  const { files, ...answer } = await call<Omit<Saved, 'reference' | 'defaultedRoles'> & { files: { referenceId: string; defaultedRoles: string[] }[] }>(who, 'reference_save', input);
  const [file] = files;
  assert.ok(file && files.length === 1);
  return { ...answer, defaultedRoles: file.defaultedRoles, reference: (await recordsOf<Reference>(who, [file.referenceId]))[0] ?? assert.fail() };
};
const save = async (file: string, input: Record<string, unknown>): Promise<Saved> =>
  savedBy(agent, { mutationKey: agent.nextKey(), ...(await agent.sent(file, input)) });
const search = (input: Record<string, unknown>) => ok<Search>('library_search', input);
const found = async (input: Record<string, unknown>): Promise<string[]> => (await search(input)).references.map((item) => item.description).sort();

before(async () => {
  service = await startTestService();
  const browser = await signIn(service);
  agent = await createAgent(service, browser, await createWorkspace(browser, 'Studio'));
  mina = await define('Mina', ['Mina K.', 'Minnie']);
  tom = await define('Tom');
  rooftop = (await ok<{ scene: Scene }>('scene_define', { mutationKey: agent.nextKey(), name: 'Rooftop at dusk' })).scene;
  studio = (await ok<{ scene: Scene }>('scene_define', { mutationKey: agent.nextKey(), name: 'White studio' })).scene;
  refs.face = (await save('face.jpg', { origin: 'captured', description: 'front portrait', tags: [{ category: 'view', value: 'front' }], characters: [{ characterId: mina, role: 'primary_identity', tags: [{ category: 'hair', value: 'shoulder length' }] }] })).reference;
  refs.side = (await save('side.png', { origin: 'captured', description: 'left profile', tags: [{ category: 'view', value: 'side' }], characters: [{ characterId: mina, role: 'primary_identity' }] })).reference;
  refs.voice = (await save('voice.wav', { origin: 'captured', description: 'reading aloud', characters: [{ characterId: mina, role: 'primary_identity' }] })).reference;
  refs.wide = (await save('still.webp', { origin: 'generated', description: 'wide establishing shot', tags: [{ category: 'lighting', value: 'dusk' }], characters: [{ characterId: mina, role: 'secondary_context', tags: [{ category: 'outfit', value: 'cream dress' }] }], sceneId: rooftop.sceneId })).reference;
  refs.pair = (await save('clip.mp4', {
    origin: 'generated',
    description: 'two people talking',
    tags: [{ category: 'lighting', value: 'dusk' }, { category: 'location', value: 'café terrace' }],
    characters: [{ characterId: mina, tags: [{ category: 'outfit', value: 'cream dress' }] }, { characterId: tom, tags: [{ category: 'outfit', value: 'navy suit' }] }],
    sceneId: rooftop.sceneId,
  })).reference;
  refs.plain = (await save('clip.webm', { origin: 'unknown', description: 'empty studio plate', sceneId: studio.sceneId })).reference;
});
after(async () => { await service.stop(); });

test('search finds a reference by any word on it: name, alias, description, tag category or value, scene, role, origin, media type and format', async () => {
  const all = ['empty studio plate', 'front portrait', 'left profile', 'reading aloud', 'two people talking', 'wide establishing shot'];
  assert.deepEqual(await found({}), all);
  const cases: [string, string[]][] = [
    ['mina', ['front portrait', 'left profile', 'reading aloud', 'two people talking', 'wide establishing shot']], // name, any case
    ['MINNIE', ['front portrait', 'left profile', 'reading aloud', 'two people talking', 'wide establishing shot']], // alias
    ['tom', ['two people talking']],
    ['profile', ['left profile']], // description
    ['outfit', ['two people talking', 'wide establishing shot']], // tag category
    ['navy', ['two people talking']], // a character's tag value
    ['café', ['two people talking']], // a tag about the whole file, with an accent
    ['rooftop', ['two people talking', 'wide establishing shot']], // scene name
    ['primary_identity', ['front portrait', 'left profile', 'reading aloud']], // role
    ['generated', ['two people talking', 'wide establishing shot']], // origin
    ['audio', ['reading aloud']], // media type
    ['webm', ['empty studio plate']], // format
    ['mina cream dusk video', ['two people talking']], // every word must match somewhere
    ['mina navy portrait', []],
    ['zzz', []],
  ];
  for (const [query, expected] of cases) assert.deepEqual(await found({ query }), expected, query);
  // Wildcard characters are ordinary characters.
  assert.deepEqual(await found({ query: '%' }), []);
  assert.deepEqual(await found({ query: '_' }), ['front portrait', 'left profile', 'reading aloud', 'two people talking', 'wide establishing shot'], 'an underscore matches only itself: here, in the role words');
});

test('search filters combine: characters, scene, role, origin, media type and tags on the file or on any character', async () => {
  assert.deepEqual(await found({ characterIds: [mina, tom] }), ['two people talking']);
  assert.deepEqual(await found({ sceneId: rooftop.sceneId }), ['two people talking', 'wide establishing shot']);
  assert.deepEqual(await found({ role: 'primary_identity', mediaType: 'image' }), ['front portrait', 'left profile']);
  assert.deepEqual(await found({ origin: 'unknown' }), ['empty studio plate']);
  assert.deepEqual(await found({ tags: [{ category: 'outfit', value: 'cream dress' }] }), ['two people talking', 'wide establishing shot']);
  assert.deepEqual(await found({ tags: [{ category: 'Outfit', value: 'Cream  Dress' }] }), ['two people talking', 'wide establishing shot'], 'however it is typed');
  assert.deepEqual(await found({ tags: [{ category: 'outfit' }] }), ['two people talking', 'wide establishing shot'], 'any value of a category');
  assert.deepEqual(await found({ tags: [{ category: 'outfit', value: 'navy suit' }, { category: 'lighting', value: 'dusk' }] }), ['two people talking']);
  assert.deepEqual(await found({ query: 'mina', tags: [{ category: 'view', value: 'side' }], origin: 'captured' }), ['left profile']);
  assert.deepEqual(await found({ sceneId: studio.sceneId, characterIds: [mina] }), []);
});

test('a search result carries enough to choose a file without downloading it, and lists matching characters and scenes with ids and versions', async () => {
  const result = await search({ query: 'mina rooftop' });
  const pair = result.references.find((item) => item.referenceId === refs.pair?.referenceId);
  assert.ok(pair);
  assert.deepEqual(
    { ...pair, createdAt: 'x', sizeBytes: 0 },
    {
      referenceId: pair.referenceId,
      mediaType: 'video',
      format: 'mp4',
      width: 160,
      height: 120,
      durationMs: 1000,
      sizeBytes: 0,
      origin: 'generated',
      description: 'two people talking',
      fileName: 'clip.mp4',
      tags: [{ category: 'lighting', value: 'dusk' }, { category: 'location', value: 'café terrace' }],
      characters: [
        { characterId: mina, name: 'Mina', role: 'secondary_context', tags: [{ category: 'outfit', value: 'cream dress' }] },
        { characterId: tom, name: 'Tom', role: 'secondary_context', tags: [{ category: 'outfit', value: 'navy suit' }] },
      ],
      scene: { sceneId: rooftop.sceneId, name: 'Rooftop at dusk' }, projects: [],
      createdAt: 'x',
      version: 1,
    },
  );
  assert.ok(pair.sizeBytes > 0);
  assert.match(pair.createdAt, /^\d{4}-\d\d-\d\dT/);
  // Nothing in a result is a path, a link, a handle or a checksum.
  assert.doesNotMatch(JSON.stringify(result), /mh_|https?:|\/v1\/|blobs|sha256|[0-9a-f]{64}/);
  // Characters and scenes are listed when any word matches their name.
  assert.deepEqual(result.characters, [{ characterId: mina, name: 'Mina', aliases: ['Mina K.', 'Minnie'], version: 1 }]);
  assert.deepEqual(result.scenes, [{ sceneId: rooftop.sceneId, name: 'Rooftop at dusk', anchorReferenceId: null, characterIds: [mina, tom].sort(), version: rooftop.version }]);
  // Newest first, and paged without loss or repetition.
  const everything = (await search({})).references.map((item) => item.referenceId);
  assert.deepEqual(everything, [refs.plain, refs.pair, refs.wide, refs.voice, refs.side, refs.face].map((item) => item?.referenceId));
  const paged: string[] = [];
  let cursor: string | null = null;
  do {
    const page: Search = await search({ limit: 4, ...(cursor === null ? {} : { cursor }) });
    paged.push(...page.references.map((item) => item.referenceId));
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(paged, everything);
  assert.equal((await agent.op('library_search', { cursor: 'not-a-cursor' })).status, 400);
});

test('tags are stored in one spelling, shared tags stay apart from one character’s, and tags_in_use counts both for the workspace or one character', async () => {
  const typed = await save('voice.mp3', {
    origin: 'captured',
    description: 'tag spelling',
    tags: [{ category: '  Lighting ', value: 'DUSK' }, { category: 'lighting', value: 'dusk' }, { category: 'Ｍood', value: 'calm   and  quiet' }],
    characters: [{ characterId: tom, role: 'secondary_context', tags: [{ category: 'OUTFIT', value: ' Navy   Suit ' }] }],
  });
  assert.deepEqual(typed.reference.tags, [{ category: 'lighting', value: 'dusk' }, { category: 'mood', value: 'calm and quiet' }], 'lower case, single spaces, full-width folded, duplicates merged');
  assert.deepEqual(typed.reference.characters[0]?.tags, [{ category: 'outfit', value: 'navy suit' }]);

  const workspace = await ok<{ scope: string; categories: { category: string; count: number; values: { value: string; count: number }[] }[]; truncated: boolean }>('tags_in_use', {});
  assert.equal(workspace.scope, 'workspace');
  const byCategory = new Map(workspace.categories.map((item) => [item.category, item]));
  assert.deepEqual(byCategory.get('outfit'), { category: 'outfit', count: 3, values: [{ value: 'cream dress', count: 2 }, { value: 'navy suit', count: 2 }] });
  assert.deepEqual(byCategory.get('lighting'), { category: 'lighting', count: 3, values: [{ value: 'dusk', count: 3 }] });
  assert.deepEqual(byCategory.get('view')?.values, [{ value: 'front', count: 1 }, { value: 'side', count: 1 }]);
  assert.deepEqual(workspace.categories.map((item) => item.count), [...workspace.categories.map((item) => item.count)].sort((left, right) => right - left), 'most used first');
  assert.equal(workspace.truncated, false);

  // For one character: that character's own tags and the shared tags of files they are in — never another character's.
  const forMina = await ok<typeof workspace>('tags_in_use', { characterId: mina });
  assert.equal(forMina.scope, 'character');
  const minaTerms = new Map(forMina.categories.map((item) => [item.category, item.values]));
  assert.deepEqual(minaTerms.get('outfit'), [{ value: 'cream dress', count: 2 }], 'Tom’s navy suit is not Mina’s, though they share a file');
  assert.deepEqual(minaTerms.get('location'), [{ value: 'café terrace', count: 1 }]);
  assert.equal(minaTerms.has('mood'), false);
  const forTom = await ok<typeof workspace>('tags_in_use', { characterId: tom });
  assert.deepEqual(new Map(forTom.categories.map((item) => [item.category, item.values])).get('outfit'), [{ value: 'navy suit', count: 2 }]);
  assert.equal((await agent.op('tags_in_use', { characterId: 'chr_00000000000000000000000000' })).status, 404);
});

test('a role left out is secondary context whatever the origin, and the answer says so; several primary references are allowed', async () => {
  for (const origin of ['captured', 'unknown', 'generated']) {
    const saved = await save('still.webp', { origin, description: `no role ${origin}`, characters: [{ characterId: mina }, { characterId: tom, role: 'primary_identity' }] });
    assert.deepEqual(saved.reference.characters.map((item) => [item.name, item.role]), [['Mina', 'secondary_context'], ['Tom', 'primary_identity']], origin);
    assert.deepEqual(saved.defaultedRoles, [mina], origin);
    assert.match(saved.notice ?? '', /a role was left out \(defaultedRoles\), the file was saved as secondary_context.*The user decides/, origin);
  }
  const explicit = await save('still.webp', { origin: 'generated', description: 'explicit roles', characters: [{ characterId: mina, role: 'primary_identity' }] });
  assert.deepEqual([explicit.defaultedRoles, explicit.notice], [[], null]);
  assert.equal(explicit.reference.characters[0]?.role, 'primary_identity', 'a generated file can be identity when that is asked for on purpose');
  const inspect = await ok<{ referenceCounts: { primaryIdentity: number; secondaryContext: number } }>('character_inspect', { character: { by: 'id', characterId: mina } });
  assert.ok(inspect.referenceCounts.primaryIdentity >= 4, 'several primary references');
  const none = await save('still.webp', { origin: 'captured', description: 'nobody in it' });
  assert.deepEqual([none.reference.characters, none.defaultedRoles, none.notice], [[], [], null]);
});

test('retrieval: identity per media type, newest first and capped; a continued scene adds its anchor and previous frame; a new shoot adds nothing', async () => {
  interface Retrieved { outcome: string; characters: { characterId: string; name: string; identity: Reference[] }[]; scene: { sceneId: string; anchor: Reference | null; previousFrame: Reference | null; version: number } | null }
  const fresh = await ok<Retrieved>('reference_retrieve', { characters: [{ by: 'name', name: 'minnie' }], intent: { kind: 'new_scene' }, maxIdentityReferencesPerCharacter: 2 });
  assert.equal(fresh.scene, null);
  const identity = fresh.characters[0]?.identity ?? [];
  assert.ok(identity.every((item) => item.characters.some((who) => who.characterId === mina && who.role === 'primary_identity')));
  const perType = (type: string) => identity.filter((item) => item.mediaType === type);
  assert.equal(perType('image').length, 2, 'capped per media type');
  assert.deepEqual(perType('audio').map((item) => item.referenceId), [refs.voice?.referenceId]);
  assert.ok((perType('image')[0]?.createdAt ?? '') >= (perType('image')[1]?.createdAt ?? ''), 'newest first');
  assert.doesNotMatch(JSON.stringify(fresh), /cream dress|navy suit|Rooftop|dusk/, 'nothing from any earlier shoot');

  // No anchor has been set, so continuing returns none: saving five files into the scene did not create one.
  const before = await ok<Retrieved>('reference_retrieve', { characters: [{ by: 'id', characterId: mina }], intent: { kind: 'continue_scene', sceneId: rooftop.sceneId } });
  assert.deepEqual([before.scene?.anchor, before.scene?.previousFrame?.referenceId, before.scene?.version], [null, refs.pair?.referenceId, rooftop.version]);

  const anchored = await ok<{ scene: Scene }>('scene_anchor_set', { sceneId: rooftop.sceneId, expectedVersion: before.scene?.version, mutationKey: agent.nextKey(), referenceId: refs.wide?.referenceId });
  assert.deepEqual([anchored.scene.anchorReferenceId, anchored.scene.version], [refs.wide?.referenceId, rooftop.version + 1]);
  const later = await save('still.webp', { origin: 'generated', description: 'later rooftop frame', characters: [{ characterId: mina }], sceneId: rooftop.sceneId });
  const after = await ok<Retrieved>('reference_retrieve', { characters: [{ by: 'id', characterId: mina }, { by: 'name', name: 'Tom' }], intent: { kind: 'continue_scene', sceneId: rooftop.sceneId } });
  assert.deepEqual(after.characters.map((item) => item.name), ['Mina', 'Tom']);
  assert.ok(after.scene);
  assert.equal(after.scene.anchor?.referenceId, refs.wide?.referenceId, 'saving a newer frame did not move the anchor');
  assert.equal(after.scene.previousFrame?.referenceId, later.reference.referenceId, 'the previous frame is the newest saved in the scene');
  assert.equal(after.scene.version, anchored.scene.version, 'and saving did not change the scene');

  // An anchor is any reference of the workspace, chosen on purpose; it can be cleared; it needs the version from a read.
  const stale = await agent.op('scene_anchor_set', { sceneId: rooftop.sceneId, expectedVersion: rooftop.version, mutationKey: agent.nextKey(), referenceId: null });
  assert.deepEqual([stale.status, stale.error.code], [409, 'version_conflict']);
  assert.equal((await agent.op('scene_anchor_set', { sceneId: rooftop.sceneId, expectedVersion: after.scene.version, mutationKey: agent.nextKey(), referenceId: 'ref_00000000000000000000000000' })).status, 404);
  assert.equal((await agent.op('scene_anchor_set', { sceneId: rooftop.sceneId, mutationKey: agent.nextKey(), referenceId: null })).status, 400, 'a version is required');
  const cleared = await ok<{ scene: Scene }>('scene_anchor_set', { sceneId: rooftop.sceneId, expectedVersion: after.scene.version, mutationKey: agent.nextKey(), referenceId: null });
  assert.equal(cleared.scene.anchorReferenceId, null);
  assert.equal((await agent.op('reference_retrieve', { characters: [{ by: 'id', characterId: mina }], intent: { kind: 'continue_scene', sceneId: 'scn_00000000000000000000000000' } })).status, 404);
});

test('names that are taken or ambiguous are never resolved by the service', async () => {
  const again = await ok<{ outcome: string; question: string; candidates: { characterId: string }[] }>('character_define', { mutationKey: agent.nextKey(), name: 'mina' });
  assert.equal(again.outcome, 'needs_disambiguation');
  assert.deepEqual(again.candidates.map((item) => item.characterId), [mina]);
  assert.match(again.question, /Mina/i);
  const viaAlias = await ok<{ outcome: string }>('character_define', { mutationKey: agent.nextKey(), name: 'Minnie' });
  assert.equal(viaAlias.outcome, 'needs_disambiguation', 'an alias counts as taken too');
  const second = await ok<{ outcome: string; character: { characterId: string } }>('character_define', { mutationKey: agent.nextKey(), name: 'Mina', aliases: ['Mina Park'], confirmDistinct: true });
  assert.equal(second.outcome, 'created');

  for (const [operation, input] of [
    ['character_inspect', { character: { by: 'name', name: 'MINA' } }],
    ['reference_retrieve', { characters: [{ by: 'name', name: 'Mina' }], intent: { kind: 'new_scene' } }],
  ] as const) {
    const asked = await ok<{ outcome: string; candidates: { characterId: string }[] }>(operation, input);
    assert.equal(asked.outcome, 'needs_disambiguation', operation);
    assert.deepEqual(asked.candidates.map((item) => item.characterId).sort(), [mina, second.character.characterId].sort(), operation);
  }
  assert.deepEqual(await ok('character_inspect', { character: { by: 'name', name: 'Nobody' } }), { outcome: 'not_found', nextStep: NO_SUCH_NAME });
  assert.deepEqual(await ok('reference_retrieve', { characters: [{ by: 'name', name: 'Nobody' }, { by: 'name', name: 'Tom' }], intent: { kind: 'new_scene' } }), { outcome: 'not_found', missing: ['Nobody'], nextStep: NO_SUCH_NAME });
  const byId = await ok<{ outcome: string; character: { name: string }; scenes: { name: string; anchorReferenceId: string | null }[] }>('character_inspect', { character: { by: 'id', characterId: mina } });
  assert.deepEqual([byId.outcome, byId.character.name, byId.scenes.map((item) => item.name)], ['found', 'Mina', ['Rooftop at dusk']]);
  // Writes take ids only: a name where an id belongs is invalid input, not a lookup.
  assert.equal((await agent.op('reference_save', { mutationKey: agent.nextKey(), ...(await agent.sent('still.webp', { characters: [{ characterId: 'Mina' }] })) })).status, 400);
});

test('corrections patch: what is named changes, everything else stays, the id and the file stay, and the version goes up by one', async () => {
  const original = refs.pair;
  assert.ok(original);
  const bytesBefore = Buffer.from(await (await agent.download(original.referenceId)).arrayBuffer());
  const mediaBefore = await service.database.query('SELECT media_id FROM model_me.refs WHERE id = $1', [original.referenceId]);
  const attempt = (input: Record<string, unknown>) => agent.op<Corrected<Reference>>('reference_correct', { mutationKey: agent.nextKey(), files: [{ referenceId: original.referenceId, ...input }] });
  const correct = async (input: Record<string, unknown>) => {
    const answer = await attempt(input);
    assert.equal(answer.status, 200, JSON.stringify(answer.error));
    const [reference = assert.fail()] = await recordsOf<Reference>(agent, [original.referenceId]);
    assert.deepEqual([answer.result.outcome, answer.result.files], ['corrected', [{ referenceId: original.referenceId, version: reference.version }]]);
    return { result: { reference } };
  };

  // 1. One character's tag and role; the other character and the file's own tags are untouched.
  const first = await correct({ expectedVersion: 1, characters: { set: [{ characterId: tom, role: 'primary_identity', tags: { add: [{ category: 'outfit', value: 'Grey Suit' }], remove: [{ category: 'outfit', value: 'navy suit' }] } }] } });
  assert.deepEqual(first.result.reference, {
    ...original,
    characters: [original.characters[0], { characterId: tom, name: 'Tom', role: 'primary_identity', tags: [{ category: 'outfit', value: 'grey suit' }] }],
    version: 2,
  });
  // 2. Description and the file's tags only.
  const second = await correct({ expectedVersion: 2, description: 'two people talking on the terrace', tags: { add: [{ category: 'time', value: 'evening' }], remove: [{ category: 'lighting', value: 'dusk' }, { category: 'never', value: 'there' }] } });
  assert.deepEqual(second.result.reference.tags, [{ category: 'location', value: 'café terrace' }, { category: 'time', value: 'evening' }]);
  assert.deepEqual(second.result.reference.characters, first.result.reference.characters, 'characters untouched');
  assert.equal(second.result.reference.version, 3);
  // 3. A role alone keeps that character's tags; a character new to the reference is secondary unless told otherwise.
  const extra = await define('Ines');
  const third = await correct({ expectedVersion: 3, characters: { set: [{ characterId: mina, role: 'primary_identity' }, { characterId: extra }] } });
  assert.deepEqual(third.result.reference.characters.map((item) => [item.name, item.role, item.tags.length]), [['Mina', 'primary_identity', 1], ['Tom', 'primary_identity', 1], ['Ines', 'secondary_context', 0]]);
  // 4. Removing a character takes their tags with them; moving out of the scene; changing origin.
  const fourth = await correct({ expectedVersion: 4, characters: { remove: [tom] }, sceneId: null, origin: 'captured' });
  assert.deepEqual(fourth.result.reference.characters.map((item) => item.name), ['Mina', 'Ines']);
  assert.deepEqual([fourth.result.reference.scene, fourth.result.reference.origin, fourth.result.reference.version], [null, 'captured', 5]);
  assert.deepEqual(await found({ query: 'grey' }), [], 'the removed character’s tag is gone with them');
  const fifth = await correct({ expectedVersion: 5, sceneId: studio.sceneId });
  assert.deepEqual(fifth.result.reference.scene, { sceneId: studio.sceneId, name: 'White studio' });

  // The id, the creation time and the file never changed.
  assert.deepEqual([fifth.result.reference.referenceId, fifth.result.reference.createdAt, fifth.result.reference.sizeBytes], [original.referenceId, original.createdAt, original.sizeBytes]);
  assert.deepEqual(await service.database.query('SELECT media_id FROM model_me.refs WHERE id = $1', [original.referenceId]), mediaBefore);
  assert.deepEqual(Buffer.from(await (await agent.download(original.referenceId)).arrayBuffer()), bytesBefore);

  // Refusals change nothing.
  const stale = await attempt({ expectedVersion: 2, description: 'stale' });
  assert.deepEqual([stale.status, stale.result.outcome, stale.result.files, stale.result.notCorrected], [200, 'changed_meanwhile', [], [fifth.result.reference]]);
  assert.equal((await attempt({ description: 'no version' })).status, 400);
  assert.equal((await attempt({ expectedVersion: 6, characters: { set: [{ characterId: 'chr_00000000000000000000000000' }] } })).status, 404);
  assert.equal((await attempt({ expectedVersion: 6, sceneId: 'scn_00000000000000000000000000' })).status, 404);
  assert.equal((await attempt({ expectedVersion: 6, characters: { set: [{ characterId: mina }], remove: [mina] } })).status, 400, 'the same character cannot be set and removed');
  assert.equal((await agent.op('reference_correct', correction(agent, { referenceId: 'ref_00000000000000000000000000', version: 1 }, { description: 'x' }))).status, 404);
  const current = (await search({ query: 'terrace' })).references[0];
  assert.deepEqual([current?.version, current?.description], [6, 'two people talking on the terrace']);
});

test('a retried mutation replays its first result and applies nothing twice; a reused key with other input is refused', async () => {
  const input = { mutationKey: 'retry:define:0001', name: 'Retry Person' };
  const first = await ok<{ outcome: string; character: { characterId: string }; replayed: boolean }>('character_define', input);
  const again = await ok<typeof first>('character_define', input);
  assert.deepEqual([first.replayed, again.replayed], [false, true]);
  assert.deepEqual({ ...again, replayed: false }, first);
  assert.equal((await search({ query: 'retry' })).characters.length, 1, 'one character, not two');
  // Field order and defaults do not make it a different request.
  assert.equal((await ok<typeof first>('character_define', { name: 'Retry Person', aliases: [], confirmDistinct: false, mutationKey: 'retry:define:0001' })).replayed, true);
  const reused = await agent.op('character_define', { ...input, name: 'Someone Else' });
  assert.deepEqual([reused.status, reused.error.code], [409, 'mutation_key_reused']);

  // A save: the retry returns the same reference and does not take the file twice.
  const save1 = { mutationKey: 'retry:save:000001', ...(await agent.sent('still.webp', { description: 'saved once' })) };
  const saved = await savedBy(agent, save1);
  const replayed = await savedBy(agent, save1);
  assert.deepEqual([replayed.replayed, replayed.reference], [true, saved.reference]);
  assert.deepEqual(await found({ query: 'saved once' }), ['saved once']);
  // A correction: the retry does not bump the version again, even though the record has since moved on.
  const { referenceId } = saved.reference;
  const patch = correction(agent, { referenceId, version: 1 }, { description: 'saved once, corrected' }, 'retry:correct:0001');
  const corrected = await ok<Corrected>('reference_correct', patch);
  assert.deepEqual(corrected, { outcome: 'corrected', files: [{ referenceId, version: 2 }], replayed: false });
  assert.deepEqual(await ok('reference_correct', patch), { ...corrected, replayed: true });
  // A refused attempt leaves its key free: the same key works once the cause is fixed.
  const refused = await agent.op('reference_correct', correction(agent, { referenceId, version: 2 }, { sceneId: 'scn_00000000000000000000000000' }, 'retry:correct:0002'));
  assert.equal(refused.error.code, 'not_found');
  assert.equal((await agent.op('reference_correct', correction(agent, { referenceId, version: 2 }, { description: 'x' }, 'retry:correct:0002'))).status, 200);
  // Keys belong to the caller and the operation: the same text elsewhere is a different key.
  assert.equal((await ok<{ replayed: boolean }>('scene_define', { mutationKey: 'retry:define:0001', name: 'Other operation' })).replayed, false);
  assert.equal((await agent.op('character_define', { name: 'No key' })).status, 400, 'a mutation key is required');
});

test('both transports reach the same handlers: an MCP client with the key gets the same answers, and input is validated the same way', async () => {
  const client = new Client({ name: 'library-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${agent.key}` } } }));
  try {
    const viaMcp = await client.callTool({ name: 'library_search', arguments: { query: 'profile' } });
    assert.deepEqual(viaMcp.structuredContent, await search({ query: 'profile' }));
    const tools = (await client.listTools()).tools;
    const readOnly = tools.filter((tool) => tool.annotations?.readOnlyHint === true).map((tool) => tool.name).sort();
    assert.deepEqual(readOnly, ['character_inspect', 'download_prepare', 'library_export', 'library_search', 'reference_retrieve', 'service_status', 'tags_in_use']);
    const invalidMcp = await client.callTool({ name: 'library_search', arguments: { limit: 500, nonsense: true } });
    const invalidRest = await agent.op('library_search', { limit: 500, nonsense: true });
    const mcpError = (JSON.parse((invalidMcp.content as { text: string }[])[0]?.text ?? '{}') as { error: unknown }).error;
    assert.deepEqual(mcpError, invalidRest.error);
    assert.equal(invalidRest.status, 400);
    const status = await client.callTool({ name: 'service_status', arguments: {} });
    assert.deepEqual([(status.structuredContent as { authenticated: boolean }).authenticated, (status.structuredContent as { scopes: string[] }).scopes], [true, ['library:read', 'library:write']]);
  } finally {
    await client.close();
  }
});

test('nothing an agent supplies reaches the log: names, descriptions, tags and mutation keys stay out', () => {
  const log = service.logs.join('');
  assert.match(log, /"operation":"reference_save"/);
  assert.match(log, /"operation":"library_search"/);
  assert.doesNotMatch(log, /mina|minnie|tom\b|ines|rooftop|studio|portrait|profile|terrace|cream|navy|grey|dusk|outfit|lighting|retry:|saved once|café/i);
});

const lone = async (name: string): Promise<TestAgent> => {
  const browser = await signIn(service);
  return createAgent(service, browser, await createWorkspace(browser, name));
};
const call = async <T>(who: TestAgent, name: string, input: unknown): Promise<T> => {
  const response = await who.op<T>(name, input);
  assert.equal(response.status, 200, `${name}: ${JSON.stringify(response.error)}`);
  return response.result;
};
interface Asked { outcome: string; character: { characterId: string }; candidates: { characterId: string }[]; candidateCount: number; question: string }
const defineAs = (who: TestAgent, name: string, extra: object = {}) => call<Asked>(who, 'character_define', { mutationKey: who.nextKey(), name, ...extra });

test('a new shoot prefers a likeness that belongs to no scene, and marks one that comes from an earlier shoot', async () => {
  const who = await lone('Identity');
  const character = (await defineAs(who, 'Mina')).character.characterId;
  const paris = (await call<{ scene: Scene }>(who, 'scene_define', { mutationKey: who.nextKey(), name: 'Paris' })).scene.sceneId;
  const add = async (file: string, description: string, sceneId?: string): Promise<void> => {
    await call(who, 'reference_save', {
      mutationKey: who.nextKey(),
      ...(await who.sent(file, { description, ...(sceneId ? { sceneId } : {}), characters: [{ characterId: character, role: 'primary_identity', tags: sceneId ? [{ category: 'outfit', value: 'red coat' }] : [] }] })),
    });
  };
  type Identity = Reference & { fromEarlierShoot: boolean; usage: string };
  const identity = async (intent: object, max: number): Promise<Identity[]> =>
    (await call<{ characters: { identity: Identity[] }[] }>(who, 'reference_retrieve', { characters: [{ by: 'id', characterId: character }], intent, maxIdentityReferencesPerCharacter: max })).characters[0]?.identity ?? [];
  await add('face.jpg', 'plain face');
  await add('side.png', 'paris photo', paris);
  await add('voice.wav', 'voice in paris', paris);

  const one = await identity({ kind: 'new_scene' }, 1);
  assert.deepEqual(one.map((item) => [item.description, item.fromEarlierShoot]), [['plain face', false], ['voice in paris', true]], 'per media type');
  const two = await identity({ kind: 'new_scene' }, 2);
  assert.deepEqual(two.map((item) => item.description), ['plain face', 'voice in paris', 'paris photo']);
  const coat = two[2];
  assert.equal(coat?.fromEarlierShoot, true);
  assert.match(coat.usage, /only for who this character is.*outfit, accessories, setting, lighting or mood/);
  assert.deepEqual(coat.characters[0]?.tags, [{ category: 'outfit', value: 'red coat' }], 'what to leave out stays visible');
  assert.match(two[0]?.usage ?? '', /^Use it only for who this character is/, 'every trusted file says what it is for');
  // Continuing a scene chooses as before, newest first, and its own references are not from an earlier shoot.
  const continued = await identity({ kind: 'continue_scene', sceneId: paris }, 1);
  assert.deepEqual(continued.map((item) => [item.description, item.fromEarlierShoot]), [['voice in paris', false], ['paris photo', false]]);
});

test('a name is found by its own spelling, in any case and however its accents are encoded, and is shown as it was typed', async () => {
  const who = await lone('Names');
  const composed = 'Zo\u00eb';
  const separate = 'Zoe\u0308';
  for (const [name, others] of [['İpek', ['ipek', 'İPEK']], ['ΝΙΚΟΣ', ['νικος', 'Νικοσ']], [composed, [separate, 'ZOE\u0308', 'zo\u00eb']], ['Straße', ['STRAßE']]] as const) {
    const { characterId } = (await defineAs(who, name)).character;
    for (const typed of [name, ...others]) {
      const inspected = await call<{ outcome: string; character: { characterId: string; name: string } }>(who, 'character_inspect', { character: { by: 'name', name: typed } });
      assert.deepEqual([inspected.outcome, inspected.character.characterId, inspected.character.name], ['found', characterId, name], typed);
      assert.equal((await defineAs(who, typed)).outcome, 'needs_disambiguation', typed);
      assert.deepEqual((await call<Search>(who, 'library_search', { query: typed })).characters.map((item) => item.characterId), [characterId], typed);
    }
  }
  const aliased = await call<{ character: { aliases: string[] } }>(who, 'character_define', { mutationKey: who.nextKey(), name: 'Ada', aliases: ['ADA', 'Ădele', 'ădele', 'Countess'] });
  assert.deepEqual(aliased.character.aliases, ['Ădele', 'Countess']);

  const saved = await savedBy(who, { mutationKey: who.nextKey(), ...(await who.sent('face.jpg', { tags: [{ category: 'Place', value: 'İzmir  ΟΔΟΣ' }] })) });
  for (const value of ['İzmir ΟΔΟΣ', 'izmir οδος', saved.reference.tags[0]?.value ?? '']) {
    assert.equal((await call<Search>(who, 'library_search', { tags: [{ category: 'place', value }] })).references.length, 1, value);
    assert.equal((await call<Search>(who, 'library_search', { query: value })).references.length, 1, value);
  }
  assert.deepEqual((await correctFor(who, saved.reference, { tags: { remove: [{ category: 'PLACE', value: 'İZMİR οδος' }] } })).tags, []);
});

test('a read answers from one moment: a correction made while it runs is either all in the answer or not in it', async () => {
  const who = await lone('Snapshot');
  const character = (await defineAs(who, 'Mina')).character.characterId;
  const { referenceId } = (await savedBy(who, { mutationKey: who.nextKey(), ...(await who.sent('face.jpg', { characters: [{ characterId: character, role: 'primary_identity' }] })) })).reference;
  const holder = new pg.Client({ connectionString: service.database.connectionString });
  await holder.connect();
  try {
    // The read chooses its references, then waits here for the scenes table to load them.
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE model_me.scenes IN ACCESS EXCLUSIVE MODE');
    const reading = call<{ characters: { identity: Reference[] }[] }>(who, 'reference_retrieve', { characters: [{ by: 'id', characterId: character }], intent: { kind: 'new_scene' } });
    for (let waiting = 0; waiting === 0;) {
      waiting = (await service.database.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = 'model_me.scenes'::regclass"))[0]?.n ?? 0;
    }
    await service.database.query("UPDATE model_me.ref_labels SET role = 'secondary_context' WHERE reference_id = $1", [referenceId]);
    await service.database.query('UPDATE model_me.refs SET version = 2 WHERE id = $1', [referenceId]);
    await holder.query('COMMIT');
    const [item] = (await reading).characters[0]?.identity ?? [];
    assert.deepEqual([item?.version, item?.characters[0]?.role], [1, 'primary_identity']);
  } finally {
    await holder.end();
  }
});

test('agents defining the same name at the same moment: one creates it and the others are asked, also when it is an alias', async () => {
  const who = await lone('Same time');
  const results = await Promise.all([
    ...Array.from({ length: 4 }, () => defineAs(who, 'Robin')),
    ...Array.from({ length: 4 }, (_unused, index) => defineAs(who, `Robin ${index}`, { aliases: ['ROBIN'] })),
  ]);
  assert.deepEqual(results.map((item) => item.outcome).sort(), ['created', ...Array<string>(7).fill('needs_disambiguation')]);
  assert.equal((await defineAs(who, 'Robin', { confirmDistinct: true })).outcome, 'created');
});

test('an agent can always tell that more characters or scenes match than it was shown, and can reach them all', async () => {
  const who = await lone('Many');
  const { characterId } = (await defineAs(who, 'Sam')).character;
  await defineAs(who, 'Sam', { confirmDistinct: true });
  const both = await call<Search>(who, 'library_search', { query: 'sam', limit: 1 });
  assert.equal(both.characters.length, 2, 'limit counts references only');

  await service.database.query("INSERT INTO model_me.characters (workspace_id, id, name) SELECT $1, 'chr_' || lpad(n::text, 26, '0'), 'Sam' FROM generate_series(1, 58) n", [who.workspaceId]);
  await service.database.query("INSERT INTO model_me.scenes (workspace_id, id, name) SELECT $1, 'scn_' || lpad(n::text, 26, '0'), 'Sam at sea' FROM generate_series(1, 60) n", [who.workspaceId]);
  const seen = { characters: new Set<string>(), scenes: new Set<string>() };
  type Page = Search & { nextCharacterCursor: string | null; nextSceneCursor: string | null };
  let page = await call<Page>(who, 'library_search', { query: 'sam' });
  assert.ok(page.nextCharacterCursor !== null && page.nextSceneCursor !== null);
  for (const item of page.characters) seen.characters.add(item.characterId);
  for (const item of page.scenes) seen.scenes.add(item.sceneId);
  page = await call<Page>(who, 'library_search', { query: 'sam', characterCursor: page.nextCharacterCursor, sceneCursor: page.nextSceneCursor });
  for (const item of page.characters) seen.characters.add(item.characterId);
  for (const item of page.scenes) seen.scenes.add(item.sceneId);
  assert.deepEqual([page.nextCharacterCursor, page.nextSceneCursor, seen.characters.size, seen.scenes.size], [null, null, 60, 60]);

  for (const asked of [await defineAs(who, 'Sam'), await call<Asked>(who, 'character_inspect', { character: { by: 'name', name: 'sam' } })]) {
    assert.deepEqual([asked.outcome, asked.candidates.length, asked.candidateCount], ['needs_disambiguation', 20, 60]);
    assert.match(asked.question, /60 match; the first 20 are listed\. library_search/);
  }
  await service.database.query("INSERT INTO model_me.media (workspace_id, id, status, media_type, format, size_bytes, sha256, completed_at, created_by) SELECT $1, 'mh_' || lpad(n::text, 24, '0'), 'ready', 'image', 'jpeg', 1, sha256('x'), now(), 'x' FROM generate_series(1, 201) n", [who.workspaceId]);
  await service.database.query("INSERT INTO model_me.scenes (workspace_id, id, name) SELECT $1, 'scn_' || lpad((1000 + n)::text, 26, '0'), 'x' FROM generate_series(1, 201) n", [who.workspaceId]);
  await service.database.query("INSERT INTO model_me.refs (workspace_id, id, media_id, origin, scene_id, created_by) SELECT $1, 'ref_' || lpad(n::text, 26, '0'), 'mh_' || lpad(n::text, 24, '0'), 'captured', 'scn_' || lpad((1000 + n)::text, 26, '0'), 'x' FROM generate_series(1, 201) n", [who.workspaceId]);
  await service.database.query("INSERT INTO model_me.ref_labels (workspace_id, reference_id, character_id, role) SELECT workspace_id, id, $2, 'secondary_context' FROM model_me.refs WHERE workspace_id = $1", [who.workspaceId, characterId]);
  const inspected = await call<{ scenes: unknown[]; moreScenes: boolean }>(who, 'character_inspect', { character: { by: 'id', characterId } });
  assert.deepEqual([inspected.scenes.length, inspected.moreScenes], [200, true]);
});

test('every word of a query counts, and a made up cursor is the caller’s mistake', async () => {
  const words = 'mina front portrait captured image jpeg view shoulder length hair primary identity';
  assert.deepEqual(await found({ query: words }), ['front portrait']);
  assert.deepEqual(await found({ query: `${words} zzz` }), []);
  for (const position of [['2026-99-99 99:99:99+00', 'ref_00000000000000000000000000'], ['99999999999999999999', 'ref_00000000000000000000000000'], ['1', 'chr_x'], 7]) {
    const cursor = Buffer.from(JSON.stringify(position)).toString('base64url');
    for (const field of ['cursor', 'characterCursor', 'sceneCursor']) {
      const refused = await agent.op('library_search', { [field]: cursor });
      assert.deepEqual([refused.status, refused.error.code, refused.error.issues?.[0]?.path], [400, 'invalid_input', field]);
    }
  }
  assert.equal((await agent.op('library_search', { cursor: Buffer.from('["9999999999999999","ref_00000000000000000000000000"]').toString('base64url') })).status, 200);
});

test('a correction that names no change is refused and does not raise the version', async () => {
  const saved = (await save('face.jpg', { origin: 'captured', description: 'untouched' })).reference;
  for (const nothing of [{}, { tags: { add: [], remove: [] } }, { characters: { set: [], remove: [] } }]) {
    const refused = await agent.op('reference_correct', correction(agent, saved, nothing));
    assert.deepEqual([refused.status, refused.error.code, refused.error.issues?.[0]?.path], [400, 'invalid_input', 'files.0']);
  }
  assert.equal((await search({ query: 'untouched' })).references[0]?.version, saved.version);
});

test('a statement over its time limit and a deadlock are retryable failures, not internal ones', async () => {
  const slow = await startTestService({ DB_STATEMENT_TIMEOUT_MS: '300' });
  const holder = new pg.Client({ connectionString: slow.database.connectionString });
  await holder.connect();
  const pool = createPool(loadSetupConfig({ APP_DATABASE_URL: slow.appUrl }).database, createLogger('error', () => undefined));
  try {
    const browser = await signIn(slow);
    const who = await createAgent(slow, browser, await createWorkspace(browser, 'A'));
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE model_me.characters IN ACCESS EXCLUSIVE MODE');
    const response = await fetch(`${slow.baseUrl}/v1/ops/library_search`, { method: 'POST', headers: { authorization: `Bearer ${who.key}`, 'content-type': 'application/json' }, body: '{}' });
    await holder.query('ROLLBACK');
    const { error } = (await response.json()) as { error: { code: string; retryable: boolean } };
    assert.deepEqual([response.status, error.code, error.retryable, response.headers.get('retry-after')], [503, 'service_unavailable', true, '5']);
    assert.match(slow.logs.join(''), /"event":"operation.service_unavailable".*"operation":"library_search".*"sqlState":"57014"/);
    for (const code of ['40P01', '40001']) {
      await assert.rejects(inWorkspace(pool, who.workspaceId, (tx) => tx.query(`DO $$ BEGIN RAISE EXCEPTION 'x' USING ERRCODE = '${code}'; END $$`)), { code: 'service_unavailable' });
    }
  } finally {
    await holder.end();
    await pool.end();
    await slow.stop();
  }
});
