import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { correct, correction, define, ok, removeFor, shoot, viaMcp } from '../support/asking.ts';
import type { Corrected, Found, Named, Saved } from '../support/asking.ts';
import { drop, pictureOf, until } from '../support/board-files.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** A person drops files on their page and an agent labels them (AGE-185, decision 0025): over MCP with its official client, against a real database. */
interface BoardFile { referenceId: string; version: number; characters: { main?: true }[] }
/** The rule of the page itself. Loaded by address, because web/ is compiled by a configuration of its own. */
const { isNew } = (await import(new URL('../../web/src/lib/board/groups.ts', import.meta.url).href)) as { isNew: (file: BoardFile) => boolean };

let service: TestService;
let person: Browser;
before(async () => {
  service = await startTestService();
  person = await signIn(service);
});
after(() => service.stop());

const lone = async (name: string): Promise<TestAgent> => createAgent(service, person, await createWorkspace(person, name));
let made = 0;
/** Files like no other, as the user drops them, the newest last. */
async function dropped(who: TestAgent, count: number, projectId?: string): Promise<{ referenceId: string; version: number }[]> {
  const files = [];
  for (let n = 0; n < count; n += 1) {
    made += 1;
    const bytes = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: made % 256, g: made >> 8, b: 200 } } }).png().toBuffer();
    files.push({ referenceId: (await drop(person, who.workspaceId, `IMG_${String(made)}.png`, bytes, projectId)).file.referenceId, version: projectId === undefined ? 1 : 2 });
  }
  // A picture that is made later would be a change of the board that nobody made.
  for (const { referenceId } of files) await until('its small pictures are made', async () => (await pictureOf(service, referenceId)).picture === 'made');
  return files;
}
interface Board { files: BoardFile[] }
const board = async (who: TestAgent): Promise<Board> => (await person('GET', `/v1/workspaces/board?workspaceId=${who.workspaceId}`)).body as unknown as Board;
/** The person changes files on their board. */
const onBoard = async (who: TestAgent, ...changes: object[]): Promise<void> => {
  const { status, body } = await person('POST', '/v1/workspaces/files/change', { workspaceId: who.workspaceId, changes });
  assert.equal(status, 200, JSON.stringify(body));
};
type Page = Found & { nextCursor: string | null; nextStep?: string };
const fresh = async (who: TestAgent, input: object = {}): Promise<Page> => (await viaMcp(service, who, 'library_search', { unlabelled: true, ...input })) as Page;
const label = async (who: TestAgent, input: object): Promise<Corrected> => (await viaMcp(service, who, 'reference_correct', input)) as Corrected;
const refused = async (who: TestAgent, input: object): Promise<[string, string[]]> => {
  const { error } = (await viaMcp(service, who, 'reference_correct', input)) as { error: { code: string; issues?: { path: string }[] } };
  return [error.code, (error.issues ?? []).map((issue) => issue.path)];
};
const idsOf = (files: { referenceId: string }[]): string[] => files.map((file) => file.referenceId);

