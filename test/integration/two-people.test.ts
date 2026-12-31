import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { define, find, ok, save, shoot, viaMcp } from '../support/asking.ts';
import type { Named, Saved } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** A shoot with two people whose newest file shows only one of them (AGE-176): nobody ends up in the other one's clothes. */
interface Retrieved {
  outcome: string; missing?: string[]; nextStep?: string;
  characters: { characterId: string; name: string; identity: (Saved & { usage: string })[]; lastInScene?: { reference: Saved | null; usage: string } }[];
  scene: { anchor: (Saved & { usage: string }) | null; previousFrame: (Saved & { usage: string }) | null } | null;
}

let service: TestService;
let browser: Browser;
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
});
after(async () => { await service.stop(); });
const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const next = async (who: TestAgent, sceneId: string, people: Named[]): Promise<Retrieved> => {
  const input = { characters: people.map(({ characterId }) => ({ by: 'id', characterId })), intent: { kind: 'continue_scene', sceneId } };
  const answer = await ok<Retrieved>(who, 'reference_retrieve', input);
  assert.deepEqual(await viaMcp(service, who, 'reference_retrieve', input), answer);
  return answer;
};

test('each person chosen comes with the newest file of the scene that shows them, and the answer says when the newest one does not', async () => {
  const who = await lone('Street');
  const [ilse, ivo, kai] = [await define(who, 'Ilse'), await define(who, 'Ivo'), await define(who, 'Kai')];
  for (const { characterId } of [ilse, ivo, kai]) await save(who, 'face.jpg', { characters: [{ characterId, role: 'primary_identity' }] });
  const { sceneId } = await shoot(who, 'Street');
  const wearing = (person: Named, outfit: string) => ({ characterId: person.characterId, tags: [{ category: 'outfit', value: outfit }] });
  await save(who, 'side.png', { sceneId, characters: [wearing(ilse, 'green coat')] });
  const ofIlse = await save(who, 'side.png', { sceneId, characters: [wearing(ilse, 'red coat')] });
  const ofIvo = await save(who, 'still.webp', { sceneId, characters: [wearing(ivo, 'blue suit')] });

  const withIlse = await next(who, sceneId, [ilse]);
  assert.equal(withIlse.outcome, 'ready');
  assert.equal(withIlse.scene?.previousFrame?.referenceId, ofIvo.referenceId, 'still there, for place and light');
  const [her] = withIlse.characters;
  assert.equal(her?.lastInScene?.reference?.referenceId, ofIlse.referenceId, 'her newest, not her first');
  assert.match(her.lastInScene.usage, /^This is the newest picture or video of the scene that shows Ilse\. Hair and everything Ilse wears and carries come from this file\. Do not copy its pose: the next picture is a new moment\.$/);
  assert.match(her.identity[0]?.usage ?? '', /accessories.* In this scene hair and clothes come from lastInScene\.$/);
  assert.match(withIlse.scene.previousFrame.usage, /^The scene has no anchor, so unless this file shows only a detail or an object, the scene follows this file, its newest picture or video: place, light, colours, photographic style and aspect ratio come from it.*It does not show Ilse: nothing of what Ilse wears comes from it\. It shows Ivo, not asked for: keep Ivo out of the new picture\. But when this file shows only a detail or an object, take nothing from it\. Everything, aspect ratio included, then comes from the newest file of the scene that shows more than a detail: library_search with sceneId lists them\. Leave out anybody else it shows\. What one file of the scene cuts off or hides comes from another one: [^.]*\. If none does, choose it yourself and tell the user\.$/);
  assert.equal(withIlse.nextStep, undefined);

  const withIvo = await next(who, sceneId, [ivo]);
  assert.deepEqual([withIvo.scene?.previousFrame?.referenceId, withIvo.characters[0]?.lastInScene], [ofIvo.referenceId, undefined], 'the newest file shows him, so nothing changes');
  assert.match(withIvo.characters[0]?.identity[0]?.usage ?? '', /In this scene hair and clothes come from previousFrame\.$/, 'there is no anchor to name');
  assert.match(withIvo.scene?.previousFrame?.usage ?? '', /unless the user says otherwise\. Hair and everything Ivo wears and carries come from this file\. But when this file shows only a detail or an object, take just that from it\. Everything else, .* Leave out anybody else it shows\.$/, 'it shows exactly who was asked for');

  const withBoth = await next(who, sceneId, [ivo, ilse]);
  assert.deepEqual(withBoth.characters.map((item) => [item.name, item.lastInScene?.reference?.referenceId]), [['Ivo', undefined], ['Ilse', ofIlse.referenceId]]);

  const withKai = await next(who, sceneId, [kai]);
  assert.equal(withKai.characters[0]?.lastInScene?.reference, null);
  assert.match(withKai.characters[0].lastInScene.usage, /^No file of this scene shows Kai yet: see nextStep\.$/);
  assert.equal(withKai.outcome, 'ready');
  assert.match(withKai.nextStep ?? '', /^No file of this scene shows Kai yet: ask the user what Kai wears and carries here/);
  assert.match(withKai.scene?.previousFrame?.usage ?? '', /not show Kai.*keep Ivo out/);

  const together = await save(who, 'face.jpg', { sceneId, characters: [wearing(ilse, 'red coat'), wearing(ivo, 'blue suit')] });
  const later = await next(who, sceneId, [ivo, ilse]);
  assert.equal(later.scene?.previousFrame?.referenceId, together.referenceId);
  assert.ok(later.characters.every((item) => !('lastInScene' in item)));
});

