import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ok, save, shoot, viaMcp } from '../support/asking.ts';
import type { Named, Saved } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** Which file leads a shoot when there are recordings in it, two people with one name, or a portrait that leads it (AGE-180, decision 0019). */
interface Used extends Saved { usage: string; fromEarlierShoot?: boolean }
interface Retrieved {
  outcome: string; nextStep?: string;
  characters: { name: string; identity: Used[]; lastInScene?: { reference: Saved | null; usage: string } }[];
  scene: { version: number; anchor: Used | null; previousFrame: Used | null } | null;
}

let service: TestService;
let browser: Browser;
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
});
after(async () => { await service.stop(); });

async function studio(...names: string[]) {
  const who: TestAgent = await createAgent(service, browser, await createWorkspace(browser, names.join(' ')));
  const people: Named[] = [];
  const faces: Saved[] = [];
  for (const [index, name] of names.entries()) {
    const { character } = await ok<{ character: Named }>(who, 'character_define', { mutationKey: who.nextKey(), name, ...(names.slice(0, index).some((other) => other.toLowerCase() === name.toLowerCase()) ? { confirmDistinct: true } : {}) });
    people.push(character);
    faces.push(await save(who, 'face.jpg', { characters: [{ characterId: character.characterId, role: 'primary_identity' }] }));
  }
  const { sceneId } = await shoot(who, 'Rooftop');
  const into = (file: string) => (...shown: Named[]) => save(who, file, { sceneId, characters: shown.map(({ characterId }) => ({ characterId })) });
  const look = async (...asked: Named[]): Promise<Retrieved> => {
    const input = { characters: asked.map(({ characterId }) => ({ by: 'id', characterId })), intent: { kind: 'continue_scene', sceneId } };
    const answer = await ok<Retrieved>(who, 'reference_retrieve', input);
    assert.deepEqual(await viaMcp(service, who, 'reference_retrieve', input), answer);
    return answer;
  };
  const choose = async (file: Saved | null): Promise<void> => {
    const { scene } = await look(people[0] ?? assert.fail());
    await ok(who, 'scene_anchor_set', { sceneId, expectedVersion: scene?.version, referenceId: file?.referenceId ?? null, mutationKey: who.nextKey() });
  };
  return { who, people, faces, sceneId, frame: into('side.png'), clip: into('clip.mp4'), line: into('voice.wav'), look, choose };
}

const CUT = 'What one file of the scene cuts off or hides comes from another one: shoes from one that shows the same clothes, the floor from one that shows the same place. If none does, choose it yourself and tell the user.';
const LEADS = 'place, light, colours, photographic style and aspect ratio come from it, also when another file of the scene shows another place. If your generator does not offer that aspect ratio, take the nearest one. Angle, distance and pose are the new picture’s own. All of this holds unless the user says otherwise.';
const RECORDING = 'It is a recording: nothing that can be seen comes from it.';
const DESCRIBE = 'No file here shows anything of the shoot: for a picture or a video the user has to say which place, light and clothes it should have.';
const from = (name: string): string => `Hair and everything ${name} wears and carries come from this file.`;

/** What the newest file says where no anchor can be seen: that it leads, then `about` those who are in it or not, and what comes from it when it is only a detail. */
const NO_ANCHOR = 'The scene has no anchor, so unless';
const HEARD_ANCHOR = 'The anchor is a recording, so for everything that can be seen, unless';
const newestLeads = (why: string, about: string, instead: string): string => `${why} this file shows only a detail or an object, the scene follows this file, its newest picture or video: ${LEADS} ${about} ${instead}`;
const but = (gives: string): string => `But when this file shows only a detail or an object, take ${gives}, aspect ratio included, then comes from the newest file of the scene that shows more than a detail: library_search with sceneId lists them. Leave out anybody else it shows.`;
/** The file shows somebody who was asked for, or names nobody; or it names only others. */
const JUST_THAT = but('just that from it. Everything else');
const NOTHING = but('nothing from it. Everything');
const notIn = (name: string): string => `It does not show ${name}: nothing of what ${name} wears comes from it.`;
const keepOut = (name: string): string => `It shows ${name}, not asked for: keep ${name} out of the new picture.`;

