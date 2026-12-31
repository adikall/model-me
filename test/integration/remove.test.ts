import assert from 'node:assert/strict';
import { chmod, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type pg from 'pg';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { inWorkspace } from '../../src/db/tx.ts';
import { FORGET_WORDS } from '../../src/library/store.ts';
import { createLogger } from '../../src/logger.ts';
import { sweepAbandonedUploads } from '../../src/media/routes.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import { deleteForGood, showRemoval } from '../../src/library/removal.ts';
import { approvalIn, correct as correctFile, correction, define, find, ok, pressed, refusal, removeFor, save, saveCall as savedBy, shoot, viaMcp } from '../support/asking.ts';
import type { Corrected, Named, Removed, Saved, Shoot, Waiting } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** library_remove (AGE-169): only on purpose, all or nothing, and then really gone. */
let service: TestService;
let browser: Browser;
let pool: pg.Pool;
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
});
after(async () => {
  await pool.end();
  await service.stop();
});

interface Remain { outcome: 'files_remain'; fileCount: number; filesWithOthersToo: number; nextStep: string }
const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const files = (...references: Pick<Saved, 'referenceId' | 'version'>[]) => ({ references: references.map(({ referenceId, version }) => ({ referenceId, expectedVersion: version })) });
const person = ({ characterId, version }: Named, keepFiles?: boolean) => ({ characters: [{ characterId, expectedVersion: version }], ...(keepFiles === undefined ? {} : { keepFiles }) });
const scene = ({ sceneId, version }: Shoot, keepFiles?: boolean) => ({ scenes: [{ sceneId, expectedVersion: version }], ...(keepFiles === undefined ? {} : { keepFiles }) });
const ask = <T = Waiting>(who: TestAgent, wish: object, mutationKey = who.nextKey()): Promise<T> => ok<T>(who, 'library_remove', { ...wish, mutationKey });
const remove = (who: TestAgent, wish: object, mutationKey = who.nextKey()): Promise<Removed> => removeFor(browser, who, wish, mutationKey);
const refused = (who: TestAgent, wish: object) => refusal(who, 'library_remove', { ...wish, mutationKey: who.nextKey() });
const none = { references: [], characters: [], scenes: [] };
const current = async (who: TestAgent, id: string): Promise<Saved> => {
  const found = (await find(who, { limit: 50 })).references.find((item) => item.referenceId === id);
  assert.ok(found, `${id} should still be there`);
  return found;
};
const everyName = (who: TestAgent): Promise<string[]> => readdir(join(service.mediaRoot, 'blobs', who.workspaceId));
/** The files themselves. Beside each lie the small pictures made from it (decision 0023). */
const stored = async (who: TestAgent): Promise<string[]> => (await everyName(who)).filter((name) => !name.includes('.'));
/** The stored files go right after the answer, not before it, and their small pictures with them. */
const storedSoon = async (who: TestAgent, count: number): Promise<void> => {
  const orphans = async (): Promise<string[]> => {
    const names = await everyName(who);
    return names.filter((name) => !names.includes(name.split('.')[0] ?? ''));
  };
  for (let tries = 0; tries < 100 && ((await stored(who)).length !== count || (await orphans()).length > 0); tries += 1) await wait(20);
  assert.deepEqual([(await stored(who)).length, await orphans()], [count, []]);
};
const sweep = () => sweepAbandonedUploads({ pool, store: createLocalMediaStore(service.mediaRoot), logger: createLogger('error', () => undefined), active: new Set(), olderThanMs: 86_400_000 });
const waiting = async (who: TestAgent): Promise<number> => (await service.database.query('SELECT 1 FROM model_me.media_cleanup WHERE workspace_id = $1 AND created_at < now() - interval \'1 day\'', [who.workspaceId])).length;

/** Every row of every table, as text, read by a role that no policy stops. */
async function everything(): Promise<string> {
  const tables = await service.database.query<{ name: string }>("SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')");
  assert.ok(tables.length > 15);
  let text = '';
  for (const { name } of tables) text += (await service.database.query<{ t: string | null }>(`SELECT string_agg(t::text, ' ') AS t FROM ${name} t`))[0]?.t ?? '';
  return text;
}

