import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import pg from 'pg';
import { loadConfig } from '../../src/config/index.ts';
import { silentLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { correct, correction, define, ok, opened, refusal, save, shoot } from '../support/asking.ts';
import type { Corrected, Named, Saved, Waiting } from '../support/asking.ts';
import { pictureOf, until } from '../support/board-files.ts';
import { CLIENTS, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { createAgent, createWorkspace, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { writeManyFiles } from '../support/many-files.ts';
import { callbackOf, SITE, SITE_ENV, visitorTo } from '../support/visitor.ts';

/** What the page at /library reads and changes (AGE-182, decision 0022), over HTTP, as the person who has the library. */
interface Tag { category: string; value: string }
interface Who { characterId: string; role: string; main?: true; tags: Tag[] }
interface BoardFile { referenceId: string; version: number; name: string; mediaType: string; picture: string; colour: string | null; hue: number | null; origin: string; savedBy: string | null; sceneId: string | null; projectIds: string[]; tags: Tag[]; characters: Who[] }
interface Board {
  workspaces: { workspaceId: string; name: string }[]; workspaceId: string | null; fileCount: number; files: BoardFile[];
  characters: { characterId: string; name: string; version: number }[]; scenes: { sceneId: string; name: string; anchorReferenceId: string | null; version: number }[]; projects: Project[];
}
interface Project { projectId: string; name: string; version: number }
interface Refused { code: string; issues?: { path: string }[] }

const BOARD = '/v1/workspaces/board';
const CHANGE = '/v1/workspaces/files/change';
const REMOVAL = '/v1/workspaces/files/removal';
const REMOVE = '/v1/workspaces/files/remove';
const PROJECTS = '/v1/workspaces/projects';
const NOBODY = { workspaceId: 'wsp_00000000000000000000000000', referenceId: 'ref_00000000000000000000000000', projectId: 'prj_00000000000000000000000000' };

let providers: FakeProviders;
let service: TestService;
let owner: Browser;
let stranger: Browser;
async function signedIn(email: string): Promise<Browser> {
  providers.people.google = googlePerson(email);
  const visitor = visitorTo(service, providers);
  assert.equal(await visitor.signIn('google'), '/library');
  return Object.assign((...call: Parameters<Browser>) => visitor.request(...call), { cookie: visitor.cookie });
}
before(async () => {
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService({ ...SITE_ENV, ...CLIENTS.google, SIGN_IN_EMAILS: 'mina@example.test, someone@example.test' });
  owner = await signedIn('mina@example.test');
  stranger = await signedIn('someone@example.test');
});
after(async () => {
  await service.stop();
  await providers.close();
});

const lone = async (name: string): Promise<TestAgent> => createAgent(service, owner, await createWorkspace(owner, name), `${name} agent`);
const boardOf = async (workspaceId: string, person = owner): Promise<Board> => {
  const { status, body } = await person('GET', `${BOARD}?workspaceId=${workspaceId}`);
  assert.equal(status, 200, JSON.stringify(body));
  return body as unknown as Board;
};
const post = async <T>(path: string, body: object, person = owner): Promise<T> => {
  const answer = await person('POST', path, body);
  assert.equal(answer.status, 200, `${path}: ${JSON.stringify(answer.body)}`);
  return answer.body as T;
};
/** The status, the code and where in the input the refusal points. */
const refused = async (path: string, body: object, person = owner): Promise<[number, string, string[]]> => {
  const answer = await person('POST', path, body);
  assert.notEqual(answer.status, 200, `${path} was expected to be refused`);
  const { code, issues } = answer.body.error as Refused;
  return [answer.status, code, (issues ?? []).map((issue) => issue.path)];
};
const change = async (who: TestAgent, ...changes: object[]): Promise<BoardFile[]> => (await post<{ files: BoardFile[] }>(CHANGE, { workspaceId: who.workspaceId, changes })).files;
const at = (file: { referenceId: string; version: number }) => ({ referenceId: file.referenceId, expectedVersion: file.version });
const project = (who: TestAgent, name: string): Promise<Project> => post<Project>(PROJECTS, { workspaceId: who.workspaceId, name });
const identity = (person: Named, more: object = {}) => ({ characterId: person.characterId, role: 'primary_identity', ...more });
/** Every row of one library, and every answer that is kept. */
async function everything(who: TestAgent): Promise<string> {
  let text = '';
  for (const table of ['characters', 'scenes', 'refs', 'ref_labels', 'ref_tags', 'ref_character_tags', 'media', 'projects', 'project_refs', 'mutations']) {
    text += `${(await service.database.query<{ t: string | null }>(`SELECT string_agg(t::text, E'\\n' ORDER BY t::text) AS t FROM model_me.${table} t WHERE workspace_id = $1`, [who.workspaceId]))[0]?.t ?? ''}\n`;
  }
  return text;
}
/** How many statements the service sends to its database during `work`. */
async function statementsDuring(work: () => Promise<unknown>): Promise<number> {
  const client = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
  const { query } = client;
  let count = 0;
  client.query = function counted(...args) {
    count += 1;
    return query.apply(this, args);
  };
  try {
    await work();
  } finally {
    client.query = query;
  }
  return count;
}
/** The bytes as they travel, which fetch does not show. */
const raw = (path: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> =>
  new Promise((resolve, reject) => {
    http.get(`${service.baseUrl}${path}`, { headers: { cookie: owner.cookie(), origin: SITE, ...headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }); });
    }).on('error', reject);
  });

/** Saves a photo and waits for its small pictures: they are made after the save, and the board shows that they are there. */
const saveSettled: typeof save = async (...call) => {
  const saved = await save(...call);
  await until('its small pictures are made', async () => (await pictureOf(service, saved.referenceId)).picture === 'made');
  return saved;
};

test('a person without a library gets empty lists, and one with several the oldest unless another is named', async () => {
  const empty = await stranger('GET', BOARD);
  assert.deepEqual([empty.status, empty.body], [200, { workspaces: [], workspaceId: null, characters: [], scenes: [], projects: [], files: [], fileCount: 0 }]);
  assert.equal((await stranger('GET', BOARD, undefined, { 'if-none-match': empty.headers.get('etag') ?? '' }).catch(() => ({ status: 304 }))).status, 304);
  const [first, second] = [await createWorkspace(owner, 'First'), await createWorkspace(owner, 'Second')];
  const shown = (await owner('GET', BOARD)).body as unknown as Board;
  assert.deepEqual([shown.workspaceId, shown.workspaces], [first, [{ workspaceId: first, name: 'First' }, { workspaceId: second, name: 'Second' }]]);
  assert.equal((await boardOf(second)).workspaceId, second);
});

test('every route needs a session and our own page, and somebody else’s library is the same 404 as one that does not exist', async () => {
  const who = await lone('Guarded');
  const file = await save(who, 'face.jpg');
  const spring = await project(who, 'Spring');
  const { seen } = await post<{ seen: string }>(REMOVAL, { workspaceId: who.workspaceId, files: [at(file)] });
  const calls = (workspaceId: string): ['GET' | 'POST', string, object | undefined][] => [
    ['GET', `${BOARD}?workspaceId=${workspaceId}`, undefined],
    ['POST', CHANGE, { workspaceId, changes: [{ ...at(file), origin: 'unknown' }] }],
    ['POST', REMOVAL, { workspaceId, files: [at(file)] }],
    ['POST', REMOVE, { workspaceId, files: [at(file)], seen }],
    ['POST', PROJECTS, { workspaceId, name: 'Theirs' }],
    ['POST', `${PROJECTS}/rename`, { workspaceId, projectId: spring.projectId, expectedVersion: 1, name: 'Theirs' }],
    ['POST', `${PROJECTS}/remove`, { workspaceId, projectId: spring.projectId, expectedVersion: 1, expectedFiles: 0 }],
  ];
  const before = await everything(who);
  const nobody = visitorTo(service, providers);
  const unknown = calls(NOBODY.workspaceId);
  for (const [index, [method, path, body]] of calls(who.workspaceId).entries()) {
    const code = (answer: { status: number; body: Record<string, unknown> }) => [answer.status, answer.body.error];
    const theirs = code(await stranger(method, path, body));
    const [, noPath = '', noBody] = unknown[index] ?? [];
    assert.deepEqual(theirs, code(await stranger(method, noPath, noBody)), path);
    assert.deepEqual([theirs[0], (theirs[1] as Refused).code], [404, 'not_found'], path);
    assert.equal((await nobody.request(method, path, body)).status, 401, path);
    assert.equal((await owner(method, path, body, { origin: 'https://elsewhere.example' })).status, 403, path);
    const bearer = await fetch(`${service.baseUrl}${path}`, { method, headers: { authorization: `Bearer ${who.key}`, 'content-type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) });
    assert.equal(bearer.status, 401, `${path}: an agent’s key opens nothing here`);
    assert.equal((await owner(method === 'GET' ? 'POST' : 'GET', path.split('?')[0] ?? '')).status, 405, path);
  }
  assert.equal(await everything(who), before);
  assert.ok(!service.logs.join('').includes(who.workspaceId.slice(4)) || !/"route":"[^"]*wsp_/.test(service.logs.join('')), 'no id in a logged route');
});

test('the board has everything about every file, under the name an agent finds it by', async () => {
  const who = await lone('Everything');
  const [mina, ivo] = [await define(who, 'Mina Park'), await define(who, 'Ivo')];
  const roof = await shoot(who, 'Pink gallery');
  const face = await saveSettled(who, 'face.jpg', { description: 'Both at the window', origin: 'captured', sceneId: roof.sceneId, tags: [{ category: 'shot', value: 'wide' }], characters: [identity(mina, { main: true, tags: [{ category: 'outfit', value: 'cream dress' }] }), { characterId: ivo.characterId }] });
  const voice = await save(who, 'voice.wav');
  const clip = await save(who, 'clip.mp4');
  await ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: face.referenceId });
  const [spring, autumn] = [await project(who, 'Spring'), await project(who, 'Autumn')];
  await change(who, { ...at(face), projects: { add: [autumn.projectId, spring.projectId] } });
  await service.database.query("UPDATE model_me.media SET picture = 'made', colour = 171, hue = 240 WHERE workspace_id = $1 AND media_type = 'image'", [who.workspaceId]);

  const board = await boardOf(who.workspaceId);
  assert.deepEqual(board.files.map((file) => file.referenceId), [clip, voice, face].map((file) => file.referenceId), 'newest first');
  assert.deepEqual([board.fileCount, board.characters, board.scenes, board.projects], [
    3, [{ characterId: mina.characterId, name: 'Mina Park', version: 1 }, { characterId: ivo.characterId, name: 'Ivo', version: 1 }],
    [{ sceneId: roof.sceneId, name: 'Pink gallery', anchorReferenceId: face.referenceId, version: 2 }], [spring, autumn],
  ]);
  const { files: [download] } = await ok<{ files: { fileName: string }[] }>(who, 'download_prepare', { referenceIds: [face.referenceId] });
  const record = (await ok<{ references: Record<string, unknown>[] }>(who, 'library_search', { query: download?.fileName ?? '' })).references[0] ?? {};
  const shown = board.files[2] as unknown as Record<string, unknown>;
  assert.deepEqual(shown, {
    referenceId: face.referenceId, version: 2, name: download?.fileName, mediaType: 'image', format: 'jpeg', width: record.width, height: record.height, durationMs: null, sizeBytes: record.sizeBytes,
    picture: 'made', colour: '#0000ab', hue: 240, description: 'Both at the window', fileName: 'face.jpg', origin: 'captured', savedBy: 'Everything agent', sceneId: roof.sceneId, projectIds: [spring.projectId, autumn.projectId],
    tags: [{ category: 'shot', value: 'wide' }], createdAt: record.createdAt,
    characters: [{ characterId: mina.characterId, role: 'primary_identity', main: true, tags: [{ category: 'outfit', value: 'cream dress' }] }, { characterId: ivo.characterId, role: 'secondary_context', tags: [] }],
  });
  assert.deepEqual(board.files.map((file) => [file.mediaType, file.picture, file.colour]), [['video', 'not_yet', null], ['audio', 'none', null], ['image', 'made', '#0000ab']]);

  await post('/v1/agents/revoke', { agentId: who.agentId });
  await service.database.query('UPDATE model_me.refs SET created_by = $2 WHERE id = $1', [voice.referenceId, 'somebody who is no agent']);
  assert.deepEqual((await boardOf(who.workspaceId)).files.map((file) => file.savedBy), ['Everything agent', null, 'Everything agent'], 'also after it was disconnected');
});

test('the tag of an answer changes with everything it shows, and stays while nothing does', async () => {
  const who = await lone('Tagged');
  const path = `${BOARD}?workspaceId=${who.workspaceId}`;
  const tagNow = async (cookie = owner.cookie(), baseUrl = service.baseUrl): Promise<string> => {
    const response = await fetch(`${baseUrl}${path}`, { headers: { cookie, origin: SITE } });
    assert.deepEqual([response.status, response.headers.get('cache-control')], [200, 'private, no-cache']);
    await response.arrayBuffer();
    return response.headers.get('etag') ?? '';
  };
  let last = await tagNow();
  const seen = new Set([last]);
  const changes = async (what: string, work: () => Promise<unknown>): Promise<void> => {
    await work();
    const old = await raw(path, { 'if-none-match': last });
    assert.equal(old.status, 200, `${what}: the old tag is not good any more`);
    last = await tagNow();
    assert.ok(!seen.has(last), what);
    seen.add(last);
    const again = await raw(path, { 'if-none-match': `"other", ${last}`, 'accept-encoding': 'br' });
    assert.deepEqual([again.status, again.body.length, again.headers.etag, again.headers['cache-control']], [304, 0, last, 'private, no-cache'], what);
  };
  const version = async (id: string): Promise<number> => (await boardOf(who.workspaceId)).files.find((file) => file.referenceId === id)?.version ?? 0;
  const edit = async (id: string, more: object) => change(who, { referenceId: id, expectedVersion: await version(id), ...more });

  let mina!: Named, face!: Saved, side!: Saved, spring!: Project;
  let roof = { sceneId: '' };
  await changes('a character', async () => { mina = await define(who, 'Mina'); });
  await changes('a shoot', async () => { roof = await shoot(who, 'Roof'); });
  await changes('a file', async () => { face = await saveSettled(who, 'face.jpg'); });
  await changes('another file', async () => { side = await saveSettled(who, 'side.png'); });
  await changes('a label', () => edit(face.referenceId, { characters: { set: [identity(mina)] } }));
  await changes('a tag', () => edit(face.referenceId, { tags: { add: [{ category: 'shot', value: 'wide' }] } }));
  await changes('a tag of a character', () => edit(face.referenceId, { characters: { set: [{ characterId: mina.characterId, tags: { add: [{ category: 'outfit', value: 'green coat' }] } }] } }));
  await changes('a main photo', () => edit(face.referenceId, { characters: { set: [{ characterId: mina.characterId, main: true }] } }));
  await changes('an origin', () => edit(face.referenceId, { origin: 'generated' }));
  await changes('the shoot of a file', () => edit(face.referenceId, { sceneId: roof.sceneId }));
  await changes('a description', async () => correct(who, { ...face, version: await version(face.referenceId) }, { description: 'Another' }));
  await changes('the picture a shoot follows', () => ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: face.referenceId }));
  await changes('the name of a character', () => ok(who, 'library_rename', { target: { kind: 'character', characterId: mina.characterId }, expectedVersion: 1, mutationKey: who.nextKey(), name: 'Mina Park' }));
  await changes('the name of a shoot', () => ok(who, 'library_rename', { target: { kind: 'scene', sceneId: roof.sceneId }, expectedVersion: 2, mutationKey: who.nextKey(), name: 'Rooftop' }));
  await changes('a project', async () => { spring = await project(who, 'Spring'); });
  await changes('the name of a project', () => post(`${PROJECTS}/rename`, { workspaceId: who.workspaceId, projectId: spring.projectId, expectedVersion: 1, name: 'Summer' }));
  await changes('a file in a project', () => edit(side.referenceId, { projects: { add: [spring.projectId] } }));
  await changes('a file out of a project', () => edit(side.referenceId, { projects: { remove: [spring.projectId] } }));
  await changes('a project that goes', () => post(`${PROJECTS}/remove`, { workspaceId: who.workspaceId, projectId: spring.projectId, expectedVersion: 2, expectedFiles: 0 }));
  await changes('a picture that was made', () => service.database.query("UPDATE model_me.media SET picture = 'made', colour = 1, hue = NULL WHERE id = (SELECT media_id FROM model_me.refs WHERE id = $1)", [side.referenceId]));
  await changes('the name of the library', () => service.database.query("UPDATE model_me.workspaces SET name = 'Renamed' WHERE id = $1", [who.workspaceId]));
  await changes('another library', () => createWorkspace(owner, 'One more'));
  await changes('a file that goes', async () => {
    const files = [at({ ...side, version: await version(side.referenceId) })];
    await post(REMOVE, { workspaceId: who.workspaceId, files, seen: (await post<{ seen: string }>(REMOVAL, { workspaceId: who.workspaceId, files })).seen });
  });

  assert.equal(await tagNow(), last, 'asking changes nothing');
  await ok(who, 'library_search', {});
  await who.sent('face.jpg');
  await lone('Somebody else’s work');
  last = await tagNow();
  assert.equal(await tagNow(), last, 'nor does what happens elsewhere, once the list of libraries is the same');

  const config = loadConfig(service.env);
  config.http.port = 0;
  const next = await startRuntime(config, silentLogger);
  try {
    assert.notEqual(await tagNow(owner.cookie(), `http://127.0.0.1:${String(next.port)}`), last, 'a service that was started anew, as a new version is');
  } finally {
    await next.stop();
  }
});