test('a recording saved last changes nothing: the newest picture leads and dresses, for one and for two characters', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail()], frame, clip, line, look, choose } = await studio('Mina', 'Tom');
  const first = await frame(mina);
  await choose(first);
  const newer = await frame(mina);
  const before = [await look(mina), await look(mina, tom)];
  await line(mina);
  assert.deepEqual([await look(mina), await look(mina, tom)], before);
  assert.equal(before[0]?.scene?.previousFrame?.referenceId, newer.referenceId);
  assert.ok(before[0].scene.previousFrame.usage.endsWith(from('Mina')));

  // Between two pictures, with somebody else in the newest, and after the anchor was chosen again.
  const last = await clip(tom);
  const between = await look(mina, tom);
  await line(mina, tom);
  assert.deepEqual(await look(mina, tom), between);
  assert.deepEqual([between.scene?.previousFrame?.referenceId, between.characters[0]?.lastInScene?.reference?.referenceId], [last.referenceId, newer.referenceId], 'a video counts');
  await choose(first);
  const chosen = await look(mina);
  assert.match(chosen.scene?.anchor?.usage ?? '', new RegExp(from('Mina')));
  await line(mina);
  assert.deepEqual(await look(mina), chosen, 'a recording after the choice is no newer picture');
});

test('a scene of recordings only goes on, says that the user has to describe a picture, and asks nobody about clothes', async () => {
  const { who, people: [mina = assert.fail(), tom = assert.fail()], line, look, choose } = await studio('Mina', 'Tom');
  await line(mina);
  const newest = await line(tom);
  const alone = await look(mina, tom);
  assert.deepEqual([alone.outcome, alone.nextStep, alone.scene?.anchor, alone.scene?.previousFrame?.referenceId], ['ready', undefined, null, newest.referenceId]);
  assert.equal(alone.scene?.previousFrame?.usage, `This is the newest file of the scene. ${RECORDING} ${DESCRIBE}`);
  for (const item of alone.characters) {
    assert.ok(!('lastInScene' in item));
    assert.ok(item.identity[0]?.usage.endsWith(' For hair and clothes in this scene see previousFrame.'));
  }

  // A picture from elsewhere as the anchor leads. The recording points to it, and says whom it does not show.
  await choose(await save(who, 'still.webp', { characters: [{ characterId: mina.characterId }] }));
  const both = await look(mina, tom);
  assert.deepEqual([both.outcome, both.nextStep], ['ready', undefined]);
  assert.equal(both.scene?.anchor?.usage, `The scene follows this file: ${LEADS} ${from('Mina')} It does not show Tom: nothing of what Tom wears comes from it.`);
  assert.equal(both.scene.previousFrame?.usage, `This is the newest file of the scene. ${RECORDING} For that see the anchor. It does not show Tom: for a picture or a video the user has to say what Tom wears and carries.`);
  assert.ok(both.characters[0]?.identity[0]?.usage.endsWith(' In this scene hair and clothes come from the anchor.'));
  assert.ok(both.characters[1]?.identity[0]?.usage.endsWith(' For hair and clothes in this scene see previousFrame.'));
  const { scene } = await look(mina);
  assert.equal(scene?.previousFrame?.usage, `This is the newest file of the scene. ${RECORDING} For that see the anchor.`);
});