test('one file and fifty in one call: gone from the library, from the store and from its addresses', async () => {
  const who = await lone('Files');
  const first = await save(who, 'face.jpg');
  const stays = await save(who, 'side.png');
  const { files: [address] } = await ok<{ files: { url: string }[] }>(who, 'download_prepare', { referenceIds: [first.referenceId] });
  assert.ok(address);
  const key = who.nextKey();
  const receipt = await remove(who, files(first), key);
  assert.deepEqual(receipt, { outcome: 'removed', removed: { ...none, references: [first.referenceId] }, filesThatLoseThem: null, scenesWithoutAnchor: [], charactersWithoutTrustedFile: [] });
  assert.equal((await fetch(address.url)).status, 410, 'its one-time address stopped working');
  assert.equal((await who.download(first.referenceId)).status, 404);
  assert.deepEqual((await find(who)).references, [stays]);
  await storedSoon(who, 1);
  assert.equal(await waiting(who), 0, 'and nothing is left to clean up');
  assert.deepEqual(await viaMcp(service, who, 'library_remove', { ...files(first), mutationKey: key }), receipt);

  const many = [stays];
  for (let index = 1; index < 50; index += 1) many.push(await save(who, 'face.jpg'));
  assert.deepEqual(await refused(who, files(...many, stays)), [400, 'invalid_input', ['references']], 'fifty at most');
  assert.equal((await remove(who, files(...many))).removed.references.length, 50);
  assert.deepEqual((await find(who)).references, []);
  await storedSoon(who, 0);
});

test('all or nothing: twice in one call, unknown, stale, another workspace, reading only', async () => {
  const [who, stranger] = [await lone('Refusals'), await lone('Stranger')];
  const [one, two, three] = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'voice.wav')];
  const unknown = { referenceId: `ref_${'0'.repeat(26)}`, version: 1 };
  assert.deepEqual(await refused(who, files(one, two, one)), [400, 'invalid_input', ['references.2.referenceId']]);
  assert.deepEqual(await refused(who, files(one, unknown, two)), [404, 'not_found', ['references.1.referenceId']]);
  assert.deepEqual(await refused(who, files(one, { ...two, version: 9 }, { ...three, version: 4 })), [409, 'version_conflict', ['references.1.expectedVersion', 'references.2.expectedVersion']]);
  assert.deepEqual(await refused(stranger, files(one)), [404, 'not_found', ['references.0.referenceId']]);
  const reader = await createAgent(service, browser, who.workspaceId, 'Reader', ['library:read']);
  assert.deepEqual(await refused(reader, files(one)), [403, 'forbidden', []]);
  assert.deepEqual(await refused(who, { references: [] }), [400, 'invalid_input', ['']]);
  assert.equal((await find(who)).references.length, 3);
  assert.equal((await stored(who)).length, 3);
  assert.deepEqual(await refused(who, person({ characterId: `chr_${'0'.repeat(26)}`, version: 1 } as Named)), [404, 'not_found', ['characters.0.characterId']]);
  const mina = await define(who, 'Mina');
  assert.deepEqual(await refused(who, person({ ...mina, version: 2 })), [409, 'version_conflict', ['characters.0.expectedVersion']]);
  assert.deepEqual(await refused(stranger, person(mina, true)), [404, 'not_found', ['characters.0.characterId']]);
  const roof = await shoot(who, 'Roof');
  assert.deepEqual(await refused(who, scene({ ...roof, version: 2 })), [409, 'version_conflict', ['scenes.0.expectedVersion']]);
  assert.deepEqual(await refused(stranger, scene(roof, true)), [404, 'not_found', ['scenes.0.sceneId']]);
});

