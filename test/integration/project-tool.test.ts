import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import pg from 'pg';
import * as z from 'zod';
import { correct, correction as correctionOf, define, save, shoot } from '../support/asking.ts';
import type { Named, Saved, Shoot } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { writeManyFiles } from '../support/many-files.ts';

/** What a person says about a project, and what an agent does with it (AGE-185, decision 0025): over MCP with its official client, against a real database. */
interface Listed { name: string; filesInAll: number; url?: string }
interface Now { referenceId: string; version: number }
interface File extends Saved { projects: string[]; origin: string }
interface Found { characters: Named[]; scenes: Shoot[]; references: File[]; projects: Listed[]; nextStep?: string; nextCursor: string | null; nextCharacterCursor: string | null }
interface Updated { outcome: 'updated'; project: Listed; created: boolean; added: Now[]; removed: Now[]; replayed: boolean }
interface NoSuch { outcome: 'no_such_project'; projects: Listed[]; nextStep: string }
interface Problem { code: string; issues?: { path: string; message: string }[] }

let service: TestService;
let owner: Browser;
const clients: Client[] = [];
before(async () => {
  service = await startTestService();
  owner = await signIn(service);
});
after(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await service.stop();
});

/** An agent in a library of its own, and the way it calls: through the official MCP client. */
interface Desk { who: TestAgent; call: <T>(tool: string, input?: object) => Promise<T>; refused: (tool: string, input: object) => Promise<Problem> }
async function deskOf(who: TestAgent): Promise<Desk> {
  const client = new Client({ name: 'projects', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${who.key}` } } }));
  clients.push(client);
  const ask = (name: string, input: object) => client.callTool({ name, arguments: input as Record<string, unknown> });
  return {
    who,
    call: async <T>(tool: string, input = {}) => {
      const answer = await ask(tool, input);
      assert.ok(answer.isError !== true, `${tool}: ${JSON.stringify(answer.content)}`);
      return answer.structuredContent as T;
    },
    refused: async (tool, input) => {
      const answer = await ask(tool, input);
      assert.equal(answer.isError, true, `${tool} was expected to be refused`);
      return (JSON.parse((answer.content[0] as { text: string }).text) as { error: Problem }).error;
    },
  };
}
const lone = async (name: string): Promise<Desk> => deskOf(await createAgent(service, owner, await createWorkspace(owner, name)));

const update = <T = Updated>(desk: Desk, input: object): Promise<T> => desk.call<T>('project_update', { mutationKey: desk.who.nextKey(), ...input });
const start = (desk: Desk, name: string, add: string[] = []): Promise<Updated> => update(desk, { name, create: true, ...(add.length > 0 && { add }) });
const search = (desk: Desk, input: object = {}): Promise<Found> => desk.call<Found>('library_search', input);
const bare = ({ name, filesInAll }: Listed): Listed => ({ name, filesInAll });
/** An answer with how many files it lists in place of them, and without the address, which has its own test. */
const tally = ({ project, added, removed, ...rest }: Updated) => ({ ...rest, project: bare(project), added: added.length, removed: removed.length });
const idsOf = (files: { referenceId: string }[]): string[] => files.map((file) => file.referenceId).sort();
const problem = ({ code, issues }: Problem): [string, string[]] => [code, (issues ?? []).map((issue) => issue.path)];

interface Board { projects: { projectId: string; name: string; version: number }[]; files: { referenceId: string; version: number; projectIds: string[] }[] }
const board = async (desk: Desk): Promise<{ etag: string; board: Board }> => {
  const { status, headers, body } = await owner('GET', `/v1/workspaces/board?workspaceId=${desk.who.workspaceId}`);
  assert.equal(status, 200);
  return { etag: headers.get('etag') ?? '', board: body as unknown as Board };
};
/** What the person does on the page with the project of this name. When the agent was quicker with a file, they are asked anew and say yes again. */
const onThePage = async (desk: Desk, action: 'rename' | 'remove', name: string, more: object = {}): Promise<void> => {
  const { projects, files } = (await board(desk)).board;
  const project = projects.find((item) => item.name === name) ?? assert.fail(`no ${name} on the board`);
  const shown = action === 'remove' ? { expectedFiles: files.filter((file) => file.projectIds.includes(project.projectId)).length } : {};
  const { status, body } = await owner('POST', `/v1/workspaces/projects/${action}`, { workspaceId: desk.who.workspaceId, projectId: project.projectId, expectedVersion: project.version, ...shown, ...more });
  if (action === 'remove' && status === 409) return onThePage(desk, action, name, more);
  assert.equal(status, 200, JSON.stringify(body));
};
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
/** A library of `count` files, each showing Mina and Ivo in one scene. */
async function filled(name: string, count: number): Promise<{ desk: Desk; mina: Named; ids: string[] }> {
  const desk = await lone(name);
  const [mina, ivo, street] = [await define(desk.who, 'Mina'), await define(desk.who, 'Ivo'), await shoot(desk.who, 'Street')];
  await writeManyFiles(service.database, desk.who.workspaceId, [mina.characterId, ivo.characterId], street.sceneId, count);
  const ids = (await service.database.query<{ id: string }>('SELECT id FROM model_me.refs WHERE workspace_id = $1 ORDER BY created_at DESC, id DESC', [desk.who.workspaceId])).map((row) => row.id);
  assert.equal(ids.length, count);
  return { desk, mina, ids };
}

// ── What a person says ─────────────────────────────────────────────────────────────────────
test('“What do we have in Nike spring?” and “Use the pictures of Nike spring” are one search', async () => {
  const desk = await lone('Asking');
  const [mina, ivo] = [await define(desk.who, 'Mina'), await define(desk.who, 'Ivo')];
  const [street, studio] = [await shoot(desk.who, 'Street'), await shoot(desk.who, 'Studio')];
  const photo = await save(desk.who, 'face.jpg', { sceneId: street.sceneId, characters: [{ characterId: mina.characterId }] });
  const clip = await save(desk.who, 'clip.mp4');
  await save(desk.who, 'side.png', { sceneId: studio.sceneId, characters: [{ characterId: ivo.characterId }] });
  assert.deepEqual(tally(await start(desk, 'Nike spring', [photo.referenceId, clip.referenceId])), { outcome: 'updated', project: { name: 'Nike spring', filesInAll: 2 }, created: true, added: 2, removed: 0, replayed: false });
  await start(desk, 'Hermes');

  const all = await search(desk, { project: 'nike   SPRING ' });
  assert.deepEqual([idsOf(all.references), all.characters.map((item) => item.name), all.scenes.map((item) => item.name), all.projects.map(bare), all.nextStep],
    [idsOf([photo, clip]), ['Mina'], ['Street'], [{ name: 'Nike spring', filesInAll: 2 }], undefined]);
  assert.deepEqual(all.references.map((file) => file.projects), [['Nike spring'], ['Nike spring']]);

  const pictures = await search(desk, { project: 'Nike spring', mediaType: 'image' });
  assert.deepEqual([idsOf(pictures.references), pictures.projects.map(bare)], [[photo.referenceId], [{ name: 'Nike spring', filesInAll: 2 }]]);
  assert.ok(!/projectId|prj_/.test(JSON.stringify([{ ...all, projects: [] }, await search(desk)])), 'the id of a project stands only in the address of its board');
});

test('“Put these forty into Nike spring”, and a hundred, with as many statements as one takes', async () => {
  const { desk, ids } = await filled('Forty', 120);
  await start(desk, 'Nike spring');
  assert.deepEqual(tally(await update(desk, { name: 'NIKE spring', add: ids.slice(0, 40) })), { outcome: 'updated', project: { name: 'Nike spring', filesInAll: 40 }, created: false, added: 40, removed: 0, replayed: false });

  const counts: number[] = [];
  for (const [name, some] of [['One', ids.slice(0, 1)], ['Hundred', ids.slice(0, 100)]] as const) {
    await start(desk, name);
    let answer!: Updated;
    counts.push(await statementsDuring(async () => { answer = await update(desk, { name, add: some }); }));
    assert.deepEqual([answer.added.length, answer.project.filesInAll], [some.length, some.length]);
  }
  assert.equal(counts[0], counts[1]);
  // One of them asks whether the workspace is being deleted, as every write does.
  assert.ok((counts[1] ?? 0) <= 17, `${String(counts[1])} statements`);
  assert.deepEqual(problem(await desk.refused('project_update', { mutationKey: desk.who.nextKey(), name: 'One', add: ids.slice(0, 101) })), ['invalid_input', ['add']]);

  const both = await update(desk, { name: 'Hundred', add: ids.slice(50, 120), remove: ids.slice(0, 50) });
  assert.deepEqual([both.added.length, both.removed.length, both.project.filesInAll], [20, 50, 70], 'only what really changed is listed');
});

test('“Start a project for the autumn job with everything of Mina in the blue coat”', async () => {
  const desk = await lone('Starting');
  const mina = await define(desk.who, 'Mina');
  const wearing = (value: string) => ({ characters: [{ characterId: mina.characterId, tags: [{ category: 'outfit', value }] }] });
  const blue = [await save(desk.who, 'face.jpg', wearing('blue coat')), await save(desk.who, 'side.png', wearing('blue coat'))];
  await save(desk.who, 'still.webp', wearing('cream dress'));

  const { references } = await search(desk, { characterIds: [mina.characterId], tags: [{ category: 'outfit', value: 'blue coat' }] });
  const started = await start(desk, 'Autumn job', idsOf(references));
  assert.deepEqual([started.created, started.added.length, bare(started.project)], [true, 2, { name: 'Autumn job', filesInAll: 2 }]);
  assert.deepEqual(idsOf((await search(desk, { project: 'autumn job' })).references), idsOf(blue));
  const again = await start(desk, 'AUTUMN  job', idsOf(references));
  assert.deepEqual([again.created, again.added.length, bare(again.project)], [false, 0, { name: 'Autumn job', filesInAll: 2 }], 'the one there is, is used and keeps its name');
});

test('“Save this one to Nike spring” is one save, and a wrong name saves nothing and says every wrong entry', async () => {
  const desk = await lone('Saving');
  await start(desk, 'Nike spring');
  await start(desk, 'Hermes');
  const sent = await desk.who.sent('face.jpg');
  const [file] = sent.files;
  const saving = (projects: string[]) => ({ mutationKey: desk.who.nextKey(), upload: sent.upload, files: [{ ...file, projects }] });

  const wrong = await desk.refused('reference_save', saving(['Nike sprign', 'hermes', 'Autumn']));
  assert.deepEqual(problem(wrong), ['not_found', ['files.0.projects.0', 'files.0.projects.2']]);
  assert.match(wrong.issues?.[0]?.message ?? '', /"Nike sprign".*"Hermes", "Nike spring"/);
  assert.equal((await search(desk)).references.length, 0);
  assert.deepEqual(problem(await desk.refused('reference_save', saving(Array.from({ length: 11 }, () => 'Hermes')))), ['invalid_input', ['files.0.projects']]);

  const saved = await desk.call<{ files: { referenceId: string; version: number; projects: string[] }[] }>('reference_save', saving(['nike SPRING', 'Nike spring', 'Hermes']));
  assert.deepEqual(saved.files.map((item) => item.projects), [['Nike spring', 'Hermes']], 'each once, as it is written');
  const { references } = await search(desk, { project: 'Nike spring' });
  assert.deepEqual(references.map((item) => [item.referenceId, item.version, item.projects]), [[saved.files[0]?.referenceId, 1, ['Nike spring', 'Hermes']]]);
});

test('“That one doesn’t belong in Nike spring” and “it is called Nike summer now”, also in one call', async () => {
  const desk = await lone('Taking out');
  const [one, two, three] = [await save(desk.who, 'face.jpg'), await save(desk.who, 'side.png'), await save(desk.who, 'clip.mp4')];
  await start(desk, 'Nike spring', [one.referenceId, two.referenceId]);
  const out = await update(desk, { name: 'Nike spring', remove: [one.referenceId, three.referenceId] });
  assert.deepEqual([out.removed, out.added, bare(out.project)], [[{ referenceId: one.referenceId, version: 3 }], [], { name: 'Nike spring', filesInAll: 1 }], 'one that was not in it is not listed');
  const { references } = await search(desk);
  assert.deepEqual(references.map((file) => [file.referenceId, file.version, file.projects]), [[three.referenceId, 1, []], [two.referenceId, 2, ['Nike spring']], [one.referenceId, 3, []]], 'the file stays, and has a new version for each change of its own');

  const renamed = await update(desk, { name: 'Nike spring', rename: 'Nike summer', add: [three.referenceId], remove: [two.referenceId] });
  assert.deepEqual(tally(renamed), { outcome: 'updated', project: { name: 'Nike summer', filesInAll: 1 }, created: false, added: 1, removed: 1, replayed: false });
  assert.deepEqual((await search(desk)).projects, [{ name: 'Nike summer', filesInAll: 1 }]);
  assert.equal((await update<NoSuch>(desk, { name: 'Nike spring', add: [one.referenceId] })).outcome, 'no_such_project');

  await start(desk, 'Hermes');
  assert.equal((await desk.refused('project_update', { mutationKey: desk.who.nextKey(), name: 'Nike summer', rename: 'HERMES', add: [one.referenceId] })).code, 'name_taken');
  assert.deepEqual((await search(desk, { project: 'Nike summer' })).projects.map(bare), [{ name: 'Nike summer', filesInAll: 1 }], 'nothing of a refused call was done');
  assert.equal((await update(desk, { name: 'nike summer', rename: 'NIKE Summer' })).project.name, 'NIKE Summer', 'its own name in another spelling');
});

// ── What agents missed ─────────────────────────────────────────────────────────────────────
test('the address of a project opens its board, also for somebody with several libraries, and lists carry none', async () => {
  const [desk, other] = [await lone('Older'), await lone('Newer')];
  const file = await save(other.who, 'face.jpg');
  await start(desk, 'Nike spring');
  const { project } = await start(other, 'Nike spring', [file.referenceId]);
  const url = new URL(project.url ?? '');
  assert.deepEqual([url.origin, url.pathname, [...url.searchParams.keys()]], [service.baseUrl, '/library', ['library', 'project']]);
  assert.equal(url.searchParams.get('library'), other.who.workspaceId);
  // What the page does with it: reads that library and shows the project with this id.
  const { body } = await owner('GET', `/v1/workspaces/board?workspaceId=${url.searchParams.get('library') ?? ''}`);
  const shown = body as unknown as Board;
  assert.deepEqual([shown.projects.find((item) => item.projectId === url.searchParams.get('project'))?.name, shown.files.map((item) => item.projectIds)], ['Nike spring', [[url.searchParams.get('project')]]]);

  assert.equal((await search(other, { project: 'nike SPRING' })).projects[0]?.url, project.url);
  assert.equal((await update(other, { name: 'Nike spring', rename: 'Nike summer' })).project.url, project.url, 'a new name keeps the address');
  const lists = [(await search(other)).projects, (await search(other, { query: 'nike' })).projects, (await update<NoSuch>(other, { name: 'Unknown', add: [file.referenceId] })).projects];
  assert.deepEqual(lists, [1, 2, 3].map(() => [{ name: 'Nike summer', filesInAll: 1 }]));
});

test('a write says which files it changed and at which version, so the next write needs no search', async () => {
  const desk = await lone('Versions');
  const [one, two, three] = [await save(desk.who, 'face.jpg'), await save(desk.who, 'side.png'), await save(desk.who, 'clip.mp4')];
  await start(desk, 'Nike spring', [one.referenceId]);
  const both = await update(desk, { name: 'Nike spring', add: [three.referenceId, one.referenceId, two.referenceId], remove: [] });
  assert.deepEqual(both.added, [{ referenceId: three.referenceId, version: 2 }, { referenceId: two.referenceId, version: 2 }], 'in the order of the call, without the one that was in it');
  const changed = await update(desk, { name: 'Nike spring', remove: [one.referenceId, two.referenceId] });
  assert.deepEqual([changed.added, changed.removed], [[], [{ referenceId: one.referenceId, version: 3 }, { referenceId: two.referenceId, version: 3 }]]);
  assert.equal((await correct(desk.who, changed.removed[0] ?? assert.fail(), { description: 'From the front.' })).version, 4);
  const plain = await desk.call<{ files: { projects: string[] }[] }>('reference_save', { mutationKey: desk.who.nextKey(), ...(await desk.who.sent('still.webp')) });
  assert.deepEqual(plain.files[0]?.projects, []);
});

test('a search for the name of a project says how to get its files, and says nothing where there is nothing to say', async () => {
  const desk = await lone('Lookbook');
  const file = await save(desk.who, 'face.jpg', { description: 'a street' });
  await start(desk, 'Lisbon lookbook', [file.referenceId]);
  const byWords = await search(desk, { query: 'Lisbon lookbook' });
  assert.deepEqual([byWords.references, byWords.projects, byWords.nextStep], [[], [{ name: 'Lisbon lookbook', filesInAll: 1 }], 'The files of a project come only with project, such as project: "Lisbon lookbook".']);
  assert.equal((await search(desk, { project: 'Lisbon lookbook' })).references.length, 1);
  for (const input of [{}, { query: 'street' }, { project: 'Lisbon lookbook' }, { project: 'Lisbon lookbook', query: 'lookbook' }]) assert.ok(!('nextStep' in (await search(desk, input))), JSON.stringify(input));
});

test('the tools say what agents asked about, each where it is read', async () => {
  const client = clients[0] ?? assert.fail();
  const tools = new Map((await client.listTools()).tools.map((tool) => [tool.name, tool]));
  const field = (tool: string, name: string): string => (tools.get(tool)?.inputSchema.properties?.[name] as { description?: string } | undefined)?.description ?? '';
  assert.match(tools.get('library_remove')?.description ?? '', /A project is different: .*in the list at the top left with Remove beside its name, and its files stay\. library_search with project gives the url of that board\. Unless they have said it already, ask them before that whether the files should go too\. If so, delete the files first, .*tell them which of those are in another project as well/);
  assert.match(field('library_search', 'project'), /whole name.*go on with reference_retrieve/);
  assert.match(field('project_update', 'create'), /leave it out at first when you add files: an unknown name then changes nothing, .*longer, shorter or differently spelled name.*Without files to add, look at the projects in library_search first\./);
  assert.match(field('project_update', 'rename'), /another project has is refused/);
  for (const name of ['reference_save', 'reference_correct']) assert.match(JSON.stringify(tools.get(name)?.inputSchema), /the first clear picture of a new character, also one that a model made/, name);
});

// ── Names ──────────────────────────────────────────────────────────────────────────────────
test('an unknown name makes nothing and finds nothing in silence: the answer names the projects there are', async () => {
  const desk = await lone('Unknown');
  const file = await save(desk.who, 'face.jpg');
  const none = await update<NoSuch>(desk, { name: 'Nike spring', add: [file.referenceId] });
  assert.deepEqual([none.outcome, none.projects], ['no_such_project', []]);
  assert.match(none.nextStep, /^Nothing was changed\. .*create=true/);
  assert.match((await desk.refused('library_search', { project: 'Nike spring' })).issues?.[0]?.message ?? '', /no project yet/);

  await start(desk, 'Nike spring', [file.referenceId]);
  await start(desk, 'Nike sprint');
  const key = desk.who.nextKey();
  const typo = await desk.call<NoSuch>('project_update', { mutationKey: key, name: 'Nike sprin', add: [file.referenceId] });
  assert.deepEqual(typo.projects, [{ name: 'Nike sprint', filesInAll: 0 }, { name: 'Nike spring', filesInAll: 1 }], 'newest first');
  assert.ok(!/create/.test((await update<NoSuch>(desk, { name: 'Nike sprin', rename: 'Nike' })).nextStep), 'a new one is not offered to somebody who renames');
  const both = await update<NoSuch>(desk, { name: 'Nike sprin', rename: 'Nike', add: [file.referenceId] });
  assert.deepEqual([both.outcome, /create/.test(both.nextStep)], ['no_such_project', false], 'nor to somebody who also puts files in: create and rename together are refused');
  const refused = await desk.refused('library_search', { project: 'Nike sprin' });
  assert.deepEqual(problem(refused), ['not_found', ['project']]);
  assert.match(refused.issues?.[0]?.message ?? '', /"Nike sprint", "Nike spring"/);
  assert.equal((await search(desk)).projects.length, 2);

  // One letter apart, each is its own; and the key of a call that changed nothing is free.
  assert.equal((await desk.call<Updated>('project_update', { mutationKey: key, name: 'nike sprint', add: [file.referenceId] })).project.name, 'Nike sprint');
  assert.deepEqual((await search(desk, { project: 'Nike sprint' })).references[0]?.projects, ['Nike spring', 'Nike sprint']);
});

test('all or none: an unknown file with its path, a call without a change, and a file that is to come and go at once', async () => {
  const [desk, other] = [await lone('Refusing'), await lone('Theirs')];
  const [mine, theirs] = [await save(desk.who, 'face.jpg'), await save(other.who, 'side.png')];
  const refused = async (input: object) => problem(await desk.refused('project_update', { mutationKey: desk.who.nextKey(), ...input }));
  assert.deepEqual(await refused({ name: 'Nike spring', create: true, add: [mine.referenceId, theirs.referenceId], remove: [`ref_${'0'.repeat(26)}`] }), ['not_found', ['add.1', 'remove.0']]);
  assert.deepEqual((await search(desk)).projects, [], 'the project was not made either');
  await start(desk, 'Nike spring');
  assert.deepEqual(await refused({ name: 'Nike spring' }), ['invalid_input', ['']]);
  assert.deepEqual(await refused({ name: 'Nike spring', add: [], create: false }), ['invalid_input', ['']]);
  assert.deepEqual(await refused({ name: 'Nike spring', add: [mine.referenceId], remove: [mine.referenceId] }), ['invalid_input', ['remove.0']]);
  assert.deepEqual(await refused({ name: 'Nike spring', create: true, rename: 'Nike summer' }), ['invalid_input', ['create']]);
  assert.equal((await update(desk, { name: 'Nike spring', add: [mine.referenceId, mine.referenceId] })).added.length, 1, 'a set, so twice is once');
});

test('a project of another library with the same name is another project', async () => {
  const [desk, other] = [await lone('Ours'), await lone('Others')];
  const [mine, theirs] = [await save(desk.who, 'face.jpg'), await save(other.who, 'side.png')];
  await start(desk, 'Nike spring', [mine.referenceId]);
  await start(other, 'Nike spring', [theirs.referenceId]);
  await start(other, 'Their secret');
  assert.deepEqual(idsOf((await search(desk, { project: 'Nike spring' })).references), [mine.referenceId]);
  await update(desk, { name: 'Nike spring', rename: 'Nike summer' });
  const gone = await update<NoSuch>(desk, { name: 'Nike spring', remove: [mine.referenceId] });
  assert.deepEqual(gone.projects, [{ name: 'Nike summer', filesInAll: 1 }]);
  assert.deepEqual((await search(other, { project: 'Nike spring' })).projects.map(bare), [{ name: 'Nike spring', filesInAll: 1 }]);
});

// ── Finding ────────────────────────────────────────────────────────────────────────────────
test('a file in three projects says all three, wherever an agent gets it', async () => {
  const desk = await lone('Three');
  const mina = await define(desk.who, 'Mina');
  const street = await shoot(desk.who, 'Street');
  const file = await save(desk.who, 'face.jpg', { sceneId: street.sceneId, characters: [{ characterId: mina.characterId, role: 'primary_identity' }] });
  for (const name of ['Nike spring', 'Hermes', 'Autumn']) await start(desk, name, [file.referenceId]);
  const names = ['Nike spring', 'Hermes', 'Autumn'];
  const [found] = (await search(desk, { project: 'hermes' })).references;
  assert.deepEqual([found?.projects, found?.version], [names, 4]);
  const retrieved = await desk.call<{ characters: { identity: File[] }[]; scene: { previousFrame: File } }>('reference_retrieve', { characters: [{ by: 'name', name: 'Mina' }], intent: { kind: 'continue_scene', sceneId: street.sceneId } });
  assert.deepEqual([retrieved.characters[0]?.identity[0]?.projects, retrieved.scene.previousFrame.projects], [names, names]);
  assert.deepEqual((await correct<File>(desk.who, { ...file, version: 4 }, { description: 'Mina, from the front.' })).projects, names);
});

test('a search with project and everything else at once, and its pages', async () => {
  const { desk, mina, ids } = await filled('Pages', 60);
  const extra = await save(desk.who, 'face.jpg', { description: 'red umbrella', origin: 'generated', tags: [{ category: 'shot type', value: 'close-up' }], characters: [{ characterId: mina.characterId, role: 'primary_identity' }] });
  const inside = ids.filter((_, index) => index % 2 === 0);
  await start(desk, 'Nike spring', [...inside, extra.referenceId]);
  await start(desk, 'Red umbrella job', [ids[1] ?? '']);

  const seen: string[] = [];
  for (let cursor: string | null = null, first = true; first || cursor !== null; first = false) {
    const page: Found = await search(desk, { project: 'Nike spring', limit: 10, ...(cursor !== null && { cursor }) });
    seen.push(...page.references.map((file) => file.referenceId));
    cursor = page.nextCursor;
  }
  assert.deepEqual(seen, [extra.referenceId, ...inside], 'newest first, each once, and nothing from outside');

  const everything = { project: 'nike spring', query: 'red umbrella', characterIds: [mina.characterId], role: 'primary_identity', origin: 'generated', mediaType: 'image', tags: [{ category: 'shot type', value: 'close-up' }] };
  const one = await search(desk, everything);
  assert.deepEqual([idsOf(one.references), one.projects.map(bare)], [[extra.referenceId], [{ name: 'Nike spring', filesInAll: 31 }]], 'with project the list holds that one');
  assert.deepEqual((await search(desk, { ...everything, project: 'Red umbrella job' })).references, []);
  const { scenes: [street] } = await search(desk, { query: 'street' });
  const inScene = await search(desk, { project: 'Nike spring', sceneId: street?.sceneId, limit: 50 });
  assert.deepEqual([inScene.references.length, inScene.scenes.length, inScene.characters.map((item) => item.name)], [30, 1, ['Mina', 'Ivo']]);
});

test('projects are listed like characters and scenes: by a word of the query, all without one, newest first, fifty and a sign of more', async () => {
  const desk = await lone('Listing');
  const mina = await define(desk.who, 'Mina');
  const street = await shoot(desk.who, 'Street');
  const [shown, other] = [await save(desk.who, 'face.jpg', { sceneId: street.sceneId, characters: [{ characterId: mina.characterId }] }), await save(desk.who, 'side.png')];
  await start(desk, 'Nike spring', [shown.referenceId]);
  await start(desk, 'Hermes', [other.referenceId]);
  const names = async (input: object) => (await search(desk, input)).projects.map((item) => item.name);
  assert.deepEqual(await names({}), ['Hermes', 'Nike spring']);
  assert.deepEqual(await names({ query: 'mina NIKE' }), ['Nike spring']);
  assert.deepEqual(await names({ query: 'nothing' }), []);
  assert.deepEqual(await names({ query: '%' }), [], 'a sign that means something to the database means nothing here');
  assert.deepEqual([await names({ characterIds: [mina.characterId] }), await names({ sceneId: street.sceneId })], [['Nike spring'], ['Nike spring']]);

  await service.database.query(`INSERT INTO model_me.projects (workspace_id, id, name) SELECT $1, 'prj_' || lpad(i::text, 26, '0'), 'Job ' || i FROM generate_series(1, 49) i`, [desk.who.workspaceId]);
  const many = await search(desk);
  assert.deepEqual([many.projects.length, many.nextStep], [50, 'There is 1 more project: a word of the name as query finds it.']);
  assert.equal((await search(desk, { query: 'job' })).nextStep, 'The files of a project come only with project, such as project: "Job 49".');
  await service.database.query(`INSERT INTO model_me.projects (workspace_id, id, name) SELECT $1, 'prj_' || lpad(i::text, 26, '0'), 'Job ' || i FROM generate_series(50, 52) i`, [desk.who.workspaceId]);
  assert.match((await search(desk, { query: 'job' })).nextStep ?? '', /^The files of a project come only with project, such as project: "Job \d+"\. There are 2 more projects: a word of the name as query finds them\.$/);
  const lost = await update<NoSuch>(desk, { name: 'Nike sprin', add: [shown.referenceId] });
  assert.equal(lost.projects.length, 50);
  assert.match(lost.nextStep, / There are 4 more projects: library_search with a word of the name as query finds them\.$/);
});

// ── Others at work ─────────────────────────────────────────────────────────────────────────
test('the person renames or removes a project on the page while an agent works with it', async () => {
  const desk = await lone('Meanwhile');
  const [one, two] = [await save(desk.who, 'face.jpg'), await save(desk.who, 'side.png')];
  await start(desk, 'Nike spring', [one.referenceId]);
  await onThePage(desk, 'rename', 'Nike spring', { name: 'Nike summer' });
  assert.deepEqual((await update<NoSuch>(desk, { name: 'Nike spring', add: [two.referenceId] })).projects, [{ name: 'Nike summer', filesInAll: 1 }]);
  assert.equal((await update(desk, { name: 'Nike summer', add: [two.referenceId] })).project.filesInAll, 2);
  await onThePage(desk, 'remove', 'Nike summer');
  assert.deepEqual((await update<NoSuch>(desk, { name: 'Nike summer', remove: [two.referenceId] })).projects, []);
  assert.deepEqual((await search(desk)).references.map((file) => file.projects), [[], []], 'its files stayed');

  // At the same moment: whoever comes first, no file is put into something that is not there, and every answer is one an agent can act on.
  for (let round = 0; round < 8; round += 1) {
    const name = `Race ${String(round)}`;
    await start(desk, name);
    const [answer] = await Promise.all([update<{ outcome: string }>(desk, { name, add: [one.referenceId, two.referenceId] }), onThePage(desk, round % 2 === 0 ? 'remove' : 'rename', name, round % 2 === 0 ? {} : { name: `After ${String(round)}` })]);
    assert.ok(['updated', 'no_such_project'].includes(answer.outcome));
  }
  // Two agents start the same project at once: one of them made it, and both files are in it.
  const both = await Promise.all([one, two].map((file) => start(desk, 'Together', [file.referenceId])));
  assert.deepEqual([both.map((item) => item.created).sort(), (await search(desk, { project: 'together' })).references.length], [[false, true], 2]);
});

test('the same mutationKey twice is one change, with other input it is refused, and a name that is gone is given back by nobody', async () => {
  const desk = await lone('Repeating');
  const file = await save(desk.who, 'face.jpg');
  const call = { mutationKey: desk.who.nextKey(), name: 'Nike spring', create: true, add: [file.referenceId] };
  const first = await desk.call<Updated>('project_update', call);
  assert.deepEqual(await desk.call('project_update', call), { ...first, replayed: true });
  assert.equal((await search(desk)).references[0]?.version, 2);
  assert.equal((await desk.refused('project_update', { ...call, name: 'Hermes' })).code, 'mutation_key_reused');
  const correction = correctionOf(desk.who, { ...file, version: 1 }, { description: 'From the front.' });
  const left = await desk.call<{ notCorrected: File[] }>('reference_correct', correction);
  assert.deepEqual(left.notCorrected.map((item) => item.projects), [['Nike spring']]);

  // A save says the names too.
  const saving = { mutationKey: desk.who.nextKey(), ...(await desk.who.sent('side.png', { projects: ['Nike spring'] })) };
  await desk.call('reference_save', saving);

  const elsewhere = { mutationKey: desk.who.nextKey(), name: 'Nike spring 2', create: true };
  await desk.call('project_update', elsewhere);
  await onThePage(desk, 'rename', 'Nike spring', { name: 'Nike summer' });
  assert.equal((await desk.refused('project_update', call)).code, 'already_done');
  assert.deepEqual((await desk.call<typeof left>('reference_correct', correction)).notCorrected.map((item) => item.projects), [['Nike summer']], 'what a file says is read each time, so no old name is kept');
  assert.equal((await desk.refused('reference_save', saving)).code, 'already_done');
  assert.equal((await desk.call<Updated>('project_update', elsewhere)).replayed, true, 'what is said of another project stays');

  // By the agent itself: its own answer knows the new name, the ones before it are emptied.
  const summer = { mutationKey: desk.who.nextKey(), name: 'Nike summer', remove: [file.referenceId] };
  await desk.call('project_update', summer);
  const rename = { mutationKey: desk.who.nextKey(), name: 'Nike summer', rename: 'Nike autumn' };
  await desk.call('project_update', rename);
  assert.equal((await desk.refused('project_update', summer)).code, 'already_done');
  assert.equal((await desk.call<Updated>('project_update', rename)).project.name, 'Nike autumn');
  await onThePage(desk, 'remove', 'Nike autumn');
  assert.equal((await desk.refused('project_update', rename)).code, 'already_done');
  const kept = await service.database.query<{ n: number }>("SELECT count(*)::int AS n FROM model_me.mutations WHERE workspace_id = $1 AND result::text ~ 'Nike (spring\"|summer|autumn)'", [desk.who.workspaceId]);
  assert.equal(kept[0]?.n, 0);
});

test('the version before can repeat the answer of a save that spoke of no project, and this one says none', async () => {
  const { who, call } = await lone('Going back');
  await start({ who, call } as Desk, 'Nike spring');
  // The answer as 4c71608 has it, the version before projects.
  const before = z.strictObject({
    outcome: z.literal('saved'),
    files: z.array(z.strictObject({ name: z.string(), referenceId: z.string(), version: z.number().int().min(1), defaultedRoles: z.array(z.string()) })),
    noLongerMain: z.array(z.strictObject({ characterId: z.string(), referenceId: z.string(), version: z.number().int().min(1) })).optional(),
    notice: z.string().nullable(),
    replayed: z.boolean(),
  });
  interface Kept { files: { projects?: string[] }[] }
  const saving = async (input: object): Promise<[Kept, Kept, Kept]> => {
    const wish = { mutationKey: who.nextKey(), ...(await who.sent('face.jpg', input)) };
    const first = await call<Kept>('reference_save', wish);
    const [row] = await service.database.query<{ result: Kept }>("SELECT result FROM model_me.mutations WHERE workspace_id = $1 AND operation = 'reference_save' ORDER BY created_at DESC LIMIT 1", [who.workspaceId]);
    return [first, await call<Kept>('reference_save', wish), row?.result ?? assert.fail('nothing was kept')];
  };
  const [first, again, kept] = await saving({});
  assert.deepEqual([first.files.map((file) => file.projects), again], [[[]], { ...first, replayed: true }]);
  // That version adds the names of the call and replayed, and nothing else.
  before.parse({ ...kept, files: kept.files.map((file) => ({ name: 'face.jpg', ...file })), replayed: true });
  const [inOne, inOneAgain] = await saving({ projects: ['Nike spring'] });
  assert.deepEqual([inOne.files.map((file) => file.projects), inOneAgain], [[['Nike spring']], { ...inOne, replayed: true }]);
});

test('a key that may only read finds by project and changes none', async () => {
  const desk = await lone('Reading');
  const file = await save(desk.who, 'face.jpg');
  await start(desk, 'Nike spring', [file.referenceId]);
  const reader = await deskOf(await createAgent(service, owner, desk.who.workspaceId, 'Reader', ['library:read']));
  assert.equal((await search(reader, { project: 'Nike spring' })).references.length, 1);
  assert.equal((await reader.refused('project_update', { mutationKey: reader.who.nextKey(), name: 'Nike spring', remove: [file.referenceId] })).code, 'forbidden');
  assert.equal((await reader.refused('project_update', { name: 5 })).code, 'forbidden', 'and does not learn whether its input was right');
});

test('the board sees at once what an agent did, and REST answers as MCP does', async () => {
  const desk = await lone('Board');
  const file = await save(desk.who, 'face.jpg');
  const tags = [(await board(desk)).etag];
  const step = async (input: object): Promise<Board> => {
    const { status, error } = await desk.who.op('project_update', { mutationKey: desk.who.nextKey(), ...input });
    assert.equal(status, 200, JSON.stringify(error));
    const now = await board(desk);
    assert.ok(!tags.includes(now.etag), JSON.stringify(input));
    tags.push(now.etag);
    return now.board;
  };
  const { projects: [spring] } = await step({ name: 'Nike spring', create: true });
  assert.deepEqual((await step({ name: 'Nike spring', add: [file.referenceId] })).files.map((item) => [item.version, item.projectIds]), [[2, [spring?.projectId]]]);
  assert.equal((await step({ name: 'Nike spring', rename: 'Nike summer' })).projects[0]?.name, 'Nike summer');
  assert.deepEqual((await step({ name: 'Nike summer', remove: [file.referenceId] })).files.map((item) => item.projectIds), [[]]);
  await update(desk, { name: 'Nike summer', remove: [file.referenceId] });
  assert.equal((await board(desk)).etag, tags.at(-1), 'nothing changed, so nothing is read again');
});

test('no name of a project is written to the log', () => {
  assert.ok(service.logs.some((line) => line.includes('project_update')));
  assert.doesNotMatch(service.logs.join(''), /nike|hermes|autumn|prj_/i);
});
