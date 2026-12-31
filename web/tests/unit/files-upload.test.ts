import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createUploads, type Sending } from '../../src/client/files/upload.ts';

/** The server as the browser sees it: addresses from fetch, and files taken by requests the test answers by hand. */
interface Taken { url: string; file: File; progress(loaded: number): void; answer(status: number, body?: object): void; cut(): void; aborted: boolean }
type Asked = { workspaceId: string; projectId?: string; files: { name: string; sizeBytes: number }[] };
let asked: Asked[];
let taken: Taken[];
let refusal: { status: number; body: object } | 'offline' | undefined;
const LIMIT = 1_000;
/** How long the minute without a byte is here. */
let silence = 60_000;
const real = { fetch: globalThis.fetch, request: globalThis.XMLHttpRequest, timeout: globalThis.setTimeout };

beforeEach(() => {
  [asked, taken, refusal, silence] = [[], [], undefined, 60_000];
  // The pause before a second try.
  globalThis.setTimeout = ((work: () => void, ms: number) => (ms === 60_000 ? real.timeout(work, silence).unref() : real.timeout(work, Math.min(ms, 1)))) as typeof setTimeout;
  globalThis.fetch = async (_url, init) => {
    if (refusal === 'offline') throw new TypeError('Failed to fetch');
    const body = JSON.parse(String(init?.body)) as Asked;
    asked.push(body);
    if (refusal) return Response.json(refusal.body, { status: refusal.status });
    const issues = body.files.flatMap(({ sizeBytes }, index) => (sizeBytes > LIMIT ? [{ path: `files.${index}.sizeBytes` }] : []));
    if (issues.length > 0) return Response.json({ error: { code: 'payload_too_large', issues } }, { status: 413 });
    return Response.json({ files: body.files.map(({ name }, index) => ({ url: `https://api.test/once/${asked.length}-${index}-${name}`, expiresAt: '' })) });
  };
  globalThis.XMLHttpRequest = class {
    status = 0;
    responseText = '';
    upload: { onprogress?: (event: object) => void } = {};
    onloadend = () => {};
    #url = '';
    open(_method: string, url: string) { this.#url = url; }
    send(file: File) {
      const mine: Taken = {
        url: this.#url, file, aborted: false,
        progress: (loaded) => this.upload.onprogress?.({ loaded }),
        answer: (status, body = {}) => { this.status = status; this.responseText = JSON.stringify(body); this.onloadend(); },
        cut: () => { this.status = 201; this.responseText = '{"alreadyThere":false,"fi'; try { this.onloadend(); } catch { /* as in a browser: it ends there */ } },
      };
      taken.push(mine);
      this.abort = () => { mine.aborted = true; this.onloadend(); };
    }
    abort() {}
  } as unknown as typeof XMLHttpRequest;
});
afterEach(() => { [globalThis.fetch, globalThis.XMLHttpRequest, globalThis.setTimeout] = [real.fetch, real.request, real.timeout]; });

const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
const settle = () => new Promise((resolve) => real.timeout(resolve, 20));
const start = () => {
  let seen: readonly Sending[] = [];
  const uploads = createUploads({ workspaceId: 'wsp_1', onChange: (all) => { seen = all; } });
  return { ...uploads, seen: () => seen, states: () => seen.map((item) => `${item.file.name} ${item.state}${item.why ? ` ${item.why}` : ''}`) };
};
const open = () => taken.filter((item) => !item.aborted);
const saved = (referenceId: string) => ({ alreadyThere: false, file: { referenceId } });

test('three at a time, the smallest first, with one request for all addresses, and the bytes of each on the way', async () => {
  const u = start();
  const added = u.add([file('e', 500), file('a', 100), file('d', 400), file('b', 200), file('c', 300)], 'prj_1');
  assert.deepEqual(added.map((item) => item.file.name), ['e', 'a', 'd', 'b', 'c']);
  assert.equal(new Set(added.map((item) => item.key)).size, 5);
  await settle();
  assert.deepEqual(taken.map((item) => item.file.name), ['a', 'b', 'c']);
  assert.deepEqual([asked.length, asked[0].workspaceId, asked[0].projectId, asked[0].files.length], [1, 'wsp_1', 'prj_1', 5]);
  assert.ok(taken.every((item) => item.url.endsWith(`-${item.file.name}`)), 'each to its own address');
  taken[1].progress(150);
  assert.equal(u.seen().find((item) => item.file.name === 'b')?.sent, 150);
  taken[1].answer(201, saved('ref_b'));
  await settle();
  assert.deepEqual(taken.map((item) => item.file.name), ['a', 'b', 'c', 'd']);
  const b = u.seen().find((item) => item.file.name === 'b');
  assert.deepEqual([b?.state, b?.saved?.referenceId, b?.alreadyThere, b?.sent], ['saved', 'ref_b', false, 200]);
  assert.equal(asked.length, 1);
});

test('what the server refuses says why and holds up nothing else', async () => {
  const u = start();
  u.add([file('huge', 5000), file('empty', 0), file('ok', 10), file('notes.heic', 20)]);
  await settle();
  assert.deepEqual(taken.map((item) => item.file.name).sort(), ['notes.heic', 'ok']);
  taken.find((item) => item.file.name === 'ok')?.answer(201, saved('ref_1'));
  taken.find((item) => item.file.name !== 'ok')?.answer(415);
  await settle();
  assert.deepEqual(u.states(), ['huge failed size', 'empty failed size', 'ok saved', 'notes.heic failed type']);
});

test('a lost connection is tried once more with a new address, and then it is up to the person', async () => {
  const u = start();
  const [item] = u.add([file('a', 100)]);
  await settle();
  taken[0].answer(0);
  await settle();
  assert.deepEqual([taken.length, asked.length, item.state, item.sent], [2, 2, 'sending', 0]);
  assert.notEqual(taken[0].url, taken[1].url);
  taken[1].answer(503);
  await settle();
  assert.deepEqual([taken.length, u.states()], [2, ['a failed connection']]);
  u.retry(item.key);
  assert.equal(item.why, undefined);
  await settle();
  taken[2].answer(201, { alreadyThere: true, file: { referenceId: 'ref_1' } });
  await settle();
  assert.deepEqual([item.state, item.alreadyThere], ['saved', true]);
  u.retry(item.key);
  await settle();
  assert.equal(taken.length, 3, 'nothing to try again');
});

test('offline and signed out', async () => {
  const u = start();
  refusal = 'offline';
  u.add([file('a', 1), file('b', 2)]);
  await settle();
  assert.deepEqual(u.states(), ['a failed connection', 'b failed connection']);
  refusal = { status: 401, body: { error: { code: 'unauthenticated' } } };
  u.add([file('c', 1)]);
  await settle();
  assert.equal(u.states()[2], 'c failed signed-out');
});

test('a file that is taken away is not sent any further, and its place goes to the next one', async () => {
  const u = start();
  const added = u.add([file('a', 1), file('b', 2), file('c', 3), file('d', 4)]);
  await settle();
  u.dismiss(added[0].key);
  await settle();
  assert.equal(taken[0].aborted, true);
  assert.deepEqual(open().map((item) => item.file.name), ['b', 'c', 'd']);
  assert.deepEqual(u.states(), ['b sending', 'c sending', 'd sending']);
});

test('an answer that breaks off is a lost connection: the file is sent again, and its place is not lost', async () => {
  const u = start();
  const [item] = u.add([file('a', 1), file('b', 2), file('c', 3), file('d', 4)]);
  await settle();
  taken[0].cut();
  await settle();
  assert.deepEqual([taken.length, taken[3].file.name, item.state], [4, 'a', 'sending']);
  taken[3].answer(201, { ...saved('ref_1'), alreadyThere: true });
  await settle();
  assert.deepEqual([item.state, item.saved?.referenceId, taken[4].file.name], ['saved', 'ref_1', 'd']);
});

test('names the server would not take are sent in a way it does', async () => {
  const u = start();
  u.add([file('a\\b\nc.jpg', 1), file(`${'x'.repeat(300)}.jpg`, 1), file('  ', 1)]);
  await settle();
  const [first, long, blank] = asked[0].files.map(({ name }) => name);
  assert.deepEqual([first, long.length, long.endsWith('.jpg'), blank], ['a_b_c.jpg', 255, true, 'file']);
});

test('an upload of which no byte has moved for a minute is given up and tried again, and one that moves is not', async () => {
  silence = 60;
  const u = start();
  const [item] = u.add([file('a', 100)]);
  for (const bytes of [10, 20, 30, 40]) {
    await settle();
    taken[0].progress(bytes);
  }
  await settle();
  assert.equal(taken.length, 1);
  await new Promise((resolve) => real.timeout(resolve, 80));
  assert.deepEqual([taken[0].aborted, taken.length, item.state], [true, 2, 'sending']);
  taken[1].answer(201, saved('ref_1'));
  await settle();
  assert.equal(item.state, 'saved');
});

test('no room and no plan are said as that and not sent again, before the first byte and after it', async () => {
  for (const [code, why] of [['storage_full', 'full'], ['no_plan', 'no-plan']] as const) {
    [asked, taken] = [[], []];
    const before = start();
    refusal = { status: 409, body: { ok: false, error: { code } } };
    before.add([file('a', 1), file('b', 1)]);
    await settle();
    assert.deepEqual([before.states(), asked.length, taken.length], [[`a failed ${why}`, `b failed ${why}`], 1, 0]);
    refusal = undefined;
    const after = start();
    after.add([file('c', 1)]);
    await settle();
    taken[0]!.answer(409, { ok: false, error: { code } });
    await settle();
    assert.deepEqual([after.states(), taken.length], [[`c failed ${why}`], 1]);
  }
  // Another conflict, and an answer that is not ours, are what they were.
  const other = start();
  other.add([file('d', 1)]);
  await settle();
  taken.at(-1)!.answer(409, { ok: false, error: { code: 'name_taken' } });
  await settle();
  assert.notEqual(other.seen()[0]?.why, 'full');
});