test('the answer travels as small as the browser takes it, and is the same in every way', async () => {
  const who = await lone('Compressed');
  await saveSettled(who, 'face.jpg', { description: 'A picture '.repeat(50) });
  const path = `${BOARD}?workspaceId=${who.workspaceId}`;
  const [plain, br, gzip] = await Promise.all([raw(path, {}), raw(path, { 'accept-encoding': 'gzip, deflate, br' }), raw(path, { 'accept-encoding': 'gzip' })]);
  assert.deepEqual([plain, br, gzip].map(({ headers }) => [headers['content-encoding'], headers.vary, headers['content-type']]), [undefined, 'br', 'gzip'].map((encoding) => [encoding, 'Accept-Encoding', 'application/json; charset=utf-8']));
  assert.equal(brotliDecompressSync(br.body).toString(), plain.body.toString());
  assert.equal(gunzipSync(gzip.body).toString(), plain.body.toString());
  assert.ok(br.body.length < plain.body.length && gzip.body.length < plain.body.length);
  assert.equal(br.headers.etag, plain.headers.etag);
});

test('a hundred files are changed in one step, and neither the board nor a change takes more statements for more files', async () => {
  const [small, large] = [await lone('Ten'), await lone('Two thousand')];
  const counts: number[][] = [];
  for (const [who, count, changed] of [[small, 10, 2], [large, 2_000, 100]] as const) {
    const [mina, ivo] = [await define(who, 'Mina'), await define(who, 'Ivo')];
    const roof = await shoot(who, 'Roof');
    const spring = await project(who, 'Spring');
    await writeManyFiles(service.database, who.workspaceId, [mina.characterId, ivo.characterId], roof.sceneId, count);
    let board!: Board;
    const reading = await statementsDuring(async () => { board = await boardOf(who.workspaceId); });
    assert.deepEqual([board.files.length, board.fileCount, board.files[0]?.tags.length, board.files[0]?.characters.map((item) => item.tags.length)], [count, count, 4, [2, 2]]);
    const some = board.files.slice(0, changed);
    const body = {
      workspaceId: who.workspaceId,
      changes: some.map((file) => ({
        ...at(file), origin: 'generated', sceneId: null, projects: { add: [spring.projectId], remove: [] }, tags: { add: [{ category: 'mood', value: 'brave' }], remove: file.tags },
        characters: { set: file.characters.map((item) => ({ characterId: item.characterId, role: 'primary_identity', tags: { add: [{ category: 'hair', value: 'long red hair' }], remove: item.tags } })), remove: [] },
      })),
    };
    let after!: BoardFile[];
    const changing = await statementsDuring(async () => { after = (await post<{ files: BoardFile[] }>(CHANGE, body)).files; });
    if (changed === 100) assert.ok(JSON.stringify(body).length > 65_536, 'more than a call of an agent may hold');
    assert.deepEqual(after.map((file) => [file.referenceId, file.version, file.origin, file.sceneId, file.projectIds, file.tags, file.characters.map((item) => item.tags)]),
      some.map((file) => [file.referenceId, 2, 'generated', null, [spring.projectId], [{ category: 'mood', value: 'brave' }], [[{ category: 'hair', value: 'long red hair' }], [{ category: 'hair', value: 'long red hair' }]]]));
    counts.push([reading, changing]);
  }
  assert.deepEqual(counts[0], counts[1]);
});

