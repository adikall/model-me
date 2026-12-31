/** Where the ground is on the screen: moved by x and y, and k times as large. Every way of moving about ends here. */
export interface Place {
  x: number;
  y: number;
  k: number;
}
export interface Camera {
  readonly at: Place;
  /** Where a glide ends, or where it is. */
  readonly to: Place;
  go(to: Place, ms?: number): void;
}

export const LARGEST = 4;
const ease = (t: number) => 1 - (1 - t) ** 3.4;

/** `bound` keeps a place where something can be seen. `draw` is called at most once a frame, and `still` a moment after the last. */
export function createCamera(bound: (to: Place) => Place, draw: () => void, still: () => void): Camera & { stop(): void } {
  let at: Place = { x: 0, y: 0, k: 1 };
  let to = at;
  let from = at;
  let begun = 0;
  let length = 0;
  let frame = 0;
  let rest: ReturnType<typeof setTimeout> | undefined;

  function step(now: number) {
    frame = 0;
    const part = length > 0 ? Math.min(1, Math.max(0, now - begun) / length) : 1;
    const e = ease(part);
    // All three move alike, so a point that stands still at both ends, such as the one under the pointer, stands still on the way.
    at = part === 1 ? to : { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, k: from.k + (to.k - from.k) * e };
    draw();
    if (part < 1) frame = requestAnimationFrame(step);
    else {
      clearTimeout(rest);
      rest = setTimeout(still, 140);
    }
  }
  return {
    get at() {
      return at;
    },
    get to() {
      return to;
    },
    go(next, ms = 0) {
      clearTimeout(rest);
      from = at;
      to = bound(next);
      length = ms;
      begun = performance.now();
      if (!frame) frame = requestAnimationFrame(step);
    },
    stop() {
      cancelAnimationFrame(frame);
      clearTimeout(rest);
      frame = 0;
    },
  };
}

/** The same ground, `factor` times as large, with the point under (x, y) where it was. */
export const zoomed = (from: Place, factor: number, x: number, y: number, smallest: number): Place => {
  const k = Math.min(LARGEST, Math.max(smallest, from.k * factor));
  return { k, x: x - ((x - from.x) * k) / from.k, y: y - ((y - from.y) * k) / from.k };
};

/**
 * Whether a wheel event comes from a mouse and not from two fingers. A trackpad begins with small steps and reports three times as
 * many units as pixels; a wheel moves in notches of 120 units. Asked only of the first event of a movement.
 */
export function isWheel(event: WheelEvent): boolean {
  if (event.deltaMode !== 0) return true;
  if (event.deltaX !== 0) return false;
  if (Math.abs(event.deltaY) >= 100) return true;
  const units = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY ?? 0;
  if (units !== 0 && Math.abs(units + 3 * event.deltaY) < 1) return false;
  return (units !== 0 && units % 120 === 0) || Math.abs(event.deltaY) >= 50;
}