test('a recording as the anchor says that it is one, and for everything that can be seen the scene has none', async () => {
  const { who, people: [mina = assert.fail(), tom = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Tom');
  const elsewhere = await save(who, 'voice.wav', { characters: [{ characterId: mina.characterId }] });
  const CHOSEN = `The user chose this file as the anchor. ${RECORDING}`;
  await choose(elsewhere);
  const empty = await look(mina);
  assert.deepEqual([empty.outcome, empty.nextStep, empty.scene?.previousFrame], ['ready', undefined, null]);
  assert.equal(empty.scene?.anchor?.usage, `${CHOSEN} ${DESCRIBE}`);
  assert.ok(empty.characters[0]?.identity[0]?.usage.endsWith(' For hair and clothes in this scene see the anchor.'));

  const own = await line(mina);
  const heard = await look(mina);
  assert.deepEqual([heard.scene?.anchor?.usage, heard.scene?.previousFrame?.usage], [CHOSEN, `This is the newest file of the scene. ${RECORDING} ${DESCRIBE}`]);
  await choose(own);
  const same = await look(mina);
  assert.deepEqual([same.scene?.anchor?.usage, same.scene?.previousFrame?.usage], [`${CHOSEN} ${DESCRIBE}`, 'This is the same file as the anchor, which says what it is for.']);

  const older = await frame(mina);
  const newest = await frame(tom);
  await choose(own);
  const seen = await look(mina);
  assert.equal(seen.scene?.anchor?.usage, `${CHOSEN} For that see previousFrame.`);
  assert.equal(seen.scene.previousFrame?.referenceId, newest.referenceId);
  assert.equal(seen.scene.previousFrame.usage, `${newestLeads(HEARD_ANCHOR, `${notIn('Mina')} ${keepOut('Tom')}`, NOTHING)} ${CUT}`);
  assert.equal(seen.characters[0]?.lastInScene?.reference?.referenceId, older.referenceId);
  assert.ok(seen.characters[0].lastInScene.usage.includes(from('Mina')), 'chosen after the picture, and still it dresses nobody');
});

test('without an anchor the newest file leads unless it is only a detail, and the answer says where everything else comes from then', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Tom');
  const NEITHER = 'It does not show Mina or Tom: nothing of what Mina and Tom wear comes from it.';
  const leads = async (...asked: Named[]): Promise<string> => (await look(...asked)).scene?.previousFrame?.usage ?? '';

  await frame();
  assert.equal(await leads(mina), newestLeads(NO_ANCHOR, notIn('Mina'), JUST_THAT), 'nobody who was asked for has a file in the scene');
  const hers = await frame(mina);
  assert.equal(await leads(mina), newestLeads(NO_ANCHOR, from('Mina'), JUST_THAT), 'the newest file shows her');
  const sword = await frame();
  assert.equal(await leads(mina), `${newestLeads(NO_ANCHOR, notIn('Mina'), JUST_THAT)} ${CUT}`);
  assert.equal(await leads(tom), newestLeads(NO_ANCHOR, notIn('Tom'), JUST_THAT), 'Tom joins, and no file shows him');
  assert.equal(await leads(mina, tom), `${newestLeads(NO_ANCHOR, NEITHER, JUST_THAT)} ${CUT}`, 'only one of the two has a file, and the other one joins');

  await frame(tom);
  await frame();
  assert.equal(await leads(mina, tom), `${newestLeads(NO_ANCHOR, NEITHER, JUST_THAT)} ${CUT}`, 'each has an older file');
  await frame(mina, tom);
  assert.equal(await leads(mina, tom), newestLeads(NO_ANCHOR, 'Hair and everything Mina and Tom wear and carry come from this file.', JUST_THAT), 'everybody is in the newest file');
  await frame();
  assert.equal(await leads(mina, tom), `${newestLeads(NO_ANCHOR, NEITHER, JUST_THAT)} ${CUT}`, 'both are in the same file');

  for (const anchor of [hers, sword]) {
    await choose(anchor);
    assert.ok((await leads(mina)).startsWith('This is the newest picture or video of the scene. For place, light, colours'), 'an anchor that can be seen leads');
  }
  await choose(await line(mina));
  assert.equal(await leads(mina), `${newestLeads(HEARD_ANCHOR, notIn('Mina'), JUST_THAT)} ${CUT}`, 'a recording as the anchor shows nothing, so it is as without one');
});

test('a detail that names a thing leads no more than one that names nobody, whether the thing was asked for or not', async () => {
  const { people: [mina = assert.fail(), watch = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Watch');
  const full = await frame(mina);
  const detail = await frame(watch);
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    const alone = await look(mina);
    assert.deepEqual([alone.scene?.previousFrame?.referenceId, alone.characters[0]?.lastInScene?.reference?.referenceId], [detail.referenceId, full.referenceId]);
    assert.equal(alone.scene?.previousFrame?.usage, `${newestLeads(why, `${notIn('Mina')} ${keepOut('Watch')}`, NOTHING)} ${CUT}`);
    const both = await look(mina, watch);
    assert.deepEqual(both.characters.map((item) => item.lastInScene?.reference?.referenceId), [full.referenceId, undefined]);
    assert.equal(both.scene?.previousFrame?.usage, `${newestLeads(why, `${from('Watch')} ${notIn('Mina')}`, JUST_THAT)} ${CUT}`);
    await choose(await line(mina));
  }
});

test('two details in a row: the text never sends the reader to the one before, but to the newest file that shows more than a detail, and the search lists it', async () => {
  const { who, people: [mina = assert.fail()], sceneId, frame, line, look, choose } = await studio('Mina');
  const full = await frame(mina);
  const sleeve = await frame(mina);
  const button = await frame();
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    const answer = await look(mina);
    assert.deepEqual([answer.scene?.previousFrame?.referenceId, answer.characters[0]?.lastInScene?.reference?.referenceId], [button.referenceId, sleeve.referenceId]);
    const usage = answer.scene?.previousFrame?.usage ?? '';
    assert.equal(usage, `${newestLeads(why, notIn('Mina'), JUST_THAT)} ${CUT}`);
    assert.doesNotMatch(usage, /lastInScene/);
    const { references } = await ok<{ references: Saved[] }>(who, 'library_search', { sceneId });
    assert.deepEqual(references.map((file) => file.referenceId).filter((id) => [full, sleeve, button].some((file) => file.referenceId === id)), [button, sleeve, full].map((file) => file.referenceId), 'the newest first');
    await choose(await line(mina));
  }
});

test('a thing that is a character and was not asked for: nothing comes from a detail of it, unless somebody who was asked for is in the file too', async () => {
  const { people: [mina = assert.fail(), watch = assert.fail(), ring = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Watch', 'Ring');
  await frame(mina);
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    await frame(watch, ring);
    assert.equal((await look(mina)).scene?.previousFrame?.usage, `${newestLeads(why, `${notIn('Mina')} ${keepOut('Watch and Ring')}`, NOTHING)} ${CUT}`);
    await frame(mina, watch);
    assert.equal((await look(mina)).scene?.previousFrame?.usage, newestLeads(why, `${from('Mina')} ${keepOut('Watch')}`, JUST_THAT));
    await choose(await line(mina));
  }
});

test('a thing in the newest file, asked for together with somebody who is in no file of the scene: just the thing comes from it, and only those who were not asked for stay out', async () => {
  const { people: [mina = assert.fail(), watch = assert.fail(), tom = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Watch', 'Tom');
  await frame(tom);
  const detail = await frame(watch);
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    const answer = await look(mina, watch);
    assert.deepEqual([answer.scene?.previousFrame?.referenceId, answer.characters.map((item) => item.lastInScene?.reference)], [detail.referenceId, [null, undefined]]);
    assert.equal(answer.scene?.previousFrame?.usage, newestLeads(why, `${from('Watch')} ${notIn('Mina')}`, JUST_THAT));
    await choose(await line(tom));
  }
});

test('one person with an older file and a newer one: the newest leads when it is a full picture, and when it is a detail saved under her a fuller one does', async () => {
  const { people: [mina = assert.fail()], frame, line, look, choose } = await studio('Mina');
  await frame(mina);
  const newest = await frame(mina);
  // Only who looks at the file knows which of the two it is, so the answer is the same and says both.
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    const answer = await look(mina);
    assert.deepEqual([answer.scene?.previousFrame?.referenceId, answer.characters[0]?.lastInScene, answer.nextStep], [newest.referenceId, undefined, undefined]);
    assert.equal(answer.scene?.previousFrame?.usage, newestLeads(why, from('Mina'), JUST_THAT));
    await choose(await line(mina));
  }
});

test('two people who each have an older file: with a detail as the newest one, everything else comes from the newest file that shows more than a detail, and each file has the clothes of its own', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Tom');
  const own = [await frame(mina), await frame(tom)];
  const detail = await frame();
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    const answer = await look(mina, tom);
    assert.equal(answer.scene?.previousFrame?.referenceId, detail.referenceId);
    assert.deepEqual(answer.characters.map((item) => item.lastInScene?.reference?.referenceId), own.map((file) => file.referenceId));
    assert.ok(answer.characters.every((item) => item.lastInScene?.usage.includes(from(item.name))));
    assert.equal(answer.scene.previousFrame.usage, `${newestLeads(why, 'It does not show Mina or Tom: nothing of what Mina and Tom wear comes from it.', JUST_THAT)} ${CUT}`);
    await choose(await line(mina));
  }
});

