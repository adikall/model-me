import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, open, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { END_BYTES, entryBytes, paddingOf, tarHeader } from '../../src/media/tar.ts';

let folder: string;
before(async () => { folder = await mkdtemp(join(tmpdir(), 'model-me-tar-')); });
after(async () => { await rm(folder, { recursive: true, force: true }); });

test('the real tar unpacks what these headers describe, whole blocks or not, and more empty blocks at the end do no harm', async () => {
  const when = new Date('2026-12-21T10:15:00Z');
  const files = [['a/library.json', 'x'.repeat(700)], ['a/files/block.bin', 'y'.repeat(1024)], ['a/files/tiny.bin', 'z']] as const;
  const pieces = files.flatMap(([name, text]) => [tarHeader(name, text.length, when), Buffer.from(text), Buffer.alloc(paddingOf(text.length))]);
  assert.equal(Buffer.concat(pieces).length, files.reduce((sum, [, text]) => sum + entryBytes(text.length), 0));
  await writeFile(join(folder, 'small.tar'), Buffer.concat([...pieces, Buffer.alloc(END_BYTES + 512 * 77)]));
  execFileSync('tar', ['-xf', 'small.tar'], { cwd: folder, stdio: 'pipe' });
  for (const [name, text] of files) assert.equal(await readFile(join(folder, name), 'utf8'), text);
  const info = await stat(join(folder, 'a/files/tiny.bin'));
  assert.deepEqual([info.mtime.toISOString(), info.mode & 0o777 & ~0o022], [when.toISOString(), 0o644 & ~0o022]);
});

test('a file of nine gigabytes, more than a plain header can state, is listed with its size and what follows it is found', async () => {
  const size = 9 * 1024 ** 3 + 5;
  const path = join(folder, 'large.tar');
  // A sparse file: it says nine gigabytes and takes a few blocks.
  await writeFile(path, tarHeader('large.bin', size, new Date(0)));
  await truncate(path, entryBytes(size));
  const file = await open(path, 'a');
  await file.write(Buffer.concat([tarHeader('after.txt', 2, new Date(0)), Buffer.from('ok'), Buffer.alloc(paddingOf(2)), Buffer.alloc(END_BYTES)]));
  await file.close();
  const listed = execFileSync('tar', ['-tvf', path], { encoding: 'utf8' });
  assert.match(listed, new RegExp(`\\s${String(size)}\\s.*large\\.bin\\n.*\\s2\\s.*after\\.txt`));
});

test('no other name than this service’s own gets into an archive', () => {
  for (const name of ['', 'ünïcode', 'a\u0000b', 'a b', 'x'.repeat(101)]) assert.throws(() => tarHeader(name, 1, new Date(0)));
});