test('unlabelled finds exactly what stands under New on the board, whatever else was said about a file', async () => {
  const who = await lone('New');
  const mina = await define(who, 'Mina');
  const roof = await shoot(who, 'Roof');
  const { body: spring } = await person('POST', '/v1/workspaces/projects', { workspaceId: who.workspaceId, name: 'Spring' });
  const files = await dropped(who, 6);
  const [inProject = assert.fail()] = await dropped(who, 1, spring.projectId as string);
  const said = [{ origin: 'captured' }, { sceneId: roof.sceneId }, { description: 'A door' }, { tags: { add: [{ category: 'light', value: 'dusk' }] } }, { characters: { set: [{ characterId: mina.characterId }] } }];
  for (const [index, change] of said.entries()) {
    assert.equal((await fresh(who)).references.length, 7 - index);
    await correct(who, files[index] ?? assert.fail(), change);
  }
  const [last = assert.fail()] = files.slice(5);
  // One that had a label and lost it again, and one whose own name was changed, which says nothing about what it shows.
  await correct(who, { ...(files[2] ?? assert.fail()), version: 2 }, { description: '' });
  await correct(who, last, { fileName: 'other.png' });
  const found = await fresh(who);
  assert.deepEqual(idsOf(found.references), [inProject, last, files[2]].map((file) => file?.referenceId));
  assert.deepEqual(idsOf(found.references), idsOf((await board(who)).files.filter(isNew)));
  assert.deepEqual([found.characters.map((item) => item.name), found.scenes.map((item) => item.name)], [['Mina'], ['Roof']], 'it narrows the files only');

  assert.deepEqual(idsOf((await fresh(who, { project: 'spring' })).references), [inProject.referenceId]);
  assert.deepEqual(idsOf((await fresh(who, { query: 'other.png' })).references), [last.referenceId]);
  assert.deepEqual(idsOf((await fresh(who, { mediaType: 'video' })).references), []);
  assert.deepEqual(idsOf((await fresh(who, { sceneId: roof.sceneId })).references), []);
  assert.equal((await fresh(who, { unlabelled: false })).references.length, 7);

  const pages: string[] = [];
  for (let cursor: string | null | undefined; cursor !== null;) {
    const page = await fresh(who, { limit: 2, ...(cursor === undefined ? {} : { cursor }) });
    pages.push(...idsOf(page.references));
    cursor = page.nextCursor;
  }
  assert.deepEqual(pages, idsOf(found.references));
});

test('many files without a label come with how to go through them, before what is said of projects, and ten or fewer do not', async () => {
  const rounds = 'Take these files about ten at a time: look at those, label them with reference_correct, and only then look at the next. So you describe each one while you can still see it, and the user sees them move on their board from the first minutes on. When files of one shoot turn up in different rounds, add the scene to the earlier ones then.';
  const who = await lone('Rounds');
  assert.equal((await fresh(who)).nextStep, undefined, 'none');
  await dropped(who, 10);
  assert.deepEqual([(await fresh(who)).references.length, (await fresh(who)).nextStep], [10, undefined]);
  const page = await fresh(who, { limit: 4 });
  assert.deepEqual([page.references.length, page.nextCursor === null, page.nextStep], [4, false, rounds]);
  await dropped(who, 1);
  assert.equal((await fresh(who)).nextStep, rounds);
  assert.equal(((await viaMcp(service, who, 'library_search', {})) as Page).nextStep, undefined, 'only with unlabelled');

  await define(who, 'Mina');
  assert.equal((await fresh(who)).nextStep, `First look at one identity file of each character listed here (library_search with role: primary_identity), so that you recognise them. Then t${rounds.slice(1)}`);

  await ok(who, 'project_update', { mutationKey: who.nextKey(), name: 'Img lookbook', create: true });
  assert.equal((await fresh(who, { query: 'img' })).nextStep, `${rounds} The files of a project come only with project, such as project: "Img lookbook".`);
});