test('of two people only one is in the newest file: it leads unless it is only a detail; and for somebody who joins nothing comes from a detail of him', async () => {
  const { people: [mina = assert.fail(), tom = assert.fail(), kai = assert.fail()], frame, line, look, choose } = await studio('Mina', 'Tom', 'Kai');
  const hers = await frame(mina);
  const his = await frame(tom);
  for (const why of [NO_ANCHOR, HEARD_ANCHOR]) {
    const both = await look(mina, tom);
    assert.deepEqual([both.scene?.previousFrame?.referenceId, both.characters[0]?.lastInScene?.reference?.referenceId], [his.referenceId, hers.referenceId]);
    assert.equal(both.scene?.previousFrame?.usage, `${newestLeads(why, `${from('Tom')} ${notIn('Mina')}`, JUST_THAT)} ${CUT}`);
    const joins = await look(kai);
    assert.equal(joins.scene?.previousFrame?.usage, newestLeads(why, `${notIn('Kai')} ${keepOut('Tom')}`, NOTHING));
    assert.equal(joins.nextStep, 'No file of this scene shows Kai yet: ask the user what Kai wears and carries here, if they have not said it. When they name clothes, look with library_search for a saved picture that shows them. Take the clothes from it, but not its place, its light or anybody else in it. The hair of Kai stays as in the first picture or video under identity unless the user says otherwise.');
    await choose(await line(mina));
  }
});

