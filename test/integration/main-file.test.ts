import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { inWorkspace } from '../../src/db/tx.ts';
import type { Tx } from '../../src/db/tx.ts';
import { describeLibrary } from '../../src/library/export.ts';
import * as store from '../../src/library/store.ts';
import { createLogger } from '../../src/logger.ts';
import { correction, define, find, ok, recordsOf, refusal, removeFor, save, shoot, viaMcp } from '../support/asking.ts';
import type { Corrected, SaveAnswer } from '../support/asking.ts';
import { createAgent, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** The main photo, video and voice of a character (AGE-180, decision 0021). */
interface Tag { category: string; value: string }
interface Who { characterId: string; name: string; role: string; main?: boolean; tags: Tag[] }
interface File { referenceId: string; mediaType: string; description: string; version: number; characters: Who[] }
interface Moved { characterId: string; referenceId: string; version: number }
type Saving = SaveAnswer & { noLongerMain?: Moved[] };
interface Retrieved { outcome: string; characters: { identity: (File & { fromEarlierShoot: boolean; usage: string })[] }[]; scene: { anchor: { usage: string } | null } | null }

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

const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const as = (characterId: string, more: object = {}) => ({ characterId, role: 'primary_identity', ...more });
const photo = (who: TestAgent, description: string, characters: object[], more: object = {}, file = 'face.jpg') =>
  save(who, file, { description, characters, ...more }) as unknown as Promise<File>;
/** Sends several files in one upload, and is the call that saves them. */
const several = async (who: TestAgent, files: { name: string; fixture?: string; characters: object[] }[]) => {
  const prepared = await ok<{ upload: string; files: { url: string }[] }>(who, 'upload_prepare', { fileNames: files.map((file) => file.name) });
  for (const [index, file] of files.entries()) {
    assert.equal((await fetch(prepared.files[index]?.url ?? '', { method: 'PUT', body: await readFile(fixture(file.fixture ?? 'face.jpg')) })).status, 201);
  }
  return { mutationKey: who.nextKey(), upload: prepared.upload, files: files.map(({ name, characters }) => ({ name, origin: 'captured', characters })) };
};
const now = async (who: TestAgent, ...ids: string[]): Promise<File[]> => recordsOf<File>(who, ids);
/** Which files are the main one of a character, among all of the workspace. */
const mainOf = async (who: TestAgent, characterId: string): Promise<string[]> =>
  (await ok<{ references: File[] }>(who, 'library_search', { limit: 50 })).references
    .filter((file) => file.characters.some((item) => item.characterId === characterId && item.main === true)).map((file) => file.referenceId);
/** The answer to a correction of one file, with its record as a search shows it right after. */
const correct = async (who: TestAgent, file: { referenceId: string; version: number }, set: object[], more: object = {}): Promise<{ reference: File; noLongerMain?: Moved[] }> => {
  const { outcome, noLongerMain } = await ok<Corrected>(who, 'reference_correct', correction(who, file, { characters: { set }, ...more }));
  assert.equal(outcome, 'corrected');
  return { reference: (await now(who, file.referenceId))[0] ?? assert.fail(), ...(noLongerMain && { noLongerMain }) };
};
const retrieve = (who: TestAgent, characterId: string, count: number, sceneId?: string) =>
  ok<Retrieved>(who, 'reference_retrieve', {
    characters: [{ by: 'id', characterId }], maxIdentityReferencesPerCharacter: count,
    intent: sceneId === undefined ? { kind: 'new_scene' } : { kind: 'continue_scene', sceneId },
  });
const identity = async (...input: Parameters<typeof retrieve>) => (await retrieve(...input)).characters[0]?.identity ?? [];
const said = (files: { description: string }[]): string[] => files.map((file) => file.description);

test('the main photo is the first of five for both kinds of job, though it is the oldest and belongs to another shoot; the rest keeps its order', async () => {
  const who = await lone('Oldest of five');
  const { characterId } = await define(who, 'Mina');
  const [paris, rome] = [await shoot(who, 'Paris'), await shoot(who, 'Rome')];
  const one = await photo(who, 'one', [as(characterId)], { sceneId: paris.sceneId });
  await photo(who, 'two', [as(characterId)]);
  await photo(who, 'three', [as(characterId)], { sceneId: rome.sceneId });
  await photo(who, 'four', [as(characterId)]);
  await photo(who, 'five', [as(characterId)], { sceneId: paris.sceneId });
  // Without a mark everything is as it was before there were marks, word for word.
  const before = { fresh: await identity(who, characterId, 8), going: await identity(who, characterId, 8, rome.sceneId) };
  assert.deepEqual([said(before.fresh), said(before.going)], [['four', 'two', 'five', 'three', 'one'], ['five', 'four', 'three', 'two', 'one']]);
  const PLAIN = 'Use it only for who this character is. Do not carry over its outfit, accessories, setting, lighting or mood unless the user asks for them.';
  const SEE = ' In this scene hair and clothes come from previousFrame.';
  assert.deepEqual(before.fresh.map((file) => file.usage), [PLAIN, PLAIN, `From another shoot. ${PLAIN}`, `From another shoot. ${PLAIN}`, `From another shoot. ${PLAIN}`]);
  assert.deepEqual(before.going.map((file) => file.usage), [`From another shoot. ${PLAIN}${SEE}`, PLAIN + SEE, `Use it for who this character is. It is also previousFrame: what stands there counts for everything else in it.${SEE}`, PLAIN + SEE, `From another shoot. ${PLAIN}${SEE}`]);
  assert.doesNotMatch(JSON.stringify([before, await find(who, { limit: 50 })]), /"main"|noLongerMain/, 'and no field says that there are none');

  const marked = await correct(who, one, [{ characterId, main: true }]);
  assert.deepEqual([marked.reference.version, marked.reference.characters, 'noLongerMain' in marked], [2, [{ characterId, name: 'Mina', role: 'primary_identity', main: true, tags: [] }], false]);
  for (const [sceneId, rest] of [[undefined, ['four', 'two', 'five', 'three']], [rome.sceneId, ['five', 'four', 'three', 'two']]] as const) {
    for (const count of [1, 2, 3, 8]) {
      const files = await identity(who, characterId, count, sceneId);
      assert.deepEqual(said(files), ['one', ...rest].slice(0, count));
      assert.equal(files[0]?.usage, `From another shoot. This is Mina’s main photo: the face follows it where files differ. ${PLAIN}${sceneId === undefined ? '' : SEE}`);
      assert.ok(files[0].fromEarlierShoot);
      const old = sceneId === undefined ? before.fresh : before.going;
      for (const file of files.slice(1)) assert.deepEqual(file, old.find((item) => item.referenceId === file.referenceId), 'nothing else changed');
    }
  }
  assert.deepEqual(await viaMcp(service, who, 'reference_retrieve', { characters: [{ by: 'name', name: 'Mina' }], intent: { kind: 'new_scene' } }), await retrieve(who, characterId, 3));
  assert.deepEqual((await ok<{ references: File[] }>(who, 'library_search', {})).references.map((file) => file.description), ['five', 'four', 'three', 'two', 'one'], 'a search keeps its order');
});

test('a main photo, a main video and a main voice stand side by side, and each says what follows it', async () => {
  const who = await lone('Three kinds');
  const { characterId } = await define(who, 'Mina');
  const clip = await photo(who, 'main clip', [as(characterId, { main: true })], {}, 'clip.mp4');
  const usage = async () => new Map((await identity(who, characterId, 1)).map((file) => [file.mediaType, file.usage.split('.')[0]]));
  assert.deepEqual([...await usage()], [['video', 'This is Mina’s main video: the face and the voice follow it where files differ']]);
  const voice = await photo(who, 'main voice', [as(characterId, { main: true })], {}, 'voice.wav');
  assert.deepEqual([...await usage()], [['audio', 'This is Mina’s main voice: the voice follows it where files differ'], ['video', 'This is Mina’s main video: the face follows it where files differ']]);
  const face = await photo(who, 'main face', [as(characterId, { main: true })]);
  await photo(who, 'later face', [as(characterId)], {}, 'side.png');
  await photo(who, 'later voice', [as(characterId)], {}, 'voice.mp3');
  assert.deepEqual([...await usage()], [
    ['image', 'This is Mina’s main photo: the face follows it where files differ'],
    ['audio', 'This is Mina’s main voice: the voice follows it where files differ'],
    ['video', 'This is Mina’s main video, but the main photo and the main voice go before it'],
  ]);
  assert.deepEqual((await mainOf(who, characterId)).sort(), [clip, voice, face].map((file) => file.referenceId).sort());
  assert.deepEqual((await now(who, clip.referenceId, voice.referenceId)).map((file) => file.version), [1, 1], 'none took the mark of another kind');
  assert.deepEqual(said(await identity(who, characterId, 1)), ['main face', 'main voice', 'main clip'], 'with one asked for, exactly the main ones');
  assert.deepEqual(said(await identity(who, characterId, 2)), ['main face', 'main voice', 'main clip', 'later voice', 'later face']);
});

test('in a picture of two people the mark belongs to one of them, to both or to neither, and a file that loses both rises by one version', async () => {
  const who = await lone('Two people');
  const [mina, ivo] = [(await define(who, 'Mina')).characterId, (await define(who, 'Ivo')).characterId];
  const pair = await photo(who, 'pair', [as(mina, { main: true }), as(ivo, { main: false })]);
  assert.deepEqual((await now(who, pair.referenceId))[0]?.characters.map((item) => [item.name, item.main]), [['Mina', true], ['Ivo', undefined]]);
  assert.doesNotMatch((await identity(who, ivo, 1))[0]?.usage ?? '', /main/, 'nothing about Mina is said for Ivo');
  assert.match((await identity(who, mina, 1))[0]?.usage ?? '', /Mina’s main photo/);
  const both = (await correct(who, pair, [{ characterId: ivo, main: true }])).reference;
  assert.deepEqual(both.characters.map((item) => item.main), [true, true]);

  const next = await ok<Saving>(who, 'reference_save', { mutationKey: who.nextKey(), ...(await who.sent('side.png', { characters: [as(ivo, { main: true }), as(mina, { main: true })] })) });
  assert.deepEqual(next.noLongerMain, [{ characterId: ivo, referenceId: pair.referenceId, version: 3 }, { characterId: mina, referenceId: pair.referenceId, version: 3 }]);
  const [old, fresh] = await now(who, pair.referenceId, next.files[0]?.referenceId ?? '');
  assert.deepEqual([old?.version, old?.characters.map((item) => item.main), fresh?.characters.map((item) => item.main)], [3, [undefined, undefined], [true, true]]);
});

test('a save and a correction move the mark: the file that had it is named with its new version, which the next correction takes', async () => {
  const who = await lone('Moving');
  const { characterId } = await define(who, 'Mina');
  const first = await photo(who, 'first', [as(characterId, { main: true })]);
  const call = { mutationKey: who.nextKey(), ...(await who.sent('side.png', { characters: [as(characterId, { main: true })] })) };
  const saved = await ok<Saving>(who, 'reference_save', call);
  assert.deepEqual(saved.noLongerMain, [{ characterId, referenceId: first.referenceId, version: 2 }]);
  const second = saved.files[0] ?? assert.fail();
  assert.deepEqual(await mainOf(who, characterId), [second.referenceId]);

  const back = await correct(who, { referenceId: first.referenceId, version: 2 }, [{ characterId, main: true }]);
  assert.deepEqual([back.reference.version, back.noLongerMain], [3, [{ characterId, referenceId: second.referenceId, version: 2 }]]);
  assert.deepEqual(await mainOf(who, characterId), [first.referenceId]);
  // The save sent again answers as it did, and the mark stays where it went since.
  assert.deepEqual(await ok<Saving>(who, 'reference_save', call), { ...saved, replayed: true });
  assert.deepEqual(await mainOf(who, characterId), [first.referenceId]);
  assert.deepEqual((await now(who, first.referenceId, second.referenceId)).map((file) => file.version), [3, 2]);

  // Marking the main one again moves nothing; leaving the field out keeps it; false takes it off.
  const again = await correct(who, back.reference, [{ characterId, main: true }]);
  assert.deepEqual([again.reference.version, again.reference.characters[0]?.main, 'noLongerMain' in again], [4, true, false]);
  const kept = await correct(who, again.reference, [{ characterId, tags: { add: [{ category: 'hair', value: 'short' }] } }], { description: 'kept' });
  assert.equal(kept.reference.characters[0]?.main, true);
  const same = await correct(who, kept.reference, [{ characterId, role: 'primary_identity' }]);
  assert.equal(same.reference.characters[0]?.main, true);
  const off = await correct(who, same.reference, [{ characterId, main: false }]);
  assert.deepEqual([off.reference.version, 'main' in (off.reference.characters[0] ?? {}), 'noLongerMain' in off], [7, false, false]);
  assert.deepEqual(await mainOf(who, characterId), []);
  assert.equal((await correct(who, off.reference, [{ characterId, role: 'primary_identity', main: true }])).reference.characters[0]?.main, true);
});

test('two main files for one character and media type in one save are both named and nothing is saved; of two kinds or two people they are fine', async () => {
  const who = await lone('Two in one save');
  const [mina, ivo] = [(await define(who, 'Mina')).characterId, (await define(who, 'Ivo')).characterId];
  const had = await photo(who, 'had it', [as(mina, { main: true })]);
  const call = await several(who, [
    { name: 'a.jpg', characters: [as(ivo), as(mina, { main: true })] }, { name: 'b.wav', fixture: 'voice.wav', characters: [as(mina, { main: true })] },
    { name: 'c.png', fixture: 'side.png', characters: [as(mina, { main: true })] }, { name: 'd.jpg', characters: [as(ivo, { main: true })] },
  ]);
  const { status, error } = await who.op('reference_save', call);
  assert.deepEqual([status, error.code, error.issues?.map((issue) => issue.path)], [400, 'invalid_input', ['files.0.characters.1.main', 'files.2.characters.0.main']]);
  assert.match(error.issues?.[0]?.message ?? '', /^a\.jpg: .*c\.png/);
  assert.match(error.issues?.[1]?.message ?? '', /^c\.png: .*a\.jpg/);
  assert.equal((await find(who)).references.length, 1);
  assert.deepEqual([await mainOf(who, mina), (await now(who, had.referenceId))[0]?.version], [[had.referenceId], 1], 'and nothing moved');
  const good = await ok<Saving>(who, 'reference_save', { ...call, files: call.files.with(2, { ...call.files[2], characters: [as(mina)] } as never) });
  assert.deepEqual(good.noLongerMain, [{ characterId: mina, referenceId: had.referenceId, version: 2 }]);
  assert.deepEqual([(await mainOf(who, mina)).length, (await mainOf(who, ivo)).length], [2, 1]);
});

test('main without the role is refused in both tools, with the entry and what to send, and never raises the role', async () => {
  const who = await lone('Without the role');
  const [mina, ivo] = [(await define(who, 'Mina')).characterId, (await define(who, 'Ivo')).characterId];
  const call = await several(who, [{ name: 'a.jpg', characters: [{ characterId: mina, main: true }] }, { name: 'b.jpg', characters: [as(mina), { characterId: ivo, role: 'secondary_context', main: true }] }, { name: 'c.jpg', characters: [{ characterId: 'chr_00000000000000000000000000' }] }]);
  const refused = await who.op('reference_save', call);
  assert.deepEqual([refused.status, refused.error.code, refused.error.issues?.map((issue) => issue.path)], [400, 'invalid_input', ['files.0.characters.0.main', 'files.1.characters.1.main', 'files.2.characters.0.characterId']], 'every fault at once');
  assert.match(refused.error.issues?.[0]?.message ?? '', /^a\.jpg: .*role primary_identity.*leave main out/);
  assert.equal((await find(who)).references.length, 0);

  const plain = await photo(who, 'plain', [{ characterId: mina }, as(ivo)]);
  const at = (set: object[]) => refusal(who, 'reference_correct', correction(who, plain, { characters: { set } }));
  assert.deepEqual(await at([{ characterId: mina, main: true }]), [400, 'invalid_input', ['files.0.characters.set.0.main']]);
  assert.deepEqual(await at([{ characterId: ivo, role: 'secondary_context', main: true }, { characterId: mina, main: true }]), [400, 'invalid_input', ['files.0.characters.set.0.main', 'files.0.characters.set.1.main']]);
  const nina = (await define(who, 'Nina')).characterId;
  assert.deepEqual(await at([{ characterId: nina, main: true }]), [400, 'invalid_input', ['files.0.characters.set.0.main']], 'somebody who was not in the file is context, too');
  const message = (await who.op('reference_correct', correction(who, plain, { characters: { set: [{ characterId: mina, main: true }] } }))).error.issues?.[0]?.message ?? '';
  assert.match(message, /role primary_identity.*leave main out/);
  const [still] = await now(who, plain.referenceId);
  assert.deepEqual([still?.version, still?.characters.map((item) => [item.role, item.main])], [1, [['secondary_context', undefined], ['primary_identity', undefined]]]);
  const raised = await correct(who, plain, [{ characterId: mina, role: 'primary_identity', main: true }, { characterId: ivo, main: true }]);
  assert.deepEqual(raised.reference.characters.map((item) => item.main), [true, true]);
});

test('a mark is lost with the role, with the character in the file, with the file and with the character, nobody inherits it, and a new name changes nothing', async () => {
  const who = await lone('Losing it');
  const [mina, ivo] = [await define(who, 'Mina'), await define(who, 'Ivo')];
  const { characterId } = mina;
  await photo(who, 'other', [as(characterId)]);
  let file = await photo(who, 'main', [as(characterId, { main: true }), as(ivo.characterId, { main: true })]);
  const none = async (step: string) => {
    assert.deepEqual(await mainOf(who, characterId), [], step);
    for (const item of await identity(who, characterId, 8)) assert.doesNotMatch(item.usage, /main/, step);
  };
  file = (await correct(who, file, [{ characterId, role: 'secondary_context' }])).reference;
  await none('the role');
  assert.deepEqual(file.characters.map((item) => item.main), [undefined, true], 'of her alone');
  file = (await correct(who, file, [{ characterId, role: 'primary_identity' }])).reference;
  await none('and it does not come back with the role');
  file = (await correct(who, file, [{ characterId, main: true }])).reference;
  file = (await correct(who, file, [], { characters: { remove: [characterId] } })).reference;
  await none('taken off the file');
  file = (await correct(who, file, [as(characterId)])).reference;
  await none('and put on it again');
  file = (await correct(who, file, [{ characterId, main: true }])).reference;
  await ok(who, 'library_rename', { target: { kind: 'character', characterId }, expectedVersion: 1, mutationKey: who.nextKey(), name: 'Nina' });
  assert.deepEqual(await mainOf(who, characterId), [file.referenceId]);
  assert.match((await identity(who, characterId, 1))[0]?.usage ?? '', /Nina’s main photo/);

  await removeFor(browser, who, { characters: [{ characterId: ivo.characterId, expectedVersion: 1 }], keepFiles: true });
  assert.deepEqual(await mainOf(who, characterId), [file.referenceId], 'the character beside her went, hers stays');
  const [left] = await now(who, file.referenceId);
  await removeFor(browser, who, { references: [{ referenceId: file.referenceId, expectedVersion: left?.version }] });
  await none('the file');
  assert.deepEqual(said(await identity(who, characterId, 8)), ['other']);
});

test('fifty rounds of two calls at once: one main file at the end, no deadlock and no internal error', async () => {
  const who = await lone('At once');
  const { characterId } = await define(who, 'Mina');
  const [left, right] = [await photo(who, 'left', [as(characterId, { main: true })]), await photo(who, 'right', [as(characterId)], {}, 'side.png')];
  const mark = (file: File) => who.op<Corrected>('reference_correct', correction(who, file, { characters: { set: [{ characterId, main: true }] } }));
  const marked = async () => {
    const rows = await service.database.query('SELECT 1 FROM model_me.ref_labels WHERE workspace_id = $1 AND main_of IS NOT NULL', [who.workspaceId]);
    assert.equal(rows.length, 1);
  };
  for (let round = 0; round < 50; round += 1) {
    const [a, b] = await now(who, left.referenceId, right.referenceId);
    assert.ok(a && b);
    // Each corrects the file the other one takes the mark from, so whoever is second finds a newer version, or marks a file that had none.
    const answers = await Promise.all(round % 2 === 0 ? [mark(a), mark(b)] : [mark(b), mark(a)]);
    for (const answer of answers) assert.equal(answer.status, 200, JSON.stringify(answer.error));
    assert.ok(answers.some((answer) => answer.result.outcome === 'corrected'));
    await marked();
  }
  for (let round = 0; round < 6; round += 1) {
    const calls = [];
    for (const name of ['face.jpg', 'side.png', 'still.webp', 'face.jpg']) calls.push({ mutationKey: who.nextKey(), ...(await who.sent(name, { characters: [as(characterId, { main: true })] })) });
    const answers = await Promise.all(calls.map((call) => who.op<Saving>('reference_save', call)));
    assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200, 200]);
    const took = answers.flatMap((answer) => answer.result.noLongerMain ?? []);
    assert.equal(took.length, 4, 'each took it from exactly one');
    assert.equal(new Set(took.map((item) => item.referenceId)).size, 4);
    await marked();
  }
  assert.doesNotMatch(service.logs.join(''), /internal_error|deadlock|40P01/);
});

