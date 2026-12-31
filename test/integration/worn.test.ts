import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import sharp from 'sharp';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { inWorkspace } from '../../src/db/tx.ts';
import { createLogger } from '../../src/logger.ts';
import { correct, define, ok, removeFor, save, shoot, viaMcp } from '../support/asking.ts';
import type { Named, Saved } from '../support/asking.ts';
import { drop } from '../support/board-files.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** What somebody wears in a shoot comes from one file, the one that the user decided on last (AGE-180, decision 0019). */
interface Used extends Saved { usage: string }
interface Retrieved {
  outcome: string; nextStep?: string;
  characters: { name: string; identity: Used[]; lastInScene?: { reference: Saved | null; usage: string } }[];
  scene: { version: number; anchor: Used | null; previousFrame: Used | null };
}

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

/** A shoot in a workspace of its own, with trusted photos of everybody. */
async function studio(...names: string[]) {
  const who: TestAgent = await createAgent(service, browser, await createWorkspace(browser, names.join(' ')));
  const people: Named[] = [];
  for (const name of names) {
    const person = await define(who, name);
    people.push(person);
    await save(who, 'face.jpg', { characters: [{ characterId: person.characterId, role: 'primary_identity' }] });
  }
  const { sceneId } = await shoot(who, 'Rooftop');
  const frame = (...shown: Named[]) => save(who, 'side.png', { sceneId, characters: shown.map(({ characterId }) => ({ characterId })) });
  /** The user drops a picture on their page, and an agent labels it into the shoot. */
  const dropped = async (...shown: Named[]): Promise<Saved> => {
    const { file } = await drop(browser, who.workspaceId, 'IMG_2041.png', await another());
    return correct(who, { ...file, version: 1 }, { sceneId, characters: { set: shown.map(({ characterId }) => ({ characterId })) } });
  };
  const look = async (...asked: Named[]): Promise<Retrieved> => (await viaMcp(service, who, 'reference_retrieve', { characters: asked.map(({ characterId }) => ({ by: 'id', characterId })), intent: { kind: 'continue_scene', sceneId } })) as Retrieved;
  const version = async (): Promise<number> => (await look(people[0] ?? assert.fail())).scene.version;
  const choose = async (file: Saved | null): Promise<void> => { await ok(who, 'scene_anchor_set', { sceneId, expectedVersion: await version(), referenceId: file?.referenceId ?? null, mutationKey: who.nextKey() }); };
  return { who, people, sceneId, frame, dropped, look, version, choose };
}
let made = 0;
/** A small picture like no other: the library keeps the same bytes only once. */
const another = (): Promise<Buffer> => sharp({ create: { width: 60, height: 80, channels: 3, background: { r: (made += 1) % 256, g: 40, b: 200 } } }).png().toBuffer();