test('a character still in files is not removed at first: the answer counts them and says what to do', async () => {
  const who = await lone('Character');
  const [mina, tom] = [await define(who, 'Mina', ['Minnie']), await define(who, 'Tom')];
  const tags = (value: string) => [{ category: 'outfit', value }];
  const alone = await save(who, 'face.jpg', { characters: [{ characterId: mina.characterId, role: 'primary_identity', tags: tags('red coat') }] });
  const both = await save(who, 'side.png', { tags: [{ category: 'lighting', value: 'dusk' }], characters: [{ characterId: mina.characterId, tags: tags('red coat') }, { characterId: tom.characterId, role: 'primary_identity', tags: tags('navy suit') }] });
  const other = await save(who, 'voice.wav', { characters: [{ characterId: tom.characterId }] });
  const call = { ...person(mina), mutationKey: who.nextKey() };
  const asked = await ok<Remain>(who, 'library_remove', call);
  assert.deepEqual({ ...asked, nextStep: '' }, { outcome: 'files_remain', fileCount: 2, filesWithOthersToo: 1, nextStep: '' });
  assert.match(asked.nextStep, /Nothing was deleted/);
  assert.match(asked.nextStep, /Ask the user which of them should go\./);
  assert.ok(asked.nextStep.includes('keepFiles=true') && asked.nextStep.includes('library_search'), asked.nextStep);
  assert.match(asked.nextStep, /still found by a removed name/);
  assert.deepEqual(await viaMcp(service, who, 'library_remove', call), asked);
  assert.deepEqual((await find(who)).characters, [mina, tom], 'nothing changed');

  const receipt = await remove(who, person(mina, true));
  assert.deepEqual(receipt, { outcome: 'removed', removed: { ...none, characters: [mina.characterId] }, filesThatLoseThem: 2, scenesWithoutAnchor: [], charactersWithoutTrustedFile: [] });
  assert.deepEqual((await find(who)).characters, [tom]);
  assert.deepEqual(await current(who, alone.referenceId), { ...alone, version: 2, characters: [] });
  assert.deepEqual(await current(who, both.referenceId), { ...both, version: 2, characters: both.characters.filter((item) => item.characterId === tom.characterId) }, 'everybody else’s labels and tags stay');
  assert.deepEqual(await current(who, other.referenceId), other, 'a file without this character is untouched');
  assert.equal((await stored(who)).length, 3, 'no file was deleted');
  assert.equal((await remove(who, person(tom, true))).filesThatLoseThem, 2);
  assert.equal((await remove(who, person(await define(who, 'Nobody yet')))).filesThatLoseThem, 0, 'without files no flag is needed');
});

test('a scene likewise: its files are kept without a scene, each at a new version', async () => {
  const who = await lone('Scene');
  const roof = await shoot(who, 'Roof');
  const [frame, elsewhere] = [await save(who, 'still.webp', { sceneId: roof.sceneId }), await save(who, 'face.jpg')];
  const asked = await ask<Remain>(who, scene(roof));
  assert.deepEqual([asked.outcome, asked.fileCount, asked.filesWithOthersToo], ['files_remain', 1, 0]);
  assert.ok(asked.nextStep.includes('keepFiles=true'));
  assert.match(asked.nextStep, /Ask the user which of them should go\./);
  const receipt = await remove(who, scene(roof, true));
  assert.deepEqual([receipt.removed, receipt.filesThatLoseThem], [{ ...none, scenes: [roof.sceneId] }, 1]);
  assert.deepEqual(await current(who, frame.referenceId), { ...frame, scene: null, version: 2 });
  assert.deepEqual(await current(who, elsewhere.referenceId), elsewhere);
  assert.deepEqual((await find(who)).scenes, []);
  assert.equal((await remove(who, scene(await shoot(who, 'Empty')))).filesThatLoseThem, 0);
});

test('what a removed file leaves behind is told: scenes without an anchor at a new version, characters without a trusted file', async () => {
  const who = await lone('Consequences');
  const [mina, tom, ada] = [await define(who, 'Mina'), await define(who, 'Tom'), await define(who, 'Ada')];
  const [roof, bar, park] = [await shoot(who, 'Roof'), await shoot(who, 'Bar'), await shoot(who, 'Park')];
  const primary = (...people: Named[]) => people.map(({ characterId }) => ({ characterId, role: 'primary_identity' }));
  const shared = await save(who, 'face.jpg', { characters: [...primary(mina, tom), { characterId: ada.characterId }] });
  const second = await save(who, 'side.png', { characters: primary(tom) });
  for (const [where, what] of [[roof, shared], [bar, shared], [park, second]] as const) {
    await ok(who, 'scene_anchor_set', { sceneId: where.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: what.referenceId });
  }
  const anchors = async () => (await find(who)).scenes.map((item) => [item.name, item.anchorReferenceId, item.version]);
  assert.deepEqual(await anchors(), [['Park', second.referenceId, 2], ['Bar', shared.referenceId, 2], ['Roof', shared.referenceId, 2]], 'which file is an anchor can be read before it is removed');
  const receipt = await remove(who, files(shared));
  const byId = (a: { sceneId: string }, b: { sceneId: string }): number => (a.sceneId < b.sceneId ? -1 : 1);
  assert.deepEqual(receipt.scenesWithoutAnchor.sort(byId), [{ sceneId: roof.sceneId, name: 'Roof', version: 3 }, { sceneId: bar.sceneId, name: 'Bar', version: 3 }].sort(byId));
  assert.deepEqual(receipt.charactersWithoutTrustedFile, [{ characterId: mina.characterId, name: 'Mina', version: 1 }], 'Tom has another one, and Ada never had one');
  assert.deepEqual(await anchors(), [['Park', second.referenceId, 2], ['Bar', null, 3], ['Roof', null, 3]]);
  await remove(who, person(mina));
  assert.ok(!(await recorded(who)).includes('mina'), 'that answer named her, and went with her');
});

