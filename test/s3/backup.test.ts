import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { before, test } from 'node:test';
import { createPlace, openStore } from '../../src/backup/place.ts';
import { createVault } from '../../src/backup/vault.ts';
import { newId } from '../../src/ids.ts';
import { createS3Client } from '../../src/media/s3-store.ts';
import { ok, removeFor, save } from '../support/asking.ts';
import type { Found } from '../support/asking.ts';
import { command, emptyTarget, readerOf, serve } from '../support/backups.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';

/** Backups in a bucket of their own (AGE-124), against the disposable S3-compatible server of `npm run test:s3`. */
const { TEST_S3_ENDPOINT: endpoint = '', TEST_S3_ACCESS_KEY_ID: accessKeyId = '', TEST_S3_SECRET_ACCESS_KEY: secretAccessKey = '', TEST_S3_REGION: region = 'us-east-1' } = process.env;
const bucket = (what: string) => ({ endpoint, accessKeyId, secretAccessKey, region, bucket: `mm-${what}-${randomBytes(6).toString('hex')}` });
const [library, second, empty] = [bucket('library'), bucket('backups'), bucket('restored')];
const key = randomBytes(32);
const vault = createVault(createPlace({ kind: 's3', ...second }), key);
const storeEnv = (of: typeof library): NodeJS.ProcessEnv => ({ MEDIA_STORE: 's3', S3_ENDPOINT: of.endpoint, S3_BUCKET: of.bucket, S3_REGION: region, S3_ACCESS_KEY_ID: accessKeyId, S3_SECRET_ACCESS_KEY: secretAccessKey });
const backupEnv: NodeJS.ProcessEnv = { BACKUP_STORE: 's3', BACKUP_S3_ENDPOINT: endpoint, BACKUP_S3_BUCKET: second.bucket, BACKUP_S3_REGION: region, BACKUP_S3_ACCESS_KEY_ID: accessKeyId, BACKUP_S3_SECRET_ACCESS_KEY: secretAccessKey, BACKUP_KEY: key.toString('base64') };

before(async () => {
  if (endpoint === '') throw new Error('TEST_S3_ENDPOINT is not set. Run `npm run test:s3`.');
  // They go with the server and its volume when the command ends.
  for (const one of [library, second, empty]) assert.equal((await createS3Client(one).send('PUT', '')).status, 200);
});
test('from bucket to bucket: save, back up, remove, restore 2,000 files, and the removed one stays away', { timeout: 600_000 }, async (t) => {
  const service = await startTestService({ ...storeEnv(library), ...backupEnv });
  const target = await emptyTarget(service);
  try {
    const person = await signIn(service);
    const who = await createAgent(service, person, await createWorkspace(person, 'Bucket'));
    const [stays, goes] = [await save(who, 'face.jpg'), await save(who, 'side.png')];

    // The rest of the library, written as the service would have: 2,000 files in all, of 1 KB to 2 MB.
    const store = openStore({ kind: 's3', ...library });
    const sizes = Array.from({ length: 1_998 }, (_, index) => (index % 100 === 0 ? 2_000_000 : 1_000 + (index * 7_919) % 200_000));
    const rows: [string, string, number, Buffer][] = [];
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < sizes.length) {
        const size = sizes[next] ?? 1;
        next += 1;
        const bytes = randomBytes(size);
        const mediaId = `mh_${randomBytes(16).toString('hex')}`;
        const pending = await store.begin(who.workspaceId, mediaId);
        await new Promise<void>((resolve, reject) => { pending.writable.on('error', reject); pending.writable.end(bytes, () => { resolve(); }); });
        await pending.commit();
        rows.push([mediaId, newId('ref'), size, createHash('sha256').update(bytes).digest()]);
      }
    }));
    const lists = [rows.map((row) => row[0]), rows.map((row) => row[1]), rows.map((row) => row[2]), rows.map((row) => row[3])];
    await service.database.query(
      `WITH given AS (SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::bytea[]) AS g (media, ref, size, sha)),
            files AS (INSERT INTO model_me.media (workspace_id, id, status, media_type, format, size_bytes, sha256, created_by, completed_at) SELECT $5, media, 'ready', 'image', 'jpeg', size, sha, 'test', now() FROM given RETURNING 1)
       INSERT INTO model_me.refs (workspace_id, id, media_id, origin, description, created_by) SELECT $5, ref, media, 'generated', 'file ' || size, 'test' FROM given`,
      [...lists, who.workspaceId],
    );
    const bytes = rows.reduce((sum, row) => sum + row[2], 0);

    const env = { ...service.env, ...backupEnv, BACKUP_DATABASE_URL: await readerOf(service.database) };
    const timed = async (what: string, args: string[], extra: NodeJS.ProcessEnv = env): Promise<string> => {
      const started = performance.now();
      const answer = await command(args, extra);
      t.diagnostic(`${what}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
      assert.equal(answer.code, 0, answer.printed + answer.logs);
      return answer.printed;
    };
    t.diagnostic(`2,000 files, ${(bytes / 1_000_000).toFixed(0)} MB`);
    const printed = await timed('first backup', ['create']);
    assert.match(printed, /Copied now: 2000 files/);
    const id = /^Finished: (\S+)/m.exec(printed)?.[1] ?? '';
    assert.equal((await vault.place.list('media')).size, 2_000, 'the list goes on past its first page');
    assert.match(await timed('second backup, nothing new', ['create']), /Copied now: 0 files/);
    await timed('check', ['check', id]);

    await removeFor(person, who, { references: [{ referenceId: goes.referenceId, expectedVersion: goes.version }] });
    const restoring = { ...target.env, ...storeEnv(empty), ...backupEnv };
    assert.match(await timed('restore', ['restore', id], restoring), /are back and match their checksums: 1999\./);
    assert.match((await command(['restore', id], { ...restoring, DATABASE_URL: target.database.connectionString })).printed, /not empty/);

    const again = await serve(target, storeEnv(empty));
    const after = await createAgent(again, await signIn(again), who.workspaceId);
    assert.equal((await fetch(`${again.baseUrl}/readyz`)).status, 200);
    assert.equal((await after.download(stays.referenceId)).status, 200);
    assert.equal((await after.download(goes.referenceId)).status, 404);
    assert.equal((await again.database.query('SELECT 1 FROM model_me.refs')).length, 1_999);
    const [, ref, , sha] = rows[1_500] ?? assert.fail();
    assert.deepEqual(createHash('sha256').update(Buffer.from(await (await after.download(ref)).arrayBuffer())).digest(), sha);
    assert.ok((await ok<Found>(after, 'library_search', { limit: 50 })).references.length === 50);
    await again.stop();
  } finally {
    await service.stop();
  }
});

test('a bucket that refuses, and one cut-off upload that is cleared away', async () => {
  const wrong = await command(['list'], { ...backupEnv, BACKUP_S3_SECRET_ACCESS_KEY: 'a-wrong-one' });
  assert.equal(wrong.code, 1);
  assert.match(wrong.printed, /storage refused/);
  const client = createS3Client(second);
  assert.equal((await client.send('POST', 'media/cut-off', { uploads: '' })).status, 200);
  assert.equal((await client.send('POST', 'somebody-elses/upload', { uploads: '' })).status, 200);
  await vault.place.tidy(Date.now() + 60_000);
  const left = (await client.send('GET', '', { uploads: '' })).body.toString('utf8');
  assert.deepEqual([left.includes('media/cut-off'), left.includes('somebody-elses/upload')], [false, true]);
});
