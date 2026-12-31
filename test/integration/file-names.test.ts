import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { correct, define, find, ok, save, shoot } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** Files that say what they are (AGE-176): by the real commands, and found again by what they are called. */
let service: TestService;
let browser: Browser;
const folders: string[] = [];
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
});
after(async () => {
  await service.stop();
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});
const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const freshFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'model-me-names-'));
  folders.push(folder);
  return folder;
};
const shell = (command: string, cwd: string): Promise<unknown> => promisify(execFile)('bash', ['-c', command], { cwd });
/** What the files are called once the command of download_prepare has run. */
async function downloaded(who: TestAgent, referenceIds: string[]): Promise<string[]> {
  const { command, files } = await ok<{ command: string; files: { fileName: string }[] }>(who, 'download_prepare', { referenceIds });
  const folder = await freshFolder();
  await shell(command, folder);
  assert.deepEqual((await readdir(folder)).sort(), files.map((file) => file.fileName).sort());
  return files.map((file) => file.fileName);
}
const ids = async (who: TestAgent, query: string): Promise<string[]> => (await find(who, { query })).references.map((item) => item.referenceId);

test('a downloaded file says who it shows and what it is for, and is found by its id and by its old name after a rename', async () => {
  const who = await lone('Said');
  const mina = await define(who, 'Mina Park');
  const gallery = await shoot(who, 'Pink gallery');
  const face = await save(who, 'face.jpg', { characters: [{ characterId: mina.characterId, role: 'primary_identity' }] });
  const shot = await save(who, 'side.png', { sceneId: gallery.sceneId, characters: [{ characterId: mina.characterId }] });
  const [asFace = '', asShot = ''] = await downloaded(who, [face.referenceId, shot.referenceId]);
  assert.deepEqual([asFace, asShot], [`mina-park_identity_face_${face.referenceId}.jpeg`, `mina-park_pink-gallery_side_${shot.referenceId}.png`]);

  await ok(who, 'library_rename', { target: { kind: 'character', characterId: mina.characterId }, expectedVersion: 1, mutationKey: who.nextKey(), name: 'Helena', dropOldName: true });
  await ok(who, 'library_rename', { target: { kind: 'scene', sceneId: gallery.sceneId }, expectedVersion: 1, mutationKey: who.nextKey(), name: 'Blue hall' });
  assert.deepEqual(await ids(who, 'pink'), [], 'nothing answers to the old words');
  for (const query of [shot.referenceId, shot.referenceId.toUpperCase(), asShot, `files/${asShot}`, asShot.replace('.png', ' (1).png'), `blue ${asShot}`]) {
    assert.deepEqual(await ids(who, query), [shot.referenceId], query);
  }
  assert.deepEqual(await ids(who, `kitchen ${asShot}`), [], 'every other word still counts');
  assert.deepEqual((await ids(who, `${asFace} ${shot.referenceId}`)).sort(), [face.referenceId, shot.referenceId].sort());
  const found = await find(who, { query: asShot });
  assert.deepEqual([found.characters, found.scenes], [[], []], 'an id is nobody’s name');
  assert.deepEqual((await downloaded(who, [face.referenceId, shot.referenceId])), [`helena_identity_face_${face.referenceId}.jpeg`, `helena_blue-hall_side_${shot.referenceId}.png`]);

  // A picture made from a downloaded one and saved under its name is found by that name too.
  const made = await save(who, 'still.webp', { fileName: asShot });
  assert.deepEqual(await ids(who, asShot), [made.referenceId, shot.referenceId]);
  // That name says nothing new, so the next download does not repeat it. A corrected own name is in the next one.
  assert.deepEqual(await downloaded(who, [made.referenceId]), [`${made.referenceId}.webp`]);
  await correct(who, made, { fileName: 'Final_08.webp' });
  const [corrected = ''] = await downloaded(who, [made.referenceId]);
  assert.equal(corrected, `final-08_${made.referenceId}.webp`);
  assert.deepEqual(await ids(who, corrected), [made.referenceId]);

  const stranger = await lone('Stranger');
  assert.deepEqual(await ids(stranger, shot.referenceId), []);
});

test('hostile, foreign and very long names give safe and different names, on disk and in the archive, which a real tar unpacks', async () => {
  const who = await lone('Hostile');
  const names = ['ミナ', 'トム', '../../../etc', '$(touch pwned)', '`touch pwned`', `"; touch pwned; '`, 'x'.repeat(80), '-rf'];
  const saved: string[] = [];
  for (const name of names) {
    const { characterId } = await define(who, name);
    const { sceneId } = await shoot(who, name);
    saved.push((await save(who, 'side.png', { sceneId, characters: [{ characterId }] })).referenceId);
  }
  // Everybody of them in one picture.
  const all = (await find(who, {})) as unknown as { characters: { characterId: string }[] };
  saved.push((await save(who, 'side.png', { characters: all.characters.map(({ characterId }) => ({ characterId })) })).referenceId);
  const files = await downloaded(who, saved);
  assert.equal(new Set(files).size, saved.length);
  for (const [index, name] of files.entries()) {
    assert.match(name, /^[a-z0-9-]+(_[a-z0-9-]+)?_side_ref_[0-9a-z]{26}\.png$/);
    assert.ok(name.includes(saved[index] ?? '?') && name.length <= 77, name);
  }

  const { parts } = await ok<{ parts: { command: string; fileName: string }[] }>(who, 'library_export');
  const folder = await freshFolder();
  for (const part of parts) await shell(`${part.command} && tar -xf ${part.fileName}`, folder);
  assert.deepEqual((await readdir(folder)).sort(), ['model-me-library', 'model-me-library-1-of-1.tar'], 'nothing ran and nothing went elsewhere');
  assert.deepEqual((await readdir(join(folder, 'model-me-library', 'files'))).sort(), [...files].sort(), 'the same names as download_prepare gives');
  const library = JSON.parse(await readFile(join(folder, 'model-me-library', 'library.json'), 'utf8')) as { references: { referenceId: string; file: string }[] };
  assert.deepEqual(library.references.map((item) => item.file), files.map((name) => `files/${name}`));
});