test('after a character and its files were removed, no table holds any of their words, and old calls neither claim nor restore anything', async () => {
  const who = await lone('Traceless');
  const words = ['zorinda', 'zozo', 'quillfeather', 'saffroncape', 'lagoonlight', 'vexmere', 'pictureofz'];
  const defineCall = { mutationKey: 'define:zorinda:character:1', name: 'Zorinda', aliases: ['Zozo'] };
  const { character } = await ok<{ character: Named }>(who, 'character_define', defineCall);
  const sceneCall = { mutationKey: 'define:vexmere:scene:00001', name: 'Vexmere' };
  const { scene: place } = await ok<{ scene: Shoot }>(who, 'scene_define', sceneCall);
  const saveCall = {
    mutationKey: 'save:zorinda:picture:00001',
    ...(await who.sent('face.jpg', {
      description: 'Quillfeather portrait', fileName: 'pictureofz.jpg', sceneId: place.sceneId,
      tags: [{ category: 'lighting', value: 'lagoonlight' }], characters: [{ characterId: character.characterId, role: 'primary_identity', tags: [{ category: 'outfit', value: 'saffroncape' }] }],
    })),
  };
  const [reference = assert.fail()] = await savedBy(who, saveCall);
  const corrected = await correctFile(who, reference, { description: 'Quillfeather portrait, again' });
  await ok(who, 'scene_anchor_set', { sceneId: place.sceneId, expectedVersion: 1, mutationKey: 'anchor:vexmere:zorinda:001', referenceId: reference.referenceId });
  const bystander = await save(who, 'side.png', { description: 'A bystander stays' });
  const before = (await everything()).toLowerCase();
  for (const word of words) assert.ok(before.includes(word), `${word} should be there first`);

  await remove(who, files(corrected), 'remove:zorinda:picture:001');
  assert.deepEqual(await refusal(who, 'reference_save', saveCall), [409, 'already_done', []]);
  // The character and the scene are still there, and their own recorded answers are, too.
  assert.equal((await ok<{ replayed: boolean }>(who, 'character_define', defineCall)).replayed, true);
  await remove(who, person(character), 'remove:zorinda:character:1');
  await remove(who, scene({ ...place, version: 3 }), 'remove:vexmere:scene:00001');
  const afterwards = (await everything()).toLowerCase();
  for (const word of words) assert.ok(!afterwards.includes(word), `${word} is still in the database`);
  assert.ok(afterwards.includes('a bystander stays'));
  for (const id of [character.characterId, place.sceneId, reference.referenceId]) {
    const found = await service.database.query<{ operation: string }>('SELECT DISTINCT operation FROM model_me.mutations WHERE result::text LIKE $1', [`%${id}%`]);
    assert.deepEqual(found.filter((row) => row.operation !== 'library_remove'), [], 'only a receipt mentions it');
  }

  for (const [name, call] of [['character_define', defineCall], ['scene_define', sceneCall], ['reference_save', saveCall]] as const) {
    assert.deepEqual(await refusal(who, name, call), [409, 'already_done', []], name);
    assert.deepEqual(await refusal(who, name, { ...call, ...(name === 'reference_save' ? { files: [{ name: 'face.jpg', origin: 'unknown' }] } : { name: 'Else' }) }), [409, 'mutation_key_reused', []], 'a used key stays used');
  }
  const left = await find(who);
  assert.deepEqual([left.characters, left.scenes, left.references], [[], [], [bystander]]);
  assert.doesNotMatch(service.logs.join('').toLowerCase(), new RegExp(words.join('|')));
});