const CUT = 'What one file of the scene cuts off or hides comes from another one: shoes from one that shows the same clothes, the floor from one that shows the same place. If none does, choose it yourself and tell the user.';
type Place = 'the anchor' | 'previousFrame' | 'lastInScene' | 'nextStep';
const places = (answer: Retrieved, index: number): [Place, string, Saved | null][] => {
  const { lastInScene } = answer.characters[index] ?? assert.fail();
  return [
    ...(answer.scene.anchor ? [['the anchor', answer.scene.anchor.usage, answer.scene.anchor] as [Place, string, Saved]] : []),
    ...(answer.scene.previousFrame ? [['previousFrame', answer.scene.previousFrame.usage, answer.scene.previousFrame] as [Place, string, Saved]] : []),
    ...(lastInScene ? [['lastInScene', lastInScene.usage, lastInScene.reference] as [Place, string, Saved | null]] : []),
  ];
};
/** Which file says that hair and clothes come from it, after looking at every place of the answer: one says it, and nobody says anything else. */
function wornFrom(answer: Retrieved, index: number): { place: Place; referenceId: string | undefined } {
  const { name, identity } = answer.characters[index] ?? assert.fail();
  const said = places(answer, index);
  const here = said.filter(([, text]) => new RegExp(`Hair and everything [^.]*\\b${name}\\b[^.]* (?:wears and carries|wear and carry) come from this file\\.`).test(text));
  assert.ok(here.length <= 1, `${name} is dressed by ${here.map(([place]) => place).join(' and ')}`);
  const [[place, , file] = ['nextStep', '', null] as const] = here;
  assert.ok(identity.length > 0);
  for (const { usage } of identity) assert.ok(usage.endsWith(place === 'nextStep' ? ' For hair and clothes in this scene see nextStep.' : ` In this scene hair and clothes come from ${place}.`), usage);
  for (const [where, text, shown] of said) {
    if (where === place) continue;
    const points = [...text.matchAll(new RegExp(`For hair and everything ${name} wears and carries see ([^.]+)\\.`, 'g'))].map((match) => match[1]);
    const inIt = shown?.characters.some((person) => person.name === name) === true;
    // A file with them in it names the one that decides. The same file in a second place only says which file it is.
    if (inIt && shown.referenceId !== file?.referenceId) assert.deepEqual(points, [place], `${where}: ${text}`);
    else assert.deepEqual(points, [], `${where}: ${text}`);
  }
  // What one of them cuts off is said once, at the file that the scene follows, and only when there is another file.
  const files = new Set([answer.scene.anchor, answer.scene.previousFrame, ...answer.characters.map((item) => item.lastInScene?.reference)].flatMap((item) => item?.referenceId ?? []));
  assert.equal(JSON.stringify(answer).split(CUT).length - 1, files.size > 1 ? 1 : 0);
  assert.equal((answer.scene.anchor ?? answer.scene.previousFrame)?.usage.endsWith(CUT) === true, files.size > 1);
  assert.doesNotMatch(JSON.stringify(answer).replace(CUT, ''), /cuts off|not need/);
  assert.equal(place === 'nextStep', new RegExp(`No file of this scene shows [^.:]*\\b${name}\\b`).test(answer.nextStep ?? ''));
  return { place, referenceId: file?.referenceId };
}

const FOLLOWS = 'The scene follows this file: place, light, colours, photographic style and aspect ratio come from it, also when another file of the scene shows another place. If your generator does not offer that aspect ratio, take the nearest one. Angle, distance and pose are the new picture’s own. All of this holds unless the user says otherwise.';
const SEE_ANCHOR = 'For place, light, colours, photographic style and aspect ratio see the anchor. Angle, distance and pose are the new picture’s own.';

test('a picture saved after the choice decides, a choice made after it takes over, also of the same picture, and a rename changes nothing', async () => {
  const { who, people: [mina = assert.fail()], sceneId, frame, look, version, choose } = await studio('Mina');
  const shirt = await frame(mina);
  await choose(shirt);
  // The anchor is the newest file.
  const alone = await look(mina);
  assert.deepEqual(wornFrom(alone, 0), { place: 'the anchor', referenceId: shirt.referenceId });
  assert.equal(alone.scene.anchor?.usage, `${FOLLOWS} Hair and everything Mina wears and carries come from this file.`);
  assert.equal(alone.scene.previousFrame?.usage, 'This is the same file as the anchor, which says what it is for.');

  const dress = await frame(mina);
  const newer = await look(mina);
  assert.deepEqual(wornFrom(newer, 0), { place: 'previousFrame', referenceId: dress.referenceId });
  assert.equal(newer.scene.anchor?.usage, `${FOLLOWS} For hair and everything Mina wears and carries see previousFrame. ${CUT}`);
  assert.equal(newer.scene.previousFrame?.usage, `This is the newest picture or video of the scene. ${SEE_ANCHOR} Hair and everything Mina wears and carries come from this file.`);

  await ok(who, 'library_rename', { target: { kind: 'scene', sceneId }, expectedVersion: await version(), mutationKey: who.nextKey(), name: 'Roof' });
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'previousFrame', referenceId: dress.referenceId });

  // The same picture once more: that is a decision, too.
  await choose(shirt);
  const chosen = await look(mina);
  assert.deepEqual(wornFrom(chosen, 0), { place: 'the anchor', referenceId: shirt.referenceId });
  assert.equal(chosen.scene.anchor?.usage, `${FOLLOWS} Hair and everything Mina wears and carries come from this file. ${CUT}`);
  assert.equal(chosen.scene.previousFrame?.usage, `This is the newest picture or video of the scene, but the user chose the anchor after it. ${SEE_ANCHOR} For hair and everything Mina wears and carries see the anchor.`);
  await ok(who, 'library_rename', { target: { kind: 'scene', sceneId }, expectedVersion: await version(), mutationKey: who.nextKey(), name: 'Terrace' });
  assert.equal(wornFrom(await look(mina), 0).place, 'the anchor');

  // Without an anchor the newest decides again, and when it is removed the one before it does.
  await choose(null);
  const without = await look(mina);
  assert.deepEqual(wornFrom(without, 0), { place: 'previousFrame', referenceId: dress.referenceId });
  assert.equal(without.scene.previousFrame?.usage, `The scene has no anchor, so unless this file shows only a detail or an object, the scene follows this file, its newest picture or video: ${FOLLOWS.slice(FOLLOWS.indexOf('place'))} Hair and everything Mina wears and carries come from this file. But when this file shows only a detail or an object, take just that from it. Everything else, aspect ratio included, then comes from the newest file of the scene that shows more than a detail: library_search with sceneId lists them. Leave out anybody else it shows.`);
  await removeFor(browser, who, { references: [{ referenceId: dress.referenceId, expectedVersion: dress.version }] });
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'previousFrame', referenceId: shirt.referenceId });
});

