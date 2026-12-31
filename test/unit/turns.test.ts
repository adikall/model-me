import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTurns } from '../../src/turns.ts';

const gate = () => {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};
const settle = () => new Promise<void>((resolve) => { setImmediate(resolve); });

test('work with the same key runs one after the other, in the order it came', async () => {
  const turns = createTurns();
  const first = gate();
  const done: string[] = [];
  const a = turns.take('one', async () => { await first.opened; done.push('a'); return 'a'; });
  const b = turns.take('one', () => { done.push('b'); return Promise.resolve('b'); });
  const c = turns.take('one', () => { done.push('c'); return Promise.resolve('c'); });
  await settle();
  assert.deepEqual(done, []);
  first.open();
  assert.deepEqual(await Promise.all([a, b, c]), ['a', 'b', 'c']);
  assert.deepEqual(done, ['a', 'b', 'c']);
});

test('work with another key does not wait', async () => {
  const turns = createTurns();
  const first = gate();
  const held = turns.take('one', () => first.opened);
  assert.equal(await turns.take('two', () => Promise.resolve('through')), 'through');
  first.open();
  await held;
});

test('work that fails tells its own caller and does not hold up the next', async () => {
  const turns = createTurns();
  const failed = turns.take('one', () => Promise.reject(new Error('no')));
  const next = turns.take('one', () => Promise.resolve('next'));
  await assert.rejects(failed, /no/);
  assert.equal(await next, 'next');
});

test('nothing is remembered once the last one is done', async () => {
  const turns = createTurns();
  await Promise.allSettled([turns.take('one', () => Promise.resolve()), turns.take('one', () => Promise.reject(new Error('no'))), turns.take('two', () => Promise.resolve())]);
  await settle();
  assert.equal(turns.size(), 0);
});