test('files kept from a removed character are still found by the name in their descriptions and file names, until those are changed', async () => {
  const who = await lone('Kept words');
  const mina = await define(who, 'Mina');
  const characters = [{ characterId: mina.characterId }];
  const described = await save(who, 'face.jpg', { description: 'Mina at the window', characters });
  const named = await save(who, 'side.png', { fileName: 'mina-side.png', characters });
  const silent = await save(who, 'voice.wav', { characters });
  const found = async () => (await find(who, { query: 'Mina' })).references.map((item) => item.referenceId).sort();
  assert.deepEqual(await found(), [described, named, silent].map((item) => item.referenceId).sort());
  await remove(who, person(mina, true));
  assert.deepEqual(await found(), [described, named].map((item) => item.referenceId).sort());
  await correctFile(who, { ...described, version: 2 }, { description: 'At the window' });
  await correctFile(who, { ...named, version: 2 }, { fileName: null });
  assert.deepEqual(await found(), []);
});

/** What the tables hold of one workspace's recorded calls. */
const recorded = async (who: TestAgent): Promise<string> =>
  (await service.database.query<{ t: string }>("SELECT coalesce(string_agg(m::text, ' '), '') AS t FROM model_me.mutations m WHERE workspace_id = $1", [who.workspaceId]))[0]?.t.toLowerCase() ?? '';

test('no key a caller chose is kept as it was, so a person taken off a file and then removed is in no key either', async () => {
  const who = await lone('Keys');
  const keys = ['define-ivorax-as-character-0001', 'define-ivorax-place-scene-0001', 'save-ivorax-in-the-duo-00001', 'take-ivorax-out-of-the-duo-0001', 'anchor-ivorax-place-duo-00001', 'rename-ivorax-to-ivoraxa-00001'];
  const { character } = await ok<{ character: Named }>(who, 'character_define', { mutationKey: keys[0], name: 'Ivorax' });
  const { scene: place } = await ok<{ scene: Shoot }>(who, 'scene_define', { mutationKey: keys[1], name: 'Place' });
  const saveCall = { mutationKey: keys[2], ...(await who.sent('face.jpg', { characters: [{ characterId: character.characterId }] })) };
  const [reference = assert.fail()] = await savedBy(who, saveCall);
  const correctCall = correction(who, reference, { characters: { remove: [character.characterId] } }, keys[3]);
  const corrected = await ok<Corrected>(who, 'reference_correct', correctCall);
  await ok(who, 'scene_anchor_set', { sceneId: place.sceneId, expectedVersion: 1, mutationKey: keys[4], referenceId: reference.referenceId });
  await ok(who, 'library_rename', { target: { kind: 'character', characterId: character.characterId }, expectedVersion: 1, mutationKey: keys[5], name: 'Ivoraxa' });
  const calls = await recorded(who);
  assert.deepEqual(keys.filter((key) => calls.includes(key)), [], 'no key is kept, whatever the call was');
  // The version before this one kept keys as they were. One of those goes with the first removal.
  await service.database.query("UPDATE model_me.mutations SET mutation_key = $2 WHERE workspace_id = $1 AND operation = 'reference_correct'", [who.workspaceId, keys[3]]);
  assert.deepEqual((await ok<Corrected>(who, 'reference_correct', correctCall)).files, corrected.files, 'a key kept that way is still known');
  await remove(who, person({ ...character, version: 2 }));
  assert.ok(!(await everything()).toLowerCase().includes('ivorax'));
  assert.deepEqual(await ok(who, 'reference_correct', correctCall), { ...corrected, replayed: true }, 'its own answer never named anybody');
  assert.deepEqual(await refusal(who, 'reference_save', saveCall), [409, 'already_done', []]);
  assert.deepEqual((await find(who)).characters, []);
});

test('a key that the version before kept as it was, beside its hash, does not stand in the way of a removal', async () => {
  const who = await lone('Both kinds');
  const call = { mutationKey: 'define-the-bar-scene-000001', name: 'Bar' };
  const { scene: bar } = await ok<{ scene: Shoot }>(who, 'scene_define', call);
  await service.database.query('INSERT INTO model_me.mutations (workspace_id, agent_id, operation, mutation_key, input_hash, result) SELECT workspace_id, agent_id, operation, $2, input_hash, result FROM model_me.mutations WHERE workspace_id = $1', [who.workspaceId, call.mutationKey]);
  await remove(who, scene(bar));
  assert.ok(!(await recorded(who)).includes('bar'));
  assert.deepEqual(await refusal(who, 'scene_define', call), [409, 'already_done', []]);
});