test('the anchor and the newest file each say what they are for, whom they do not show and whom to keep out, and nobody gets clothes from them who is not in them', async () => {
  const who = await lone('Anchor');
  const [ilse, ivo, kai] = [await define(who, 'Ilse'), await define(who, 'Ivo'), await define(who, 'Kai')];
  for (const { characterId } of [ilse, ivo]) await save(who, 'face.jpg', { characters: [{ characterId, role: 'primary_identity' }] });
  const { sceneId } = await shoot(who, 'Street');
  const frame = (...people: Named[]) => save(who, 'side.png', { sceneId, characters: people.map(({ characterId }) => ({ characterId })) });
  let version = 1;
  const anchorOn = async ({ referenceId }: Saved): Promise<void> => {
    await ok(who, 'scene_anchor_set', { sceneId, expectedVersion: version, referenceId, mutationKey: who.nextKey() });
    version += 1;
  };
  const ask = async (...people: Named[]) => {
    const { outcome, nextStep, characters, scene } = await next(who, sceneId, people);
    return {
      outcome, nextStep, anchor: scene?.anchor?.usage ?? '', frame: scene?.previousFrame?.usage ?? '',
      identity: characters.map((item) => item.identity[0]?.usage ?? ''), last: characters.map((item) => item.lastInScene?.usage),
    };
  };
  const FOLLOWS = /^The scene follows this file: place, light, colours, photographic style and aspect ratio come from it, also when another file of the scene shows another place\. If your generator does not offer that aspect ratio, take the nearest one\. Angle, distance and pose are the new picture’s own\. All of this holds unless the user says otherwise\./;
  const without = (name: string) => `It does not show ${name}: nothing of what ${name} wears comes from it.`;
  const keepOut = (name: string) => `It shows ${name}, not asked for: keep ${name} out of the new picture.`;
  const see = (files: string) => ` In this scene hair and clothes come from ${files}.`;
  const from = (name: string) => `Hair and everything ${name} wears and carries come from this file.`;
  const NEWEST = 'This is the newest picture or video of the scene. For place, light, colours, photographic style and aspect ratio see the anchor. Angle, distance and pose are the new picture’s own.';
  const CUT = 'What one file of the scene cuts off or hides comes from another one: shoes from one that shows the same clothes, the floor from one that shows the same place. If none does, choose it yourself and tell the user.';

  // The anchor on one of them and the newest file on the other, both ways round.
  for (const [first, second] of [[ivo, ilse], [ilse, ivo]] as const) {
    await anchorOn(await frame(first));
    await frame(second);
    const alone = await ask(second);
    assert.match(alone.anchor, FOLLOWS);
    assert.ok(alone.anchor.endsWith(` ${without(second.name)} ${keepOut(first.name)} ${CUT}`), alone.anchor);
    assert.equal(alone.frame, `${NEWEST} ${from(second.name)}`, 'in previousFrame only');
    assert.ok(alone.identity[0]?.endsWith(see('previousFrame')), alone.identity[0]);
    assert.deepEqual([alone.outcome, alone.nextStep, alone.last], ['ready', undefined, [undefined]]);
    const other = await ask(first);
    assert.ok(other.anchor.endsWith(`otherwise. ${from(first.name)} ${CUT}`), 'in the anchor only, which is also the newest file that shows them');
    assert.ok(other.identity[0]?.endsWith(see('the anchor')), other.identity[0]);
    assert.equal(other.frame, `${NEWEST} ${without(first.name)} ${keepOut(second.name)}`);
    assert.equal(other.last[0], `The newest picture or video of the scene that shows ${first.name} is the anchor, which says what comes from it. Do not copy its pose: the next picture is a new moment.`);
    const together = await ask(first, second);
    assert.deepEqual([together.identity, together.last], [[...other.identity, ...alone.identity], [...other.last, ...alone.last]], 'each is told the same, chosen alone or together');
    assert.ok(together.anchor.endsWith(`otherwise. ${from(first.name)} ${without(second.name)} ${CUT}`), 'nobody to keep out');
    assert.equal(together.frame, `${NEWEST} ${from(second.name)} ${without(first.name)}`);
  }

  // In the anchor and in a newer file, but not in the newest: that newer one says it, and the anchor points there.
  await anchorOn(await frame(ivo));
  await frame(ivo);
  await frame(ilse);
  const newer = await ask(ivo);
  assert.ok(newer.anchor.endsWith(`otherwise. For hair and everything Ivo wears and carries see lastInScene. ${CUT}`), newer.anchor);
  assert.match(newer.last[0] ?? '', /^This is the newest picture or video of the scene that shows Ivo\. Hair and everything Ivo wears and carries come from this file\./);

  // An anchor that is the newest file too: said once.
  await anchorOn(await frame(ilse, ivo));
  const same = await ask(ilse);
  assert.ok(same.anchor.endsWith(`otherwise. ${from('Ilse')} ${keepOut('Ivo')}`), same.anchor);
  assert.equal(same.frame, 'This is the same file as the anchor, which says what it is for.');
  assert.ok(same.identity[0]?.endsWith(see('the anchor')));
  // Two files that show exactly those who were asked for.
  await frame(ivo, ilse);
  const both = await ask(ilse, ivo);
  assert.ok(both.anchor.endsWith(`otherwise. For hair and everything Ilse wears and carries see previousFrame. For hair and everything Ivo wears and carries see previousFrame. ${CUT}`), both.anchor);
  assert.equal(both.frame, `${NEWEST} Hair and everything Ilse and Ivo wear and carry come from this file.`);
  assert.ok(both.identity.length === 2 && both.identity.every((text) => text.endsWith(see('previousFrame'))));

  // An anchor that shows nobody, and somebody whom no file of the scene shows.
  await anchorOn(await save(who, 'still.webp', { sceneId }));
  await frame(ilse);
  const nobody = await ask(ilse, ivo);
  assert.ok(nobody.anchor.endsWith(`It does not show Ilse or Ivo: nothing of what Ilse and Ivo wear comes from it. ${CUT}`), nobody.anchor);
  assert.ok(nobody.identity[0]?.endsWith(see('previousFrame')));
  assert.match(nobody.last[1] ?? '', /newest picture or video of the scene that shows Ivo/);
  assert.equal(nobody.nextStep, undefined, 'a file of the scene shows each of them');

  // Somebody without a trusted file is incomplete, and what to ask about the clothes comes after that.
  const missing = await ask(kai);
  assert.equal(missing.outcome, 'incomplete');
  for (const text of [missing.anchor, missing.frame]) assert.ok(text.includes(without('Kai')) && !text.includes('Hair and everything'), 'in neither');
  assert.match(missing.nextStep ?? '', /^Kai has no trusted file.* No file of this scene shows Kai yet: ask the user what Kai wears and carries here/);
  await frame(kai);
  assert.doesNotMatch((await ask(kai)).nextStep ?? '', /wears and carries/, 'as soon as a file of the scene shows Kai');

  // The anchor may be a file from elsewhere: it can show somebody whom no file of the scene shows.
  const elsewhere = await shoot(who, 'Empty');
  const portrait = await save(who, 'face.jpg', { characters: [{ characterId: ivo.characterId }] });
  await ok(who, 'scene_anchor_set', { sceneId: elsewhere.sceneId, expectedVersion: 1, referenceId: portrait.referenceId, mutationKey: who.nextKey() });
  const empty = await next(who, elsewhere.sceneId, [ivo, ilse]);
  assert.ok(empty.characters[0]?.identity[0]?.usage.endsWith(see('the anchor')));
  assert.match(empty.characters[1]?.identity[0]?.usage ?? '', /For hair and clothes in this scene see nextStep\.$/);
  assert.deepEqual([empty.outcome, empty.scene?.previousFrame], ['ready', null]);
  assert.match(empty.nextStep ?? '', /^No file of this scene shows Ilse yet: ask the user what Ilse wears/);
  await save(who, 'side.png', { sceneId: elsewhere.sceneId, characters: [{ characterId: ilse.characterId }] });
  const known = await next(who, elsewhere.sceneId, [ivo]);
  assert.equal(known.characters[0]?.lastInScene?.reference, null);
  assert.match(known.characters[0].lastInScene.usage, /^No file of this scene shows Ivo yet, but the anchor does and says what comes from it\. Do not copy its pose: the next picture is a new moment\.$/);
  assert.ok(known.scene?.anchor?.usage.endsWith(`${from('Ivo')} ${CUT}`), known.scene?.anchor?.usage);
  assert.equal(known.nextStep, undefined, 'nothing to ask: the anchor shows it');
});

