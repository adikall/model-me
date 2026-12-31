import { once } from 'node:events';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import type pg from 'pg';
import { inWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { diagnose } from '../diagnostics.ts';
import { describeLibrary, EXPORT_FOLDER, fileInExport } from '../library/export.ts';
import * as library from '../library/store.ts';
import type { StoredFile } from '../library/store.ts';
import { CONTRACT_VERSION } from '../version.ts';
import type { ExportAddress, FoundAddress } from './one-time.ts';
import type { MediaStore } from './store.ts';
import { END_BYTES, entryBytes, paddingOf, tarHeader } from './tar.ts';

/**
 * One part of an export, made while it is sent. No whole file is ever in memory and no database
 * connection is held while bytes travel: the files are read a page at a time, each page in a short
 * transaction of its own.
 *
 * The exact length is announced before the first byte, so a transfer that is cut ends with an error
 * at the other end, whatever passed it on. A file that storage no longer has is left out and named in
 * a note, and the room it leaves is filled with the empty blocks a tar file may end with.
 */
export interface PreparedPart { length: number; bytes: () => AsyncGenerator<Buffer> }

/** Room for the note: its header and first lines, and a line for every file there is. */
const noteRoom = (files: number): number => 4_096 + 128 * files;
const PAGE = 200;
const ZEROS = Buffer.alloc(64 * 1024);

interface Dependencies { pool: pg.Pool; store: MediaStore }

/** The transfer cannot be finished as it was announced. The caller cuts it, and the other end sees an error. */
class CannotFinish extends Error {}

export async function preparePart(deps: Dependencies, { principal, still }: Pick<FoundAddress, 'principal' | 'still'>, address: ExportAddress): Promise<PreparedPart> {
  const { range, part, parts } = address;
  const { workspaceId } = principal;
  const { catalog, total } = await inWorkspace(deps.pool, workspaceId, async (tx) => ({
    catalog: part === 1 ? await packCatalog(tx, address) : null,
    total: await library.archiveSize(tx, range),
  }), { snapshot: true });
  const length = (catalog ? entryBytes(catalog.size) : 0) + total.bytes + noteRoom(total.files) + END_BYTES;

  const page = (after: library.Position | null): Promise<(StoredFile & { name: string })[]> =>
    range.through === null
      ? Promise.resolve([])
      : inWorkspace(deps.pool, workspaceId, async (tx) => {
          // An agent that is disconnected meanwhile gets no more, and neither does somebody who is shut out.
          if (!(await still(tx))) throw new CannotFinish('nobody may have the rest');
          const files = await library.storedFiles(tx, { after, through: range.through }, PAGE);
          const named = new Map((await library.loadReferences(tx, files.map((file) => file.referenceId))).map((item) => [item.referenceId, fileInExport(item)]));
          // Left out only when it was removed between the two reads: then its file is about to go too.
          return files.map((file) => ({ ...file, name: named.get(file.referenceId) ?? fileInExport({ ...file, characters: [], scene: null, fileName: null }) }));
        });

  async function* bytes(): AsyncGenerator<Buffer> {
    let left = length;
    const send = (chunk: Buffer): Buffer => {
      left -= chunk.length;
      if (left < 0) throw new CannotFinish('more files than were announced');
      return chunk;
    };
    const now = new Date();
    if (catalog) {
      yield send(tarHeader(`${EXPORT_FOLDER}/library.json`, catalog.size, now));
      for await (const chunk of Readable.from(catalog.packed).pipe(createGunzip()) as AsyncIterable<Buffer>) yield send(chunk);
      yield send(ZEROS.subarray(0, paddingOf(catalog.size)));
    }

    const missing: string[] = [];
    const damaged: string[] = [];
    let after = range.after;
    for (;;) {
      const files = await page(after);
      for (const file of files) {
        const { name } = file;
        let body: Readable;
        try {
          body = await deps.store.read(workspaceId, file.mediaId);
        } catch (error) {
          if (diagnose(error).reason !== 'stored_file_missing') throw error;
          missing.push(name);
          continue;
        }
        try {
          yield send(tarHeader(`${EXPORT_FOLDER}/${name}`, file.sizeBytes, file.createdAt));
          let rest = file.sizeBytes;
          for await (const chunk of body as AsyncIterable<Buffer>) {
            if (chunk.length > rest) damaged.push(name);
            yield send(chunk.subarray(0, rest));
            rest -= Math.min(chunk.length, rest);
            if (damaged.at(-1) === name) break;
          }
          // Its size is already announced, so a file that is shorter now is filled up. The note and its SHA-256 tell.
          if (rest > 0) damaged.push(name);
          while (rest > 0) {
            const filling = send(ZEROS.subarray(0, Math.min(rest, ZEROS.length)));
            rest -= filling.length;
            yield filling;
          }
          yield send(ZEROS.subarray(0, paddingOf(file.sizeBytes)));
        } finally {
          body.destroy();
        }
      }
      const last = files.at(-1);
      if (files.length < PAGE || !last) break;
      after = last.at;
    }

    if (missing.length + damaged.length > 0) {
      const note = Buffer.from([
        ...(missing.length > 0 ? ['Storage no longer has these files, so they are not in this part. library.json still describes them.', '', ...missing, ''] : []),
        ...(damaged.length > 0 ? ['Storage has these files with another size than they were saved with. They are damaged.', '', ...damaged, ''] : []),
      ].join('\n'));
      yield send(tarHeader(`${EXPORT_FOLDER}/missing-files-${part}-of-${parts}.txt`, note.length, now));
      yield send(note);
      yield send(ZEROS.subarray(0, paddingOf(note.length)));
    }
    while (left > 0) yield send(ZEROS.subarray(0, Math.min(left, ZEROS.length)));
  }
  return { length, bytes };
}

/**
 * library.json has to be complete before it is sent, because its size comes first. It is kept packed:
 * ten thousand references take a few hundred kilobytes.
 */
async function packCatalog(tx: Tx, address: ExportAddress): Promise<{ size: number; packed: Buffer[] }> {
  let size = 0;
  const packed: Buffer[] = [];
  const gzip = createGzip();
  gzip.on('data', (chunk: Buffer) => { packed.push(chunk); });
  for await (const piece of describeLibrary(tx, address.libraryEnd, CONTRACT_VERSION)) {
    const bytes = Buffer.from(piece);
    size += bytes.length;
    if (!gzip.write(bytes)) await once(gzip, 'drain');
  }
  gzip.end();
  await finished(gzip);
  return { size, packed };
}