test('somebody in a file in the middle is dressed by it, unless the anchor was chosen after it', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail()], frame, look, choose } = await studio('Mina', 'Tom');
  const first = await frame(mina);
  await choose(first);
  const middle = await frame(mina);
  await frame(tom);
  const before = await look(mina);
  assert.deepEqual(wornFrom(before, 0), { place: 'lastInScene', referenceId: middle.referenceId });
  assert.equal(before.characters[0]?.lastInScene?.usage, `This is the newest picture or video of the scene that shows Mina. Hair and everything Mina wears and carries come from this file. Do not copy its pose: the next picture is a new moment.`);

  await choose(first);
  const after = await look(mina);
  assert.deepEqual(wornFrom(after, 0), { place: 'the anchor', referenceId: first.referenceId });
  assert.equal(after.characters[0]?.lastInScene?.reference?.referenceId, middle.referenceId);
  assert.equal(after.characters[0].lastInScene.usage, 'This is the newest picture or video of the scene that shows Mina, but the user chose the anchor after it. For hair and everything Mina wears and carries see the anchor. Do not copy its pose: the next picture is a new moment.');
  assert.match(after.scene.previousFrame?.usage ?? '', /^This is the newest picture or video of the scene\. .* It does not show Mina: /, 'it decides nothing for her, so there is nothing to take over');
});

test('the hair of somebody whom no file of the scene shows stays as in their identity files, and only a picture or a video can say so', async () => {
  const { who, people: [mina = assert.fail(), tom = assert.fail(), kai = assert.fail()], frame, look } = await studio('Mina', 'Tom', 'Kai');
  await frame(mina);
  const over = async (...asked: Named[]): Promise<string | undefined> => (await viaMcp(service, who, 'reference_retrieve', { characters: asked.map(({ characterId }) => ({ by: 'id', characterId })), intent: { kind: 'continue_scene', sceneId: (await look(mina)).scene.previousFrame?.scene?.sceneId } }) as Retrieved).nextStep;
  assert.equal(await over(mina), undefined);
  assert.equal(await over(mina, tom), 'No file of this scene shows Tom yet: ask the user what Tom wears and carries here, if they have not said it. When they name clothes, look with library_search for a saved picture that shows them. Take the clothes from it, but not its place, its light or anybody else in it. The hair of Tom stays as in the first picture or video under identity unless the user says otherwise.');
  assert.equal(await over(tom, kai), 'No file of this scene shows Tom or Kai yet: ask the user what Tom and Kai wear and carry here, if they have not said it. When they name clothes, look with library_search for a saved picture that shows them. Take the clothes from it, but not its place, its light or anybody else in it. The hair of Tom and Kai stays as in the first picture or video of each under identity unless the user says otherwise.');
  assert.equal(JSON.stringify(await look(tom)).split('The hair of').length, 2, 'said once');
  const voice = await define(who, 'Ann');
  await save(who, 'voice.wav', { characters: [{ characterId: voice.characterId, role: 'primary_identity' }] });
  assert.equal(await over(voice), 'No file of this scene shows Ann yet: ask the user what Ann wears and carries here, if they have not said it. When they name clothes, look with library_search for a saved picture that shows them. Take the clothes from it, but not its place, its light or anybody else in it.');
});