test('another workspace sees and moves nothing', async () => {
  const [who, stranger] = [await lone('Mine'), await lone('Theirs')];
  const [mine, theirs] = [await define(who, 'Mina'), await define(stranger, 'Mina')];
  const file = await photo(who, 'mine', [as(mine.characterId, { main: true })]);
  const other = await photo(stranger, 'theirs', [as(theirs.characterId, { main: true })]);
  assert.deepEqual([await mainOf(who, mine.characterId), await mainOf(stranger, theirs.characterId)], [[file.referenceId], [other.referenceId]]);
  assert.deepEqual(await refusal(stranger, 'reference_correct', correction(stranger, file, { characters: { set: [{ characterId: theirs.characterId, main: true }] } })), [404, 'not_found', ['files.0.referenceId']]);
  assert.deepEqual(await refusal(stranger, 'reference_correct', correction(stranger, other, { characters: { set: [as(mine.characterId, { main: true })] } })), [404, 'not_found', ['files.0.characters.set.0.characterId']]);
  assert.deepEqual((await now(who, file.referenceId)).map((item) => [item.version, item.characters[0]?.main]), [[1, true]]);
});

test('library.json has the mark the same way, and only where there is one', async () => {
  const who = await lone('Export');
  const { characterId } = await define(who, 'Mina');
  const [main, other] = [await photo(who, 'main', [as(characterId, { main: true })]), await photo(who, 'other', [as(characterId)])];
  const text = await inWorkspace(pool, who.workspaceId, async (tx) => {
    const through = (await store.sizesInOrder(tx, null, 50)).at(-1)?.at ?? null;
    let whole = '';
    for await (const piece of describeLibrary(tx, through, '0')) whole += piece;
    return whole;
  });
  const { references } = JSON.parse(text) as { references: (File & { file: string })[] };
  assert.deepEqual(references.map((item) => [item.referenceId, item.characters]), [
    [main.referenceId, [{ characterId, name: 'Mina', role: 'primary_identity', main: true, tags: [] }]],
    [other.referenceId, [{ characterId, name: 'Mina', role: 'primary_identity', tags: [] }]],
  ]);
  assert.equal(references[0]?.file, `files/mina_identity_face_${main.referenceId}.jpeg`, 'the name of a file says nothing about it');
});

