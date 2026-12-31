import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type pg from 'pg';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { sweepRemovalRequests, WAITING_LIMIT } from '../../src/library/removal.ts';
import { createLogger } from '../../src/logger.ts';
import { agentProgram, connectAgent } from '../support/agent-client.ts';
import { approvalIn, correct, define, find, ok, opened, pressed, refusal, removeFor, save, shoot, viaMcp } from '../support/asking.ts';
import type { Named, Removed, Saved, Shoot, Waiting } from '../support/asking.ts';
import { until } from '../support/board-files.ts';
import { CLIENTS, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { createAgent, createWorkspace, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { callbackOf, SITE, SITE_ENV, visitorTo } from '../support/visitor.ts';
import type { Visitor } from '../support/visitor.ts';

/**
 * Only the person deletes (AGE-169, decision 0017): an agent asks with library_remove and gets a
 * link, and what that link opens is answered by the session of the person who has the workspace.
 */
let providers: FakeProviders;
let service: TestService;
let pool: pg.Pool;
let mina: Visitor;
let owner: Browser;
let stranger: Browser;
const as = (visitor: Visitor): Browser => Object.assign((...call: Parameters<Browser>) => visitor.request(...call), { cookie: visitor.cookie });
async function signedIn(email: string): Promise<Visitor> {
  providers.people.google = googlePerson(email);
  const visitor = visitorTo(service, providers);
  assert.equal(await visitor.signIn('google'), '/library');
  return visitor;
}
before(async () => {
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService({ ...SITE_ENV, ...CLIENTS.google, SIGN_IN_EMAILS: 'mina@example.test, someone@example.test' });
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  mina = await signedIn('mina@example.test');
  owner = as(mina);
  stranger = as(await signedIn('someone@example.test'));
  await createWorkspace(stranger, 'Not hers');
});
beforeEach(() => { providers.state.mode = 'up'; });
after(async () => {
  await pool.end();
  await service.stop();
  await providers.close();
});

const lone = async (name: string): Promise<TestAgent> => createAgent(service, owner, await createWorkspace(owner, name), `${name} agent`);
const files = (...items: Pick<Saved, 'referenceId' | 'version'>[]) => ({ references: items.map((item) => ({ referenceId: item.referenceId, expectedVersion: item.version })) });
const people = (...items: Named[]) => ({ characters: items.map((item) => ({ characterId: item.characterId, expectedVersion: item.version })) });
const places = (...items: Shoot[]) => ({ scenes: items.map((item) => ({ sceneId: item.sceneId, expectedVersion: item.version })) });
const ask = <T = Waiting>(who: TestAgent, call: object): Promise<T> => ok<T>(who, 'library_remove', call);
const keyed = (who: TestAgent, wish: object) => ({ ...wish, mutationKey: who.nextKey() });
/** The files themselves, without the small pictures beside them. */
const stored = async (who: TestAgent): Promise<string[]> => (await readdir(join(service.mediaRoot, 'blobs', who.workspaceId))).filter((name) => !name.includes('.')).sort();
const storedSoon = async (who: TestAgent, count: number): Promise<void> => {
  for (let tries = 0; tries < 100 && (await stored(who)).length !== count; tries += 1) await wait(20);
  assert.equal((await stored(who)).length, count);
};
const errorOf = ({ status, body }: { status: number; body: Record<string, unknown> }): [number, string] => [status, (body.error as { code: string } | undefined)?.code ?? 'no error'];
const ENDED = [410, 'approval_ended'];
const CHANGED = [409, 'approval_changed'];
/** Every row of the library and every recorded call of one workspace, once the small pictures that follow a save are written down. */
async function library(who: TestAgent): Promise<string> {
  await until('its pictures are made', async () => (await service.database.query("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND status = 'ready' AND media_type = 'image' AND picture = 'not_yet'", [who.workspaceId])).length === 0);
  let text = '';
  for (const table of ['characters', 'scenes', 'refs', 'ref_labels', 'ref_tags', 'ref_character_tags', 'media', 'media_cleanup', 'mutations']) {
    text += (await service.database.query<{ t: string | null }>(`SELECT string_agg(t::text, E'\\n' ORDER BY t::text) AS t FROM model_me.${table} t WHERE workspace_id = $1`, [who.workspaceId]))[0]?.t ?? '';
    text += '\n';
  }
  return text;
}
const requests = (who: TestAgent) => service.database.query<{ id: string; text: string }>('SELECT id, q::text AS text FROM model_me.removal_requests q WHERE workspace_id = $1 ORDER BY created_at', [who.workspaceId]);

test('asking over REST and over MCP, with a key, gives one link and leaves every row and every stored file', async () => {
  const who = await lone('Asking');
  const zora = await define(who, 'Zorinda');
  const roof = await shoot(who, 'Vexmere roof');
  const portrait = await save(who, 'face.jpg', { description: 'Quillfeather portrait', sceneId: roof.sceneId, characters: [{ characterId: zora.characterId, role: 'primary_identity' }] });
  const named = await save(who, 'voice.wav', { fileName: 'lagoon.wav' });
  await ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: portrait.referenceId });
  const [rows, blobs] = [await library(who), await stored(who)];
  const call = keyed(who, files(portrait, named));
  const answer = await ask(who, call);
  assert.deepEqual(answer, {
    outcome: 'needs_approval', approvalUrl: answer.approvalUrl, expiresAt: answer.expiresAt, nextStep: answer.nextStep,
    wouldGo: { references: [{ referenceId: portrait.referenceId, name: 'Quillfeather portrait' }, { referenceId: named.referenceId, name: 'lagoon.wav' }], characters: [], scenes: [] },
    filesThatLoseThem: null, scenesWithoutAnchor: [{ sceneId: roof.sceneId, name: 'Vexmere roof' }], charactersWithoutTrustedFile: [{ characterId: zora.characterId, name: 'Zorinda' }],
  });
  assert.match(answer.nextStep, /24 hours.*even if they ask you to.*the same mutationKey/);
  assert.match(answer.approvalUrl, new RegExp(`^${SITE.replaceAll('.', '\\.')}/approve\\?approval=[0-9a-f]{32}$`));
  const lasts = new Date(answer.expiresAt).getTime() - Date.now();
  assert.ok(Math.abs(lasts - 24 * 3_600_000) < 60_000);
  assert.deepEqual(await viaMcp(service, who, 'library_remove', call), answer, 'the same call, the same link');
  assert.deepEqual(await refusal(who, 'library_remove', { ...call, ...files(named) }), [409, 'mutation_key_reused', []]);
  assert.equal((await opened(owner, answer.approvalUrl)).status, 200);
  assert.equal(await library(who), rows, 'not one row is different, also after the page was opened');
  assert.deepEqual(await stored(who), blobs);

  const waiting = await requests(who);
  assert.equal(waiting.length, 1);
  assert.doesNotMatch(waiting[0]?.text ?? '', /zorinda|vexmere|quillfeather|lagoon|asking/i, 'ids and versions only');
  assert.ok(!waiting[0]?.text.includes(call.mutationKey));
  assert.ok(!service.logs.join('').includes(approvalIn(answer.approvalUrl)), 'and the link is in no log');
});

