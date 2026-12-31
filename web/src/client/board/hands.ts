/** What fingers, mouse and trackpad do to the ground: move it, zoom it, choose on it, and pick a picture up. */
import { across, type Box } from '../../lib/board/layout.ts';
import { isWheel, zoomed } from './camera.ts';
import { startDrag, takeFiles, type Drag } from './drag.ts';
import type { Ground, Placed } from './stage.ts';
import { make } from './tile.ts';

/** A press that moves less than this is a press. */
const STILL = 4;

export function takeHands(ground: Ground, signal: AbortSignal): { drag(): Drag | undefined; letGo(): boolean } {
  const { host, camera } = ground;
  const fingers = new Map<number, { x: number; y: number }>();
  let drag: Drag | undefined;
  /** Ends what the pointer is doing now. */
  let stop: ((done: boolean) => void) | undefined;
  let press: { x: number; y: number; on: Placed | undefined } | undefined;
  /** The press that ends now moved something, so it opens nothing. */
  let moved = false;
  const listen = <K extends keyof HTMLElementEventMap>(type: K, then: (event: HTMLElementEventMap[K]) => void, options: AddEventListenerOptions = {}) => host.addEventListener(type, then, { signal, ...options });

  takeFiles(ground, signal);
  listen('dragstart', (event) => event.preventDefault());

  listen('pointerdown', (event) => {
    if (ground.phone() || event.button !== 0 || (event.target as Element).closest('.board-head, .board-tag')) return;
    const at = ground.point(event);
    fingers.set(event.pointerId, at);
    moved = false;
    if (fingers.size > 1) {
      stop?.(false);
      stop = undefined;
      moved = true;
      return;
    }
    // By the time it has moved, the pointer may be over something else.
    press = { ...at, on: ground.owner(event.target) };
  });

  listen('pointermove', (event) => {
    const was = fingers.get(event.pointerId);
    if (!was) return;
    const at = ground.point(event);
    fingers.set(event.pointerId, at);
    if (fingers.size === 2) {
      const other = [...fingers].find(([id]) => id !== event.pointerId)![1];
      const [x, y] = [(at.x + other.x) / 2, (at.y + other.y) / 2];
      const apart = (point: typeof at) => Math.max(1, Math.hypot(point.x - other.x, point.y - other.y));
      ground.leave();
      camera.go(zoomed({ ...camera.to, x: camera.to.x + (at.x - was.x) / 2, y: camera.to.y + (at.y - was.y) / 2 }, apart(at) / apart(was), x, y, ground.smallest()));
      return;
    }
    if (!press || fingers.size > 1) return;
    if (!moved) {
      if (Math.hypot(at.x - press.x, at.y - press.y) < STILL) return;
      moved = true;
      host.setPointerCapture(event.pointerId);
      begin(event, press);
    }
    if (drag) drag.move(at.x, at.y, event.altKey);
    else if (frame) stretch(at);
    else ground.pan(at.x - was.x, at.y - was.y);
  });

  function begin(event: PointerEvent, from: NonNullable<typeof press>) {
    const item = from.on;
    ground.quiet();
    // A finger moves the ground, also on a picture: on a tablet nearly everything is one.
    if (item && event.pointerType !== 'touch' && ground.view().busy?.get(item.tile.file.referenceId) === undefined) {
      drag = startDrag(ground, item, from, () => (drag = undefined));
      stop = (done) => drag?.end(done);
    } else if (event.shiftKey && !item) {
      frame = { el: make('div', 'board-frame'), from, before: new Map(ground.chosen) };
      host.append(frame.el);
      stop = (done) => {
        frame?.el.remove();
        if (frame && !done) ground.choose(frame.before);
        frame = undefined;
      };
    } else {
      host.classList.add('board-panning');
      stop = () => host.classList.remove('board-panning');
    }
  }

  let frame: { el: HTMLElement; from: { x: number; y: number }; before: Map<string, string> } | undefined;
  function stretch(at: { x: number; y: number }) {
    const { el, from, before } = frame!;
    const [x, y, w, h] = [Math.min(at.x, from.x), Math.min(at.y, from.y), Math.abs(at.x - from.x), Math.abs(at.y - from.y)];
    el.style.transform = `translate(${x}px,${y}px)`;
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    const k = camera.at.k;
    const box: Box = { x: (x - camera.at.x) / k, y: (y - camera.at.y) / k, w: w / k, h: h / k };
    const caught = ground.placed().filter((item) => across(item.tile, box) && !before.has(item.id));
    // One that it catches in two areas counts for the one with more of them, or for the first.
    const many = new Map<string, number>();
    for (const key of [...before.values(), ...caught.map((item) => item.area.group.key)]) many.set(key, (many.get(key) ?? 0) + 1);
    const chosen = new Map(before);
    for (const { id, area: { group } } of caught) {
      const other = chosen.get(id);
      if (other === undefined || many.get(group.key)! > many.get(other)!) chosen.set(id, group.key);
    }
    ground.choose(chosen);
  }

  const lift = (done: boolean) => (event: PointerEvent) => {
    if (!fingers.delete(event.pointerId)) return;
    press = undefined;
    stop?.(done);
    stop = undefined;
  };
  listen('pointerup', lift(true));
  listen('pointercancel', lift(false));

  // After the pointer has moved something the browser still says that there was a press.
  listen(
    'click',
    (event) => {
      if (!moved) return;
      moved = false;
      event.stopImmediatePropagation();
      event.preventDefault();
    },
    { capture: true },
  );
  listen('dblclick', (event) => !ground.phone() && !(event.target as Element).closest('.board-file, .board-head, .board-tag') && ground.fit());

  let wheel = { mouse: false, last: 0 };
  listen(
    'wheel',
    (event) => {
      if (ground.phone()) return;
      event.preventDefault();
      // What began as two fingers stays that, however fast they get.
      if (event.timeStamp - wheel.last > 220) wheel.mouse = isWheel(event);
      wheel.last = event.timeStamp;
      const { x, y } = ground.point(event);
      const lines = event.deltaMode === 0 ? 1 : 33;
      if (event.ctrlKey || event.metaKey || (wheel.mouse && !event.shiftKey)) {
        ground.leave();
        const step = Math.max(-60, Math.min(60, event.deltaY * lines));
        camera.go(zoomed(camera.to, Math.exp(-step * (wheel.mouse ? 0.004 : 0.011)), x, y, ground.smallest()), wheel.mouse ? 160 : 0);
      } else if (event.shiftKey && event.deltaX === 0) ground.pan(-event.deltaY * lines, 0);
      else ground.pan(-event.deltaX * lines, -event.deltaY * lines);
    },
    { passive: false },
  );
  // Safari tells of two fingers on a trackpad this way, and would zoom the whole page.
  let scale = 1;
  for (const type of ['gesturestart', 'gesturechange', 'gestureend'])
    host.addEventListener(
      type,
      (event) => {
        if (ground.phone() || fingers.size > 0) return;
        event.preventDefault();
        const now = event as MouseEvent & { scale: number };
        const { x, y } = ground.point(now);
        if (type === 'gesturechange') {
          ground.leave();
          camera.go(zoomed(camera.to, now.scale / scale, x, y, ground.smallest()));
        }
        scale = type === 'gesturechange' ? now.scale : 1;
      },
      { signal },
    );

  for (const type of ['keydown', 'keyup'] as const)
    document.addEventListener(
      type,
      (event) => {
        if (!drag || event.key !== 'Alt') return;
        // Otherwise the browser's menu takes the keyboard.
        event.preventDefault();
        drag.alt(type === 'keydown');
      },
      { signal },
    );

  return {
    drag: () => drag,
    /** Whether there was something to let go of. The press goes on until the finger is up, without doing anything. */
    letGo() {
      if (!stop) return false;
      stop(false);
      stop = undefined;
      press = undefined;
      return true;
    },
  };
}
