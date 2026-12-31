import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { finished } from 'node:stream/promises';
import { createLocalMediaStore, syncFolder } from '../../src/media/store.ts';
import type { MediaStore, PendingFile } from '../../src/media/store.ts';

/** "Saved" has to survive a power cut: the folder that names a file is on disk before commit() answers (AGE-176). */
const folders: string[] = [];
after(async () => { for (const folder of folders) await rm(folder, { recursive: true, force: true }); });
const freshRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'model-me-store-'));
  folders.push(root);
  return root;
};
const WORKSPACE = `wsp_${'0'.repeat(26)}`;
const OTHER = `wsp_${'1'.repeat(26)}`;
const media = (n: number): string => `mh_${String(n).padStart(24, '0')}`;
const received = async (store: MediaStore, workspaceId: string, mediaId: string): Promise<PendingFile> => {
  const pending = await store.begin(workspaceId, mediaId);
  pending.writable.end('bytes');
  await finished(pending.writable);
  return pending;
};
const failing = (code: string): Error => Object.assign(new Error(code), { code });

test('commit() answers only after the folder with the new name is on disk, and the folders above it when that one is new', async () => {
  const root = await freshRoot();
  const synced: string[] = [];
  let answered = false;
  const store = createLocalMediaStore(root, {
    syncFolder: async (path) => {
      assert.equal(answered, false);
      assert.ok(existsSync(join(root, 'blobs', WORKSPACE, media(1))), 'after the rename, not before it');
      await new Promise((resolve) => setTimeout(resolve, 20));
      synced.push(relative(root, path));
    },
  });
  await (await received(store, WORKSPACE, media(1))).commit();
  answered = true;
  assert.deepEqual(synced, [join('blobs', WORKSPACE), 'blobs', '']);

  answered = false;
  synced.length = 0;
  await (await received(store, WORKSPACE, media(2))).commit();
  assert.deepEqual(synced, [join('blobs', WORKSPACE)], 'the folder is known by now');
  synced.length = 0;
  await (await received(store, OTHER, media(3))).commit();
  assert.deepEqual(synced, [join('blobs', OTHER), 'blobs', '']);
});

test('a second file does not count on a folder whose own entry is not on disk yet', async () => {
  const root = await freshRoot();
  const synced: string[] = [];
  const release: (() => void)[] = [];
  const store = createLocalMediaStore(root, {
    syncFolder: (path) => {
      synced.push(relative(root, path));
      return release.length > 0 ? Promise.resolve() : new Promise((resolve) => { release.push(resolve); });
    },
  });
  const [one, two] = [await received(store, WORKSPACE, media(1)), await received(store, WORKSPACE, media(2))];
  const first = one.commit();
  while (synced.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  await two.commit();
  assert.deepEqual(synced.slice(1), [join('blobs', WORKSPACE), 'blobs', '']);
  release[0]?.();
  await first;
});

test('a folder that could not be synced is a failed upload, and the next one tries all of it again', async () => {
  const root = await freshRoot();
  let broken = true;
  const synced: string[] = [];
  const store = createLocalMediaStore(root, {
    syncFolder: (path) => {
      synced.push(relative(root, path));
      return broken && path.endsWith('blobs') ? Promise.reject(failing('EIO')) : Promise.resolve();
    },
  });
  const pending = await received(store, WORKSPACE, media(1));
  await assert.rejects(pending.commit(), { code: 'EIO' });
  await pending.abort();
  broken = false;
  synced.length = 0;
  await (await received(store, WORKSPACE, media(2))).commit();
  assert.deepEqual(synced, [join('blobs', WORKSPACE), 'blobs', '']);
});

test('syncFolder syncs a real folder, goes on where the file system cannot do that, and passes on every other failure', async () => {
  const root = await freshRoot();
  await syncFolder(root);
  await assert.rejects(syncFolder(join(root, 'not there')), { code: 'ENOENT' });
  let closed = 0;
  const opening = (code: string) => () => Promise.resolve({ sync: () => Promise.reject(failing(code)), close: () => { closed += 1; return Promise.resolve(); } });
  for (const code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) await syncFolder(root, opening(code));
  for (const code of ['EIO', 'ENOSPC', 'EACCES', 'EPERM']) await assert.rejects(syncFolder(root, opening(code), 'linux'), { code });
  assert.equal(closed, 8);
  // Windows does not open a folder as a file at all.
  for (const code of ['EPERM', 'EISDIR', 'EACCES']) {
    await syncFolder(root, () => Promise.reject(failing(code)), 'win32');
    await assert.rejects(syncFolder(root, () => Promise.reject(failing(code)), 'linux'), { code });
  }
});

test('remove() counts a file as deleted only where the folder of all stored files is there', async () => {
  const root = await freshRoot();
  const store = createLocalMediaStore(root);
  await assert.rejects(store.remove(WORKSPACE, media(1)), { code: 'ENOENT' });
  await (await received(store, WORKSPACE, media(1))).commit();
  const blobs = join(root, 'blobs');
  await rename(blobs, `${blobs}-away`);
  await assert.rejects(store.remove(WORKSPACE, media(1)), { code: 'ENOENT' });
  await rename(`${blobs}-away`, blobs);
  await store.remove(WORKSPACE, media(1));
  assert.equal(existsSync(join(blobs, WORKSPACE, media(1))), false);
  await store.remove(WORKSPACE, media(1));
  await store.remove(OTHER, media(2));
});

test('while the disk is away nothing makes its folder anew, because then every file would count as deleted', async () => {
  const root = await freshRoot();
  const store = createLocalMediaStore(root);
  await (await received(store, WORKSPACE, media(1))).commit();
  const cutOff = await received(store, OTHER, media(2));
  const blobs = join(root, 'blobs');
  await rename(blobs, `${blobs}-away`);
  await assert.rejects(store.begin(WORKSPACE, media(3)), { code: 'ENOENT' });
  await assert.rejects(cutOff.commit(), { code: 'ENOENT' });
  // Another start has not seen the folder. A small picture still knows that there was a file.
  await assert.rejects(createLocalMediaStore(root).begin(WORKSPACE, `${media(1)}.tiny`), { code: 'ENOENT' });
  assert.equal(existsSync(blobs), false);
  await assert.rejects(store.remove(WORKSPACE, media(1)), { code: 'ENOENT' });
  await rename(`${blobs}-away`, blobs);
  await (await received(store, WORKSPACE, `${media(1)}.tiny`)).commit();
  await cutOff.commit();
  assert.ok(existsSync(join(blobs, OTHER, media(2))));
});

test('an upload that was cut off before anything was ever saved can be cleaned up', async () => {
  const store = createLocalMediaStore(await freshRoot());
  await received(store, WORKSPACE, media(1));
  await store.remove(WORKSPACE, media(1));
});
