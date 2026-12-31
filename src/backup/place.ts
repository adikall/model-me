import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ClassifiedError } from '../diagnostics.ts';
import { createS3Client, createS3MediaStore } from '../media/s3-store.ts';
import type { S3StoreOptions } from '../media/s3-store.ts';
import { createLocalMediaStore, syncFolder } from '../media/store.ts';
import type { MediaStore } from '../media/store.ts';
import type { Bytes } from './seal.ts';

export interface Listed { size: number; writtenAt: number }

/**
 * Where backups lie: a folder, or a bucket of any S3-compatible storage with credentials of its own.
 * It sees sealed objects only. An object is there whole or not at all, and once `put` resolves it is durable.
 */
export interface Place {
  put(name: ObjectName, content: Bytes, signal?: AbortSignal): Promise<void>;
  /** Rejects with `stored_file_missing` only when the place works and says that the object is not there. */
  read(name: ObjectName): Promise<Readable>;
  /** `writtenAt` is the time of the place, in milliseconds. */
  list(folder: Folder): Promise<Map<string, Listed>>;
  remove(name: ObjectName): Promise<void>;
  /** Clears away what writes that were cut off have left and that were begun before this moment, by the clock of the place. */
  tidy(before: number): Promise<void>;
}

export const FOLDERS = ['about', 'manifests', 'database', 'media', 'removals', 'removal-marks', 'removal-index'] as const;
export type Folder = (typeof FOLDERS)[number];
export type ObjectName = `${Folder}/${string}`;
export type PlaceSettings = { kind: 'folder'; path: string } | ({ kind: 's3' } & S3StoreOptions);

const ITEM = /^[A-Za-z0-9_-]{1,96}$/;

function split(name: ObjectName): [Folder, string] {
  const [folder = '', item = '', ...more] = name.split('/');
  if (!(FOLDERS as readonly string[]).includes(folder) || !ITEM.test(item) || more.length > 0) throw new Error('unsafe backup name');
  return [folder as Folder, item];
}

export const createPlace = (settings: PlaceSettings): Place => (settings.kind === 's3' ? bucketPlace(settings) : folderPlace(settings.path));

const missing = (error: unknown): boolean => (error as { code?: unknown }).code === 'ENOENT';

function folderPlace(root: string): Place {
  const arriving = join(root, 'arriving');
  /** The root has to be there already, so that a disk that is not mounted is a failure and not an empty place. */
  const present = async (): Promise<void> => {
    if (!(await stat(root)).isDirectory()) throw new ClassifiedError('storage_refused');
  };
  return {
    put: async (name, content, signal) => {
      const [folder, item] = split(name);
      await present();
      await mkdir(arriving, { recursive: true });
      await mkdir(join(root, folder), { recursive: true });
      const part = join(arriving, `${folder}.${item}.${randomBytes(6).toString('hex')}`);
      try {
        await pipeline(Readable.from(content, { objectMode: false }), createWriteStream(part, { flags: 'wx', mode: 0o600 }), { signal });
        const handle = await open(part, 'r');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(part, join(root, folder, item));
        await syncFolder(join(root, folder));
        await syncFolder(root);
      } catch (error) {
        await unlink(part).catch(() => undefined);
        throw error;
      }
    },
    read: async (name) => {
      const file = await open(join(root, ...split(name)), 'r').catch(async (error: unknown) => {
        await present();
        throw missing(error) ? new ClassifiedError('stored_file_missing') : error;
      });
      return file.createReadStream();
    },
    list: async (folder) => {
      await present();
      const found = new Map<string, Listed>();
      const names = await readdir(join(root, folder)).catch((error: unknown) => {
        if (missing(error)) return [] as string[];
        throw error;
      });
      for (const name of names) {
        if (!ITEM.test(name)) continue;
        // One that is cleared away meanwhile is not there.
        const info = await stat(join(root, folder, name)).catch((error: unknown) => { if (missing(error)) return undefined; throw error; });
        if (info) found.set(name, { size: info.size, writtenAt: info.mtimeMs });
      }
      return found;
    },
    remove: async (name) => {
      await present();
      await unlink(join(root, ...split(name))).catch((error: unknown) => { if (!missing(error)) throw error; });
    },
    tidy: async (before) => {
      for (const name of await readdir(arriving).catch(() => [] as string[])) {
        const info = await stat(join(arriving, name)).catch(() => undefined);
        if (info && info.mtimeMs < before) await unlink(join(arriving, name)).catch(() => undefined);
      }
    },
  };
}

