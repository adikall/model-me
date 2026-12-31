import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { define, find, ok, refusal, save, shoot, viaMcp } from '../support/asking.ts';
import type { Named, Shoot } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** library_rename (AGE-169): a name can be put right, and whoever asks for the old one still finds the character. */
let service: TestService;
let browser: Browser;
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
});
after(async () => { await service.stop(); });

interface Asked { outcome: string; question: string; candidates: Named[]; candidateCount: number }
type Renamed = { outcome: 'character_renamed'; character: Named; replayed: boolean };
const lone = async (name: string, scopes?: string[]): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name), 'Agent', scopes);
const change = (who: TestAgent, target: Named, input: object) => ({ target: { kind: 'character', characterId: target.characterId }, expectedVersion: target.version, mutationKey: who.nextKey(), ...input });
const rename = async (who: TestAgent, target: Named, input: object): Promise<Named> => {
  const result = await ok<Renamed>(who, 'library_rename', change(who, target, input));
  assert.equal(result.outcome, 'character_renamed', JSON.stringify(result));
  assert.equal(result.character.version, target.version + 1);
  return result.character;
};

test('a new name keeps the old one as an alias, and both find the character; files show the new name', async () => {
  const who = await lone('Keeps');
  const lena = await define(who, 'Lena', ['Leni']);
  const file = await save(who, 'face.jpg', { characters: [{ characterId: lena.characterId }] });
  const helena = await rename(who, lena, { name: 'Helena' });
  assert.deepEqual([helena.name, helena.aliases], ['Helena', ['Leni', 'Lena']]);
  for (const query of ['Lena', 'Helena', 'leni']) assert.deepEqual((await find(who, { query })).characters, [helena], query);
  const inspected = await ok<{ character: Named }>(who, 'character_inspect', { character: { by: 'name', name: 'Lena' } });
  assert.deepEqual(inspected.character, helena);
  const [shown] = (await find(who)).references;
  assert.deepEqual([shown?.characters[0]?.name, shown?.version], ['Helena', file.version]);
});

test('the old name goes when the call says so, and no recorded answer keeps it', async () => {
  const who = await lone('Drops');
  const defineInput = { mutationKey: 'define:character:wrongname:01', name: 'Wrongname' };
  const { character } = await ok<{ character: Named }>(who, 'character_define', defineInput);
  const right = await rename(who, character, { name: 'Rosa', dropOldName: true, mutationKey: 'rename:wrongname:to:rosa:1' });
  assert.deepEqual([right.name, right.aliases], ['Rosa', []]);
  assert.deepEqual((await find(who, { query: 'Wrongname' })).characters, []);
  const kept = await service.database.query(`SELECT string_agg(m::text, ' ') AS t FROM model_me.mutations m WHERE workspace_id = '${who.workspaceId}'`);
  assert.doesNotMatch(String(kept[0]?.t), /wrongname/i);
  // The old call, sent again, neither brings the name back nor claims anything that is not so.
  assert.deepEqual(await refusal(who, 'character_define', defineInput), [409, 'already_done', []]);
  assert.deepEqual((await find(who)).characters, [right]);
  // Taking an alias off does the same.
  const both = await rename(who, right, { aliases: { add: ['Nickname'] } });
  const without = await rename(who, both, { aliases: { remove: ['nickname'] } });
  assert.deepEqual(without.aliases, []);
  const later = await service.database.query(`SELECT string_agg(m::text, ' ') AS t FROM model_me.mutations m WHERE workspace_id = '${who.workspaceId}'`);
  assert.doesNotMatch(String(later[0]?.t), /nickname/i);
});

test('the folding rule: only the case, an own alias, repeated words', async () => {
  const who = await lone('Folds');
  const first = await define(who, 'mina', ['Minnie', 'Café']);
  const upper = await rename(who, first, { name: 'Mina' });
  assert.deepEqual([upper.name, upper.aliases], ['Mina', ['Minnie', 'Café']], 'only the case: no alias is left behind');
  const minnie = await rename(who, upper, { name: 'MINNIE' });
  assert.deepEqual([minnie.name, minnie.aliases], ['MINNIE', ['Café', 'Mina']], 'an alias that becomes the name stops being one');
  const more = await rename(who, minnie, { aliases: { add: ['cafe\u0301', 'minnie', 'Mia', 'MIA'], remove: ['MINA', 'nobody'] } });
  assert.deepEqual([more.name, more.aliases], ['MINNIE', ['Café', 'Mia']]);
  // A second character of the same name keeps being possible to correct: a word it already has is no news.
  const other = await define(who, 'Mia');
  const again = await rename(who, other, { name: 'MIA' });
  assert.equal(again.name, 'MIA');
});

