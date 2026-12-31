import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { createStills, stillOf } from '../../src/client/files/still.ts';

/** A browser that plays one made-up video: `light` says how bright it is at a time. */
interface Clip { width: number; height: number; duration: number; light(at: number): number; plays: boolean; webp: boolean }
let clip: Clip;
let seeks: number[];
let sources: string[];
let revoked: string[];
let put: { url: string; type: string }[];
const real = { fetch: globalThis.fetch, create: URL.createObjectURL, revoke: URL.revokeObjectURL };

class FakeVideo extends EventTarget {
  muted = false;
  playsInline = false;
  preload = '';
  get videoWidth() { return clip.width; }
  get videoHeight() { return clip.height; }
  get duration() { return clip.duration; }
  #at = 0;
  set src(address: string) { sources.push(address); setTimeout(() => this.dispatchEvent(new Event(clip.plays ? 'loadeddata' : 'error'))); }
  get currentTime() { return this.#at; }
  set currentTime(at: number) { this.#at = at; seeks.push(at); setTimeout(() => this.dispatchEvent(new Event('seeked'))); }
  removeAttribute() {}
  load() {}
}
class FakeCanvas {
  width = 0;
  height = 0;
  #light = 0;
  getContext() {
    return {
      drawImage: (video: FakeVideo) => { this.#light = clip.light(video.currentTime); },
      getImageData: () => ({ data: new Uint8Array(this.width * this.height * 4).fill(this.#light) }),
    };
  }
  toBlob(done: (blob: Blob) => void, type: string) { done(new Blob([`${this.width}x${this.height} ${this.#light}`], { type: type === 'image/webp' && !clip.webp ? 'image/png' : type })); }
}
beforeEach(() => {
  clip = { width: 3840, height: 2160, duration: 20, light: () => 100, plays: true, webp: true };
  [seeks, sources, revoked, put] = [[], [], [], []];
  Object.assign(globalThis, { document: { createElement: (name: string) => (name === 'video' ? new FakeVideo() : new FakeCanvas()) } });
  URL.createObjectURL = () => 'blob:here';
  URL.revokeObjectURL = (address) => { revoked.push(address); };
  globalThis.fetch = async (url, init) => {
    put.push({ url: String(url), type: new Headers(init?.headers).get('content-type') ?? '' });
    return new Response(null, { status: 204 });
  };
});
afterEach(() => {
  Reflect.deleteProperty(globalThis, 'document');
  [globalThis.fetch, URL.createObjectURL, URL.revokeObjectURL] = [real.fetch, real.create, real.revoke];
});
const until = async (done: () => boolean) => { while (!done()) await new Promise((resolve) => setTimeout(resolve, 1)); };

test('one frame a little after the start, at most 1600 pixels each way', async () => {
  const still = await stillOf(new File(['x'], 'a.mp4'));
  assert.deepEqual([still?.type, await still?.text(), seeks, sources, revoked], ['image/webp', '1600x900 100', [1], ['blob:here'], ['blob:here']]);
  Object.assign(clip, { width: 90, height: 160, duration: 0.5 });
  assert.equal(await (await stillOf('/v1/x'))?.text(), '90x160 100', 'not enlarged');
  assert.deepEqual([seeks[1], revoked.length], [0.05, 1]);
});

test('a video that fades in is looked at further on, and of one that is dark all through the lightest frame is taken', async () => {
  clip.light = (at) => (at < 6 ? 0 : 90);
  assert.equal(await (await stillOf('/v1/x'))?.text(), '1600x900 90');
  assert.deepEqual(seeks, [1, 5, 10]);
  seeks = [];
  clip.light = (at) => (at === 5 ? 9 : 2);
  assert.equal(await (await stillOf('/v1/x'))?.text(), '1600x900 9');
  assert.deepEqual(seeks, [1, 5, 10, 15, 5]);
});

test('a recording without a length, a browser without WebP, and one that cannot play it', async () => {
  Object.assign(clip, { duration: Infinity, webp: false });
  assert.equal((await stillOf('/v1/x'))?.type, 'image/jpeg');
  assert.ok(seeks.every(Number.isFinite));
  clip.plays = false;
  assert.equal(await stillOf('/v1/x'), null);
  Object.assign(clip, { plays: true, width: 0, height: 0 });
  assert.equal(await stillOf('/v1/x'), null, 'sound only');
});

test('each video once in a visit, one after the other, and a failure holds up none', { timeout: 10_000 }, async () => {
  const made: string[] = [];
  const stills = createStills({ workspaceId: 'wsp_1', onMade: (id) => made.push(id) });
  stills.want('ref_1', '/one');
  stills.want('ref_1', '/one');
  stills.want('ref_2', new File(['x'], 'b.mov'));
  stills.want('ref_3', '/three');
  await until(() => made.length === 3);
  assert.deepEqual(sources, ['/one', 'blob:here', '/three']);
  assert.deepEqual(put.map((item) => item.url), ['ref_1', 'ref_2', 'ref_3'].map((id) => `/v1/workspaces/wsp_1/files/${id}/still`));
  assert.deepEqual([made, put[0].type], [['ref_1', 'ref_2', 'ref_3'], 'image/webp']);
  const answers = [() => Promise.reject(new TypeError('offline')), async () => new Response(null, { status: 404 }), async () => new Response(null, { status: 204 })];
  globalThis.fetch = () => (answers.shift() as () => Promise<Response>)();
  for (const id of ['ref_4', 'ref_5', 'ref_6']) stills.want(id, `/${id}`);
  await until(() => made.length === 4);
  assert.equal(made[3], 'ref_6');
});