test('a drag changes what the agent sees, and undoing it puts back the role, the main photo and the tags', async () => {
  const who = await lone('Dragging');
  const [mina, ivo] = [await define(who, 'Mina'), await define(who, 'Ivo')];
  const tags = [{ category: 'outfit', value: 'cream dress' }, { category: 'view', value: 'front' }];
  const face = await save(who, 'face.jpg', { characters: [identity(mina, { main: true, tags })] });
  const [moved] = await change(who, { ...at(face), characters: { set: [identity(ivo)], remove: [mina.characterId] } });
  assert.deepEqual([moved?.version, moved?.characters], [2, [{ characterId: ivo.characterId, role: 'primary_identity', tags: [] }]]);
  const { references: [seen] } = await ok<{ references: Saved[] }>(who, 'library_search', { characterIds: [ivo.characterId] });
  assert.deepEqual([seen?.version, seen?.characters.map((item) => item.name)], [2, ['Ivo']]);

  const [back] = await change(who, { ...at(moved ?? assert.fail()), characters: { set: [identity(mina, { main: 'if_free', tags: { add: tags } })], remove: [ivo.characterId] } });
  assert.deepEqual([back?.version, back?.characters], [3, [{ characterId: mina.characterId, role: 'primary_identity', main: true, tags }]]);
  assert.deepEqual(await refused(CHANGE, { workspaceId: who.workspaceId, changes: [{ ...at(face), origin: 'unknown' }] }), [409, 'version_conflict', ['changes.0.expectedVersion']], 'a call sent twice changes nothing twice');
});