test('a word that belongs to another character asks back and says which word clashes', async () => {
  const who = await lone('Clashes');
  const [mina, tom] = [await define(who, 'Mina', ['Minnie']), await define(who, 'Tom')];
  for (const [input, word] of [[{ name: 'MINA' }, 'MINA'], [{ name: 'minnie' }, 'minnie'], [{ aliases: { add: ['Tomas', 'Minnie'] } }, 'Minnie']] as const) {
    const call = change(who, tom, input);
    const asked = await ok<Asked>(who, 'library_rename', call);
    assert.equal(asked.outcome, 'needs_disambiguation');
    assert.ok(asked.question.includes(`"${word}"`) && !asked.question.includes('Tomas'), asked.question);
    assert.deepEqual([asked.candidates, asked.candidateCount], [[mina], 1]);
    assert.deepEqual(await viaMcp(service, who, 'library_rename', call), asked, 'the same over MCP, and the key was not used up');
  }
  assert.deepEqual((await find(who, { query: 'tom' })).characters, [tom], 'nothing changed');
  assert.equal((await rename(who, tom, { name: 'Mina', confirmDistinct: true })).name, 'Mina');
});

test('at most 20 aliases, the old name included, and the answer says how to go on', async () => {
  const who = await lone('Many');
  const full = await define(who, 'Full', Array.from({ length: 20 }, (_, index) => `Alias ${String(index)}`));
  assert.deepEqual(await refusal(who, 'library_rename', change(who, full, { name: 'Other' })), [400, 'invalid_input', ['aliases']]);
  assert.deepEqual(await refusal(who, 'library_rename', change(who, full, { aliases: { add: ['One more'] } })), [400, 'invalid_input', ['aliases.add']]);
  assert.equal((await rename(who, full, { name: 'Alias 3' })).aliases.length, 20, 'the old name takes the place of the alias');
});

test('a scene is renamed, and two may share a name', async () => {
  const who = await lone('Scenes');
  const [roof, bar] = [await shoot(who, 'Roof'), await shoot(who, 'Bar')];
  const call = { target: { kind: 'scene', sceneId: bar.sceneId }, expectedVersion: bar.version, mutationKey: who.nextKey(), name: 'Roof' };
  const done = await ok<{ outcome: string; scene: Shoot; replayed: boolean }>(who, 'library_rename', call);
  assert.deepEqual(done, { outcome: 'scene_renamed', scene: { ...bar, name: 'Roof', version: 2 }, replayed: false });
  assert.deepEqual(await viaMcp(service, who, 'library_rename', call), { ...done, replayed: true });
  assert.deepEqual((await find(who)).scenes.map((item) => item.name), ['Roof', 'Roof']);
  for (const extra of [{ aliases: { add: ['Top'] } }, { dropOldName: true }]) {
    assert.deepEqual(await refusal(who, 'library_rename', { ...call, expectedVersion: 2, mutationKey: who.nextKey(), ...extra }), [400, 'invalid_input', [Object.keys(extra)[0]]]);
  }
  assert.deepEqual(await refusal(who, 'library_rename', { target: { kind: 'scene', sceneId: roof.sceneId }, expectedVersion: 1, mutationKey: who.nextKey() }), [400, 'invalid_input', ['name']]);
});

test('refusals: stale, unknown, another workspace, no change, nothing to drop, reading only', async () => {
  const [who, stranger] = [await lone('Refuses'), await lone('Elsewhere')];
  const mina = await define(who, 'Mina');
  assert.deepEqual(await refusal(who, 'library_rename', { ...change(who, mina, { name: 'Ada' }), expectedVersion: 7 }), [409, 'version_conflict', []]);
  assert.deepEqual(await refusal(who, 'library_rename', change(who, { ...mina, characterId: `chr_${'0'.repeat(26)}` }, { name: 'Ada' })), [404, 'not_found', ['target.characterId']]);
  assert.deepEqual(await refusal(stranger, 'library_rename', change(stranger, mina, { name: 'Ada' })), [404, 'not_found', ['target.characterId']]);
  for (const nothing of [{}, { aliases: {} }]) assert.deepEqual(await refusal(who, 'library_rename', change(who, mina, nothing)), [400, 'invalid_input', ['']]);
  assert.deepEqual(await refusal(who, 'library_rename', change(who, mina, { dropOldName: true, aliases: { add: ['Ada'] } })), [400, 'invalid_input', ['dropOldName']]);
  const reader = await createAgent(service, browser, who.workspaceId, 'Reader', ['library:read']);
  assert.deepEqual(await refusal(reader, 'library_rename', change(reader, mina, { name: 'Ada' })), [403, 'forbidden', []]);
  assert.deepEqual((await find(who)).characters, [mina]);
});

test('two agents that take the same name at the same moment: one gets it, the other is asked', async () => {
  const who = await lone('Same moment');
  const two = [await define(who, 'One'), await define(who, 'Two')];
  const answers = await Promise.all(two.map((item) => ok<{ outcome: string }>(who, 'library_rename', change(who, item, { name: 'Nova' }))));
  assert.deepEqual(answers.map((item) => item.outcome).sort(), ['character_renamed', 'needs_disambiguation']);
  assert.doesNotMatch(service.logs.join(''), /Nova|Mina/);
});