test('twenty files in one call, of which the user moves one meanwhile: nineteen are saved, that one comes back as it is now, and the call sent again says the same', async () => {
  const who = await lone('Twenty');
  const [mina, tom] = [await define(who, 'Mina'), await define(who, 'Tom')];
  const [roof, street] = [await shoot(who, 'Roof'), await shoot(who, 'Street')];
  const files = await dropped(who, 20);
  const [first = assert.fail(), , , moved = assert.fail()] = files;
  const as = (character: Named, more: object = {}) => ({ characterId: character.characterId, role: 'primary_identity', ...more });
  const call = {
    mutationKey: who.nextKey(),
    files: files.map(({ referenceId, version }, index) => ({
      referenceId, expectedVersion: version, sceneId: roof.sceneId, description: `Mina, number ${String(index)}`, tags: { add: [{ category: 'light', value: 'dusk' }] },
      // The first is to be the main photo of one, and the one that is moved that of the other.
      characters: { set: index === 0 ? [as(mina, { main: true })] : index === 3 ? [as(tom, { main: true })] : [as(mina)] },
    })),
  };
  await onBoard(who, { referenceId: moved.referenceId, expectedVersion: 1, sceneId: street.sceneId });
  const answer = await label(who, call);
  assert.equal(Object.keys(answer)[0], 'outcome', 'the first thing to read');
  assert.equal(answer.outcome, 'changed_meanwhile');
  assert.deepEqual(answer.files, files.filter((file) => file !== moved).map(({ referenceId }) => ({ referenceId, version: 2 })));
  assert.equal(answer.nextStep, '1 of 20 files was left as it is, because somebody changed it after you read it. notCorrected has it as it is now. What was changed there meanwhile stays, unless the user says otherwise. For what is still missing, send only this file again, with the version from here and a new mutationKey.');
  const [left = assert.fail()] = answer.notCorrected ?? [];
  assert.deepEqual([answer.notCorrected?.length, left.referenceId, left.version, left.scene?.name, left.description, left.characters, left.tags], [1, moved.referenceId, 2, 'Street', '', [], []]);
  const mains = async () => (await board(who)).files.filter((file) => file.characters.some((item) => item.main)).map((file) => file.referenceId);
  assert.deepEqual(await mains(), [first.referenceId], 'no mark of the file that was left');

  assert.deepEqual(await label(who, call), { ...answer, replayed: true });
  assert.deepEqual((await board(who)).files.map((file) => file.version), files.map(() => 2), 'nothing is done twice');
  assert.deepEqual(await refused(who, { ...call, files: call.files.slice(1) }), ['mutation_key_reused', []]);

  const rest = await label(who, correction(who, left, { description: 'Tom on the street', characters: { set: [as(tom, { main: true })] } }));
  assert.deepEqual([rest.outcome, rest.files, rest.notCorrected], ['corrected', [{ referenceId: moved.referenceId, version: 3 }], undefined]);
  assert.deepEqual((await mains()).sort(), [first.referenceId, moved.referenceId].sort());
  // What the file says is read when the call is sent again: an old version would only send the agent round once more.
  assert.deepEqual((await label(who, call)).notCorrected?.map((file) => [file.version, file.description]), [[3, 'Tom on the street']]);
  assert.deepEqual((await fresh(who)).references, []);
});

test('a single file that the user changed meanwhile cannot be taken for a corrected one, also when the call is sent again', async () => {
  const who = await lone('One');
  const [file = assert.fail()] = await dropped(who, 1);
  await onBoard(who, { referenceId: file.referenceId, expectedVersion: 1, origin: 'generated' });
  const call = correction(who, file, { origin: 'captured', description: 'A door' });
  const answer = await label(who, call);
  assert.deepEqual([answer.outcome, answer.files, answer.replayed], ['changed_meanwhile', [], false]);
  assert.equal(answer.nextStep, 'Nothing was corrected: the file was left as it is, because somebody changed it after you read it. notCorrected has it as it is now. What was changed there meanwhile stays, unless the user says otherwise. For what is still missing, send only this file again, with the version from here and a new mutationKey.');
  assert.deepEqual(answer.notCorrected?.map((item) => [item.version, (item as Saved & { origin: string }).origin, item.description]), [[2, 'generated', '']]);
  assert.deepEqual(await label(who, call), { ...answer, replayed: true });
  assert.equal((await board(who)).files[0]?.version, 2);

  // Once a file is gone, the answers that name it are, too.
  await removeFor(person, who, { references: [{ referenceId: file.referenceId, expectedVersion: 2 }] });
  assert.deepEqual(await refused(who, call), ['already_done', []]);
});

