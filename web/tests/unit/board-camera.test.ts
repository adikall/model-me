import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWheel, zoomed } from '../../src/client/board/camera.ts';

const event = (deltaY: number, wheelDeltaY: number | undefined, over: object = {}) => ({ deltaX: 0, deltaY, deltaMode: 0, wheelDeltaY, ...over }) as unknown as WheelEvent;
test('a mouse wheel is told apart from two fingers on a trackpad', () => {
  assert.equal(isWheel(event(100, -120)), true, 'Chrome on Windows');
  assert.equal(isWheel(event(4.000244140625, -120)), true, 'Chrome on a Mac, a slow notch');
  assert.equal(isWheel(event(3, undefined, { deltaMode: 1 })), true, 'Firefox, in lines');
  assert.equal(isWheel(event(120, undefined)), true);
  assert.equal(isWheel(event(2, -6)), false, 'two fingers');
  assert.equal(isWheel(event(40, -120)), false, 'two fingers that come to 120 units');
  assert.equal(isWheel(event(120, -360, { deltaX: 3 })), false);
});
test('what is under the pointer stays there, and the zoom has an end on both sides', () => {
  const from = { x: 40, y: -300, k: 0.8 };
  for (const factor of [1.3, 0.7, 100, 0.001]) {
    const to = zoomed(from, factor, 500, 400, 0.2);
    assert.ok(Math.abs((500 - to.x) / to.k - (500 - from.x) / from.k) < 1e-9);
    assert.ok(Math.abs((400 - to.y) / to.k - (400 - from.y) / from.k) < 1e-9);
    assert.ok(to.k >= 0.2 && to.k <= 4);
  }
});
