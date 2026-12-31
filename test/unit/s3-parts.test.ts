import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import { createS3MediaStore } from '../../src/media/s3-store.ts';
import { startFakeS3 } from '../support/fake-s3.ts';

/**
 * Cloudflare R2 completes a multipart upload only when every part but the last has the same
 * size and the last is no larger. These tests look at the sizes actually sent, which a
 * lenient gateway would accept either way.
 */
const PART = 5 * 1024 * 1024;
const WS = 'wsp_01jf8zq3m5n7p9r2s4t6v8w0aa';

async function upload(chunks: Buffer[]): Promise<{ partSizes: number[]; singlePuts: number[]; stored: Buffer | undefined }> {
  const s3 = await startFakeS3();
  try {
    const store = createS3MediaStore({ endpoint: s3.endpoint, bucket: 'b', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret', partSizeBytes: PART });
    const pending = await store.begin(WS, 'mh_parts');
    for (const chunk of chunks) if (!pending.writable.write(chunk)) await once(pending.writable, 'drain');
    pending.writable.end();
    await finished(pending.writable);
    await pending.commit();
    return { partSizes: s3.partSizes, singlePuts: s3.singlePuts, stored: s3.completed };
  } finally {
    await s3.close();
  }
}

function slices(bytes: Buffer, sizes: number[]): Buffer[] {
  const out: Buffer[] = [];
  for (let offset = 0, index = 0; offset < bytes.length; index += 1) {
    const size = sizes[index % sizes.length] ?? 1;
    out.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return out;
}

test('uneven chunks still make parts of exactly the part size, with only the last one smaller', async () => {
  const bytes = randomBytes(3 * PART + 1_234_567);
  // Sizes that never line up with a part boundary, like a request body arriving from a network.
  const sent = await upload(slices(bytes, [65_536, 41_214, 1, 16_384, 1_000_003, 7]));
  assert.deepEqual(sent.partSizes, [PART, PART, PART, 1_234_567]);
  assert.ok(sent.stored?.equals(bytes), 'the bytes stored are the bytes sent');
});

test('one chunk larger than a whole part is cut into whole parts and the remainder is carried on', async () => {
  const bytes = randomBytes(2 * PART + PART / 2 + 99);
  const sent = await upload([bytes.subarray(0, 100), bytes.subarray(100, 100 + 2 * PART + 5), bytes.subarray(100 + 2 * PART + 5)]);
  assert.deepEqual(sent.partSizes, [PART, PART, PART / 2 + 99]);
  assert.ok(sent.stored?.equals(bytes));
});

test('a file that is an exact multiple of the part size has no short or empty last part', async () => {
  const bytes = randomBytes(2 * PART);
  const sent = await upload(slices(bytes, [300_000, 123_457]));
  assert.deepEqual(sent.partSizes, [PART, PART]);
  assert.ok(sent.stored?.equals(bytes));
  const one = randomBytes(PART);
  const exact = await upload(slices(one, [1_000_000]));
  assert.deepEqual([exact.partSizes, exact.singlePuts], [[PART], []]);
  assert.ok(exact.stored?.equals(one));
});

test('a file smaller than one part is still one plain request at commit', async () => {
  const bytes = randomBytes(PART - 1);
  const sent = await upload(slices(bytes, [70_001]));
  assert.deepEqual([sent.partSizes, sent.singlePuts], [[], [PART - 1]]);
  assert.ok(sent.stored?.equals(bytes));
});

test('a bucket check ends with its signal, not after the storage timeout', { timeout: 5_000 }, async () => {
  const s3 = await startFakeS3();
  try {
    s3.fail((method) => method === 'HEAD', { delayMs: 60_000 });
    const store = createS3MediaStore({ endpoint: s3.endpoint, bucket: 'b', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
    assert.equal(await store.usable(AbortSignal.timeout(100)), false);
  } finally {
    await s3.close();
  }
});

test('the sweep withdraws only unfinished uploads with this service’s own keys, and never one being received', async () => {
  const s3 = await startFakeS3();
  try {
    const abandoned = `${WS}/mh_abandonedabandonedaband0`;
    const active = 'mh_activeactiveactiveactive';
    s3.unfinished = ['exports/archive', `${WS}/notes`, `other/mh_abandonedabandonedaband0`, `${WS}/${active}`, abandoned];
    const store = createS3MediaStore({ endpoint: s3.endpoint, bucket: 'b', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
    assert.equal(await store.sweep(86_400_000, new Set([active])), 1);
    assert.deepEqual(s3.withdrawn, [abandoned]);
  } finally {
    await s3.close();
  }
});

test('remove() takes only the word of a bucket that is there: any other 404 is no answer about the file', async () => {
  const s3 = await startFakeS3();
  try {
    const store = createS3MediaStore({ endpoint: s3.endpoint, bucket: 'b', region: 'auto', accessKeyId: 'id', secretAccessKey: 'secret' });
    for (const code of ['NoSuchBucket', '', 'NotFound']) {
      s3.fail(() => true, { status: 404, code });
      await assert.rejects(store.remove(WS, 'mh_gone'), code);
    }
    s3.fail(() => true, { status: 404, code: 'NoSuchKey' });
    await store.remove(WS, 'mh_gone');
    s3.fail(() => false);
    await store.remove(WS, 'mh_gone');
  } finally {
    await s3.close();
  }
});
