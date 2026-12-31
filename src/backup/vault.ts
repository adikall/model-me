import { createHash, createHmac } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import type * as z from 'zod';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Folder, ObjectName, Place } from './place.ts';
import { seal, unseal } from './seal.ts';
import type { BackupKey, Bytes } from './seal.ts';

/** What was written: the size and the SHA-256 of the sealed object, as it lies there. */
export interface Written { size: number; sha256: string }

/** The place seen through the key: everything that goes in is sealed, everything that comes out was checked. */
export interface Vault {
  place: Place;
  put(name: ObjectName, content: Bytes, signal?: AbortSignal): Promise<Written>;
  /** The content, as it was before it was sealed. With `expected`, the sealed bytes also have to be exactly those. */
  open(name: ObjectName, expected?: Written): Promise<AsyncGenerator<Buffer>>;
  putJson(name: ObjectName, value: unknown): Promise<Written>;
  /** Whether the key is the one of this place: it opens the beginning of the removal log. */
  fits(): Promise<boolean>;
  getJson<T>(name: ObjectName, schema: z.ZodType<T>): Promise<T>;
  /** A name that says nothing to anybody without the key, and is always the same for the same thing. */
  nameFor(folder: Folder, ...ids: string[]): ObjectName;
}

export function createVault(place: Place, key: BackupKey): Vault {
  const naming = createHmac('sha256', key).update('model-me backup names').digest();
  const vault: Vault = {
    place,
    put: async (name, content, signal) => {
      const hash = createHash('sha256');
      let size = 0;
      const counted = async function* (): AsyncGenerator<Buffer> {
        for await (const chunk of seal(key, name, content)) {
          hash.update(chunk);
          size += chunk.length;
          yield chunk;
        }
      };
      await place.put(name, counted(), signal);
      return { size, sha256: hash.digest('hex') };
    },
    open: async (name, expected) => {
      const stored = (await place.read(name)) as AsyncIterable<Buffer>;
      if (!expected) return unseal(key, name, stored);
      const compared = async function* (): AsyncGenerator<Buffer> {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of stored) {
          hash.update(chunk);
          size += chunk.length;
          yield chunk;
        }
        if (size !== expected.size || hash.digest('hex') !== expected.sha256) throw new ClassifiedError('backup_damaged');
      };
      return unseal(key, name, compared());
    },
    putJson: (name, value) => again(() => vault.put(name, [gzipSync(JSON.stringify(value))])),
    getJson: (name, schema) => again(async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of await vault.open(name)) chunks.push(chunk);
      try {
        return schema.parse(JSON.parse(gunzipSync(Buffer.concat(chunks)).toString('utf8')));
      } catch {
        throw new ClassifiedError('backup_damaged');
      }
    }),
    fits: async () => vault.open('about/removal-log').then(readToTheEnd).then(() => true, () => false),
    nameFor: (folder, ...ids) => `${folder}/${createHmac('sha256', naming).update([folder, ...ids].join('\0')).digest('hex').slice(0, 48)}`,
  };
  return vault;
}

/** Unsealing checks every byte, so reading is all it takes. */
export async function readToTheEnd(content: AsyncGenerator<Buffer>): Promise<void> {
  while ((await content.next()).done !== true);
}

/** What trying again cannot change. */
const SETTLED = new Set(['stored_file_missing', 'backup_damaged', 'backup_key_wrong', 'backup_lock_lost', 'interrupted']);

/** One file of thousands that failed once is no reason to begin the whole backup again. */
export async function again<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt === 3 || signal?.aborted === true || SETTLED.has(diagnose(error).reason ?? '')) throw error;
      await wait(attempt * 500);
    }
  }
}

/** Runs `work` for every item, a few at a time. The first failure ends it, once those under way have ended. */
export async function each<T>(items: readonly T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const results = await Promise.allSettled(Array.from({ length: Math.min(atOnce, items.length) }, async () => {
    while (next < items.length && !failed) {
      const item = items[next] as T;
      next += 1;
      try {
        await work(item);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}
