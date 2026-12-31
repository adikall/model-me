import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { createClosings } from '../../src/account/close.ts';
import { createLogger } from '../../src/logger.ts';
import { sweepPictures } from '../../src/media/pictures.ts';
import { sweepAbandonedUploads } from '../../src/media/routes.ts';
import { createS3MediaStore } from '../../src/media/s3-store.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import type { MediaStore } from '../../src/media/store.ts';
import { removeFor, save } from '../support/asking.ts';
import { at, shown, until } from '../support/board-files.ts';
import { mentions } from '../support/closing.ts';
import { startFakeS3 } from '../support/fake-s3.ts';
import type { FakeS3 } from '../support/fake-s3.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/**
 * The storage is away for a while: a disk that is not mounted, a bucket that does not answer to its name.
 * Then "not there" says nothing about a file. Its entry stays on the cleanup list, and the file goes once the storage is back.
 */
interface Place {
  service: TestService;
  browser: Browser;
  pool: pg.Pool;
  store: MediaStore;
  leave: () => Promise<void>;
  comeBack: () => Promise<void>;
  /** Deletes a file behind the service's back. */
  lose: (key: string) => Promise<void>;
  isStored: (key: string) => boolean;
}
const places = new Map<string, Place>();
let s3: FakeS3;

before(async () => {
  const add = async (name: string, env: NodeJS.ProcessEnv, rest: (service: TestService) => Omit<Place, 'service' | 'browser' | 'pool'>): Promise<void> => {
    const service = await startTestService({ ACCOUNT_PAGE: 'on', ...env });
    places.set(name, { service, browser: await signIn(service), pool: new pg.Pool({ connectionString: service.appUrl, max: 4 }), ...rest(service) });
  };
  await add('a disk', {}, ({ mediaRoot }) => {
    const blobs = join(mediaRoot, 'blobs');
    return {
      store: createLocalMediaStore(mediaRoot),
      leave: () => rename(blobs, `${blobs}-away`),
      comeBack: () => rename(`${blobs}-away`, blobs),
      lose: (key) => rm(join(blobs, key)),
      isStored: (key) => existsSync(join(blobs, key)) || existsSync(join(`${blobs}-away`, key)),
    };
  });
  s3 = await startFakeS3();
  const isDelete = (method: string, query: URLSearchParams): boolean => method === 'DELETE' && !query.has('uploadId');
  const bucket = { endpoint: s3.endpoint, bucket: 'private-files', accessKeyId: 'id', secretAccessKey: 'secret' };
  await add('a bucket', { MEDIA_STORE: 's3', S3_ENDPOINT: bucket.endpoint, S3_BUCKET: bucket.bucket, S3_ACCESS_KEY_ID: bucket.accessKeyId, S3_SECRET_ACCESS_KEY: bucket.secretAccessKey }, () => ({
    store: createS3MediaStore({ ...bucket, region: 'auto' }),
    leave: () => { s3.fail(isDelete, { status: 404, code: 'NoSuchBucket' }); return Promise.resolve(); },
    comeBack: () => { s3.fail(() => false); return Promise.resolve(); },
    // Most of them answer 204 to that. Some say it is not there.
    lose: () => { s3.fail(isDelete, { status: 404, code: 'NoSuchKey' }); return Promise.resolve(); },
    isStored: (key) => !s3.removed.includes(key),
  }));
});
after(async () => {
  for (const { service, pool } of places.values()) {
    await pool.end();
    await service.stop();
  }
  await s3.close();
});