test('main: true takes the mark and names the file that lost it; if_free leaves a later choice alone and does the rest', async () => {
  const who = await lone('Main');
  const mina = await define(who, 'Mina');
  const [first, second, voice] = [await save(who, 'face.jpg', { characters: [identity(mina, { main: true })] }), await save(who, 'side.png', { characters: [identity(mina)] }), await save(who, 'voice.wav', { characters: [identity(mina)] })];
  const main = (value: unknown) => ({ characters: { set: [{ characterId: mina.characterId, main: value }] } });
  const taken = await change(who, { ...at(second), ...main(true) });
  assert.deepEqual(taken.map((file) => [file.referenceId, file.version, file.characters[0]?.main]), [[second.referenceId, 2, true], [first.referenceId, 2, undefined]], 'the other file whose version moved comes after');

  const [kept, heard] = await change(who, { referenceId: first.referenceId, expectedVersion: 2, origin: 'generated', ...main('if_free') }, { ...at(voice), ...main('if_free') });
  assert.deepEqual([kept?.version, kept?.origin, kept?.characters[0]?.main, heard?.characters[0]?.main], [3, 'generated', undefined, true], 'another media type has a place of its own');
  assert.equal((await boardOf(who.workspaceId)).files.find((file) => file.referenceId === second.referenceId)?.version, 2, 'and the file that has it did not change');

  const swapped = await change(who, { referenceId: second.referenceId, expectedVersion: 2, ...main(false) }, { referenceId: first.referenceId, expectedVersion: 3, ...main('if_free') });
  assert.deepEqual(swapped.map((file) => file.characters[0]?.main), [undefined, true], 'a place this same call gives up is free');
  const [one, two] = swapped;
  assert.deepEqual(await refused(CHANGE, { workspaceId: who.workspaceId, changes: [{ ...at(one ?? assert.fail()), ...main(true) }, { ...at(two ?? assert.fail()), ...main(true) }] }), [400, 'invalid_input', ['changes.1.characters.set.0.main']]);
  const plain = { set: [{ characterId: mina.characterId, role: 'secondary_context', main: 'if_free' }] };
  assert.deepEqual(await refused(CHANGE, { workspaceId: who.workspaceId, changes: [{ ...at(one ?? assert.fail()), characters: plain }] }), [400, 'invalid_input', ['changes.0.characters.set.0.main']]);
  assert.deepEqual((await refusal(who, 'reference_correct', correction(who, one ?? assert.fail(), main('if_free')))).slice(0, 2), [400, 'invalid_input'], 'agents have no such word');
});

