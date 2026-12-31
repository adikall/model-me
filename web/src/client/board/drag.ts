/** Pictures in the hand: they follow the pointer, the area under it says what would happen, and letting go says it to the page. */
import { moveTo, type Group } from '../../lib/board/groups.ts';
import type { Area } from '../../lib/board/layout.ts';
import type { Ground, Placed } from './stage.ts';
import { make, type Shown } from './tile.ts';

/** More of them than this cannot be told apart in a hand. The others wait where they are. */
const IN_HAND = 7;
/** So near the edge the view moves along. */
const EDGE = 56;

export interface Drag {
  move(x: number, y: number, alt: boolean): void;
  alt(held: boolean): void;
  /** The files or the areas are different now. */
  changed(): void;
  end(drop: boolean): void;
}

export function startDrag(ground: Ground, pressed: Placed, at: { x: number; y: number }, done: () => void): Drag {
  const { host, camera, options, loose } = ground;
  // Whoever takes it up in another area than it was chosen in means that one.
  if (ground.chosen.has(pressed.id)) ground.choose(new Map([...ground.chosen, [pressed.id, pressed.area.group.key]]));
  const chosen: { has(id: string): boolean; size: number } = ground.chosen.has(pressed.id) ? ground.chosen : new Set([pressed.id]);
  /** Kept, because what somebody else does meanwhile must not say which area a file leaves. */
  const takenFrom = new Map(ground.chosen.has(pressed.id) ? ground.chosen : [[pressed.id, pressed.area.group.key]]);
  const others = ground.placed().filter((item, i, all) => item.shown && item.id !== pressed.id && chosen.has(item.id) && all.findIndex((other) => other.id === item.id && other.shown) === i);
  const begin = performance.now();
  const on = (item: Placed) => {
    const { x, y, k } = camera.at;
    return { x: x + item.tile.x * k, y: y + item.tile.y * k, h: item.tile.h * k };
  };
  let hand = [pressed, ...others].slice(0, IN_HAND).map((item) => ({ shown: item.shown!, shape: item.tile.w / item.tile.h, from: on(item) }));
  const start = hand[0].from;
  const height = Math.min(170, Math.max(64, start.h));
  const grip = { x: (at.x - start.x) / start.h, y: (at.y - start.y) / start.h };
  let point = { ...at, alt: false };
  let from = pressed.area.group;
  let target: { area: Area; how: 'move' | 'add' } | undefined;
  let asked = '';
  let frame = 0;

  const sign = make('div', 'board-sign');
  host.append(sign);
  host.classList.add('board-dragging');
  hand.forEach(({ shown }, i) => {
    loose.add(shown);
    shown.el.classList.remove('board-fly');
    shown.el.classList.add('board-held');
    shown.el.style.zIndex = String(IN_HAND + 1 - i);
  });
  for (const item of ground.placed()) if (item.shown && chosen.has(item.id) && !loose.has(item.shown)) item.shown.el.classList.add('board-waiting');
  if (chosen.size > 1) hand[0].shown.button.append(make('span', 'board-many', String(chosen.size)));
  const files = () => ground.view().files.filter((file) => chosen.has(ground.idOf(file)));

  function tick() {
    const { width, height: tall } = ground.size();
    const push = (value: number, most: number) => (value < EDGE ? EDGE - value : value > most - EDGE ? most - EDGE - value : 0) * 0.22;
    const [dx, dy] = [push(point.x, width), push(point.y, tall)];
    // Only once it has left the place where it was picked up: that may be at the edge itself.
    if ((dx !== 0 || dy !== 0) && performance.now() - begin > 350) ground.pan(dx, dy);
    const { x, y, k } = camera.at;
    const part = 1 - (1 - Math.min(1, (performance.now() - begin) / 180)) ** 3;
    hand.forEach(({ shown, shape, from: was }, i) => {
      const h = was.h + (height - was.h) * part;
      const goal = { x: point.x - grip.x * height + i * 7, y: point.y - grip.y * height + i * 5 };
      const [left, top] = [was.x + (goal.x - was.x) * part, was.y + (goal.y - was.y) * part];
      shown.el.style.transform = `translate(${(left - x) / k}px,${(top - y) / k}px) scale(${h / k / ground.plan().row}) rotate(${(i % 2 ? -1 : 1) * Math.min(i, 3) * 1.5 * part}deg)`;
      shown.el.style.width = `${shape * ground.plan().row}px`;
    });
    look();
    sign.style.transform = `translate(${Math.min(point.x + 16, width - sign.textContent!.length * 8 - 40)}px,${Math.min(point.y + 20, tall - 44)}px)`;
    frame = requestAnimationFrame(tick);
  }

  /** What letting go here would do. The page asks the same rule, so no area promises what then does not happen. */
  function look() {
    const area = ground.areaAt(point.x, point.y);
    const how = point.alt ? 'add' : 'move';
    const question = area ? `${how} ${area.group.key}` : '';
    if (question === asked) return;
    asked = question;
    const { board, sort } = ground.view();
    target = area && moveTo(board, files(), sort, from, area.group, how) ? { area, how } : undefined;
    ground.light(target?.area);
    const adds = how === 'add' && (sort.by === 'character' || sort.by === 'project');
    sign.textContent = target ? `${adds ? 'Add' : 'Move'} to ${target.area.group.name}` : '';
  }

  tick();
  return {
    move(x, y, alt) {
      point = { x, y, alt };
    },
    alt(held) {
      point = { ...point, alt: held };
    },
    changed() {
      asked = '?';
      from = ground.plan().areas.find((area) => area.group.key === from.key)?.group ?? from;
      hand = hand.filter(({ shown }) => loose.has(shown));
      if (hand.length === 0) this.end(false);
    },
    end(drop) {
      if (drop) look();
      cancelAnimationFrame(frame);
      ground.light(undefined);
      sign.remove();
      host.classList.remove('board-dragging');
      for (const el of host.querySelectorAll('.board-waiting')) el.classList.remove('board-waiting');
      for (const el of host.querySelectorAll('.board-many')) el.remove();
      done();
      // The page answers with show(), and what is in the hand flies from here to where it then belongs. What is still in it flies back.
      if (drop && target) options.onMove(files(), from, target.area.group, target.how, new Map(files().map((file) => [file.referenceId, takenFrom.get(ground.idOf(file))!])));
      ground.land();
    },
  };
}