test('anything else that is wrong refuses all of it, and every wrong entry is named', async () => {
  const who = await lone('Wrong');
  const mina = await define(who, 'Mina');
  const files = await dropped(who, 4);
  const NOBODY = 'chr_00000000000000000000000000';
  const [a = assert.fail(), b = assert.fail(), c = assert.fail(), d = assert.fail()] = files.map(({ referenceId }) => ({ referenceId, expectedVersion: 1, description: 'A door' }));
  const before = await board(who);
  const send = (...list: object[]) => refused(who, { mutationKey: who.nextKey(), files: list });
  const tags = (count: number, from = 0) => Array.from({ length: count }, (_, n) => ({ category: 'n', value: String(n + from) }));
  assert.deepEqual(await send(a, { ...b, characters: { set: [{ characterId: mina.characterId }, { characterId: NOBODY }] } }, c, d), ['not_found', ['files.1.characters.set.1.characterId']]);
  assert.deepEqual(await send({ ...a, sceneId: 'scn_00000000000000000000000000' }, { ...b, characters: { set: [{ characterId: NOBODY }] } }, { ...c, referenceId: 'ref_00000000000000000000000000' }), ['not_found', ['files.0.sceneId', 'files.1.characters.set.0.characterId', 'files.2.referenceId']]);
  assert.deepEqual(await send(a, { ...b, tags: { add: tags(33) } }), ['invalid_input', ['files.1.tags.add']]);
  assert.deepEqual(await send(a, b, a), ['invalid_input', ['files.2.referenceId']]);
  assert.deepEqual(await send(a, { referenceId: b.referenceId, expectedVersion: 1 }, { referenceId: c.referenceId, expectedVersion: 1 }), ['invalid_input', ['files.1', 'files.2']]);
  const main = { characters: { set: [{ characterId: mina.characterId, role: 'primary_identity', main: true }] } };
  assert.deepEqual(await send({ ...a, ...main }, b, { ...c, ...main }), ['invalid_input', ['files.2.characters.set.0.main']]);
  assert.deepEqual(await send(), ['invalid_input', ['files']]);
  assert.deepEqual(await send(...Array.from({ length: 21 }, () => a)), ['invalid_input', ['files']]);
  assert.deepEqual(await board(who), before);

  // Too many together with those that are there already. A file that was changed meanwhile does not hide what is wrong with another.
  for (const [index, file] of [a, b].entries()) await onBoard(who, { referenceId: file.referenceId, expectedVersion: 1, tags: { add: tags(20, index) } });
  const full = await board(who);
  assert.deepEqual(await send({ ...a, expectedVersion: 2, tags: { add: tags(20, 100) } }, { ...b, expectedVersion: 2, tags: { add: tags(20, 100) } }, c), ['invalid_input', ['files.0.tags.add', 'files.1.tags.add']]);
  assert.deepEqual(await send(a, { ...c, characters: { set: [{ characterId: NOBODY }] } }), ['not_found', ['files.1.characters.set.0.characterId']]);
  assert.deepEqual(await board(who), full);
});

test('a main mark in a call: a role that somebody else changed meanwhile refuses nothing, and a file that loses its mark in the same call has its last version', async () => {
  const who = await lone('Marks');
  const mina = await define(who, 'Mina');
  const files = await dropped(who, 3);
  const as = (more: object) => ({ characters: { set: [{ characterId: mina.characterId, ...more }] } });
  const [a = assert.fail(), b = assert.fail(), c = assert.fail()] = files;
  await ok(who, 'reference_correct', { mutationKey: who.nextKey(), files: files.map((file) => ({ referenceId: file.referenceId, expectedVersion: 1, ...as({ role: 'primary_identity', ...(file === a && { main: true }) }) })) });
  await onBoard(who, { referenceId: b.referenceId, expectedVersion: 2, ...as({ role: 'secondary_context' }) });
  const answer = await label(who, { mutationKey: who.nextKey(), files: [{ referenceId: b.referenceId, expectedVersion: 2, ...as({ main: true }) }, { referenceId: c.referenceId, expectedVersion: 2, description: 'A door' }] });
  assert.deepEqual([answer.outcome, answer.notCorrected?.map((file) => file.characters[0]?.role), idsOf(answer.files)], ['changed_meanwhile', ['secondary_context'], [c.referenceId]]);

  const moved = await label(who, { mutationKey: who.nextKey(), files: [{ referenceId: a.referenceId, expectedVersion: 2, description: 'The old one' }, { referenceId: c.referenceId, expectedVersion: 3, ...as({ main: true }) }] });
  const now = new Map((await board(who)).files.map((file) => [file.referenceId, file.version]));
  assert.deepEqual(moved.files, [a, c].map(({ referenceId }) => ({ referenceId, version: now.get(referenceId) })));
  assert.deepEqual(moved.noLongerMain?.map((file) => [file.referenceId, file.version]), [[a.referenceId, now.get(a.referenceId)]]);
});