test('a name nobody has exactly is not found, and the answer says how to find Mina Park before somebody makes a second Mina', async () => {
  const who = await lone('Mina');
  await define(who, 'Mina Park');
  const inspected = await ok<Retrieved>(who, 'character_inspect', { character: { by: 'name', name: 'Mina' } });
  const retrieved = await ok<Retrieved>(who, 'reference_retrieve', { characters: [{ by: 'name', name: 'Mina' }], intent: { kind: 'new_scene' } });
  assert.deepEqual([inspected.outcome, retrieved.outcome, retrieved.missing], ['not_found', 'not_found', ['Mina']]);
  for (const { nextStep } of [inspected, retrieved]) assert.match(nextStep ?? '', /library_search with a part of it.*Create a character only when/);
  assert.deepEqual((await ok<{ characters: Named[] }>(who, 'library_search', { query: 'Mina' })).characters.map((item) => item.name), ['Mina Park']);
});

test('one search finds the person, the shoot and the files that have both, as the text at query says', async () => {
  const who = await lone('One search');
  const [ilse, ivo] = [await define(who, 'Ilse'), await define(who, 'Ivo')];
  const { sceneId } = await shoot(who, 'Street week');
  const both = await save(who, 'face.jpg', { sceneId, characters: [{ characterId: ilse.characterId }] });
  await save(who, 'side.png', { sceneId, characters: [{ characterId: ivo.characterId }] });
  await save(who, 'still.webp', { characters: [{ characterId: ilse.characterId }] });
  const found = await find(who, { query: 'Ilse street week' });
  assert.deepEqual([found.characters.map((item) => item.name), found.scenes.map((item) => item.name), found.references.map((item) => item.referenceId)], [['Ilse'], ['Street week'], [both.referenceId]]);
});
