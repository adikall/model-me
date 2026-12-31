import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { correction, recordsOf, save } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** The ten answers of AGE-160 that misled agents. Each question is asked over both transports. */
interface Named { characterId: string; name: string }
interface Reference { referenceId: string; description: string; fileName: string | null; version: number }
interface Retrieved {
  outcome: string; nextStep?: string;
  characters: (Named & { trustedFiles: { image: number; video: number; audio: number }; identity: (Reference & { fromEarlierShoot: boolean; usage: string })[] })[];
  scene: { anchor: Reference | null; previousFrame: Reference | null } | null;
}
interface Found { characters: Named[]; scenes: { sceneId: string; name: string }[]; references: Reference[] }

let service: TestService;
let browser: Browser;
const clients: Client[] = [];
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
});
after(async () => {
  for (const client of clients) await client.close();
  await service.stop();
});

const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const ok = async <T>(who: TestAgent, name: string, input: object = {}): Promise<T> => {
  const response = await who.op<T>(name, input);
  assert.equal(response.status, 200, `${name}: ${JSON.stringify(response.error)}`);
  return response.result;
};
const mcp = async (who: TestAgent): Promise<Client> => {
  const client = new Client({ name: 'answers', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${who.key}` } } }));
  clients.push(client);
  return client;
};
/** A read over REST and over MCP, which must say the same. */
const read = async <T>(who: TestAgent, name: string, input: object = {}): Promise<T> => {
  const viaRest = await ok<T>(who, name, input);
  const viaMcp = await (await mcp(who)).callTool({ name, arguments: input as Record<string, unknown> });
  assert.deepEqual(viaMcp.structuredContent, viaRest, name);
  return viaRest;
};
const define = async (who: TestAgent, name: string): Promise<string> => (await ok<{ character: Named }>(who, 'character_define', { mutationKey: who.nextKey(), name })).character.characterId;
const scene = async (who: TestAgent, name: string): Promise<string> => (await ok<{ scene: { sceneId: string } }>(who, 'scene_define', { mutationKey: who.nextKey(), name })).scene.sceneId;

test('1. a character without a trusted file is incomplete, in plain words, and the user decides', async () => {
  const who = await lone('Incomplete');
  const [mina, tom, ada] = [await define(who, 'Mina'), await define(who, 'Tom'), await define(who, 'Ada')];
  await save(who, 'face.jpg', { characters: [{ characterId: mina, role: 'primary_identity' }, { characterId: tom }] });
  await save(who, 'side.png', { characters: [{ characterId: tom }] });
  await save(who, 'voice.wav', { characters: [{ characterId: mina, role: 'primary_identity' }] });
  const retrieve = (ids: string[], intent: object = { kind: 'new_scene' }) => read<Retrieved>(who, 'reference_retrieve', { characters: ids.map((characterId) => ({ by: 'id', characterId })), intent });

  const both = await retrieve([mina, tom]);
  assert.equal(both.outcome, 'incomplete');
  assert.deepEqual(both.characters.map((item) => [item.name, item.trustedFiles, item.identity.length]), [
    ['Mina', { image: 1, video: 0, audio: 1 }, 2],
    ['Tom', { image: 0, video: 0, audio: 0 }, 0],
  ]);
  const said = both.nextStep ?? '';
  assert.match(said, /Tom has no trusted file/);
  assert.match(said, /2 other files show Tom/);
  assert.ok(said.includes('library_search') && said.includes(tom), 'how to list them');
  assert.match(said, /user decides/);
  assert.match(said, /reference_correct/);
  assert.doesNotMatch(said, /Mina/);
  assert.match((await retrieve([ada])).nextStep ?? '', /No file shows Ada yet/);
  const ready = await retrieve([mina]);
  assert.deepEqual([ready.outcome, 'nextStep' in ready], ['ready', false]);

  const empty = await scene(who, 'Rooftop');
  const nothing = await retrieve([mina], { kind: 'continue_scene', sceneId: empty });
  assert.equal(nothing.outcome, 'incomplete');
  assert.match(nothing.nextStep ?? '', /Rooftop has neither an anchor nor a saved file/);
  assert.deepEqual([nothing.scene?.anchor, nothing.scene?.previousFrame], [null, null]);
  await save(who, 'still.webp', { sceneId: empty });
  const begun = await retrieve([mina], { kind: 'continue_scene', sceneId: empty });
  assert.equal(begun.outcome, 'ready', 'a saved frame is enough');
  assert.match(begun.nextStep ?? '', /ask the user what Mina wears/, 'but it does not show her');
});

test('2 and 3. every identity file says what it is for, and usage is never null', async () => {
  const who = await lone('Usage');
  const mina = await define(who, 'Mina');
  const [paris, rome] = [await scene(who, 'Paris'), await scene(who, 'Rome')];
  await save(who, 'face.jpg', { description: 'plain', characters: [{ characterId: mina, role: 'primary_identity' }] });
  await save(who, 'side.png', { description: 'paris', sceneId: paris, characters: [{ characterId: mina, role: 'primary_identity' }] });
  await save(who, 'still.webp', { description: 'rome', sceneId: rome, characters: [{ characterId: mina }] });
  const usage = async (intent: object): Promise<Map<string, string>> =>
    new Map((await read<Retrieved>(who, 'reference_retrieve', { characters: [{ by: 'name', name: 'Mina' }], intent })).characters[0]?.identity.map((item) => [item.description, item.usage]));
  for (const intent of [{ kind: 'new_scene' }, { kind: 'continue_scene', sceneId: rome }]) {
    const said = await usage(intent);
    assert.equal(said.size, 2);
    for (const text of said.values()) assert.match(text, /only for who this character is.*outfit, accessories, setting, lighting or mood unless the user asks/);
    assert.match(said.get('paris') ?? '', /^From another shoot/);
    assert.doesNotMatch(said.get('plain') ?? '', /another shoot/);
    for (const text of said.values()) assert.equal(/In this scene hair and clothes come from previousFrame\.$/.test(text), intent.kind === 'continue_scene');
  }
});

test('4. no operation, answer or description names a command that needs a key', async () => {
  const who = await lone('Command');
  const client = await mcp(who);
  assert.doesNotMatch(JSON.stringify((await client.listTools()).tools), /model-me-file|file command/i);
  for (const [name, input] of [['service_status', {}], ['reference_save', { mutationKey: who.nextKey(), files: [{ name: 'face.jpg', origin: 'captured' }] }]] as const) {
    const answer = JSON.stringify(await read(who, name, input));
    assert.doesNotMatch(answer, /model-me-file|file command/i, name);
    assert.match(answer, /upload_prepare/, name);
  }
});

test('5, 7, 9 and 10. the descriptions say where a tag belongs, what a bare search lists, where a download lands and who decides on an anchor', async () => {
  const who = await lone('Descriptions');
  const tools = new Map((await (await mcp(who)).listTools()).tools.map((tool) => [tool.name, tool]));
  const about = (name: string): string => tools.get(name)?.description ?? '';
  assert.match(about('reference_save'), /describe each while you can still see it: several smaller saves are as good as one large one/);
  for (const name of ['reference_save', 'reference_correct']) {
    const schema = JSON.stringify(tools.get(name)?.inputSchema);
    assert.match(schema, /could differ/, name);
    assert.match(schema, /outfit, hair, expression, pose, view/, name);
    assert.match(schema, /shot type, lighting, location/, name);
  }
  assert.match(about('library_search'), /With no query and no filters it lists .*characters.*oldest first.*scenes.*newest first.*references.*newest first/);
  assert.match(about('library_search'), /role, origin, mediaType, tags and unlabelled narrow references only/);
  assert.match(about('download_prepare'), /a line of curl for each, to be run together.*200, its name and its size.*folder it runs in.*who it shows.*its own name and the reference id.*after -o should keep the ref_ part: library_search finds the file by it/);
  for (const name of ['scene_define', 'scene_anchor_set']) {
    assert.match(about(name), /user has picked .* without (asking|another question)/, name);
    assert.match(about(name), /replace .*only when the user wants the scene to follow another picture/i, name);
  }
});

test('6. a search in a scene lists only the characters in that scene', async () => {
  const who = await lone('Scene search');
  const [mina, tom] = [await define(who, 'Mina'), await define(who, 'Tom')];
  const [roof, bar] = [await scene(who, 'Roof'), await scene(who, 'Bar')];
  await save(who, 'still.webp', { sceneId: roof, characters: [{ characterId: mina }] });
  await save(who, 'face.jpg', { sceneId: bar, characters: [{ characterId: tom }] });
  const names = async (input: object): Promise<string[]> => (await read<Found>(who, 'library_search', input)).characters.map((item) => item.name);
  assert.deepEqual(await names({ sceneId: roof }), ['Mina']);
  assert.deepEqual(await names({ sceneId: roof, characterIds: [tom] }), []);
  assert.deepEqual(await names({}), ['Mina', 'Tom'], 'without a query: everybody, oldest first');
  assert.deepEqual((await read<Found>(who, 'library_search')).scenes.map((item) => item.name), ['Bar', 'Roof'], 'and scenes, newest first');
});

test('8. a file is found by its own name, which can be corrected, and a path is refused', async () => {
  const who = await lone('File names');
  const saved = await save(who, 'face.jpg', { fileName: 'IMG_2041 Zoe\u0308.HEIC' });
  assert.equal(saved.fileName, 'IMG_2041 Zoe\u0308.HEIC', 'as it was given');
  assert.equal((await save(who, 'side.png', {})).fileName, 'side.png', 'the name it was sent by');
  const find = async (query: string): Promise<string[]> => (await read<Found>(who, 'library_search', { query })).references.map((item) => item.referenceId);
  for (const query of ['IMG_2041', 'img_2041', 'zo\u00eb.heic']) assert.deepEqual(await find(query), [saved.referenceId], query);
  const attempt = (version: number, change: object) => who.op('reference_correct', correction(who, { ...saved, version }, change));
  const named = async (version: number, change: object): Promise<string | null | undefined> => {
    assert.equal((await attempt(version, change)).status, 200);
    return (await recordsOf(who, [saved.referenceId]))[0]?.fileName;
  };
  assert.equal(await named(1, { fileName: 'canary-2042.jpg' }), 'canary-2042.jpg');
  assert.deepEqual([await find('IMG_2041'), await find('2042')], [[], [saved.referenceId]]);
  assert.equal(await named(2, { description: 'kept' }), 'canary-2042.jpg');
  for (const fileName of ['/home/ada/face.jpg', 'photos/face.jpg', 'C:\\photos\\face.jpg', '..', '.', '', 'a\nb.jpg', 'x'.repeat(256)]) {
    const refused = await attempt(3, { fileName });
    assert.deepEqual([refused.status, refused.error.code, refused.error.issues?.[0]?.path], [400, 'invalid_input', 'files.0.fileName'], JSON.stringify(fileName));
  }
  assert.equal(await named(3, { fileName: null }), null);
  assert.doesNotMatch(service.logs.join(''), /IMG_2041|canary-2042/i, 'and is never logged');
});