/** Files from the computer over the board. */
export function takeFiles(ground: Ground, signal: AbortSignal): void {
  const { host, options } = ground;
  const sign = make('div', 'board-sign');
  let group: Group | null = null;
  const carries = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false;
  const over = () => {
    ground.light(undefined);
    sign.remove();
    host.classList.remove('board-taking');
  };
  host.addEventListener(
    'dragover',
    (event) => {
      if (!carries(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = 'copy';
      const { x, y } = ground.point(event);
      const area = ground.areaAt(x, y);
      const takes = area?.group.takes && area.group.kind === 'named' ? area : undefined;
      group = takes?.group ?? null;
      ground.light(takes);
      host.classList.add('board-taking');
      if (!sign.isConnected) host.append(sign);
      sign.textContent = `Add to ${group?.name ?? 'New'}`;
      sign.style.transform = `translate(${x + 16}px,${y + 20}px)`;
    },
    { signal },
  );
  host.addEventListener('dragleave', (event) => !host.contains(event.relatedTarget as Node | null) && over(), { signal });
  host.addEventListener(
    'drop',
    (event) => {
      if (!carries(event)) return;
      event.preventDefault();
      over();
      const files = [...event.dataTransfer!.files];
      if (files.length > 0) options.onDropFiles(files, group);
    },
    { signal },
  );
}