test('words that a correction replaces or takes away are in no earlier answer, and an earlier call says so when it is sent again', async () => {
  const who = await lone('Old answers');
  const [mina, ivo] = [await define(who, 'Mina'), await define(who, 'Ivorax')];
  const pose = { category: 'pose', value: 'wavingly' };
  const saveCall = {
    mutationKey: who.nextKey(),
    ...(await who.sent('face.jpg', {
      description: 'Oldwords at noon', fileName: 'oldname.jpg', tags: [{ category: 'place', value: 'oldplace' }], characters: [{ characterId: mina.characterId, tags: [pose] }, { characterId: ivo.characterId }],
    })),
  };
  const [reference = assert.fail()] = await savedBy(who, saveCall);
  const roof = await shoot(who, 'Roof');
  const anchorCall = { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: reference.referenceId };
  await ok(who, 'scene_anchor_set', anchorCall);
  const bystander = { mutationKey: who.nextKey(), ...(await who.sent('side.png', { description: 'Oldfriend' })) };
  await ok(who, 'reference_save', bystander);

  let version = 1;
  const correct = async (change: object) => {
    const call = correction(who, { ...reference, version }, change);
    const answer = await ok<Corrected>(who, 'reference_correct', call);
    version += 1;
    assert.deepEqual(answer.files, [{ referenceId: reference.referenceId, version }]);
    assert.deepEqual(await ok(who, 'reference_correct', call), { ...answer, replayed: true });
    return call;
  };
  /** Makes the last correction one that the version before 0.15.0 recorded: with the whole record as it was then. */
  const asBefore = async () => {
    const [record] = (await find(who, { query: reference.referenceId })).references;
    await service.database.query(
      `UPDATE model_me.mutations SET result = jsonb_build_object('reference', $2::jsonb) WHERE workspace_id = $1 AND operation = 'reference_correct' AND result @> jsonb_build_object('files', jsonb_build_array(jsonb_build_object('version', $3::int)))`,
      [who.workspaceId, JSON.stringify(record), version]);
  };
  const replayed = async (name: string, call: object) => (await ok<{ replayed: boolean }>(who, name, call)).replayed;
  // Only adding or saying the same again takes no word away.
  await correct({ tags: { add: [{ category: 'light', value: 'dawn' }] } });
  const same = await correct({ description: 'Oldwords at noon', fileName: 'oldname.jpg', origin: 'unknown' });
  assert.deepEqual([await replayed('reference_save', saveCall), await replayed('reference_correct', same)], [true, true]);

  let earlier = same;
  const steps: [object, string][] = [
    [{ description: 'New text' }, 'oldwords'],
    [{ fileName: null }, 'oldname'],
    [{ tags: { remove: [{ category: 'place', value: 'oldplace' }] } }, 'oldplace'],
    [{ characters: { set: [{ characterId: mina.characterId, tags: { remove: [pose] } }] } }, 'wavingly'],
    [{ characters: { remove: [ivo.characterId] } }, 'ivorax'],
  ];
  for (const [change, word] of steps) {
    if (word !== 'ivorax') assert.ok(!(await recorded(who)).includes(word), 'no answer of today holds a word of a file');
    await asBefore();
    const before = await recorded(who);
    assert.ok(before.includes(word), `${word} should be there first`);
    const call = await correct(change);
    if (word !== 'ivorax') assert.ok(!(await recorded(who)).includes(word), `${word} is still in an answer`);
    assert.deepEqual(await refusal(who, 'reference_correct', earlier), [409, 'already_done', []], word);
    earlier = call;
  }
  assert.equal((await recorded(who)).split('ivorax').length - 1, 1, 'only the answer that made that character still names it');
  assert.equal(await replayed('reference_save', saveCall), true, 'the answer to a save never held any of them');
  assert.deepEqual([await replayed('scene_anchor_set', anchorCall), await replayed('reference_save', bystander)], [true, true], 'answers without those words stay');
  assert.equal((await current(who, reference.referenceId)).version, version, 'nothing was applied twice');
});

