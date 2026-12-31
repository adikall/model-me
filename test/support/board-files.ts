import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { createLogger } from '../../src/logger.ts';
import { createPictures, sweepPictures } from '../../src/media/pictures.ts';
import type { MediaStore } from '../../src/media/store.ts';
import type { Browser, TestAgent, TestService } from './library.ts';

/** What the website's page does with the files of a library, as the person whose browser it is. */
export interface FileAnswer { status: number; bytes: Buffer; headers: Headers; code: string | undefined }
export async function shown(service: TestService, person: Browser | null, path: string, init: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<FileAnswer> {
  const response = await fetch(`${service.baseUrl}${path}`, {
    method: init.method ?? 'GET',
    // Without the last one Node's fetch says no-cache whenever it brings a tag, which a browser does not.
    headers: { 'sec-fetch-site': 'same-origin', 'cache-control': 'max-age=0', ...(person ? { cookie: person.cookie() } : {}), ...init.headers },
    ...(init.body ? { body: init.body } : {}),
  });
  const bytes = Buffer.from(await response.arrayBuffer());
  const isError = response.headers.get('content-type')?.startsWith('application/json') === true;
  return { status: response.status, bytes, headers: response.headers, code: isError ? (JSON.parse(bytes.toString()) as { error?: { code: string } }).error?.code : undefined };
}
export const at = (workspaceId: string, referenceId: string, what: string): string => `/v1/workspaces/${workspaceId}/files/${referenceId}/${what}`;

export interface SentFile { alreadyThere: boolean; file: { referenceId: string; fileName: string; picture: string; projectIds: string[]; origin: string; description: string; width: number | null; height: number | null } }
export async function addressesFor(person: Browser, workspaceId: string, files: { name: string; sizeBytes: number }[], projectId?: string): Promise<string[]> {
  const { status, body } = await person('POST', '/v1/workspaces/uploads', { workspaceId, files, ...(projectId === undefined ? {} : { projectId }) });
  assert.equal(status, 200, JSON.stringify(body));
  return (body.files as { url: string }[]).map((file) => file.url);
}
export async function put(url: string, bytes: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; body: SentFile & { error?: { code: string } }; headers: Headers }> {
  const response = await fetch(url, { method: 'PUT', body: bytes, headers });
  return { status: response.status, body: (await response.json()) as SentFile, headers: response.headers };
}
export async function drop(person: Browser, workspaceId: string, name: string, bytes: Buffer, projectId?: string): Promise<SentFile> {
  const [url = ''] = await addressesFor(person, workspaceId, [{ name, sizeBytes: bytes.length }], projectId);
  const { status, body } = await put(url, bytes);
  assert.equal(status, 201, JSON.stringify(body));
  return body;
}

export async function until(what: string, done: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await done()) return;
    await wait(25);
  }
  assert.fail(`never happened: ${what}`);
}
export const pictureOf = async (service: TestService, referenceId: string) =>
  (await service.database.query<{ media_id: string; picture: string; colour: number | null; hue: number | null; width: number | null; height: number | null }>(
    'SELECT m.id AS media_id, picture, colour, hue, width, height FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id WHERE r.id = $1',
    [referenceId],
  ))[0] ?? assert.fail('no such file');

/**
 * Nothing of a file stays when it goes while its sizes are being made, whoever ends first. The same for both stores.
 * `names` lists everything the store holds for a workspace.
 */
export async function nothingStays(service: TestService, store: MediaStore, person: Browser, who: TestAgent, names: () => Promise<string[]>, bytes: () => Promise<Buffer>): Promise<void> {
  const { workspaceId } = who;
  const pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  const logger = createLogger('error', () => undefined);
  /** A file whose sizes are not there yet. */
  const fresh = async (): Promise<{ referenceId: string; mediaId: string }> => {
    const { file: { referenceId } } = await drop(person, workspaceId, 'photo.png', await bytes());
    await until('its sizes are made', async () => (await pictureOf(service, referenceId)).picture === 'made');
    const { media_id: mediaId } = await pictureOf(service, referenceId);
    await service.database.query("UPDATE model_me.media SET picture = 'not_yet' WHERE id = $1", [mediaId]);
    return { referenceId, mediaId };
  };
  /** As a removal does it: the record first, then the stored files. */
  const goes = async ({ referenceId, mediaId }: { referenceId: string; mediaId: string }): Promise<void> => {
    await service.database.query('DELETE FROM model_me.refs WHERE id = $1', [referenceId]);
    await service.database.query('DELETE FROM model_me.media WHERE id = $1', [mediaId]);
  };
  const left = async (mediaId: string): Promise<string[]> => (await names()).filter((name) => name.includes(mediaId)).map((name) => name.slice(name.indexOf(mediaId) + mediaId.length)).sort();
  const sweepLater = async (): Promise<void> => {
    await sweepPictures(pool, store);
    await service.database.query("UPDATE model_me.picture_cleanup SET gone_at = gone_at - interval '2 hours'");
    await sweepPictures(pool, store);
    assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.picture_cleanup'), [], 'nothing is left to look for');
  };
  try {
    // 1. Removed between the writing and the marking: whoever made them takes them away again.
    const first = await fresh();
    let removed = false;
    const interrupted: MediaStore = {
      ...store,
      begin: async (workspace, name) => {
        if (!removed) {
          removed = true;
          await goes(first);
          await store.remove(workspace, first.mediaId);
        }
        return store.begin(workspace, name);
      },
    };
    assert.equal(await createPictures({ pool, store: interrupted, logger }).now(workspaceId, first.mediaId), 'gone');
    assert.deepEqual(await left(first.mediaId), []);

    // 2. A write that ends after the removal, by a process that ends right then.
    const second = await fresh();
    await goes(second);
    await store.remove(workspaceId, second.mediaId);
    const late = await store.begin(workspaceId, `${second.mediaId}.large`);
    await new Promise<void>((resolve, reject) => { late.writable.once('error', reject); late.writable.end(Buffer.from('any bytes will do'), resolve); });
    await late.commit();
    assert.deepEqual(await left(second.mediaId), ['.large']);
    await sweepPictures(pool, store);
    assert.deepEqual(await left(second.mediaId), ['.large'], 'not while another write may still be under way');
    await sweepLater();
    assert.deepEqual(await left(second.mediaId), []);

    // 3. A removal by the version before this one, which knows of no small pictures and deletes the original only.
    const third = await fresh();
    await goes(third);
    assert.deepEqual(await left(third.mediaId), ['', '.large', '.small', '.tiny']);
    await sweepLater();
    assert.deepEqual(await left(third.mediaId), []);
  } finally {
    await pool.end();
  }
}