test('two different characters with one name are told apart by the id in every text, and only then', async () => {
  const { people: [one = assert.fail(), two = assert.fail(), tom = assert.fail()], frame, look, choose } = await studio('Mina', 'mina', 'Tom');
  const [first, second] = [`Mina (${one.characterId})`, `mina (${two.characterId})`];
  /** Every text of an answer, without what was recorded about the files. */
  const texts = ({ nextStep, characters, scene }: Retrieved): string[] =>
    [nextStep, scene?.anchor?.usage, scene?.previousFrame?.usage, ...characters.flatMap((item) => [item.lastInScene?.usage, ...item.identity.map((file) => file.usage)])].flatMap((text) => text ?? []);
  const toldApart = (answer: Retrieved): void => { for (const text of texts(answer)) assert.doesNotMatch(text, /\bmina\b(?! \(chr_[0-9a-z]{26}\))/i, text); };

  await frame(one, two);
  const single = await look(one);
  toldApart(single);
  assert.equal(single.scene?.previousFrame?.usage, newestLeads(NO_ANCHOR, `${from(first)} ${keepOut(second)}`, JUST_THAT));
  const both = await look(one, two);
  toldApart(both);
  assert.ok(both.scene?.previousFrame?.usage.endsWith(`Hair and everything ${first} and ${second} wear and carry come from this file. ${JUST_THAT}`));

  // The other one only in the older file, which is the anchor.
  const apart = await studio('Mina', 'MINA', 'Tom');
  const [her = assert.fail(), other = assert.fail(), him = assert.fail()] = apart.people;
  const older = await apart.frame(other, him);
  await apart.choose(older);
  await apart.frame(her);
  const later = await apart.look(her);
  toldApart(later);
  assert.ok(later.scene?.anchor?.usage.includes(`keep MINA (${other.characterId}) and Tom out of the new picture.`));
  assert.ok(later.scene?.previousFrame?.usage.endsWith(from(`Mina (${her.characterId})`)));

  // Nobody of that name twice in what the answer speaks of: as always.
  await choose(null);
  await frame(tom);
  await frame(tom);
  const plain = await look(tom);
  assert.ok(plain.scene?.previousFrame?.usage.endsWith(`${from('Tom')} ${JUST_THAT}`));
  assert.ok(texts(plain).every((text) => !text.includes('chr_')));
  const asking = await studio('Mina', 'Mina');
  await asking.frame();
  const nobody = await asking.look(...asking.people);
  toldApart(nobody);
  assert.match(nobody.nextStep ?? '', /^No file of this scene shows Mina \(chr_[^)]+\) or Mina \(chr_[^)]+\) yet: ask the user what/);
  const missing = await ok<Retrieved>(asking.who, 'reference_retrieve', { characters: [{ by: 'id', characterId: (await ok<{ character: Named }>(asking.who, 'character_define', { mutationKey: asking.who.nextKey(), name: 'Mina', confirmDistinct: true })).character.characterId }, { by: 'id', characterId: asking.people[0]?.characterId }], intent: { kind: 'new_scene' } });
  assert.match(missing.nextStep ?? '', /^Mina \(chr_[^)]+\) has no trusted file/);
});

