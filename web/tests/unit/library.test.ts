import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardFile } from '../../src/lib/board/model.ts';
import { addressOf, openIn } from '../../src/lib/library/address.ts';
import { found } from '../../src/lib/library/search.ts';
import { arrived, didNotArrive, neverTaken, notTaken, underWay } from '../../src/lib/library/sending.ts';
import { libraryServer, Unreachable } from '../../src/lib/library/server.ts';
import { backQuery, boardAfter, libraryAfter } from '../../src/lib/sign-in.ts';
import { bytes, day, files, refusal, savedLine, someGone, takenBack, whatElse } from '../../src/lib/library/words.ts';

const file = (referenceId: string, more: Partial<BoardFile> = {}): BoardFile => ({ referenceId, version: 1, name: `mina_${referenceId}.webp`, mediaType: 'image', format: 'webp', width: 10, height: 10, durationMs: null, sizeBytes: 5, picture: 'made', colour: null, hue: null, description: '', fileName: null, origin: 'unknown', savedBy: null, sceneId: null, projectIds: [], tags: [], characters: [], createdAt: '2026-12-28T10:00:00.000Z', ...more });
const mina = (role: 'primary_identity' | 'secondary_context') => [{ characterId: 'chr_1', role, tags: [{ category: 'outfit', value: 'cream dress' }] }];
const board: Board = {
  workspaces: [], workspaceId: 'w', characters: [{ characterId: 'chr_1', name: 'Mina Søren', version: 1 }], scenes: [{ sceneId: 'scn_1', name: 'Pink gallery', anchorReferenceId: 'a', version: 1 }], projects: [{ projectId: 'prj_1', name: 'Café Noël', version: 1 }],
  files: [file('a', { sceneId: 'scn_1', characters: mina('primary_identity') }), file('b', { projectIds: ['prj_1'], description: 'Standing by the window', fileName: 'IMG_2041.HEIC', characters: mina('secondary_context') }), file('c')], fileCount: 3,
};
const ids = (find: string) => found(board, find).map((f) => f.referenceId).join('');

test('signing in on the way to a board: two ids go along, and never anything else', () => {
  const [library, project] = [`wsp_${'0'.repeat(26)}`, `prj_${'z'.repeat(26)}`];
  const both = `library=${library}&project=${project}`;
  const back = `?back=${encodeURIComponent(`?${both}&sort=shoot`)}`;
  assert.deepEqual([libraryAfter(back), boardAfter(back), backQuery(back)], [`/library?${both}&sort=shoot`, { library, project }, back.slice(1)]);
  assert.deepEqual([libraryAfter(`?${both}&error=cancelled`), boardAfter(`?${both}`), backQuery(`?${both}&error=cancelled`)], [`/library?${both}`, { library, project }, both]);
  for (const bad of ['', '?library=https://evil.example', `?project=${project}0`, `?project=${library}`, `?back=${encodeURIComponent('?project=new-1&library=/x')}`]) assert.deepEqual(boardAfter(bad), {}, bad);
  assert.deepEqual([libraryAfter('?project=/x'), backQuery('?project=/x')], ['/library', '']);
});

test('what is open goes into the address and comes back out of it, and nothing else does', () => {
  const open = { project: 'prj_1', sort: 'shoot', find: 'red & blue', file: 'ref_1' };
  assert.equal(addressOf(open), '/library?project=prj_1&sort=shoot&find=red+%26+blue&file=ref_1');
  assert.deepEqual(openIn(addressOf(open).slice(8)), open);
  assert.equal(addressOf({ find: '' }), '/library');
  assert.deepEqual(openIn('?other=1&project='), { find: '' });
});

test('a search looks in names, description, tags, file name and our own name, and every word has to occur', () => {
  assert.equal(ids(''), 'abc');
  assert.equal(ids('  '), 'abc');
  assert.equal(ids('MINA PINK'), 'a');
  assert.equal(ids('cafe noel'), 'b');
  assert.equal(ids('cream window'), 'b');
  assert.equal(ids('img_2041'), 'b');
  assert.equal(ids('mina_c'), 'c');
  assert.equal(ids('pink window'), '');
});

test('how large, when and by whom', () => {
  assert.deepEqual([bytes(40), bytes(338_000), bytes(4_300_000), bytes(1_900_000_000)], ['1 KB', '338 KB', '4.3 MB', '1.9 GB']);
  assert.deepEqual([files(1), files(2345)], ['1 file', '2,345 files']);
  const now = new Date('2026-12-29T12:00:00Z');
  assert.equal(savedLine({ savedBy: 'Claude Code', createdAt: '2026-12-28T10:00:00Z' }, now), 'Saved by Claude Code on 28 December');
  assert.equal(savedLine({ savedBy: null, createdAt: '2026-12-28T10:00:00Z' }, now), 'Added by you on 28 December');
  assert.equal(day('2025-03-02T10:00:00Z', now), '2 March 2025');
});