test('a correction finds the earlier answers of its file by an index, also among ten thousand', async () => {
  const who = await lone('Many answers');
  const file = await save(who, 'face.jpg');
  await correctFile(who, file, { description: 'First words' });
  // As the version before 0.15.0 recorded it: with the whole record.
  await service.database.query(`UPDATE model_me.mutations SET result = jsonb_build_object('reference', jsonb_build_object('referenceId', $2::text, 'description', 'First words')) WHERE workspace_id = $1 AND operation = 'reference_correct'`, [who.workspaceId, file.referenceId]);
  await service.database.query(
    `INSERT INTO model_me.mutations (workspace_id, agent_id, operation, mutation_key, input_hash, result)
     SELECT m.workspace_id, m.agent_id, m.operation, '#many' || i, m.input_hash, jsonb_set(m.result, '{reference,referenceId}', to_jsonb('ref_' || lpad(i::text, 26, '0')))
       FROM model_me.mutations m, generate_series(1, 10000) i WHERE m.workspace_id = $1 AND m.operation = 'reference_correct'`, [who.workspaceId]);
  await service.database.query('ANALYZE model_me.mutations');
  const plan = await inWorkspace(pool, who.workspaceId, async (tx) => (await tx.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${FORGET_WORDS.replace('$1', `'{${file.referenceId}}'`)}`)).rows.map((row) => row['QUERY PLAN']).join('\n'));
  assert.match(plan, /mutations_reference_idx/);
  await correctFile(who, { ...file, version: 2 }, { description: 'Second' });
  assert.ok((await recorded(who)).split('first words').length - 1 === 10_000, 'only its own answer was emptied');
});

test('storage that refuses keeps nobody waiting, and the next sweep deletes the file', async () => {
  const who = await lone('Refusing storage');
  const file = await save(who, 'face.jpg');
  const folder = join(service.mediaRoot, 'blobs', who.workspaceId);
  await chmod(folder, 0o500);
  try {
    await remove(who, files(file));
    for (let tries = 0; tries < 100 && !service.logs.join('').includes('files.removal_incomplete'); tries += 1) await wait(20);
    assert.match(service.logs.join(''), /"event":"files.removal_incomplete","count":1/);
    assert.deepEqual([(await stored(who)).length, await waiting(who)], [1, 1]);
    await sweep();
    assert.deepEqual([(await stored(who)).length, await waiting(who)], [1, 1], 'it stays on the list while storage refuses');
  } finally {
    await chmod(folder, 0o700);
  }
  await sweep();
  assert.deepEqual([(await stored(who)).length, await waiting(who)], [0, 0]);
});

/** The person's press as the database sees it, and nothing of what follows the commit. */
async function pressedAndStopped(who: TestAgent, file: Saved): Promise<void> {
  const id = approvalIn((await ask(who, files(file))).approvalUrl);
  const [owner] = await service.database.query<{ id: string }>('SELECT owner_user_id AS id FROM model_me.workspaces WHERE id = $1', [who.workspaceId]);
  const shown = await showRemoval(pool, owner?.id ?? '', id);
  assert.ok(typeof shown === 'object');
  assert.ok(typeof (await deleteForGood(pool, owner?.id ?? '', id, shown.seen)) === 'object');
}

test('a process that stops right after the answer: the file is on the list, and the first sweep of the next one deletes it', async () => {
  const who = await lone('Stopped');
  const file = await save(who, 'face.jpg');
  // The press without the part that deletes files afterwards is what a process does that ends there.
  await pressedAndStopped(who, file);
  assert.deepEqual([(await stored(who)).length, await waiting(who)], [1, 1]);
  await sweep();
  assert.deepEqual([(await stored(who)).length, await waiting(who)], [0, 0]);
});

test('a sweep that is looking at a file while it is removed does not take it off the list again', async () => {
  const who = await lone('Sweeping meanwhile');
  const file = await save(who, 'face.jpg');
  await service.database.query("UPDATE model_me.media_cleanup SET created_at = now() - interval '2 days' WHERE workspace_id = $1", [who.workspaceId]);
  // Between the sweep's look ("it is saved") and its last statement ("so it needs no entry") the file is removed.
  let armed = true;
  const slowed = new Proxy(pool, {
    get: (target, name) => {
      const value: unknown = Reflect.get(target, name);
      if (name !== 'query') return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      return async (sql: string, params: unknown[]) => {
        if (armed && sql.startsWith('DELETE FROM model_me.media_cleanup') && params.includes(who.workspaceId)) {
          armed = false;
          await pressedAndStopped(who, file);
        }
        return target.query(sql, params);
      };
    },
  });
  await sweepAbandonedUploads({ pool: slowed, store: createLocalMediaStore(service.mediaRoot), logger: createLogger('error', () => undefined), active: new Set(), olderThanMs: 86_400_000 });
  assert.equal(armed, false);
  assert.deepEqual([(await stored(who)).length, await waiting(who)], [1, 1], 'the entry of the removal is still there');
  await sweep();
  assert.deepEqual([(await stored(who)).length, await waiting(who)], [0, 0]);
});

test('at the same moment: every call gets a clear answer, never internal, and nothing half done stays', async () => {
  const who = await lone('Same moment');
  const allowed = new Set(['not_found', 'version_conflict', 'needs_approval', 'files_remain', 'saved', 'character_renamed', 'corrected', 'changed_meanwhile', 'ok']);
  const said = async (name: string, input: object): Promise<string> => {
    if (name === 'press') {
      const { status, body } = await pressed(browser, (input as { url: string }).url);
      const word = status === 200 ? 'pressed' : (body.error as { code: string }).code;
      assert.ok(['pressed', 'approval_changed', 'approval_ended', 'invalid_input'].includes(word), word);
      return word;
    }
    const answer = await who.op<{ outcome?: string }>(name, input);
    const word = answer.status === 200 ? (answer.result.outcome ?? 'ok') : answer.error.code;
    assert.ok(allowed.has(word), `${name}: ${word}`);
    return word;
  };
  for (let round = 0; round < 12; round += 1) {
    const [mina, roof] = [await define(who, 'Mina'), await shoot(who, 'Roof')];
    const [file, frame, voice] = [await save(who, 'face.jpg'), await save(who, 'still.webp'), await who.sent('voice.mp3', { sceneId: roof.sceneId, characters: [{ characterId: mina.characterId }] })];
    const key = () => who.nextKey();
    // The links were given out before; what is at the same moment is five presses, and an agent that asks.
    const links = await Promise.all([files(file, frame), files(frame, file), person(mina, true), person(mina, true), scene(roof, true)].map(async (wish) => (await ask(who, wish)).approvalUrl));
    const calls: [string, object][] = [
      ...links.map((url): [string, object] => ['press', { url }]),
      ['library_remove', { ...files(file), mutationKey: key() }],
      ['reference_save', { mutationKey: key(), ...voice }],
      ['reference_correct', correction(who, file, { sceneId: roof.sceneId, characters: { set: [{ characterId: mina.characterId }] } })],
      ['scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: key(), referenceId: frame.referenceId }],
      ['download_prepare', { referenceIds: [file.referenceId, frame.referenceId] }],
      ['library_rename', { target: { kind: 'character', characterId: mina.characterId }, expectedVersion: 1, mutationKey: key(), name: `Other ${String(round)}` }],
    ];
    // A different one goes first in every round.
    const turned = [...calls.slice(round % calls.length), ...calls.slice(0, round % calls.length)];
    const answers = await Promise.all(turned.map(async ([name, input]) => [name, await said(name, input)] as const));
    assert.ok(answers.filter(([, word]) => word === 'pressed').length <= 3, 'nothing is removed twice');
    // Whatever is left points only at records that are there, and answers a read.
    const left = await find(who, { limit: 50 });
    for (const reference of left.references) assert.equal((await who.download(reference.referenceId)).status, 200);
  }
  const lost = await service.database.query('SELECT 1 FROM model_me.media m WHERE workspace_id = $1 AND NOT EXISTS (SELECT 1 FROM model_me.refs r WHERE r.media_id = m.id) AND NOT EXISTS (SELECT 1 FROM model_me.media_cleanup c WHERE c.media_id = m.id)', [who.workspaceId]);
  assert.deepEqual(lost, [], 'no stored file is forgotten');
  assert.doesNotMatch(service.logs.join(''), /operation.internal_error/);
});

test('the same call sent twice at once gives one link', async () => {
  const who = await lone('Twice');
  const call = { ...files(await save(who, 'face.jpg')), mutationKey: who.nextKey() };
  const [one, two] = await Promise.all([ok(who, 'library_remove', call), ok(who, 'library_remove', call)]);
  assert.deepEqual(one, two);
});