test('PostgreSQL itself refuses a second main file, one that does not define the character, and a kind there is not', async () => {
  const who = await lone('Held by the database');
  const { characterId } = await define(who, 'Mina');
  const [, second, third] = [await photo(who, 'a', [as(characterId, { main: true })]), await photo(who, 'b', [as(characterId)]), await photo(who, 'c', [{ characterId }])];
  const set = (referenceId: string, value: string) => service.database.query('UPDATE model_me.ref_labels SET main_of = $2 WHERE reference_id = $1', [referenceId, value]);
  await assert.rejects(set(second.referenceId, 'image'), { code: '23505' });
  await assert.rejects(set(third.referenceId, 'audio'), { code: '23514' });
  await assert.rejects(set(second.referenceId, 'smell'), { code: '23514' });
});

/** The statements of 0.11.0, letter for letter: for some seconds that version runs on these tables. */
const BEFORE = {
  setLabel: `INSERT INTO model_me.ref_labels (workspace_id, reference_id, character_id, role)
     VALUES (model_me.current_workspace(), $1, $2, COALESCE($3, 'secondary_context'))
     ON CONFLICT (workspace_id, reference_id, character_id) DO UPDATE SET role = COALESCE($3, model_me.ref_labels.role)`,
  labels: `SELECT l.reference_id, l.character_id, l.role, c.name
         FROM model_me.ref_labels l JOIN model_me.characters c ON c.workspace_id = l.workspace_id AND c.id = l.character_id
        WHERE l.reference_id = ANY($1) ORDER BY c.created_at, c.id`,
  removeLabels: 'DELETE FROM model_me.ref_labels WHERE reference_id = $1 AND character_id = ANY($2)',
  removeReference: 'DELETE FROM model_me.refs WHERE id = ANY($1)',
  removeCharacter: 'DELETE FROM model_me.characters WHERE id = ANY ($1::text[])',
};
test('the version before saves, corrects and removes on the new tables, also files that are marked', async () => {
  const who = await lone('Version before');
  const [mina, ivo] = [(await define(who, 'Mina')).characterId, (await define(who, 'Ivo')).characterId];
  const main = await photo(who, 'main', [as(mina, { main: true }), as(ivo, { main: true })]);
  const other = await photo(who, 'other', []);
  const old = <T extends pg.QueryResultRow>(sql: string, values: unknown[]) => inWorkspace(pool, who.workspaceId, (tx: Tx) => tx.query<T>(sql, values));
  // Saving, and correcting without a word about the role.
  await old(BEFORE.setLabel, [other.referenceId, mina, 'primary_identity']);
  await old(BEFORE.setLabel, [main.referenceId, mina, null]);
  await old(BEFORE.setLabel, [main.referenceId, mina, 'primary_identity']);
  assert.deepEqual(await mainOf(who, mina), [main.referenceId]);
  // It takes the role away without knowing of the mark, which goes with it and stays gone.
  await old(BEFORE.setLabel, [main.referenceId, mina, 'secondary_context']);
  assert.deepEqual(await mainOf(who, mina), []);
  await old(BEFORE.setLabel, [main.referenceId, mina, 'primary_identity']);
  assert.deepEqual([await mainOf(who, mina), await mainOf(who, ivo)], [[], [main.referenceId]]);
  assert.deepEqual((await old<{ role: string }>(BEFORE.labels, [[main.referenceId]])).rows.map((row) => row.role), ['primary_identity', 'primary_identity']);
  await old(BEFORE.removeLabels, [main.referenceId, [mina]]);
  await old(BEFORE.removeCharacter, [[ivo]]);
  assert.deepEqual((await now(who, main.referenceId))[0]?.characters, []);
  await old(BEFORE.setLabel, [main.referenceId, mina, 'primary_identity']);
  await correct(who, (await now(who, main.referenceId))[0] ?? assert.fail(), [{ characterId: mina, main: true }]);
  await old(BEFORE.removeReference, [[main.referenceId]]);
  assert.deepEqual(said((await find(who)).references), ['other']);
});