const tag = (xml: string, name: string): string | undefined => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1]
  ?.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** The same client, the same streaming and the same checks as the private store of the library, on another bucket. */
function bucketPlace(options: S3StoreOptions): Place {
  const store = createS3MediaStore(options);
  const client = createS3Client(options);
  const page = async (query: Record<string, string>): Promise<string> => {
    const answer = await client.send('GET', '', query);
    if (answer.status !== 200) throw new ClassifiedError('storage_refused');
    return answer.body.toString('utf8');
  };
  return {
    put: async (name, content, signal) => {
      const pending = await store.begin(...split(name));
      try {
        await pipeline(Readable.from(content, { objectMode: false }), pending.writable, { signal });
        await pending.commit();
      } catch (error) {
        await pending.abort();
        throw error;
      }
    },
    read: (name) => store.read(...split(name)),
    list: async (folder) => {
      const found = new Map<string, Listed>();
      let next: string | undefined;
      do {
        const xml = await page({ 'list-type': '2', prefix: `${folder}/`, 'max-keys': '1000', ...(next === undefined ? {} : { 'continuation-token': next }) });
        for (const [, object = ''] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const item = tag(object, 'Key')?.slice(folder.length + 1) ?? '';
          if (ITEM.test(item)) found.set(item, { size: Number(tag(object, 'Size')), writtenAt: Date.parse(tag(object, 'LastModified') ?? '') });
        }
        next = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : undefined;
        // A list that says it goes on and not where is not a whole list, and a whole list is what thinning goes by.
        if (next === undefined && tag(xml, 'IsTruncated') === 'true') throw new ClassifiedError('storage_refused');
      } while (next !== undefined);
      return found;
    },
    remove: (name) => store.remove(...split(name)),
    tidy: async (before) => {
      let next: Record<string, string> | undefined = {};
      while (next) {
        const xml = await page({ uploads: '', 'max-uploads': '1000', ...next });
        for (const [, upload = ''] of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
          const [key = '', uploadId] = [tag(upload, 'Key'), tag(upload, 'UploadId')];
          const ours = FOLDERS.some((folder) => key.startsWith(`${folder}/`) && ITEM.test(key.slice(folder.length + 1)));
          const started = Date.parse(tag(upload, 'Initiated') ?? '');
          if (ours && uploadId !== undefined && started < before) await client.send('DELETE', key, { uploadId });
        }
        const [key, uploadId] = [tag(xml, 'NextKeyMarker'), tag(xml, 'NextUploadIdMarker')];
        // A marker that does not move on would be the same page for ever.
        next = tag(xml, 'IsTruncated') === 'true' && key && (key !== next['key-marker'] || uploadId !== next['upload-id-marker']) ? { 'key-marker': key, ...(uploadId ? { 'upload-id-marker': uploadId } : {}) } : undefined;
      }
    },
  };
}

/** Whether nothing lies where a restore would put the library's files, whoever it belongs to. Empty folders do not count. */
export async function holdsNothing(media: { kind: 'local'; root: string } | ({ kind: 's3' } & S3StoreOptions)): Promise<boolean> {
  if (media.kind === 's3') {
    const answer = await createS3Client(media).send('GET', '', { 'list-type': '2', 'max-keys': '1' });
    if (answer.status !== 200) throw new ClassifiedError('storage_refused');
    return !answer.body.toString('utf8').includes('<Contents>');
  }
  const found = await readdir(media.root, { withFileTypes: true }).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  for (const entry of found) {
    // What a file system makes for itself on a new disk. Only root may look into it.
    if (entry.isDirectory() && entry.name === 'lost+found') continue;
    if (!entry.isDirectory() || (await readdir(join(media.root, entry.name), { recursive: true, withFileTypes: true })).some((inner) => !inner.isDirectory())) return false;
  }
  return true;
}

export const openStore = (media: Parameters<typeof holdsNothing>[0]): MediaStore => (media.kind === 's3' ? createS3MediaStore(media) : createLocalMediaStore(media.root));