test('a trusted portrait that leads the shoot does not say the contrary at the identity files, in each of the three places', async () => {
  const { who, people: [mina = assert.fail(), tom = assert.fail()], faces: [face = assert.fail()], sceneId, frame, look, choose } = await studio('Mina', 'Tom');
  const ONLY = 'Use it only for who this character is. Do not carry over its outfit, accessories, setting, lighting or mood unless the user asks for them.';
  const at = (answer: Retrieved, file: Saved): string | undefined => answer.characters[0]?.identity.find((item) => item.referenceId === file.referenceId)?.usage;
  const ALSO = (place: string): string => `Use it for who this character is. It is also ${place}: what stands there counts for everything else in it.`;

  const portrait = await save(who, 'still.webp', { sceneId, characters: [{ characterId: mina.characterId, role: 'primary_identity' }] });
  assert.equal(at(await look(mina), portrait), `${ALSO('previousFrame')} In this scene hair and clothes come from previousFrame.`);
  assert.equal(at(await look(mina), face), `${ONLY} In this scene hair and clothes come from previousFrame.`, 'the others stay as they are');
  await frame(tom);
  assert.equal(at(await look(mina), portrait), `${ALSO('lastInScene')} In this scene hair and clothes come from lastInScene.`);
  await choose(portrait);
  const leads = await look(mina);
  assert.equal(at(leads, portrait), `${ALSO('the anchor')} In this scene hair and clothes come from the anchor.`);
  assert.ok(leads.scene?.anchor?.usage.includes(from('Mina')));
  await choose(face);
  assert.equal(at(await look(mina), face), `${ALSO('the anchor')} In this scene hair and clothes come from the anchor.`, 'also from outside the scene');
  assert.equal(at(await look(mina), portrait), `${ALSO('lastInScene')} In this scene hair and clothes come from the anchor.`);

  // A trusted voice says nothing that a recording at another place would contradict.
  const voice = await save(who, 'voice.wav', { sceneId, characters: [{ characterId: mina.characterId, role: 'primary_identity' }] });
  await choose(voice);
  assert.equal(at(await look(mina), voice), `${ONLY} In this scene hair and clothes come from lastInScene.`);
});
