import type { Tx } from '../db/tx.ts';
import { fileNameOf } from './file-names.ts';
import * as store from './store.ts';
import { projectsInOrder } from './projects.ts';
import type { Position } from './store.ts';

/**
 * What an export consists of. Its parts are ranges in the order of saving, so nothing but the two
 * ends of each has to be remembered, and saving more files moves no boundary that was there before.
 */
export const EXPORT_PART_BYTES = 250_000_000;
export const MAX_EXPORT_PARTS = 50;
/**
 * The hosting ends a request after 15 minutes, also while data flows: that is what the size of a part
 * is for, and 250 MB need about 2.2 Mbit/s. Opening a file takes time whatever its size, so each
 * counts for this much more, which keeps a part of tiny files to about 2,500.
 */
const PER_FILE = 100_000;
const PAGE = 1_000;

export interface Range { after: Position | null; through: Position | null }
export interface ExportPart extends Range { files: number; bytes: number }

/** Cuts a list of files, given one by one, into parts of `target`. A file larger than that is alone in its part. */
class Cutter {
  readonly target: number;
  readonly parts: ExportPart[] = [];
  #weight = 0;

  constructor(target: number) { this.target = target; }

  add(at: Position, bytes: number): void {
    const weight = bytes + PER_FILE;
    const open = this.parts.at(-1);
    if (open && this.#weight + weight <= this.target) {
      open.through = at;
      open.files += 1;
      open.bytes += bytes;
      this.#weight += weight;
    } else {
      this.parts.push({ after: open?.through ?? null, through: at, files: 1, bytes });
      this.#weight = weight;
    }
  }
}

/** Reads the sizes once, in pages, and finds the smallest part size of `target`, twice that and so on that needs at most fifty parts. */
export async function planExport(tx: Tx, target = EXPORT_PART_BYTES): Promise<ExportPart[]> {
  // Fifty-three doublings reach the largest number there is; the library ends long before.
  let cutters = Array.from({ length: 53 }, (_, index) => new Cutter(target * 2 ** index));
  let after: Position | null = null;
  for (;;) {
    const page: { at: Position; bytes: number }[] = await store.sizesInOrder(tx, after, PAGE);
    for (const { at, bytes } of page) {
      for (const cutter of cutters) cutter.add(at, bytes);
      if ((cutters[0]?.parts.length ?? 0) > MAX_EXPORT_PARTS) cutters = cutters.filter((cutter) => cutter.parts.length <= MAX_EXPORT_PARTS);
    }
    const last = page.at(-1);
    if (page.length < PAGE || !last) break;
    after = last.at;
  }
  const parts = cutters[0]?.parts ?? [];
  // A library without files still has its characters and scenes to give.
  return parts.length > 0 ? parts : [{ after: null, through: null, files: 0, bytes: 0 }];
}

export const EXPORT_FOLDER = 'model-me-library';
export const partName = (part: number, parts: number): string => `${EXPORT_FOLDER}-${part}-of-${parts}.tar`;
/** Where a file is inside the folder that all parts unpack into. */
export const fileInExport = (reference: Parameters<typeof fileNameOf>[0]): string => `files/${fileNameOf(reference)}`;

/**
 * library.json, piece by piece: everything needed to make the library again elsewhere, with the
 * field names of the contract. It describes the whole library, whichever part it travels in.
 */
export async function* describeLibrary(tx: Tx, through: Position | null, contractVersion: string): AsyncGenerator<string> {
  yield `{\n"format": "model-me-library",\n"formatVersion": 1,\n"contractVersion": ${JSON.stringify(contractVersion)},\n"exportedAt": ${JSON.stringify(new Date().toISOString())}`;
  yield* list('characters', store.charactersInOrder(tx, PAGE));
  yield* list('scenes', store.scenesInOrder(tx, through, PAGE));
  yield* list('projects', projectsInOrder(tx));
  yield* list('references', references(tx, through));
  yield '\n}\n';
}

async function* list(name: string, pages: AsyncIterable<object[]>): AsyncGenerator<string> {
  yield `,\n${JSON.stringify(name)}: [`;
  let first = true;
  for await (const page of pages) {
    if (page.length === 0) continue;
    yield `${first ? '\n' : ',\n'}${page.map((item) => JSON.stringify(item)).join(',\n')}`;
    first = false;
  }
  yield '\n]';
}

async function* references(tx: Tx, through: Position | null): AsyncGenerator<object[]> {
  if (through === null) return;
  let after: Position | null = null;
  for (;;) {
    const page: store.StoredFile[] = await store.storedFiles(tx, { after, through }, 500);
    const byId = new Map(page.map((item) => [item.referenceId, item]));
    yield (await store.loadReferences(tx, page.map((item) => item.referenceId))).map((reference) => ({
      ...reference,
      file: fileInExport(reference),
      sha256: byId.get(reference.referenceId)?.sha256,
    }));
    const last = page.at(-1);
    if (page.length < 500 || !last) return;
    after = last.at;
  }
}