const quiet = createLogger('error', () => undefined);
const lone = async ({ service, browser }: Place, name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const entries = async ({ service }: Place, who: TestAgent): Promise<string[]> =>
  (await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.media_cleanup WHERE workspace_id = $1', [who.workspaceId])).map((row) => `${who.workspaceId}/${row.media_id}`);
const keyOf = async ({ service }: Place, who: TestAgent): Promise<string> =>
  `${who.workspaceId}/${(await service.database.query<{ id: string }>('SELECT id FROM model_me.media WHERE workspace_id = $1', [who.workspaceId]))[0]?.id ?? assert.fail('no file')}`;
const cleanUp = ({ pool, store }: Place) => sweepAbandonedUploads({ pool, store, logger: quiet, active: new Set(), olderThanMs: 0 });
const goOn = ({ pool, store }: Place) => createClosings({ pool, store, logger: quiet }).sweep();
const close = async ({ browser }: Place, who: TestAgent): Promise<unknown> => {
  const { seen } = (await browser('POST', '/v1/account/closing', { workspaceId: who.workspaceId })).body;
  return (await browser('POST', '/v1/account/closing/answer', { workspaceId: who.workspaceId, seen })).body;
};
const logged = ({ service }: Place, event: string): number => service.logs.join('').split(`"event":"${event}"`).length - 1;

for (const name of ['a disk', 'a bucket']) {
  const place = (): Place => places.get(name) ?? assert.fail(name);

  test(`${name} that is away while a workspace is being deleted: not finished, and its file goes once it is back`, async () => {
    const here = place();
    const who = await lone(here, 'Closing');
    await save(who, 'face.jpg');
    const key = await keyOf(here, who);
    const written = () => here.service.database.query('SELECT 1 FROM model_me.closings WHERE workspace_id = $1', [who.workspaceId]);
    await here.leave();
    try {
      assert.deepEqual(await close(here, who), { finished: false });
      await goOn(here);
      // The cleanup finds the same entry, and is no wiser.
      await cleanUp(here);
      assert.deepEqual([await entries(here, who), (await written()).length, here.isStored(key)], [[key], 1, true]);
    } finally {
      await here.comeBack();
    }
    await goOn(here);
    assert.equal(here.isStored(key), false);
    assert.deepEqual(await mentions(here.service.database, [who.workspaceId]), []);
  });

  test(`${name} that is away during the ordinary cleanup: the entry of a file nobody saved stays until it is back`, async () => {
    const here = place();
    const who = await lone(here, 'Cleanup');
    await who.sent('face.jpg');
    const key = await keyOf(here, who);
    await here.leave();
    try {
      await cleanUp(here);
      await cleanUp(here);
      assert.deepEqual([await entries(here, who), here.isStored(key)], [[key], true]);
    } finally {
      await here.comeBack();
    }
    await cleanUp(here);
    assert.deepEqual([await entries(here, who), here.isStored(key)], [[], false]);
  });

  test(`${name} that is away after an approved deletion: the entry stays, and the file goes once it is back`, async () => {
    const here = place();
    const who = await lone(here, 'Approved');
    const { referenceId, version } = await save(who, 'face.jpg');
    const key = await keyOf(here, who);
    const before = logged(here, 'files.removal_incomplete');
    await here.leave();
    try {
      await removeFor(here.browser, who, { references: [{ referenceId, expectedVersion: version }] });
      for (let tries = 0; tries < 200 && logged(here, 'files.removal_incomplete') === before; tries += 1) await wait(20);
      assert.equal(logged(here, 'files.removal_incomplete'), before + 1);
      await cleanUp(here);
      assert.deepEqual([await entries(here, who), here.isStored(key)], [[key], true]);
    } finally {
      await here.comeBack();
    }
    await cleanUp(here);
    assert.deepEqual([await entries(here, who), here.isStored(key)], [[], false]);
  });

  test(`${name} that is away while a file with its small copies is deleted on the board, by a closing and by the cleanup: none counts as deleted, and all go once it is back`, async () => {
    const here = place();
    const gone = async (keys: string[]): Promise<boolean[]> => Promise.resolve(keys.map((key) => !here.isStored(key)));
    const NONE = [false, false, false, false];
    const ALL = [true, true, true, true];
    const drawn = async (title: string): Promise<{ who: TestAgent; file: { referenceId: string; expectedVersion: number }; keys: string[] }> => {
      const who = await lone(here, title);
      const { referenceId, version } = await save(who, 'face.jpg');
      const key = await keyOf(here, who);
      assert.equal((await shown(here.service, here.browser, at(who.workspaceId, referenceId, 'small'))).status, 200);
      return { who, file: { referenceId, expectedVersion: version }, keys: ['', '.tiny', '.small', '.large'].map((end) => key + end) };
    };
    const [board, closing, swept] = [await drawn('Board'), await drawn('Closing'), await drawn('Swept')];
    for (const { keys } of [board, closing, swept]) assert.deepEqual(await gone(keys), NONE);
    // As the version before does it, or a process that ends in between: the record goes, and only the database notes it.
    const goneAt = "UPDATE model_me.picture_cleanup SET gone_at = now() - interval '2 hours'";
    await here.service.database.query('DELETE FROM model_me.refs WHERE id = $1', [swept.file.referenceId]);
    await here.service.database.query('DELETE FROM model_me.media WHERE workspace_id = $1', [swept.who.workspaceId]);
    await here.leave();
    try {
      const workspaceId = board.who.workspaceId;
      const { seen } = (await here.browser('POST', '/v1/workspaces/files/removal', { workspaceId, files: [board.file] })).body;
      const before = logged(here, 'files.removal_incomplete');
      const answer = await here.browser('POST', '/v1/workspaces/files/remove', { workspaceId, files: [board.file], seen });
      assert.deepEqual([answer.status, answer.body], [200, { removed: [board.file.referenceId] }], 'without backups there is nothing to wait for');
      await until('the first try failed', () => Promise.resolve(logged(here, 'files.removal_incomplete') > before));
      assert.deepEqual(await close(here, closing.who), { finished: false });
      await cleanUp(here);
      await here.service.database.query(goneAt);
      await assert.rejects(sweepPictures(here.pool, here.store));
      for (const { keys } of [board, closing, swept]) assert.deepEqual(await gone(keys), NONE);
      assert.equal((await here.service.database.query('SELECT 1 FROM model_me.picture_cleanup WHERE workspace_id = $1', [swept.who.workspaceId])).length, 1, 'it is looked for again');
    } finally {
      await here.comeBack();
    }
    await cleanUp(here);
    await goOn(here);
    assert.deepEqual([await gone(board.keys), await gone(closing.keys), await gone(swept.keys)], [ALL, ALL, ALL]);
    await here.service.database.query(goneAt);
    await sweepPictures(here.pool, here.store);
    assert.deepEqual(await here.service.database.query('SELECT 1 FROM model_me.picture_cleanup'), []);
    assert.deepEqual(await mentions(here.service.database, [closing.who.workspaceId]), []);
  });

  test(`${name} that works, and a file that is really gone: that counts as deleted`, async () => {
    const here = place();
    const who = await lone(here, 'Gone');
    await save(who, 'face.jpg');
    await here.lose(await keyOf(here, who));
    try {
      assert.deepEqual(await close(here, who), { finished: true });
    } finally {
      s3.fail(() => false);
    }
    assert.deepEqual(await mentions(here.service.database, [who.workspaceId]), []);
  });
}

test('a new installation, where nothing was ever saved: an empty workspace and the account can be closed', async () => {
  const service = await startTestService({ ACCOUNT_PAGE: 'on' });
  try {
    const browser = await signIn(service);
    const workspaceId = await createWorkspace(browser, 'Empty');
    assert.deepEqual(await readdir(service.mediaRoot), []);
    for (const what of [{ workspaceId }, {}]) {
      const { seen } = (await browser('POST', '/v1/account/closing', what)).body;
      assert.deepEqual((await browser('POST', '/v1/account/closing/answer', { ...what, seen })).body, { finished: true });
    }
    assert.deepEqual(await mentions(service.database, [workspaceId]), []);
  } finally {
    await service.stop();
  }
});
