import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { define, find, ok, removeFor, save, shoot, viaMcp } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';

/**
 * An installation of your own needs a database and a disk, and nothing else. Every connection that this process opens is
 * written down while a person and their agents use the whole service: there may be none but to the two.
 */
const reached = new Set<string>();
const note = (message: unknown): void => {
  const { socket } = message as { socket: Socket };
  socket.on('connectionAttempt', (address: string, port: number) => { reached.add(`${address}:${String(port)}`); });
  // Asking for the address of a name is already a call to somebody.
  socket.on('lookup', (_error: unknown, _address: unknown, _family: unknown, host: string) => { reached.add(host); });
};

let service: TestService;
before(async () => {
  subscribe('net.client.socket', note);
  service = await startTestService();
});
after(async () => {
  unsubscribe('net.client.socket', note);
  await service.stop();
});

test('it starts with a database, a secret of its own and a folder: nothing of a vendor, a price or a limit is asked for', () => {
  assert.deepEqual(Object.keys(service.env).sort(), ['APP_DATABASE_URL', 'AUTH_SECRET', 'MEDIA_ROOT', 'PORT']);
  const config = loadConfig(service.env);
  assert.equal(config.edition, 'community');
  assert.equal(config.media.store.kind, 'local');
  assert.deepEqual(config.monitoring, {});
  assert.deepEqual(config.signIn, { providers: {}, emails: [], password: true, signUp: null, askTerms: null, supportEmail: null, accountPage: false });
});

test('a person and their agents use all of it, and it calls nobody but the database', async () => {
  const browser = await signIn(service);
  const answers: unknown[] = [];
  const agents: TestAgent[] = [];
  // More workspaces and agents than any plan would need: there is nothing here that counts them.
  for (let index = 0; index < 6; index += 1) agents.push(await createAgent(service, browser, await createWorkspace(browser, `Workspace ${String(index)}`)));
  const who = agents[0] ?? assert.fail();
  const person = await define(who, 'Mina');
  const scene = await shoot(who, 'Rooftop');
  const first = await save(who, 'face.jpg', { characters: [{ characterId: person.characterId, role: 'primary_identity' }], sceneId: scene.sceneId });
  for (const name of ['side.png', 'still.webp', 'clip.mp4', 'voice.wav']) await save(who, name);
  answers.push(await find(who), await ok(who, 'service_status'), await viaMcp(service, who, 'character_inspect', { characterId: person.characterId }));
  answers.push(await ok(who, 'reference_retrieve', { characters: [{ by: 'id', characterId: person.characterId }], intent: { kind: 'continue_scene', sceneId: scene.sceneId } }), await ok(who, 'library_export'));
  answers.push(await ok(who, 'download_prepare', { referenceIds: [first.referenceId] }));
  assert.equal((await who.download(first.referenceId)).status, 200);
  answers.push(await removeFor(browser, who, { references: [{ referenceId: first.referenceId, expectedVersion: first.version }] }));
  assert.equal((await find(who)).references.length, 4);

  assert.doesNotMatch(JSON.stringify(answers), /\b(?:billing|subscription|trial|upgrade|quota|invoice|stripe|your plan)\b/i, 'and no answer speaks of a plan');

  const database = new URL(service.appUrl);
  const allowed = new Set([new URL(service.baseUrl).host, `${database.hostname}:${database.port}`, database.hostname]);
  assert.ok(reached.has(`${database.hostname}:${database.port}`) && reached.has(new URL(service.baseUrl).host), 'the connections were seen');
  assert.deepEqual([...reached].filter((target) => !allowed.has(target)), []);
});