test('a mark that somebody gave after the read stays: the file that was to take it is left as well, and one behind that, too', async () => {
  const who = await lone('Later mark');
  const [mina, tom] = [await define(who, 'Mina'), await define(who, 'Tom')];
  const [a = assert.fail(), b = assert.fail(), c = assert.fail(), d = assert.fail(), outside = assert.fail()] = await dropped(who, 5);
  const as = (character: Named, more: object = {}) => ({ characterId: character.characterId, role: 'primary_identity', ...more });
  const at = (file: { referenceId: string }, expectedVersion: number, more: object) => ({ referenceId: file.referenceId, expectedVersion, ...more });
  const main = (...characters: Named[]) => ({ characters: { set: characters.map((character) => as(character, { main: true })) } });
  const send = (...files: object[]) => ({ mutationKey: who.nextKey(), files });
  const recorded = async () => new Map((await board(who)).files.map((file) => [file.referenceId, file]));
  assert.equal((await label(who, send(...[a, b, c, d, outside].map((file) => at(file, 1, { characters: { set: [as(mina), as(tom)] } }))))).outcome, 'corrected');
  // Read by the agent at version 2. Then the user makes A the main photo.
  await onBoard(who, at(a, 2, main(mina)));
  const before = await recorded();
  const call = send(at(a, 2, { description: 'Other words' }), at(b, 2, { description: 'Mina, new', ...main(mina) }));
  const answer = await label(who, call);
  assert.deepEqual([answer.outcome, answer.files, answer.noLongerMain, idsOf(answer.notCorrected ?? [])], ['changed_meanwhile', [], undefined, [a.referenceId, b.referenceId]]);
  assert.equal(answer.nextStep, `Nothing was corrected: all 2 files were left as they are, because somebody changed 1 of them after you read it. ${b.referenceId} was not changed itself, but was to replace a main file that was left: decide again which one is to be the main file. notCorrected has them as they are now. What was changed there meanwhile stays, unless the user says otherwise. For what is still missing, send only these files again, with the version from here and a new mutationKey.`);
  assert.deepEqual(await recorded(), before, 'nothing of either was changed');
  assert.deepEqual(await label(who, call), { ...answer, replayed: true });

  // The board does nothing at all, and names only the file that was changed.
  const { status, body } = await person('POST', '/v1/workspaces/files/change', { workspaceId: who.workspaceId, changes: [at(b, 2, main(mina)), at(a, 2, { origin: 'captured' })] });
  assert.deepEqual([status, (body.error as { code: string; issues: { path: string }[] }).code, (body.error as { issues: { path: string }[] }).issues.map((issue) => issue.path)], [409, 'version_conflict', ['changes.1.expectedVersion']]);
  assert.deepEqual(await recorded(), before);

  // B is the main one of Tom, whom C was to get: B is left because of A, and so C because of B. D has nothing to do with it.
  await onBoard(who, at(b, 2, main(tom)));
  const chain = await label(who, send(at(c, 2, main(tom)), at(b, 3, main(mina)), at(a, 2, { description: 'Other words' }), at(d, 2, { description: 'A door' })));
  assert.deepEqual([chain.files, chain.noLongerMain, idsOf(chain.notCorrected ?? []).sort()], [[{ referenceId: d.referenceId, version: 3 }], undefined, idsOf([a, b, c]).sort()]);
  const after = await recorded();
  assert.deepEqual([a, b, c].map(({ referenceId }) => after.get(referenceId)?.version), [3, 3, 2]);

  // Sent again with what it says now, it moves. And a mark on a file that is not in the call is taken, as noLongerMain says.
  const again = await label(who, send(at(a, 3, { description: 'Other words' }), at(b, 3, main(mina))));
  assert.deepEqual([again.outcome, again.noLongerMain?.map((file) => file.referenceId)], ['corrected', [a.referenceId]]);
  const taken = await label(who, send(at(outside, 2, main(mina)), at(a, 3, { description: 'Old words' })));
  assert.deepEqual([taken.outcome, taken.files.map((file) => file.referenceId), taken.noLongerMain?.map((file) => file.referenceId)], ['changed_meanwhile', [outside.referenceId], [b.referenceId]]);
});
