import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import type pg from 'pg';
import { asProbe, asStart, createLooks, watchUse } from '../../src/looks.ts';

/** When the service looks for what is to be done (decision 0033). Time passes by hand. */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
let passed = 0;
beforeEach(() => {
  passed = 0;
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  mock.method(performance, 'now', () => passed);
});
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });
const settle = async (): Promise<void> => { for (let n = 0; n < 10; n += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const pass = async (ms: number): Promise<void> => {
  for (let left = ms; left > 0; left -= MINUTE) {
    const step = Math.min(left, MINUTE);
    passed += step;
    mock.timers.tick(step);
    await settle();
  }
};

test('nothing waiting: once at the start and once an hour, and each time it is said that it is that one', async () => {
  const looks = createLooks(HOUR);
  const hourly: boolean[] = [];
  looks.add(MINUTE, (first) => { hourly.push(first); return Promise.resolve(null); });
  looks.start();
  await settle();
  assert.deepEqual(hourly, [true]);
  await pass(HOUR - MINUTE);
  assert.equal(hourly.length, 1);
  await pass(2 * HOUR + MINUTE);
  assert.deepEqual(hourly, [true, true, true, true]);
  looks.stop();
  await pass(3 * HOUR);
  assert.equal(hourly.length, 4);
});

test('a known time wakes it then, one that is further away than the hour is found again by the hourly look', async () => {
  const looks = createLooks(HOUR);
  const at: number[] = [];
  const due = 100 * MINUTE;
  looks.add(MINUTE, () => { at.push(passed / MINUTE); return Promise.resolve(passed >= due ? null : due - passed); });
  looks.start();
  await settle();
  await pass(170 * MINUTE);
  assert.deepEqual(at, [0, 60, 100, 120]);
});

test('unfinished or failed: again after its pace, not sooner, for as long as that is so', async () => {
  const looks = createLooks(HOUR);
  const at: number[] = [];
  looks.add(5 * MINUTE, () => { at.push(passed / MINUTE); return at.length === 1 ? Promise.reject(new Error('away')) : Promise.resolve(at.length < 4 ? 0 : null); });
  looks.start();
  await settle();
  await pass(40 * MINUTE);
  assert.deepEqual(at, [0, 5, 10, 15]);
});

test('used by somebody: within a minute, once for all of them, and what a look asks itself does not count', async () => {
  const looks = createLooks(HOUR);
  const pool = { connect: () => Promise.resolve({}), on: () => undefined } as unknown as pg.Pool;
  const { lastAsked } = watchUse(pool, looks.used);
  let count = 0;
  looks.add(MINUTE, async () => { count += 1; await pool.connect(); return null; });
  looks.start();
  await settle();
  await pass(20 * MINUTE);
  assert.equal(count, 1);
  for (let n = 0; n < 5; n += 1) await pool.connect();
  assert.equal(lastAsked(), 20 * MINUTE);
  assert.equal(count, 1);
  await pass(MINUTE);
  assert.equal(count, 2);
  await pass(10 * MINUTE);
  assert.equal(count, 2);
  const before = lastAsked();
  await asProbe(() => pool.connect());
  await pass(5 * MINUTE);
  assert.deepEqual([count, lastAsked()], [2, before], 'whoever only asks whether it is there wakes nothing');
});

test('a visit soon after a look: once more a minute after the visit, and then not before the hourly one', async () => {
  const looks = createLooks(HOUR);
  const at: Record<string, number[]> = { quick: [], slow: [], hourly: [] };
  for (const [name, pace] of [['quick', MINUTE], ['slow', 5 * MINUTE], ['hourly', HOUR]] as const) looks.add(pace, () => { at[name]?.push(passed / MINUTE); return Promise.resolve(null); });
  looks.start();
  await settle();
  await pass(MINUTE);
  looks.used();
  await pass(63 * MINUTE);
  // Four minutes after the hourly one.
  looks.used();
  await pass(30_000);
  looks.used();
  await pass(30_000);
  await pass(50 * MINUTE);
  assert.deepEqual(at, { quick: [0, 2, 60, 65], slow: [0, 2, 60, 65], hourly: [0, 60] }, 'what is wanted once an hour is not wanted more often because somebody came');
});

test('a visit does not hurry what is unfinished, and does not lose a time that is known', async () => {
  const looks = createLooks(HOUR);
  const at: Record<string, number[]> = { unfinished: [], known: [] };
  looks.add(5 * MINUTE, () => { at.unfinished?.push(passed / MINUTE); return Promise.resolve(passed < 10 * MINUTE ? 0 : null); });
  looks.add(5 * MINUTE, () => { at.known?.push(passed / MINUTE); return Promise.resolve(passed < 30 * MINUTE ? 30 * MINUTE - passed : null); });
  looks.start();
  await settle();
  for (let n = 0; n < 3; n += 1) {
    await pass(MINUTE);
    looks.used();
  }
  await pass(50 * MINUTE);
  assert.deepEqual(at, { unfinished: [0, 5, 10], known: [0, 2, 3, 4, 30] });
});

test('starting is no visit, however long what it began goes on', async () => {
  const looks = createLooks(HOUR);
  const pool = { connect: () => Promise.resolve({}), on: () => undefined } as unknown as pg.Pool;
  watchUse(pool, looks.used);
  let count = 0;
  looks.add(MINUTE, () => { count += 1; return Promise.resolve(null); });
  await pool.connect();
  let go = (): void => undefined;
  const begun = asStart(async () => {
    await new Promise<void>((resolve) => { go = resolve; });
    await pool.connect();
  });
  looks.start();
  await settle();
  go();
  await begun;
  await pass(50 * MINUTE);
  assert.equal(count, 1);
});

test('called while it is going on: once more after it, never two at a time', async () => {
  const looks = createLooks(HOUR);
  let [running, most, count] = [0, 0, 0];
  const ends: (() => void)[] = [];
  const look = looks.add(MINUTE, async () => {
    count += 1;
    running += 1;
    most = Math.max(most, running);
    await new Promise<void>((resolve) => { ends.push(resolve); });
    running -= 1;
    return null;
  });
  look.now();
  look.now();
  look.now();
  ends.shift()?.();
  await settle();
  assert.deepEqual([count, most], [2, 1]);
  // Something that turned up meanwhile is not lost either.
  look.soon();
  ends.shift()?.();
  await settle();
  assert.equal(look.running, undefined);
  await pass(MINUTE);
  assert.equal(count, 3);
});