test('two in one shoot can be dressed by different files, each by one, chosen alone or together', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail(), kai = assert.fail()], frame, look, choose } = await studio('Mina', 'Tom', 'Kai');
  const hers = await frame(mina);
  const both = await frame(mina, tom);
  await choose(hers);
  const answer = await look(mina, tom, kai);
  assert.deepEqual([0, 1, 2].map((index) => wornFrom(answer, index)), [{ place: 'the anchor', referenceId: hers.referenceId }, { place: 'previousFrame', referenceId: both.referenceId }, { place: 'nextStep', referenceId: undefined }]);
  assert.match(answer.scene.previousFrame?.usage ?? '', /^This is the newest picture or video of the scene, but the user chose the anchor after it\. .*Hair and everything Tom wears and carries come from this file\. .*For hair and everything Mina wears and carries see the anchor\./);
  for (const [index, person] of [mina, tom, kai].entries()) assert.deepEqual(wornFrom(await look(person), 0), wornFrom(answer, index));

  // One file that dresses both, with another one that shows only her.
  await choose(null);
  await choose(both);
  const together = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(together, index).place), ['the anchor', 'the anchor']);
  const later = await frame(mina);
  const split = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(split, index)), [{ place: 'previousFrame', referenceId: later.referenceId }, { place: 'the anchor', referenceId: both.referenceId }]);
  await choose(both);
  const again = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(again, index).place), ['the anchor', 'the anchor']);
  assert.ok(again.scene.anchor?.usage.endsWith(`Hair and everything Mina and Tom wear and carry come from this file. ${CUT}`), again.scene.anchor?.usage);
});

test('an anchor from outside the scene decides for those whom no file of the scene shows, and for the others when it was chosen last', async () => {
  const { who, people: [mina = assert.fail(), tom = assert.fail()], frame, look, choose } = await studio('Mina', 'Tom');
  const outside = await save(who, 'still.webp', { characters: [mina, tom].map(({ characterId }) => ({ characterId })) });
  await choose(outside);
  const empty = await look(mina);
  assert.deepEqual([wornFrom(empty, 0), empty.scene.previousFrame], [{ place: 'the anchor', referenceId: outside.referenceId }, null]);
  const own = await frame(mina);
  const one = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(one, index)), [{ place: 'previousFrame', referenceId: own.referenceId }, { place: 'the anchor', referenceId: outside.referenceId }]);
  assert.deepEqual([one.characters[1]?.lastInScene?.reference, one.characters[1]?.lastInScene?.usage], [null, 'No file of this scene shows Tom yet, but the anchor does and says what comes from it. Do not copy its pose: the next picture is a new moment.']);
  await choose(outside);
  const last = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(last, index).place), ['the anchor', 'the anchor']);
});

test('the version before sets an anchor on the new tables and the choice has its time; an old choice without one counts as earlier than every file', async () => {
  const { who, people: [mina = assert.fail()], sceneId, frame, look, version } = await studio('Mina');
  const shirt = await frame(mina);
  const dress = await frame(mina);
  // The statement of 0.11.0, word for word, under the role of the app.
  const before = (referenceId: string | null) => inWorkspace(pool, who.workspaceId, (tx) => tx.query(
    `UPDATE model_me.scenes SET anchor_reference_id = $2, version = version + 1, updated_at = now() WHERE id = $1
     RETURNING id, name, anchor_reference_id, version`, [sceneId, referenceId]));
  await before(shirt.referenceId);
  assert.equal(await version(), 2);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'the anchor', referenceId: shirt.referenceId });
  await service.database.query('UPDATE model_me.scenes SET anchor_set_at = NULL WHERE id = $1', [sceneId]);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'previousFrame', referenceId: dress.referenceId });
  await before(null);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'previousFrame', referenceId: dress.referenceId });
});