test('Undo says what it took back, what was changed since and what is not there any more', () => {
  const says = (back: number, kept: number, gone = 0) => takenBack({ back, kept, gone });
  assert.equal(says(3, 0), 'Taken back.');
  assert.equal(says(0, 1), 'It was changed since, so it stays as it is.');
  assert.equal(says(0, 2), 'They were changed since, so they stay as they are.');
  assert.equal(says(97, 3), '97 files taken back. 3 were changed since and stay as they are.');
  assert.equal(says(1, 1, 1), '1 file taken back. 1 was changed since and stays as it is. 1 is not there any more.');
  assert.equal(says(0, 0, 1), 'That isn’t there any more, so nothing was taken back.');
  assert.equal(someGone(1, 2), '1 of the 2 is not there any more.');
  assert.equal(someGone(2, 3), '2 of the 3 are not there any more.');
});

test('a refusal says what did not happen', () => {
  const change = (n: number) => ({ kind: 'change' as const, changes: Array.from({ length: n }, () => ({ referenceId: 'a', expectedVersion: 1 })) });
  assert.equal(refusal(change(1), 'version_conflict', ''), 'Your agent changed this file at the same moment, so nothing was moved.');
  assert.equal(refusal(change(2), 'version_conflict', ''), 'Your agent changed one of these files at the same moment, so nothing was moved.');
  assert.equal(refusal({ kind: 'make', projectId: 'x', name: 'Spring' }, 'name_taken', ''), 'There is a project called Spring already.');
  assert.equal(refusal({ kind: 'delete', files: [{ referenceId: 'a', expectedVersion: 1 }], seen: '' }, 'not_found', ''), 'That isn’t there any more, so nothing was deleted.');
});

test('before files are deleted it says which shoot and who loses something', () => {
  assert.deepEqual(whatElse({ seen: 'x', scenes: [{ sceneId: 's', name: 'Pink gallery' }], characters: [{ characterId: 'c', name: 'Mina' }] }), ['The shoot Pink gallery loses the picture it follows.', 'Mina is left without a file that shows agents who this is.']);
});

test('files that are not taken: one line for each reason, and a single one by its name', () => {
  assert.deepEqual(['IMG_1.HEIC', 'a.heif', 'walk.gif', 'gif.png', 'x.pdf'].map(neverTaken), ['HEIC', 'HEIC', 'GIF', undefined, 'PDF']);
  const line = (...of: Parameters<typeof notTaken>) => Object.values(notTaken(...of)).join(' ');
  assert.equal(line('HEIC', Array(50).fill('a.heic')), '50 HEIC files weren’t uploaded, because HEIC isn’t taken today. Save them as JPEG first.');
  assert.equal(line('HEIC', ['IMG_1.HEIC']), 'IMG_1.HEIC wasn’t uploaded, because HEIC isn’t taken today. Save it as JPEG first.');
  assert.match(line('type', ['a', 'b']), /^2 files weren’t uploaded, because they aren’t a kind of file we take\. Pictures can be JPEG/);
  assert.equal(line('empty', ['a.jpg']), 'a.jpg wasn’t uploaded, because it is empty.');
  const plan = { text: 'Plan and storage', href: '/plan' };
  assert.deepEqual(notTaken('full', ['a.jpg']), { who: 'a.jpg', says: 'wasn’t uploaded, because your storage has no room for it. Deleting files makes room at once.', more: plan });
  assert.deepEqual(notTaken('no-plan', ['a', 'b']), { who: '2 files', says: 'weren’t uploaded, because no trial or plan is running. Your plan page says what that means for your files.', more: plan });
  assert.deepEqual(didNotArrive(['a', 'b'], false), { who: '2 files', says: 'didn’t arrive.' });
});

test('one line counts for all files on their way, and at the end says what was there before', () => {
  assert.equal(underWay(411, Array(1589).fill('x.jpg')), 'Uploading 412 of 2,000. Keep this page open.');
  assert.equal(underWay(0, ['wen.jpg']), 'Uploading wen.jpg. Keep this page open.');
  assert.equal(arrived(2000, []), '2,000 files uploaded.');
  assert.equal(arrived(2000, Array(12).fill('x')), '2,000 files uploaded. 12 of them were in your library already.');
  assert.equal(arrived(1, ['wen.jpg']), 'wen.jpg is in your library already.');
  assert.equal(arrived(3, ['a', 'b', 'c']), 'All 3 files were in your library already.');
});

test('a server that takes a request and never answers counts as one that is not there', async () => {
  const silent = ((_path: string, { signal }: RequestInit) => new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason)))) as typeof fetch;
  await assert.rejects(libraryServer(silent, 20).board(), Unreachable);
  // One that has begun to answer may take its time.
  let aborted = false;
  const slow = (async (_path: string, { signal }: RequestInit) => {
    signal!.addEventListener('abort', () => (aborted = true));
    return Response.json({ files: [] });
  }) as typeof fetch;
  await libraryServer(slow, 20).board();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(aborted, false);
});