test('all files of a call are changed or none, and the refusal names every stale one', async () => {
  const who = await lone('All or none');
  const mina = await define(who, 'Mina');
  const files = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'voice.wav'), await save(who, 'clip.mp4')];
  const changes = files.map((file) => ({ ...at(file), origin: 'generated' }));
  const [a = assert.fail(), b = assert.fail(), c = assert.fail(), d = assert.fail()] = changes;
  const spring = await project(who, 'Spring');
  const before = await everything(who);
  const cases: [object[], [number, string, string[]]][] = [
    [[a, { ...b, expectedVersion: 2 }, c, { ...d, expectedVersion: 7 }], [409, 'version_conflict', ['changes.1.expectedVersion', 'changes.3.expectedVersion']]],
    [[a, { ...b, referenceId: NOBODY.referenceId }], [404, 'not_found', ['changes.1.referenceId']]],
    [[a, { ...b, sceneId: 'scn_00000000000000000000000000' }], [404, 'not_found', ['changes.1.sceneId']]],
    [[a, { ...b, characters: { set: [identity(mina), { characterId: 'chr_00000000000000000000000000' }] } }], [404, 'not_found', ['changes.1.characters.set.1.characterId']]],
    [[a, { ...b, projects: { add: [spring.projectId, NOBODY.projectId] } }], [404, 'not_found', ['changes.1.projects.add.1']]],
    [[a, { ...b, projects: { add: [spring.projectId], remove: [spring.projectId] } }], [400, 'invalid_input', ['changes.1.projects']]],
    [[a, b, a], [400, 'invalid_input', ['changes.2.referenceId']]],
    [[a, at(files[1] ?? assert.fail())], [400, 'invalid_input', ['changes.1']]],
    [[a, { ...b, tags: { add: Array.from({ length: 32 }, (_, n) => ({ category: 'n', value: String(n) })) } }, { ...c, characters: { set: [identity(mina, { tags: { add: Array.from({ length: 33 }, (_, n) => ({ category: 'n', value: String(n) })) } })] } }], [400, 'invalid_input', ['changes.2.characters.set.0.tags.add']]],
    [[a, { ...b, description: 'agents write these' }], [400, 'invalid_input', ['changes.1']]],
    [[], [400, 'invalid_input', ['changes']]],
  ];
  for (const [list, expected] of cases) assert.deepEqual(await refused(CHANGE, { workspaceId: who.workspaceId, changes: list }), expected);
  assert.equal(await everything(who), before);
  const full = await change(who, { ...b, tags: { add: Array.from({ length: 32 }, (_, n) => ({ category: 'n', value: String(n) })) } });
  assert.deepEqual(await refused(CHANGE, { workspaceId: who.workspaceId, changes: [a, { ...at(full[0] ?? assert.fail()), tags: { add: [{ category: 'n', value: 'one too many' }] } }] }), [400, 'invalid_input', ['changes.1.tags.add']]);
  assert.equal((await boardOf(who.workspaceId)).files.find((file) => file.referenceId === a.referenceId)?.version, 1);
});