test('a save from before there were marks is still known when it is sent again', async () => {
  const who = await lone('Same save');
  const { characterId } = await define(who, 'Mina');
  const call = { mutationKey: who.nextKey(), ...(await who.sent('face.jpg', { characters: [as(characterId)] })) };
  await ok<Saving>(who, 'reference_save', call);
  const [{ hash } = { hash: '' }] = await service.database.query<{ hash: string }>("SELECT encode(input_hash, 'hex') AS hash FROM model_me.mutations WHERE workspace_id = $1 AND operation = 'reference_save'", [who.workspaceId]);
  // What 0.11.0 hashed: the call with its defaults, and nothing about a mark.
  const [file] = call.files;
  const text = `{"files":[{"characters":[{"characterId":"${characterId}","role":"primary_identity","tags":[]}],"description":"","name":${JSON.stringify(file?.name)},"origin":"captured","tags":[]}],"upload":"${call.upload}"}`;
  assert.equal(hash, createHash('sha256').update(text).digest('hex'));
  assert.equal((await ok<Saving>(who, 'reference_save', call)).replayed, true);
});

test('no name, word or id of a mark is in the log', () => {
  assert.doesNotMatch(service.logs.join(''), /Mina|Ivo|main photo|noLongerMain|primary_identity|\.jpg|chr_|ref_0|internal_error/);
});