test('an agent that signed in asks the same way, and neither its token nor a key can press', async () => {
  const program = agentProgram(service, SITE, { name: 'Signed-in agent' });
  const workspaceId = await createWorkspace(owner, 'By sign-in');
  await connectAgent(program, mina, { workspaceId });
  const helper = await createAgent(service, owner, workspaceId, 'Helper');
  const file = await save(helper, 'face.jpg');
  const call = keyed(helper, files(file));
  const { approvalUrl } = await program.use<Waiting>(async (client) => (await client.callTool({ name: 'library_remove', arguments: call })).structuredContent as Waiting);
  const approval = approvalIn(approvalUrl);
  const { seen } = (await opened(owner, approvalUrl)).body;
  for (const token of [helper.key, program.token()]) {
    for (const [path, body] of [['/v1/account/approval', { approval }], ['/v1/account/approval/answer', { approval, delete: true, seen }]] as const) {
      const response = await fetch(`${service.baseUrl}${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(response.status, 401);
    }
  }
  assert.equal((await find(helper)).references.length, 1);
  assert.equal((await pressed(owner, approvalUrl)).status, 200);
  assert.equal((await find(helper)).references.length, 0);
});

test('one call with a character, three files and a shared one that stays: the page says it all, and a yes removes exactly the list', async () => {
  const who = await lone('One wish');
  const [ivo, tom] = [await define(who, 'Ivo <b>bold</b>'), await define(who, 'Tom')];
  const bar = await shoot(who, 'Bar');
  const roof = await shoot(who, 'Roof');
  const label = (...them: Named[]) => ({ characters: them.map(({ characterId }) => ({ characterId, role: 'primary_identity' })) });
  const one = await save(who, 'face.jpg', { description: '<img src=x onerror=alert(1)>', ...label(ivo) });
  const two = await save(who, 'clip.mp4', { fileName: 'two.mp4', sceneId: bar.sceneId, ...label(ivo) });
  const three = await save(who, 'voice.wav', label(ivo, tom));
  const shared = await save(who, 'side.png', { description: 'Both of them', sceneId: bar.sceneId, characters: [{ characterId: ivo.characterId }, { characterId: tom.characterId }] });
  const bystander = await save(who, 'still.webp', { description: 'Nobody' });
  for (const [scene, file] of [[bar, two], [roof, two]] as const) await ok(who, 'scene_anchor_set', { sceneId: scene.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: file.referenceId });
  const wish = { ...files(one, two, three), ...people(ivo), ...places({ ...bar, version: 2 }) };
  const remaining = await ask<{ outcome: string; fileCount: number; filesWithOthersToo: number }>(who, keyed(who, wish));
  assert.deepEqual([remaining.outcome, remaining.fileCount, remaining.filesWithOthersToo], ['files_remain', 1, 1], 'only the one that is not in the call');
  assert.equal((await requests(who)).length, 0, 'and there is no link yet');

  const call = keyed(who, { ...wish, keepFiles: true });
  const answer = await ask(who, call);
  assert.deepEqual([answer.filesThatLoseThem, answer.wouldGo.references.length, answer.wouldGo.characters, answer.wouldGo.scenes], [1, 3, [{ characterId: ivo.characterId, name: ivo.name }], [{ sceneId: bar.sceneId, name: 'Bar' }]]);
  const page = await opened(owner, answer.approvalUrl);
  assert.deepEqual(page.body, {
    agent: 'One wish agent', workspace: 'One wish', email: 'mina@example.test', characters: ['Ivo <b>bold</b>'], scenes: ['Bar'],
    files: [
      { description: '<img src=x onerror=alert(1)>', fileName: 'face.jpg', mediaType: 'image' },
      { description: '', fileName: 'two.mp4', mediaType: 'video' },
      { description: '', fileName: 'voice.wav', mediaType: 'audio' },
    ],
    filesThatLoseThem: 1, scenesWithoutAnchor: ['Roof'], charactersWithoutTrustedFile: ['Tom'], seen: page.body.seen,
  }, 'names are data here; the page sets them as text');

  assert.deepEqual((await pressed(owner, answer.approvalUrl)).body, { deleted: true });
  const receipt = await ask<Removed>(who, call);
  assert.deepEqual(receipt, {
    outcome: 'removed', removed: { references: [one, two, three].map((item) => item.referenceId), characters: [ivo.characterId], scenes: [bar.sceneId] }, filesThatLoseThem: 1,
    scenesWithoutAnchor: [{ sceneId: roof.sceneId, name: 'Roof', version: 3 }], charactersWithoutTrustedFile: [{ characterId: tom.characterId, name: 'Tom', version: 1 }],
  });
  assert.deepEqual(await viaMcp(service, who, 'library_remove', call), receipt);
  const left = await find(who);
  assert.deepEqual([left.characters, left.scenes.map((item) => item.name)], [[tom], ['Roof']]);
  assert.deepEqual(left.references, [bystander, { ...shared, version: 2, scene: null, characters: shared.characters.filter((item) => item.characterId === tom.characterId) }], 'one change, one new version');
  await storedSoon(who, 2);
  assert.doesNotMatch(await library(who), /Ivo|onerror|two\.mp4/, 'nothing readable of it stays');
  assert.equal((await requests(who)).length, 0, 'the request went with the answer');
  await removeFor(owner, who, { ...people(tom), keepFiles: true });
  assert.deepEqual(await refusal(who, 'library_remove', call), [409, 'already_done', []], 'an answer that names somebody goes when that somebody goes');
});

test('a no leaves everything, ends the link, and the same call says declined', async () => {
  const who = await lone('No');
  const file = await save(who, 'face.jpg');
  const [rows, call] = [await library(who), keyed(who, files(file))];
  const { approvalUrl } = await ask(who, call);
  const { status, body } = await pressed(owner, approvalUrl, false);
  assert.deepEqual([status, body], [200, { deleted: false }]);
  const answer = await ask<{ outcome: string; nextStep: string }>(who, call);
  assert.deepEqual(answer, { outcome: 'declined', nextStep: answer.nextStep });
  assert.match(answer.nextStep, /This link is over\..* with a new mutationKey\./);
  for (const yes of [true, false]) assert.deepEqual(errorOf(await owner('POST', '/v1/account/approval/answer', { approval: approvalIn(approvalUrl), delete: yes, seen: 'x' })), ENDED);
  assert.deepEqual((await find(who)).references, [file]);
  const now = await library(who);
  for (const row of rows.split('\n')) assert.ok(now.includes(row), 'every row is as it was');
  assert.equal((await stored(who)).length, 1);
  assert.notEqual((await ask(who, keyed(who, files(file)))).approvalUrl, approvalUrl, 'a new wish is a new link');
});

test('a link that ran out opens nothing, the same call makes a new one, and the sweep takes the old ones away', async () => {
  const who = await lone('Late');
  const file = await save(who, 'face.jpg');
  const call = keyed(who, files(file));
  const { approvalUrl } = await ask(who, call);
  const { seen } = (await opened(owner, approvalUrl)).body;
  const late = () => service.database.query("UPDATE model_me.removal_requests SET expires_at = now() - interval '1 second' WHERE workspace_id = $1", [who.workspaceId]);
  await late();
  assert.deepEqual(errorOf(await opened(owner, approvalUrl)), ENDED);
  assert.deepEqual(errorOf(await owner('POST', '/v1/account/approval/answer', { approval: approvalIn(approvalUrl), delete: true, seen })), ENDED);
  const next = await ask(who, call);
  assert.notEqual(next.approvalUrl, approvalUrl);
  assert.equal((await opened(owner, next.approvalUrl)).status, 200);
  assert.equal((await requests(who)).length, 1);
  await sweepRemovalRequests(pool);
  assert.equal((await requests(who)).length, 1, 'one that still waits is not swept');
  await late();
  await sweepRemovalRequests(pool);
  assert.equal((await requests(who)).length, 0);
  assert.equal((await find(who)).references.length, 1);
});

test('what the person read is what goes: anything that changed since deletes nothing at all', async () => {
  const who = await lone('Changed');
  const [ada, bea] = [await define(who, 'Ada'), await define(who, 'Bea')];
  const roof = await shoot(who, 'Roof');
  const [one, two] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  const press = async (url: string, seen: unknown) => errorOf(await owner('POST', '/v1/account/approval/answer', { approval: approvalIn(url), delete: true, seen }));
  const seenAt = async (url: string) => (await opened(owner, url)).body.seen;

  // An item itself changed.
  const first = keyed(who, files(one, two));
  const firstLink = (await ask(who, first)).approvalUrl;
  const firstSeen = await seenAt(firstLink);
  await correct(who, { ...two, version: 1 }, { description: 'Now with words' });
  assert.deepEqual(await press(firstLink, firstSeen), CHANGED);
  assert.deepEqual(errorOf(await opened(owner, firstLink)), CHANGED);
  assert.deepEqual(await refusal(who, 'library_remove', first), [409, 'version_conflict', ['references.1.expectedVersion']]);

  // Something else would change that the page did not say.
  const second = keyed(who, files(one));
  const { approvalUrl } = await ask(who, second);
  const before = await seenAt(approvalUrl);
  await ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: one.referenceId });
  assert.deepEqual(await press(approvalUrl, before), CHANGED);
  assert.deepEqual(errorOf(await owner('POST', '/v1/account/approval/answer', { approval: approvalIn(approvalUrl), delete: true })), [400, 'invalid_input'], 'a yes says to what');

  // A character got a file nobody decided about.
  const third = keyed(who, people(ada));
  const thirdLink = (await ask(who, third)).approvalUrl;
  const thirdSeen = await seenAt(thirdLink);
  await save(who, 'voice.wav', { characters: [{ characterId: ada.characterId }] });
  assert.deepEqual(await press(thirdLink, thirdSeen), CHANGED);
  assert.equal((await ask<{ outcome: string }>(who, third)).outcome, 'files_remain');

  // An item is gone, by another link.
  const fourth = (await ask(who, keyed(who, { ...files(one), ...people(bea) }))).approvalUrl;
  const fourthSeen = await seenAt(fourth);
  await removeFor(owner, who, people(bea));
  assert.deepEqual(await press(fourth, fourthSeen), CHANGED);

  const left = await find(who);
  assert.deepEqual([left.characters.length, left.scenes.length, left.references.length, (await stored(who)).length], [1, 1, 3, 3]);
  assert.deepEqual((await pressed(owner, approvalUrl)).body, { deleted: true }, 'shown again as it is now, it can be answered');
});

test('two presses and two open pages delete once', async () => {
  const who = await lone('Twice');
  const [one, two] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  const { approvalUrl } = await ask(who, keyed(who, files(one)));
  const answers = await Promise.all([pressed(owner, approvalUrl), pressed(owner, approvalUrl), pressed(owner, approvalUrl, false)]);
  assert.equal(answers.filter((item) => item.status === 200).length, 1);
  const { approvalUrl: other } = await ask(who, keyed(who, files(two)));
  const { seen } = (await opened(owner, other)).body;
  const press = () => owner('POST', '/v1/account/approval/answer', { approval: approvalIn(other), delete: true, seen });
  const both = await Promise.all([press(), press()]);
  assert.deepEqual(both.map((item) => item.status).sort(), [200, 410]);
  assert.deepEqual(errorOf(await press()), ENDED);
});

test('another person, an unknown id, nobody signed in and another origin: nothing is shown and nothing goes', async () => {
  const who = await lone('Private');
  const { approvalUrl } = await ask(who, keyed(who, files(await save(who, 'face.jpg'))));
  const approval = approvalIn(approvalUrl);
  const { seen } = (await opened(owner, approvalUrl)).body;
  const strip = ({ status, body }: { status: number; body: Record<string, unknown> }) => ({ status, body: { ...body, requestId: '' } });
  for (const [path, more] of [['/v1/account/approval', {}], ['/v1/account/approval/answer', { delete: true, seen }], ['/v1/account/approval/answer', { delete: false }]] as const) {
    const theirs = strip(await stranger('POST', path, { approval, ...more }));
    assert.deepEqual(theirs, strip(await stranger('POST', path, { approval: '0'.repeat(32), ...more })), 'hers and none at all look the same');
    assert.deepEqual(errorOf(theirs), ENDED);
    assert.deepEqual(errorOf(await as(visitorTo(service, providers))('POST', path, { approval, ...more })), [401, 'unauthenticated']);
    assert.deepEqual(errorOf(await owner('POST', path, { approval, ...more }, { origin: 'https://evil.example' })), [403, 'origin_not_allowed']);
    assert.deepEqual(errorOf(await owner('POST', path, { approval: 'https://evil.example', ...more })), [400, 'invalid_input']);
    assert.equal((await owner('GET', path)).status, 404, 'there is nothing to open with a plain link');
  }
  assert.equal((await find(who)).references.length, 1);
  assert.equal((await opened(owner, approvalUrl)).status, 200, 'and hers still works');
});

test('a disconnected agent’s links end with it, and so do those of one that may only read now', async () => {
  const who = await lone('Disconnected');
  const file = await save(who, 'face.jpg');
  const { approvalUrl } = await ask(who, keyed(who, files(file)));
  await service.database.query("UPDATE model_me.agents SET scopes = '{library:read}' WHERE id = $1", [who.agentId]);
  assert.deepEqual(errorOf(await opened(owner, approvalUrl)), ENDED);
  await service.database.query("UPDATE model_me.agents SET scopes = '{library:read,library:write}' WHERE id = $1", [who.agentId]);
  const { seen } = (await opened(owner, approvalUrl)).body;
  assert.equal((await owner('POST', '/v1/agents/revoke', { agentId: who.agentId })).status, 200);
  assert.equal((await requests(who)).length, 0);
  assert.deepEqual(errorOf(await opened(owner, approvalUrl)), ENDED);
  assert.deepEqual(errorOf(await owner('POST', '/v1/account/approval/answer', { approval: approvalIn(approvalUrl), delete: true, seen })), ENDED);
  assert.equal((await stored(who)).length, 1);
});

test('only so many wait for one agent: one more ends the oldest, whose call makes a new link', async () => {
  const who = await lone('Many wishes');
  const nobody = await createAgent(service, owner, who.workspaceId, 'Second agent');
  const file = await save(who, 'face.jpg');
  const theirs = await ask(nobody, keyed(nobody, files(file)));
  const calls = Array.from({ length: WAITING_LIMIT + 1 }, () => keyed(who, files(file)));
  const links: string[] = [];
  for (const call of calls) links.push((await ask(who, call)).approvalUrl);
  assert.equal((await requests(who)).length, WAITING_LIMIT + 1, 'twenty of one agent and one of the other');
  assert.deepEqual(errorOf(await opened(owner, links[0] ?? '')), ENDED);
  for (const link of [links[1], links.at(-1), theirs.approvalUrl]) assert.equal((await opened(owner, link ?? '')).status, 200);
  assert.ok(calls[0]);
  const again = await ask(who, calls[0]);
  assert.equal((await opened(owner, again.approvalUrl)).status, 200);
});

test('signed out on the way: signing in comes back to the page, and to no other place', async () => {
  const approval = 'ab'.repeat(16);
  providers.people.google = googlePerson('mina@example.test');
  const begin = async (body: object) => {
    const visitor = visitorTo(service, providers);
    const answer = await visitor.request('POST', '/api/auth/sign-in/social', { provider: 'google', ...body });
    return { visitor, status: answer.status, url: answer.body.url as string };
  };
  const yes = await begin({ approval });
  assert.equal((await yes.visitor.comeBack(await providers.decide(yes.url, 'approve'))).to, `/approve?approval=${approval}`);
  assert.equal((await yes.visitor.session()).signedIn, true);
  const no = await begin({ approval });
  assert.equal((await no.visitor.comeBack(await providers.decide(no.url, 'cancel'))).to, `/login?approval=${approval}&error=cancelled`, 'a wrong turn does not lose it');
  const board = { library: `wsp_${'0'.repeat(26)}`, project: `prj_${'0'.repeat(26)}` };
  const first = await begin({ approval, ...board });
  assert.equal((await first.visitor.comeBack(await providers.decide(first.url, 'approve'))).to, `/approve?approval=${approval}`, 'the deletion goes before a board');
  for (const bad of ['//evil.example', `${approval}&next=https://evil.example`, '', `${approval}0`]) assert.equal((await begin({ approval: bad })).status, 400, bad);
});