test('words that a person takes away are gone from the answers that are kept, too', async () => {
  const who = await lone('Forgetting');
  const file = await save(who, 'face.jpg', { tags: [{ category: 'mood', value: 'zorinda blue' }] });
  const call = correction(who, file, { origin: 'unknown' });
  await ok(who, 'reference_correct', call);
  // As the version before 0.15.0 recorded it: with the whole record.
  await service.database.query(`UPDATE model_me.mutations SET result = jsonb_build_object('reference', jsonb_build_object('referenceId', $2::text, 'tags', 'zorinda blue')) WHERE workspace_id = $1 AND operation = 'reference_correct'`, [who.workspaceId, file.referenceId]);
  await change(who, { referenceId: file.referenceId, expectedVersion: 2, tags: { remove: [{ category: 'Mood', value: 'Zorinda  Blue' }] } });
  assert.doesNotMatch(await everything(who), /zorinda/i);
  assert.deepEqual((await refusal(who, 'reference_correct', call)).slice(0, 2), [409, 'already_done']);
});

test('a person and an agent who change one file at the same moment: one is done, the other is told', async () => {
  const who = await lone('Same moment');
  const mina = await define(who, 'Mina');
  let file: { referenceId: string; version: number } = await save(who, 'face.jpg', { characters: [identity(mina)] });
  const other = await save(who, 'side.png', { characters: [identity(mina)] });
  for (let round = 0; round < 10; round += 1) {
    const marks = round % 2 === 0 ? {} : { characters: { set: [{ characterId: mina.characterId, main: true }] } };
    const [person, agent] = await Promise.all([
      owner('POST', CHANGE, { workspaceId: who.workspaceId, changes: [{ ...at(file), origin: 'generated', ...marks }] }),
      who.op<Corrected<BoardFile>>('reference_correct', correction(who, file, { origin: 'captured', ...marks })),
    ]);
    // The agent is told in its answer, with the file as the person left it.
    const { outcome, notCorrected } = agent.result;
    if (person.status === 200) assert.deepEqual([agent.status, outcome, notCorrected?.map((item) => [item.version, item.origin])], [200, 'changed_meanwhile', [[file.version + 1, 'generated']]]);
    else assert.deepEqual([person.status, agent.status, outcome], [409, 200, 'corrected']);
    const now = (await boardOf(who.workspaceId)).files.find((item) => item.referenceId === file.referenceId) ?? assert.fail();
    assert.deepEqual([now.version, now.origin], [file.version + 1, person.status === 200 ? 'generated' : 'captured']);
    file = now;
  }
  assert.equal((await boardOf(who.workspaceId)).files.find((item) => item.referenceId === other.referenceId)?.version, 1);
});