const ADDED = 'the user added it on their library page, which never changes what somebody in the anchor wears';

test('a picture that the user added never takes hair and clothes over from the anchor they chose, before or after it, and what an agent saved still does', async () => {
  const { people: [mina = assert.fail()], frame, dropped, look, choose } = await studio('Mina');
  await dropped(mina);
  const shirt = await frame(mina);
  await choose(shirt);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'the anchor', referenceId: shirt.referenceId }, 'one from before the choice');

  const cream = await dropped(mina);
  const late = await look(mina);
  assert.deepEqual([wornFrom(late, 0), late.scene.previousFrame?.referenceId], [{ place: 'the anchor', referenceId: shirt.referenceId }, cream.referenceId]);
  assert.equal(late.scene.previousFrame?.usage, `This is the newest picture or video of the scene, but ${ADDED}. ${SEE_ANCHOR} For hair and everything Mina wears and carries see the anchor.`);
  assert.equal(late.characters[0]?.lastInScene, undefined);

  // An agent goes on with the shoot, and the next picture follows that one, also when forty old photos come in after it.
  const coat = await frame(mina);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'previousFrame', referenceId: coat.referenceId });
  await dropped(mina);
  const newest = await dropped(mina);
  const after = await look(mina);
  assert.deepEqual([wornFrom(after, 0), after.scene.previousFrame?.referenceId], [{ place: 'lastInScene', referenceId: coat.referenceId }, newest.referenceId]);
  assert.equal(after.characters[0]?.lastInScene?.usage, 'This is the newest picture or video of the scene that shows Mina, apart from what the user added on their library page. Hair and everything Mina wears and carries come from this file. Do not copy its pose: the next picture is a new moment.');
  assert.equal(after.scene.previousFrame?.usage, `This is the newest picture or video of the scene, but ${ADDED}. ${SEE_ANCHOR} For hair and everything Mina wears and carries see lastInScene.`);

  // Whatever the user chooses is followed, also one they added themselves, and an agent goes on from there as ever.
  await choose(newest);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'the anchor', referenceId: newest.referenceId });
  const next = await frame(mina);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'previousFrame', referenceId: next.referenceId });
});

test('without an anchor, and for somebody whom the anchor does not show, the newest picture decides, whoever added it', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail()], frame, dropped, look, choose } = await studio('Mina', 'Tom');
  const first = await frame(mina, tom);
  const free = await dropped(mina, tom);
  const without = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(without, index)), [1, 2].map(() => ({ place: 'previousFrame', referenceId: free.referenceId })));

  const hers = await frame(mina);
  await choose(hers);
  await frame(mina, tom);
  await choose(hers);
  const both = await dropped(mina, tom);
  const split = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(split, index)), [{ place: 'the anchor', referenceId: hers.referenceId }, { place: 'previousFrame', referenceId: both.referenceId }]);

  await choose(first);
  await dropped(mina, tom);
  const together = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(together, index)), [1, 2].map(() => ({ place: 'the anchor', referenceId: first.referenceId })));

  // One of two whom the newest file does not show.
  const his = await dropped(mina);
  await frame(tom);
  const middle = await look(mina, tom);
  assert.deepEqual([0, 1].map((index) => wornFrom(middle, index).place), ['the anchor', 'previousFrame']);
  assert.equal(middle.characters[0]?.lastInScene?.reference?.referenceId, his.referenceId);
  assert.equal(middle.characters[0].lastInScene.usage, `This is the newest picture or video of the scene that shows Mina, but ${ADDED}. For hair and everything Mina wears and carries see the anchor. Do not copy its pose: the next picture is a new moment.`);
});

test('an anchor that was chosen before choices had a time holds against what the user adds, too', async () => {
  const { sceneId, people: [mina = assert.fail()], frame, dropped, look, choose } = await studio('Mina');
  const shirt = await frame(mina);
  await choose(shirt);
  await service.database.query('UPDATE model_me.scenes SET anchor_set_at = NULL WHERE id = $1', [sceneId]);
  await dropped(mina);
  assert.deepEqual(wornFrom(await look(mina), 0), { place: 'the anchor', referenceId: shirt.referenceId });
});