test('projects: a file in several, a name once, a new name, and one that goes leaves its files', async () => {
  const who = await lone('Projects');
  const { workspaceId } = who;
  const [face, side] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  const [spring, autumn] = [await project(who, '  Spring  '), await project(who, 'Autumn')];
  assert.deepEqual([spring.name, spring.version], ['Spring', 1]);
  assert.deepEqual(await refused(PROJECTS, { workspaceId, name: 'SPRING' }), [409, 'name_taken', []]);
  const [both] = await change(who, { ...at(face), projects: { add: [spring.projectId, autumn.projectId] } }, { ...at(side), projects: { add: [spring.projectId] } });
  assert.deepEqual([both?.version, both?.projectIds], [2, [spring.projectId, autumn.projectId]]);

  const rename = (more: object) => ({ workspaceId, projectId: spring.projectId, expectedVersion: 1, name: 'Summer', ...more });
  assert.deepEqual(await refused(`${PROJECTS}/rename`, rename({ name: 'autumn' })), [409, 'name_taken', []]);
  assert.deepEqual(await post(`${PROJECTS}/rename`, rename({})), { projectId: spring.projectId, name: 'Summer', version: 2 });
  assert.deepEqual(await refused(`${PROJECTS}/rename`, rename({ name: 'Winter' })), [409, 'version_conflict', []]);
  assert.deepEqual(await refused(`${PROJECTS}/rename`, rename({ projectId: NOBODY.projectId })), [404, 'not_found', ['projectId']]);

  const remove = (more: object) => ({ workspaceId, projectId: spring.projectId, expectedVersion: 2, expectedFiles: 2, ...more });
  assert.deepEqual(await refused(`${PROJECTS}/remove`, remove({ expectedVersion: 1 })), [409, 'version_conflict', []]);
  const before = await boardOf(workspaceId);
  for (const expectedFiles of [0, 1, 3]) assert.deepEqual(await refused(`${PROJECTS}/remove`, remove({ expectedFiles })), [409, 'version_conflict', []]);
  assert.deepEqual(await refused(`${PROJECTS}/remove`, remove({ expectedFiles: undefined })), [400, 'invalid_input', ['expectedFiles']]);
  assert.deepEqual(await boardOf(workspaceId), before, 'nothing was done');
  assert.deepEqual(await post(`${PROJECTS}/remove`, remove({})), { projectId: spring.projectId });
  const board = await boardOf(workspaceId);
  assert.deepEqual([board.projects, board.files.map((file) => [file.referenceId, file.version, file.projectIds])], [[autumn], [[side.referenceId, 3, []], [face.referenceId, 3, [autumn.projectId]]]]);
  assert.deepEqual(await refused(CHANGE, { workspaceId, changes: [{ referenceId: side.referenceId, expectedVersion: 3, projects: { add: [spring.projectId] } }] }), [404, 'not_found', ['changes.0.projects.add.0']]);
  const joining = [1, 2, 3].map(() => owner('POST', CHANGE, { workspaceId, changes: [{ referenceId: side.referenceId, expectedVersion: 3, projects: { add: [autumn.projectId] } }] }));
  const [gone, ...answers] = await Promise.all([owner('POST', `${PROJECTS}/remove`, { workspaceId, projectId: autumn.projectId, expectedVersion: 1, expectedFiles: 1 }), ...joining]);
  for (const answer of answers) assert.ok([200, 404, 409].includes(answer.status), JSON.stringify(answer.body));
  // Whoever came first: either the project is gone with the one file it had, or it has two and stays.
  const joined = answers.some((answer) => answer.status === 200);
  assert.equal(gone.status, joined ? 409 : 200, JSON.stringify(gone.body));
  const kept = joined ? [autumn.projectId] : [];
  assert.deepEqual((await boardOf(workspaceId)).files.map((file) => file.projectIds), [kept, kept]);
});

test('an agent that puts a file into a project while it is being removed: the file is counted, or it finds no project', async () => {
  const who = await lone('Filling');
  const { workspaceId } = who;
  const { referenceId } = await save(who, 'face.jpg');
  for (let round = 0; round < 6; round += 1) {
    const name = `Spring ${round}`;
    const { projectId } = await project(who, name);
    const put = () => who.op('project_update', { mutationKey: who.nextKey(), name, add: [referenceId] });
    const remove = (expectedFiles: number) => owner('POST', `${PROJECTS}/remove`, { workspaceId, projectId, expectedVersion: 1, expectedFiles });
    // Each is the first to ask in every other round.
    const first = round % 2 === 0 ? put() : undefined;
    if (first) await wait(round * 5);
    const removing = remove(0);
    await (first ?? put());
    const removed = await removing;
    const board = await boardOf(workspaceId);
    const inside = board.files[0]?.projectIds.length;
    assert.deepEqual([removed.status, board.projects.length], inside ? [409, 1] : [200, 0]);
    if (inside) assert.equal((await remove(1)).status, 200);
  }
});

test('deleting says first what it does to others, then does exactly that, with everything that belongs to the files', async () => {
  const who = await lone('Deleting');
  const { workspaceId } = who;
  const [mina, roof] = [await define(who, 'Mina'), await shoot(who, 'Roof')];
  const [face, side, voice] = [await save(who, 'face.jpg', { description: 'Quillfeather', characters: [identity(mina)] }), await save(who, 'side.png'), await save(who, 'voice.wav')];
  const spring = await project(who, 'Spring');
  await change(who, { ...at(face), projects: { add: [spring.projectId] } });
  const files = [{ referenceId: face.referenceId, expectedVersion: 2 }, at(side)];
  const before = await everything(who);
  const shown = await post<{ seen: string; scenes: object[]; characters: object[] }>(REMOVAL, { workspaceId, files });
  assert.deepEqual([shown.scenes, shown.characters], [[], [{ characterId: mina.characterId, name: 'Mina' }]]);
  assert.equal(await everything(who), before);

  // An agent makes the photo the picture a shoot follows, and the photo's own version stays.
  await ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: face.referenceId });
  const chosen = await everything(who);
  assert.deepEqual(await refused(REMOVE, { workspaceId, files, seen: shown.seen }), [409, 'version_conflict', []]);
  const now = await post<{ seen: string; scenes: object[] }>(REMOVAL, { workspaceId, files });
  assert.deepEqual(now.scenes, [{ sceneId: roof.sceneId, name: 'Roof' }]);
  assert.deepEqual(await refused(REMOVE, { workspaceId, files: [files[0], { ...at(side), expectedVersion: 5 }], seen: now.seen }), [409, 'version_conflict', ['files.1.expectedVersion']]);
  assert.deepEqual(await refused(REMOVE, { workspaceId, files: [files[0]], seen: now.seen }), [409, 'version_conflict', []], 'not for fewer files than were shown');
  for (const path of [REMOVAL, REMOVE]) {
    const seen = path === REMOVE ? { seen: now.seen } : {};
    assert.deepEqual(await refused(path, { workspaceId, files: [...files, files[1]], ...seen }), [400, 'invalid_input', ['files.2.referenceId']]);
    assert.deepEqual(await refused(path, { workspaceId, files: [...files, { ...at(voice), referenceId: NOBODY.referenceId }], ...seen }), [404, 'not_found', ['files.2.referenceId']]);
  }
  assert.equal(await everything(who), chosen, 'nothing was deleted by any of these');

  // An agent has asked for the same photo meanwhile, with a link that a person could still press.
  const { approvalUrl } = await ok<Waiting>(who, 'library_remove', { references: [files[0]], mutationKey: who.nextKey() });
  assert.deepEqual(await post(REMOVE, { workspaceId, files, seen: now.seen }), { removed: [face.referenceId, side.referenceId] });
  const board = await boardOf(workspaceId);
  assert.deepEqual([board.files.map((file) => file.referenceId), board.scenes[0]?.anchorReferenceId, board.scenes[0]?.version, board.projects], [[voice.referenceId], null, 3, [spring]]);
  assert.doesNotMatch(await everything(who), new RegExp(`quillfeather|${face.referenceId}`, 'i'), 'no word and no row of it, the kept answers included');
  const blobs = join(service.mediaRoot, 'blobs', workspaceId);
  for (let tries = 0; tries < 100 && (await readdir(blobs)).length > 1; tries += 1) await wait(20);
  assert.equal((await readdir(blobs)).length, 1);
  assert.equal((await opened(owner, approvalUrl)).status, 409, 'the link asks about a file that is gone');
  assert.deepEqual(await refused(REMOVE, { workspaceId, files, seen: now.seen }), [404, 'not_found', ['files.0.referenceId', 'files.1.referenceId']]);
});

test('a file that is deleted while somebody changes it is either changed and stays, or is gone', async () => {
  const who = await lone('Deleted meanwhile');
  const { workspaceId } = who;
  for (let round = 0; round < 8; round += 1) {
    const file = await save(who, 'face.jpg');
    const files = [at(file)];
    const { seen } = await post<{ seen: string }>(REMOVAL, { workspaceId, files });
    const [removed, changed] = await Promise.all([owner('POST', REMOVE, { workspaceId, files, seen }), owner('POST', CHANGE, { workspaceId, changes: [{ ...at(file), origin: 'generated' }] })]);
    const there = (await boardOf(workspaceId)).files.some((item) => item.referenceId === file.referenceId);
    assert.deepEqual([removed.status, changed.status], there ? [409, 200] : [200, 404]);
  }
});

test('a thousand files are deleted in one step', async () => {
  const who = await lone('A thousand');
  const { workspaceId } = who;
  const [mina, ivo, roof] = [await define(who, 'Mina'), await define(who, 'Ivo'), await shoot(who, 'Roof')];
  await writeManyFiles(service.database, workspaceId, [mina.characterId, ivo.characterId], roof.sceneId, 1_001);
  const files = (await boardOf(workspaceId)).files.slice(1).map(at);
  const { seen } = await post<{ seen: string }>(REMOVAL, { workspaceId, files });
  assert.equal((await post<{ removed: string[] }>(REMOVE, { workspaceId, files, seen })).removed.length, 1_000);
  assert.equal((await boardOf(workspaceId)).fileCount, 1);
  assert.deepEqual(await refused(REMOVAL, { workspaceId, files: [...files, ...files] }), [400, 'invalid_input', ['files']]);
});
