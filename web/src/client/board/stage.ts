/**
 * The canvas of the board: areas with files in them. It knows nothing of the server: it is given files and draws them, and it
 * says what the person did.
 *
 * Every picture is an element, because that brings copying, reading aloud, video and the browser's own menu. With 2,000 of them in
 * view, moving and zooming still take one transform for each frame. What is not near the view is not in the document.
 */
import { groupsOf, isNew, type Group, type SortBy } from '../../lib/board/groups.ts';
import { across, anew, arrange, crowded, FACES, NAME, neighbour, rearrange, scaleTo, stack, WORTH, type Area, type Box, type Direction, type Plan, type Tile } from '../../lib/board/layout.ts';
import type { Board, BoardFile, PictureSize } from '../../lib/board/model.ts';
import { readable, shortened } from '../../lib/board/words.ts';
import { createCamera, zoomed, type Camera, type Place } from './camera.ts';
import { takeHands } from './hands.ts';
import { createPictures } from './pictures.ts';
import { createTile, dress, make, move, type Shown } from './tile.ts';

export interface View {
  board: Board;
  files: BoardFile[];
  sort: SortBy;
  /** For a file that was just uploaded: its new id → the id it was shown under until then, so that it keeps its place. */
  keys?: Map<string, string>;
  /** 0 to 1 while it is being sent. */
  busy?: Map<string, number | 'failed'>;
  /** A control of the page beside the name of this area. The stage puts it there and moves it along with the name, and the area is wide enough for both. */
  beside?: { key: string; element: HTMLElement };
}

export interface StageOptions {
  /**
   * Its padding is the room that the page's own bars take: nothing stands under them when everything is in view. Below 700 pixels of
   * width it becomes as high as what is in it, and the page scrolls. There --board-top is the height of a bar that stays at the top.
   */
  host: HTMLElement;
  /** Null: there is none, and the tile stays its colour. */
  picture(file: BoardFile, size: PictureSize): string | null;
  play(file: BoardFile): string | null;
  onOpen(file: BoardFile, group: Group): void;
  /**
   * Dropped on an area that takes it. The page asks moveTo() what that means and calls show() before it returns, so that the picture flies
   * on from the hand. `areas`: for each referenceId the key of the area it was in when it was taken up.
   */
  onMove(files: BoardFile[], from: Group, to: Group, how: 'move' | 'add', areas: Map<string, string>): void;
  /** Files from the computer. Null: dropped on the ground. */
  onDropFiles(files: File[], group: Group | null): void;
  /** The page puts their names on the clipboard. False when that failed; then the button shows no check mark. */
  onCopy(files: BoardFile[]): void | Promise<boolean>;
  /**
   * What the person has chosen now, and for each referenceId the key of the area it was chosen in: a file can stand in several. Called
   * too when one of them has come to stand elsewhere. Not called for select().
   */
  onSelect(files: BoardFile[], areas: Map<string, string>): void;
  onZoom(zoom: number): void;
  /** What came into view, at most a few times a second. */
  onSeen(files: BoardFile[]): void;
}

export interface Stage {
  /** The only way in. It finds out what is different and moves what moved. */
  show(view: View): void;
  /** How far a file on its way is, from 0 to 1. Only the bar on its picture moves: nothing is laid out or drawn for it. The next show() says it anew. */
  progress(referenceId: string, part: number): void;
  /** Everything, or the area with this key. */
  fit(group?: string): void;
  zoomBy(factor: number): void;
  select(ids: string[]): void;
  focus(id: string): void;
  /** Where a file is on the screen, or null when it is not in view. */
  rectOf(id: string): DOMRect | null;
  destroy(): void;
}

/** A file in an area. One with two characters is placed twice. */
export interface Placed {
  id: string;
  area: Area;
  tile: Tile;
  /** Its number in the area, from 0. */
  n: number;
  /** Its element, while it is near the view. */
  shown?: Shown;
}

/** What hands and drags need of the stage. */
export interface Ground {
  host: HTMLElement;
  options: StageOptions;
  camera: Camera;
  /** The id of each, and the key of the area it was chosen in. */
  chosen: Map<string, string>;
  /** What is in the hand, and not where it belongs. */
  loose: Set<Shown>;
  view(): View;
  plan(): Plan;
  placed(): Placed[];
  phone(): boolean;
  size(): { width: number; height: number };
  smallest(): number;
  idOf(file: BoardFile): string;
  point(event: { clientX: number; clientY: number }): { x: number; y: number };
  owner(target: EventTarget | null): Placed | undefined;
  areaAt(x: number, y: number): Area | undefined;
  light(area: Area | undefined): void;
  pan(dx: number, dy: number): void;
  /** The person goes their own way: from now on nothing else moves the view. */
  leave(): void;
  fit(): void;
  /** Takes away what belongs to the picture under the pointer: its name and its film. */
  quiet(): void;
  choose(ids: Map<string, string>): void;
  land(): void;
}

const PHONE = 700;
/** Up to this many files the first view shows everything. */
const ALL = 150;
const CLOSEST = 1.6;
/** Around the view, in pixels of the screen, tiles are there already. */
const MARGIN = 320;
/** More than this do not fly at once: every one is a layer of its own for the browser. The others are there at once. */
const FLYING = 240;
const FLIGHT = 450;
const SPREAD = 180;
/** Among very many areas one has a name on the screen where there are so many pixels for it. In fewer nobody could read it. */
const LEGIBLE = 56;
/** For what nobody sees yet there are so many milliseconds in a frame. */
const PIECE = 5;
/** Once nothing has come for so many milliseconds, a tenth is enough to arrange everything anew: then it ends as if the page were loaded again. */
const QUIET = 5000;
const TENTH = 1.1;

interface Label {
  area: Area;
  box: HTMLElement;
  head: HTMLElement;
  button: HTMLButtonElement;
  width: number;
}

export function createStage(options: StageOptions): Stage {
  const { host } = options;
  const over = new AbortController();
  const { signal } = over;
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const world = make('div', 'board-world');
  /**
   * White under very many areas. The browser joins what lies together into one layer, but not across much empty ground, and looks for the
   * pieces anew in every frame: with 1,000 areas that took 70 milliseconds, and on a floor under all of them 17.
   */
  const floor = make('div', 'board-floor');
  const labels = make('div', 'board-names');
  const tag = make('div', 'board-tag');
  host.classList.add('board');
  world.append(floor);
  host.append(labels, world, tag);

  let view: View | undefined;
  let plan: Plan | undefined;
  let placed: Placed[] = [];
  let size = { width: 0, height: 0, left: 0, top: 0, bar: 0, inset: { left: 0, top: 0, right: 0, bottom: 0 } };
  let phone = false;
  /** What the view shows, until the person goes their own way: everything, the beginning, or the area with this key. */
  let where: { all: true } | { start: true } | { area: string } | undefined;
  /** The file the arrow keys go on from. */
  let current: string | undefined;
  let flying = 0;
  let chosen = new Map<string, string>();
  const loose = new Set<Shown>();
  const owners = new WeakMap<Element, Placed>();
  /** The ground of each area. Among very many, only of those near the view, like the tiles. */
  const areas = new Map<string, { el: HTMLElement; area: Area }>();
  /**
   * `head` holds the name and what stands beside it, and is what moves. `width` is that of the name. Every area gets one, for Tab and for
   * whoever listens: among very many those in view at once, and the others little by little.
   */
  const names = new Map<string, Label>();
  const sent = new Map<string, number>();
  const pictures = createPictures(options.picture, () => soon());
  const idOf = (file: BoardFile) => view?.keys?.get(file.referenceId) ?? file.referenceId;

  // ── The view ──────────────────────────────────────────────────────────────────────────────
  const room = () => ({ w: Math.max(80, size.width - size.inset.left - size.inset.right), h: Math.max(80, size.height - size.inset.top - size.inset.bottom) });
  const smallest = () => (plan && plan.box.w > 0 ? Math.min(0.5, scaleTo(plan.box, room()) * 0.8) : 0.5);
  const camera = createCamera(bound, draw, still);

  /** However far somebody goes, a piece of the board stays in view. */
  function bound(to: Place): Place {
    if (!plan || phone) return to;
    const { x, y, w, h } = plan.box;
    const between = (value: number, least: number, most: number) => Math.min(Math.max(value, least), most);
    const [side, top] = [Math.min(120, w * to.k), Math.min(120, h * to.k)];
    return { k: to.k, x: between(to.x, size.inset.left + side - (x + w) * to.k, size.width - size.inset.right - side - x * to.k), y: between(to.y, size.inset.top + top - (y + h) * to.k, size.height - size.inset.bottom - top - y * to.k) };
  }
  function placeOf(what: NonNullable<typeof where>): Place {
    const { w, h } = room();
    const box = 'area' in what ? (plan!.areas.find((area) => area.group.key === what.area) ?? plan!.box) : plan!.box;
    const whole = Math.min(CLOSEST, scaleTo({ w: box.w || 1, h: box.h || 1 }, { w, h }));
    const k = 'all' in what ? whole : Math.max(whole, 'area' in what ? Math.min(FACES, w / box.w) : FACES);
    return { k, x: size.inset.left + Math.max(0, (w - box.w * k) / 2) - box.x * k, y: size.inset.top + Math.max(0, (h - box.h * k) / 2) - box.y * k };
  }
  function goTo(what: NonNullable<typeof where>, ms = 500) {
    where = what;
    if (phone || !plan) return;
    camera.go(placeOf(what), calm.matches ? 0 : ms);
  }
  const first = () => (view!.files.length > ALL && scaleTo(plan!.box, room()) < FACES ? { start: true as const } : { all: true as const });

  /** What of the ground is in view, with so many pixels around it. */
  function inView({ x, y, k }: Place, around: number): Box {
    // On a phone the page scrolls, and the ground is as long as the page.
    const top = phone ? -size.top - size.inset.top : -y;
    const tall = phone ? innerHeight : size.height;
    return { x: (-x - around) / k, y: (top - around) / k, w: (size.width + 2 * around) / k, h: (tall + 2 * around) / k };
  }

  let drawn: Place | undefined;
  let sharp = 1;
  let told = 0;
  let moving = false;
  function draw() {
    const { x, y, k } = camera.at;
    moving = !phone;
    layer(!phone);
    world.style.transform = `translate(${x}px,${y}px) scale(${k})`;
    setNames();
    if (!drawn || Math.abs(x - drawn.x) > MARGIN / 2 || Math.abs(y - drawn.y) > MARGIN / 2 || k / drawn.k < 0.85 || k / drawn.k > 1.4) render();
    if (k !== told) options.onZoom((told = k));
    if (tagged && !tag.hidden) hideTag();
    soon();
  }
  /**
   * As a layer of its own the ground moves without a picture being drawn again. The browser only enlarges what the layer holds, so after
   * a zoom it is taken away and made anew. That happens at rest, because with 2,000 pictures it takes longer than a frame. Close up there
   * are few pictures, and not every browser draws a layer as large as it is shown, so there it stays only while something moves.
   */
  const layer = (yes: boolean) => {
    const value = yes ? 'transform' : '';
    if (world.style.willChange !== value) world.style.willChange = value;
  };
  let remade = 0;
  function still() {
    const { k } = camera.at;
    moving = false;
    if (k !== sharp || k > 1) layer(false);
    if (k !== sharp) {
      sharp = k;
      world.style.setProperty('--z', String(Math.min(2.4, Math.max(0.5, 1 / k))));
      world.classList.toggle('board-far', k < 0.3 && !phone);
    }
    cancelAnimationFrame(remade);
    if (k <= 1 && !phone) remade = requestAnimationFrame(() => (remade = requestAnimationFrame(() => layer(!phone))));
    render();
    if (hovered) showTag(hovered);
  }

  // ── What is in the document ───────────────────────────────────────────────────────────────
  function put({ shown, tile, area, n }: Placed, box: Box = tile) {
    const { el } = shown!;
    const { row } = plan!;
    const scale = box.h / row;
    el.style.width = `${(tile.w / tile.h) * row}px`;
    el.style.transform = `translate(${box.x}px,${box.y}px) scale(${scale})`;
    // Corners and letters are as large on a tall picture as on a small one.
    el.style.setProperty('--s', (row / tile.h).toFixed(3));
    el.ariaPosInSet = String(n + 1);
    el.ariaSetSize = String(area.tiles.length);
  }
  const clothe = ({ shown, tile, id }: Placed) => dress(shown!, view!.board, tile.file, sent.get(tile.file.referenceId) ?? view!.busy?.get(tile.file.referenceId), chosen.has(id));
  function mount(item: Placed, box?: Box) {
    item.shown = createTile() as Shown;
    owners.set(item.shown.el, item);
    clothe(item);
    put(item, box);
    item.shown.el.style.height = `${plan!.row}px`;
    world.append(item.shown.el);
  }
  function unmount(shown: Shown) {
    shown.asked = undefined;
    loose.delete(shown);
    if (hovered?.shown === shown) leaveTile();
    shown.el.remove();
  }

  let more = 0;
  function render() {
    cancelAnimationFrame(more);
    if (!plan) return;
    drawn = { ...camera.at };
    const box = inView(camera.at, MARGIN);
    const begun = performance.now();
    let late = false;
    if (crowded(plan.areas))
      for (const area of plan.areas) {
        const { key } = area.group;
        if (across(area, box)) {
          if (areas.has(key)) continue;
          if (late || performance.now() - begun > 8) late = true;
          else lay(area, false);
        } else if (!moving && !flying) {
          areas.get(key)?.el.remove();
          areas.delete(key);
        }
      }
    for (const item of placed) {
      const { shown } = item;
      if (across(item.tile, box)) {
        if (shown) continue;
        // Many at once would hold up the frame. The rest comes with the next one.
        if (late || performance.now() - begun > 8) late = true;
        else mount(item);
      // While something moves they stay: a zoom that turns round would have to make and load them all again.
      } else if (shown && !moving && !flying && !loose.has(shown) && !shown.el.contains(document.activeElement)) {
        unmount(shown);
        item.shown = undefined;
      }
    }
    if (late) more = requestAnimationFrame(render);
    soon();
  }

  let waiting: ReturnType<typeof setTimeout> | undefined;
  /** What follows from where the view is now, and can wait a moment. */
  const soon = () => (waiting ??= setTimeout(look, 110));
  let seen = new Set<string>();
  function look() {
    waiting = undefined;
    if (!plan) return;
    const box = inView(camera.at, 0);
    const [x, y] = [box.x + box.w / 2, box.y + box.h / 2];
    const by = camera.at.k * devicePixelRatio;
    const there = placed.filter((item) => item.shown);
    pictures.want(there.map(({ shown, tile }) => ({ shown: shown!, side: Math.max(tile.w, tile.h) * by, far: Math.hypot(tile.x + tile.w / 2 - x, tile.y + tile.h / 2 - y), seen: across(tile, box) })));
    const now = there.filter((item) => across(item.tile, box));
    const came = [...new Set(now.map((item) => item.tile.file))].filter((file) => !seen.has(file.referenceId));
    seen = new Set(now.map((item) => item.tile.file.referenceId));
    if (came.length > 0) options.onSeen(came);
    const owned = new Map<string, string[]>();
    for (const { area, shown } of there) {
      const { key } = area.group;
      if (!owned.get(key)?.push(shown!.el.id)) owned.set(key, [shown!.el.id]);
    }
    for (const [key, { el }] of areas) {
      const ids = owned.get(key)?.join(' ') ?? '';
      if (el.getAttribute('aria-owns') !== ids) el.setAttribute('aria-owns', ids);
    }
    // One picture is reached with Tab, and from there the arrows go on.
    const stop = there.find((item) => item.id === current) ?? now[0];
    for (const item of there) reachable(item, item === stop);
  }
  function reachable({ shown }: Placed, yes: boolean) {
    const index = yes ? 0 : -1;
    if (shown && shown.button.tabIndex !== index) shown.button.tabIndex = index;
  }

  // ── Areas and their names ─────────────────────────────────────────────────────────────────
  const said = ({ group: { name, files } }: Area) => `${name}, ${files.length} ${files.length === 1 ? 'file' : 'files'}`;
  const alikeIn = (a: Area, b: Area) => a.tint === b.tint && a.group.name === b.group.name && a.group.files.length === b.group.files.length;

  /** The ground of an area as it is now. `seen`: somebody sees how it comes or moves. For thousands at once the browser would need seconds. */
  function lay(area: Area, seen: boolean) {
    const { key } = area.group;
    let one = areas.get(key);
    const was = one?.area;
    if (!one) {
      one = { el: make('div', seen ? 'board-area' : 'board-area board-there'), area };
      one.el.role = 'list';
      areas.set(key, one);
      floor.after(one.el);
    }
    one.area = area;
    if (was && alikeIn(area, was) && area.x === was.x && area.y === was.y && area.w === was.w && area.h === was.h) return;
    const { el } = one;
    el.ariaLabel = said(area);
    Object.assign(el.style, { transition: seen ? '' : 'none', transform: `translate(${area.x}px,${area.y}px)`, width: `${area.w}px`, height: `${area.h}px`, backgroundColor: area.tint });
  }

  function createName(area: Area, seen: boolean): Label {
    const button = make('button', 'board-name') as HTMLButtonElement;
    button.type = 'button';
    button.dataset.key = area.group.key;
    button.append(make('b', ''), make('i', ''));
    const box = make('div', 'board-place');
    if (seen) {
      box.classList.add('board-coming');
      // Only the first time: an element that is put elsewhere in the document would begin its animation again.
      box.addEventListener('animationend', () => box.classList.remove('board-coming'), { once: true });
    }
    // Until setNames() has given it its place.
    const head = make('div', phone ? 'board-head' : 'board-head board-away');
    head.append(button);
    box.append(head);
    const label = { area, box, head, button, width: 0 };
    names.set(area.group.key, label);
    call(label, area);
    return label;
  }
  function call(label: Label, area: Area) {
    const { box, head, button } = label;
    const { key, name, files } = area.group;
    label.area = area;
    button.children[0].textContent = name;
    button.children[1].textContent = String(files.length);
    button.style.backgroundColor = area.tint;
    label.width = widthOf(area.group);
    button.ariaLabel = said(area);
    if (view!.beside?.key === key && view!.beside.element.parentNode !== head) head.append(view!.beside.element);
    if (phone && view!.beside) view!.beside.element.hidden = false;
    // Not by a transform: what stays at the edge of a page does not know of one.
    if (phone) Object.assign(box.style, { left: `${area.x}px`, top: `${area.y}px`, width: `${area.w}px`, height: `${area.h}px` });
  }
  /**
   * Makes the names that are wanted and not there yet. They are in the document in the order in which the areas stand, for whoever goes
   * through them with Tab, and only one that stands elsewhere is put anew: it loses the focus.
   */
  function addNames(wanted: (area: Area) => boolean, seen = false) {
    let after: Element | null = null;
    for (let i = plan!.areas.length - 1; i >= 0; i -= 1) {
      const area = plan!.areas[i];
      const label = names.get(area.group.key) ?? (wanted(area) ? createName(area, seen) : undefined);
      if (!label) continue;
      const { box } = label;
      let next = box.nextElementSibling;
      while (next?.classList.contains('board-leaving')) next = next.nextElementSibling;
      if (next !== after || !box.parentNode) labels.insertBefore(box, after);
      after = box;
    }
  }
  let filling: ReturnType<typeof setTimeout> | undefined;
  /** The names that nobody sees yet, a few at a time and while nothing moves. */
  function fill() {
    filling = undefined;
    if (!plan || names.size >= plan.areas.length) return;
    const begun = performance.now();
    if (!moving && !flying) addNames(() => performance.now() - begun < PIECE);
    filling = setTimeout(fill, moving || flying ? 120 : 16);
  }

  let under: Box = { x: 0, y: 0, w: 0, h: 0 };
  /** The floor is laid with room to spare: each time it is another, the browser draws everything on it again. */
  function spread(many: boolean) {
    floor.hidden = !many;
    world.classList.toggle('board-many-areas', many);
    const { x, y, w, h } = plan!.box;
    if (!many || (x >= under.x && y >= under.y && x + w <= under.x + under.w && y + h <= under.y + under.h && under.w < 2 * w)) return;
    under = { x: x - w / 5, y: y - h / 5, w: w * 1.4, h: h * 1.4 };
    Object.assign(floor.style, { left: `${under.x}px`, top: `${under.y}px`, width: `${under.w}px`, height: `${under.h}px` });
  }

  function setAreas(afresh: boolean) {
    const many = crowded(plan!.areas);
    const views = [inView(camera.at, MARGIN), inView(camera.to, MARGIN)];
    const near = (area: Area) => views.some((box) => across(area, box));
    /** Far out nobody could tell whether it fades or is there. But whatever fades is a layer of its own, and all the pictures above it are drawn again. */
    const seen = (area: Area) => near(area) && legible(area, camera.to.k);
    spread(many);
    // What is out of view goes at once, and so do most of very many.
    const all = !many && names.size <= FLYING;
    let left = FLYING;
    const gone = (element: HTMLElement, area: Area) => {
      if (!all && (!seen(area) || (left -= 1) < 0)) return element.remove();
      element.classList.add('board-leaving');
      setTimeout(() => element.remove(), 220);
    };
    const keep = new Set(afresh ? [] : plan!.areas.map((area) => area.group.key));
    for (const [key, { el, area }] of areas) if (!keep.has(key)) (gone(el, area), areas.delete(key));
    left = FLYING;
    for (const [key, label] of names) {
      if (keep.has(key)) continue;
      gone(label.box, label.area);
      titled.delete(label);
      names.delete(key);
    }

    const begun = performance.now();
    left = FLYING;
    for (const area of plan!.areas) {
      const { key } = area.group;
      const [ground, label] = [areas.get(key), names.get(key)];
      if (!many) lay(area, true);
      else if (ground) lay(area, (seen(area) || seen(ground.area)) && (left -= 1) >= 0);
      // Where there are too many for now, render() goes on.
      else if (near(area) && performance.now() - begun < 8) lay(area, seen(area) && (left -= 1) >= 0);
      if (label && (phone || view!.beside || !alikeIn(area, label.area))) call(label, area);
      else if (label) label.area = area;
    }
    // The first and the last are there from the beginning: that is where Tab comes in.
    const ends = new Set([plan!.areas[0], plan!.areas.at(-1)]);
    addNames((area) => !many || ends.has(area) || view!.beside?.key === area.group.key || seen(area), true);
    clearTimeout(filling);
    fill();
  }
  /** How wide the page's control is, with the room before it. Measured once: the page gives it a class and a text of its own. */
  let beside = { element: undefined as HTMLElement | undefined, width: 0 };
  function measureBeside() {
    const element = view!.beside?.element;
    if (element === beside.element) return;
    beside.element?.remove();
    beside = { element, width: 0 };
    if (!element) return;
    element.hidden = false;
    const box = make('div', 'board-head');
    box.append(element);
    labels.append(box);
    beside.width = Math.ceil(element.getBoundingClientRect().width) + 8;
    box.remove();
  }
  /** The room that the name of an area takes on the screen, together with what stands beside it. */
  const headWidth = (group: Group) => widthOf(group) + (view?.beside?.key === group.key ? beside.width : 0);
  const pen = document.createElement('canvas').getContext('2d')!;
  const widths = new Map<string, number>();
  /** Worked out and not read from the page, which would first have to be laid out for it. As in .board-name: 17 pixels, set a little tight. */
  function widthOf({ name, files }: Group): number {
    const wide = (text: string, weight: number) => {
      const known = widths.get(`${weight}${text}`);
      if (known !== undefined) return known;
      pen.font = `${weight} 17px "DM Sans", system-ui, sans-serif`;
      const width = pen.measureText(text).width - text.length * 0.51;
      widths.set(`${weight}${text}`, width);
      return width;
    };
    return Math.ceil(wide(name, 600) + wide(String(files.length), 450) + 7 + 18) + 1;
  }
  const legible = (area: Area, k: number) => phone || !crowded(plan!.areas) || area.w * k - 2 * Math.min(18 * k, 18) >= LEGIBLE;
  /** The names in view. All the others are away, and a frame has nothing to do with them. */
  let titled = new Set<Label>();
  /** A name is as large as it is at every zoom, and stays at the edge of the view as long as something of its area is in view. */
  function setNames() {
    if (!plan) return;
    const { x, y, k } = camera.at;
    const { inset } = size;
    const box = inView(camera.at, phone ? MARGIN : 0);
    const now = plan.areas.filter((area) => across(area, box) && legible(area, k));
    if (now.some((area) => !names.has(area.group.key))) {
      const missing = new Set(now);
      addNames((area) => missing.has(area));
    }
    const before = titled;
    titled = new Set(now.map((area) => names.get(area.group.key)!));
    if (phone) {
      // There the browser keeps it at the edge. Here is only said when it has left its own place.
      const from = size.top + size.inset.top;
      for (const { button, head, area } of new Set([...before, ...titled])) {
        button.classList.toggle('board-over', from + area.y + 8 < size.bar + 6);
        // The end of its area pushes it out at the top. The bars of the page do not cover everything there, so it goes before it gets that far.
        head.classList.toggle('board-away', from + area.y + area.h < size.bar + 6 + 30);
      }
      return;
    }
    for (const label of before) if (!titled.has(label)) label.head.classList.add('board-away');
    for (const { area, head, button, width } of titled) {
      head.classList.remove('board-away');
      const [left, top, w, h] = [x + area.x * k, y + area.y * k, area.w * k, area.h * k];
      const edge = Math.min(18 * k, 18);
      const most = Math.max(44, w - 2 * edge);
      const more = view!.beside?.key === area.group.key ? beside.width : 0;
      // Zoomed out so far that there is no room for both, the name alone stays.
      if (more > 0) beside.element!.hidden = width + more > most;
      const full = width + (more > 0 && !beside.element!.hidden ? more : 0);
      const own = Math.min(full, most);
      const [atX, atY] = [Math.max(left + edge, Math.min(Math.max(left + edge, inset.left), left + w - edge - own)), top + Math.max(2, (plan.head * k - 30) / 2)];
      const stuck = Math.min(Math.max(atY, inset.top), Math.max(atY, top + h - 34));
      // Over pictures it needs a ground of its own.
      button.classList.toggle('board-over', stuck > atY + 1 || plan.head * k < 30);
      head.style.transform = `translate(${atX.toFixed(1)}px,${stuck.toFixed(1)}px)`;
      head.style.maxWidth = full > most ? `${Math.round(most)}px` : '';
    }
  }

  // ── Showing something else ────────────────────────────────────────────────────────────────
  let sorted = '';
  /** Other files than before, such as those of a project, get an arrangement of their own. A few that come or go do not, and neither do uploads. */
  function differs(before: View, next: View): boolean {
    const ids = (from: View) => new Set(from.files.map((file) => from.keys?.get(file.referenceId) ?? file.referenceId));
    const [was, now] = [ids(before), ids(next)];
    const went = [...was].filter((id) => !now.has(id)).length;
    const came = next.files.filter((file) => !was.has(next.keys?.get(file.referenceId) ?? file.referenceId) && !isNew(file)).length;
    return went + came > Math.max(3, was.size / 4) || was.size === 0;
  }

  /** Something came or went that was not moved by hand, and since then everything has not been looked at anew. */
  let owed = false;
  /** How much larger everything could be shown for what was moved by hand alone. That is how the person wants it. */
  let wanted = 1;
  let byHand = false;
  let calmed: ReturnType<typeof setTimeout> | undefined;
  let enough = WORTH;
  const whole = () => !phone && where !== undefined && 'all' in where;
  /** Nobody has something in the hand, has chosen something or looks at a picture close up: then the page takes the board out of reach. */
  const free = () => !hands.drag() && chosen.size === 0 && host.closest('[inert]') === null;
  /** In the view that shows everything the names have become larger than the room that is kept for them. */
  const cramped = () => whole() && plan !== undefined && plan.areas.length > 0 && !crowded(plan.areas) && NAME / scaleTo(plan.box, room()) > plan.name * 1.001;
  /** For what had to wait: until everything is in view again, or nothing is held, chosen or open any more. */
  function catchUp() {
    if (view && whole() && free() && (owed || cramped())) show(view);
  }
  // The page says in no other way that it has closed a picture.
  const reachableAgain = new MutationObserver(() => owed && catchUp());
  reachableAgain.observe(document.documentElement, { subtree: true, attributeFilter: ['inert'] });

  /** Whether the same files stand in the same groups. */
  function alike(now: Group[], was: Group[]): boolean {
    if (now.length !== was.length) return false;
    const old = new Map(was.map(({ key, files }) => [key, files]));
    return now.every(({ key, files }) => {
      const those = old.get(key);
      if (those?.length !== files.length) return false;
      if (files.every((file, i) => file === those[i] || idOf(file) === idOf(those[i]))) return true;
      const ids = new Set(those.map(idOf));
      return files.every((file) => ids.has(idOf(file)));
    });
  }

  function show(next: View) {
    const again = plan !== undefined && view !== undefined && JSON.stringify(next.sort) === sorted && !differs(view, next);
    const begun = view !== undefined && plan !== undefined;
    view = next;
    sorted = JSON.stringify(next.sort);
    if (size.width === 0) return;
    if (!again) hands.letGo();
    sent.clear();
    measureBeside();
    const groups = groupsOf(next.board, next.files, next.sort);
    const other = !again || !alike(groups, plan!.areas.map((area) => area.group));
    const before = new Map<string, Placed[]>();
    for (const item of placed) before.set(item.id, [...(before.get(item.id) ?? []), item]);
    const old = placed;
    let afresh = !again;
    if (phone) plan = stack(groups, size.width, again ? plan : undefined);
    else if (!again) plan = arrange(groups, room(), headWidth, next.files.length > ALL ? FACES : 0);
    else {
      const was = plan!;
      // What was arranged for a view close up is looked at as a whole for the first time.
      const tight = cramped();
      plan = rearrange(groups, was, room(), headWidth, whole());
      const gain = (of: Plan) => anew(of.areas.map((area) => area.group), of, room(), headWidth);
      if (byHand) wanted = Math.max(1, (wanted * gain(plan).gain) / gain(was).gain);
      else {
        owed ||= other;
        if ((owed || tight) && whole() && free()) {
          const better = gain(plan);
          if (better.gain >= (tight ? TENTH : enough) * wanted) [plan, afresh] = [better.plan, true];
        }
      }
    }
    if (afresh) [owed, wanted] = [false, 1];
    if (other) {
      clearTimeout(calmed);
      enough = WORTH;
      calmed = setTimeout(() => {
        enough = TENTH;
        if (owed) catchUp();
      }, QUIET);
    }
    placed = plan.areas.flatMap((area) => area.tiles.map((tile, n): Placed => ({ id: idOf(tile.file), area, tile, n })));
    if (phone) host.style.height = `${plan.box.h + size.inset.top + size.inset.bottom}px`;

    // A tile that stays in its group goes on as it is. One that is gone from a group goes on as the one that is new in another.
    const from = new Map<Placed, Placed>();
    const claim = (item: Placed, fits: (other: Placed) => boolean) => {
      const others = before.get(item.id);
      const n = others?.findIndex(fits) ?? -1;
      if (n >= 0) from.set(item, others!.splice(n, 1)[0]);
    };
    for (const item of placed) claim(item, (other) => other.area.group.key === item.area.group.key);
    for (const item of placed) if (!from.has(item)) claim(item, () => true);

    const lost = document.activeElement ? owners.get(document.activeElement.closest('.board-file') ?? document.body) : undefined;
    for (const others of before.values()) for (const { shown } of others) if (shown) unmount(shown);
    for (const [item, other] of from) {
      if (!other.shown) continue;
      item.shown = other.shown;
      owners.set(item.shown.el, item);
      if (hovered === other) hovered = item;
      clothe(item);
    }

    const then = camera.at;
    if (!again) goTo(first(), begun ? FLIGHT + SPREAD : 0);
    else if (afresh) goTo({ all: true }, FLIGHT + SPREAD);
    else if (where && !('area' in where) && (!fits(where) || (other && !byHand && whole() && Math.abs(placeOf(where).k / camera.to.k - 1) > 0.03))) goTo(where);
    fly(from, inView(then, 0), inView(camera.to, 0), old.length > 0);
    setAreas(afresh);
    if (calm.matches && afresh && begun) for (const part of [world, labels]) part.animate([{ opacity: 0 }, { opacity: 1 }], 200);
    if (!begun || phone) draw();
    else setNames();
    render();
    if (chosen.size > 0) stillChosen(old);
    hands.drag()?.changed();
    if (lost && !lost.shown?.el.isConnected) reach(neighbourOf(lost.tile));
  }
/** Whether what the view was to show is still there, and not behind the page's bars or outside. */
  function fits(what: NonNullable<typeof where>): boolean {
    const { x, y, k } = camera.to;
    const { box } = plan!;
    const { inset, width, height } = size;
    const begins = x + box.x * k >= inset.left - 1 && y + box.y * k >= inset.top - 1;
    return begins && ('start' in what || (x + (box.x + box.w) * k <= width - inset.right + 1 && y + (box.y + box.h) * k <= height - inset.bottom + 1));
  }

  let landing: ReturnType<typeof setTimeout> | undefined;
  /** What moved flies from where it is, also when it is on its way already: the browser goes on from there by itself. */
  function fly(from: Map<Placed, Placed>, was: Box, will: Box, begun: boolean) {
    const same = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.h === b.h;
    const resting = hands.drag() ? loose : new Set<Shown>();
    const moving: [Placed, Placed][] = [];
    const staying: Placed[] = [];
    for (const pair of from) {
      const [item, other] = pair;
      if (item.shown && resting.has(item.shown)) continue;
      const held = item.shown && loose.has(item.shown);
      if (begun && !calm.matches && (held || (!same(item.tile, other.tile) && (across(other.tile, was) || across(item.tile, will))))) moving.push(pair);
      else if (item.shown) {
        const moved = held || !same(item.tile, other.tile);
        if (moved) rest(item.shown);
        // With 2,000 in view most of the time went into saying again what each of them says already.
        if (moved || item.tile.w !== other.tile.w || item.n !== other.n || item.area.tiles.length !== other.area.tiles.length) staying.push(item);
      }
    }
    const every = Math.max(1, moving.length / FLYING);
    const some = moving.filter(([item], i) => (item.shown && loose.has(item.shown)) || Math.floor(i / every) !== Math.floor((i - 1) / every));
    const flies = new Set(some);
    const made = some.filter(([item]) => !item.shown);
    for (const [item, other] of made) mount(item, other.tile);
    // One look at the page, so that the browser knows where the new ones begin. It knows that of the others, and with 2,000 of them it
    // takes much longer once they have been put elsewhere.
    if (made.length > 0) void world.offsetWidth;
    for (const item of staying) put(item);
    for (const pair of moving) if (!flies.has(pair) && pair[0].shown) (rest(pair[0].shown), put(pair[0]));
    if (some.length === 0) return;
    some.forEach(([item], i) => lift(item, (i / some.length) * Math.min(SPREAD, some.length * 9)));
    landed();
  }
  const rest = (shown: Shown) => {
    shown.el.classList.remove('board-fly');
    shown.el.style.transitionDelay = '';
  };
  function lift(item: Placed, delay: number) {
    const { el } = item.shown!;
    if (loose.delete(item.shown!)) {
      el.classList.remove('board-held');
      el.style.zIndex = '';
      void el.offsetWidth;
    }
    el.classList.add('board-fly');
    el.style.transitionDelay = `${Math.round(delay)}ms`;
    put(item);
  }
  function landed() {
    flying = 1;
    clearTimeout(landing);
    landing = setTimeout(() => {
      flying = 0;
      for (const { shown } of placed) if (shown) rest(shown);
      render();
      if (hovered) showTag(hovered);
    }, FLIGHT + SPREAD + 60);
  }

  // ── Choosing, pointing, going from one to the next ────────────────────────────────────────
  function tellChosen() {
    const files = view!.files.filter((file) => chosen.has(idOf(file)));
    options.onSelect(files, new Map(files.map((file) => [file.referenceId, chosen.get(idOf(file))!])));
  }
  /** What has left the area it was chosen in counts as chosen where it went, and after another sort where it stands. */
  function stillChosen(old: Placed[]) {
    const placesOf = (all: Placed[]) => {
      const places = new Map<string, string[]>();
      for (const { id, area } of all) if (chosen.has(id)) places.set(id, [...(places.get(id) ?? []), area.group.key]);
      return places;
    };
    const [was, now] = [placesOf(old), placesOf(placed)];
    const before = chosen;
    chosen = new Map(
      [...before].flatMap(([id, key]) => {
        const areas = now.get(id);
        return areas ? [[id, areas.includes(key) ? key : (areas.find((area) => !was.get(id)?.includes(area)) ?? areas[0])]] : [];
      }),
    );
    ground.chosen = chosen;
    if ([...chosen].some(([id, key]) => before.get(id) !== key)) tellChosen();
  }
  function choose(ids: Map<string, string>, tell = true) {
    if (ids.size === chosen.size && [...ids].every(([id, key]) => chosen.get(id) === key)) return;
    ground.chosen = chosen = ids;
    for (const item of placed) if (item.shown) clothe(item);
    if (tell && view) tellChosen();
    if (ids.size === 0) catchUp();
  }

  let hovered: Placed | undefined;
  let tagged: BoardFile | undefined;
  let film: HTMLVideoElement | undefined;
  let patience: ReturnType<typeof setTimeout> | undefined;
  const text = make('span', 'board-called');
  const copy = make('button', 'board-copy') as HTMLButtonElement;
  copy.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 5.5v-3h8v8h-3m-8-5h8v8h-8z"/><path d="M3 8.5l3.2 3.2L13 4.8"/></svg>';
  copy.title = 'Copy name';
  copy.type = 'button';
  copy.ariaLabel = 'Copy name';
  copy.tabIndex = -1;
  tag.append(text, copy);
  tag.hidden = true;
  copy.addEventListener('click', () => tagged && void copyNames([tagged]));
  let checked: ReturnType<typeof setTimeout> | undefined;
  function uncheck() {
    clearTimeout(checked);
    copy.classList.remove('board-copied');
  }
  /** A check mark on the button says that it worked, until the pointer goes to another picture. */
  async function copyNames(files: BoardFile[]) {
    const on = tagged && idOf(tagged);
    uncheck();
    const worked = await Promise.resolve(options.onCopy(files)).catch(() => false);
    if (worked === false || on === undefined || !tagged || idOf(tagged) !== on) return;
    uncheck();
    copy.classList.add('board-copied');
    checked = setTimeout(uncheck, 1500);
  }

  /**
   * The button is on the picture itself, in its lower right corner, so that the pointer never has to leave the picture for it. The name
   * stands beside it where there is room, and otherwise hangs under the picture, where it lets the pointer through.
   */
  function showTag(item: Placed) {
    if (phone || hands.drag() || flying) return;
    const { x, y, k } = camera.at;
    const { tile } = item;
    const [left, top, w, h] = [x + tile.x * k, y + tile.y * k, tile.w * k, tile.h * k];
    // A picture may reach out of the view. Its button stays where it can be pressed.
    const [right, foot] = [Math.min(left + w, size.width), Math.min(top + h, size.height)];
    const side = Math.min(30, h - 8);
    // Where less than the button is in view of it, the button would stand on its neighbour.
    copy.hidden = w < 48 || side < 18 || right - Math.max(left, 0) < side + 10 || foot - Math.max(top, 0) < side + 8;
    copy.style.width = copy.style.height = `${side}px`;
    copy.style.transform = `translate(${right - side - 5}px,${foot - side - 5}px)`;
    pen.font = '420 13px "DM Sans", system-ui, sans-serif';
    const wideFor = (part: string) => Math.ceil(pen.measureText(part).width) + 19;
    const name = readable(tile.file);
    const beside = !copy.hidden && h >= 64 && wideFor(name) <= right - Math.max(left, 0) - side - 15;
    if (tagged && idOf(tagged) !== item.id) uncheck();
    tagged = tile.file;
    text.textContent = beside ? name : shortened(name, (part) => wideFor(part) <= 280);
    tag.hidden = false;
    const wide = wideFor(text.textContent);
    const below = top + h + 6 + 26 <= size.height;
    text.style.transform = beside
      ? `translate(${Math.max(left, 0) + 5}px,${foot - 5 - side / 2}px) translateY(-50%)`
      : `translate(${Math.min(Math.max(6, left + (w - wide) / 2), size.width - wide - 6)}px,${below ? top + h + 6 : top - 32}px)`;
  }
  function hideTag() {
    tag.hidden = true;
    tagged = undefined;
  }
  function leaveTile() {
    clearTimeout(patience);
    film?.pause();
    film?.removeAttribute('src');
    film?.load();
    film?.remove();
    film = undefined;
    hovered = undefined;
    uncheck();
    hideTag();
  }
  function play({ shown, tile }: Placed) {
    const url = tile.file.mediaType === 'video' && !calm.matches && shown ? options.play(tile.file) : null;
    if (url === null) return;
    const video = (film = document.createElement('video'));
    video.className = 'board-film';
    Object.assign(video, { muted: true, loop: true, playsInline: true, src: url });
    video.addEventListener('playing', () => video.classList.add('board-playing'), { once: true });
    shown!.button.append(video);
    video.play().catch(() => {});
  }
  host.addEventListener(
    'pointerover',
    (event) => {
      if (event.pointerType === 'touch' || phone || hands.drag() || tag.contains(event.target as Node)) return;
      const item = owner(event.target);
      if (item === hovered && item) return;
      leaveTile();
      if (!item) return;
      hovered = item;
      showTag(item);
      patience = setTimeout(() => play(item), 140);
    },
    { signal },
  );
  host.addEventListener('pointerleave', leaveTile, { signal });

  const owner = (target: EventTarget | null) => {
    const el = target instanceof Element ? target.closest('.board-file') : null;
    return el ? owners.get(el) : undefined;
  };
  const neighbourOf = (box: Box) => placed.toSorted((a, b) => Math.hypot(a.tile.x - box.x, a.tile.y - box.y) - Math.hypot(b.tile.x - box.x, b.tile.y - box.y))[0] as Placed | undefined;

  /** Brings a file into view and gives it the focus. */
  function reach(item: Placed | undefined) {
    if (!item || !plan) return;
    current = item.id;
    if (!item.shown) mount(item);
    for (const other of placed) reachable(other, other === item);
    if (phone) return item.shown!.button.focus();
    item.shown!.button.focus({ preventScroll: true });
    const { x, y, k } = camera.to;
    const { tile } = item;
    const { inset, width, height } = size;
    const need = (from: number, length: number, least: number, most: number) => (length > most - least || from < least ? least - from : from + length > most ? most - from - length : 0);
    const [dx, dy] = [need(x + tile.x * k, tile.w * k, inset.left + 16, width - inset.right - 16), need(y + tile.y * k, tile.h * k, inset.top + 40, height - inset.bottom - 16)];
    if (dx !== 0 || dy !== 0) {
      where = undefined;
      camera.go({ k, x: x + dx, y: y + dy }, calm.matches ? 0 : 220);
    } else showTag(item);
  }

  world.addEventListener('focusin', (event) => {
    const item = owner(event.target);
    if (!item) return;
    current = item.id;
    if (item.shown!.button.matches(':focus-visible')) showTag(item);
  });
  world.addEventListener('focusout', () => !hovered && hideTag());
  world.addEventListener('click', (event) => {
    const item = owner(event.target);
    if (!item) return;
    if (event.shiftKey || event.metaKey || event.ctrlKey) turn(item);
    else options.onOpen(item.tile.file, item.area.group);
  });
  /** Chooses it, or lets go of it. A file that is still being sent cannot be changed yet. */
  function turn({ id, tile, area }: Placed) {
    if (view?.busy?.get(tile.file.referenceId) !== undefined) return;
    choose(new Map(chosen.has(id) ? [...chosen].filter(([other]) => other !== id) : [...chosen, [id, area.group.key]]));
  }
  host.addEventListener('click', (event) => !(event.target as Element).closest('.board-file, .board-head, .board-tag') && !event.shiftKey && choose(new Map()), { signal });
  labels.addEventListener('click', (event) => {
    const key = (event.target as Element).closest<HTMLElement>('.board-name')?.dataset.key;
    if (key !== undefined) fit(where && 'area' in where && where.area === key ? undefined : key);
  });
  // With Tab one gets to names whose areas are out of view.
  labels.addEventListener('focusin', (event) => {
    const button = event.target as HTMLElement;
    // Its neighbours may not be there yet, and Tab goes to them next.
    if (plan && names.size < plan.areas.length) {
      const n = plan.areas.findIndex((area) => area.group.key === button.dataset.key);
      const next = new Set([plan.areas[n - 1], plan.areas[n + 1]]);
      addNames((area) => next.has(area));
    }
    if (button.closest('.board-away') && button.dataset.key !== undefined) fit(button.dataset.key);
  });

  const ARROWS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  document.addEventListener(
    'keydown',
    (event) => {
      const target = event.target as Element;
      // Somebody who writes, or is in a window over the board, does not mean the board.
      if (!view || (target !== document.body && !host.contains(target))) return;
      if (event.key === 'Escape') {
        if (!hands.letGo() && chosen.size > 0) choose(new Map());
        return;
      }
      const item = owner(target);
      if (event.key === 'Enter' && item && (event.shiftKey || event.ctrlKey || event.metaKey)) {
        // Not every browser says in the click that follows that Shift was down.
        event.preventDefault();
        return turn(item);
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const way = ARROWS[event.key];
      if (way && item) reach(neighbour(placed.map((other) => ({ ...other.tile, other })), item.tile, way)?.other);
      else if (event.key.toLowerCase() === 'c' && item) void copyNames(chosen.has(item.id) ? view.files.filter((file) => chosen.has(idOf(file))) : [item.tile.file]);
      else if (phone) return;
      else if (event.key === '+' || event.key === '=') zoomBy(1.3);
      else if (event.key === '-') zoomBy(1 / 1.3);
      else if (event.key === '0') fit();
      else return;
      event.preventDefault();
    },
    { signal },
  );

  // ── From outside ──────────────────────────────────────────────────────────────────────────
  function fit(group?: string) {
    if (!plan) return;
    if (phone) {
      const area = plan.areas.find((item) => item.group.key === group);
      where = area ? { area: area.group.key } : undefined;
      scrollTo({ top: area ? scrollY + size.top + size.inset.top + area.y - size.bar : 0, behavior: calm.matches ? 'auto' : 'smooth' });
    } else {
      goTo(group === undefined ? { all: true } : { area: group });
      if (group === undefined) catchUp();
    }
  }
  function zoomBy(factor: number) {
    if (phone) return;
    where = undefined;
    camera.go(zoomed(camera.to, factor, size.inset.left + room().w / 2, size.inset.top + room().h / 2, smallest()), calm.matches ? 0 : 200);
  }

  function read() {
    const box = host.getBoundingClientRect();
    const style = getComputedStyle(host);
    const [left, top, right, bottom] = [style.paddingLeft, style.paddingTop, style.paddingRight, style.paddingBottom].map(parseFloat);
    size = { width: box.width, height: box.height, left: box.left, top: box.top, bar: parseFloat(style.getPropertyValue('--board-top')) || 0, inset: { left, top, right, bottom } };
  }
  function measure() {
    const was = { ...size, phone };
    read();
    phone = size.width < PHONE;
    if (was.phone !== phone) {
      host.classList.toggle('board-phone', phone);
      host.style.height = '';
      read();
      hands.letGo();
      // Rows have another height there, so every tile is made anew.
      for (const { shown } of placed) if (shown) unmount(shown);
      for (const { box } of names.values()) box.remove();
      names.clear();
      titled.clear();
      placed = [];
      plan = undefined;
      camera.go({ x: 0, y: 0, k: 1 });
    }
    for (const part of [world, labels]) part.style.top = phone ? `${size.inset.top}px` : '';
    if (!view || size.width === 0) return;
    if (!plan || (phone && was.width !== size.width)) show(view);
    else if (!phone && (was.width !== size.width || was.height !== size.height)) {
      if (where) goTo(where, 0);
      // What was in the middle stays there.
      else camera.go({ ...camera.to, x: camera.to.x + (size.width - was.width) / 2, y: camera.to.y + (size.height - was.height) / 2 });
      drawn = undefined;
      catchUp();
    }
  }

  let lit: HTMLElement | undefined;
  const ground: Ground = {
    host,
    options: {
      ...options,
      onMove(...what) {
        byHand = true;
        try {
          options.onMove(...what);
        } finally {
          byHand = false;
        }
      },
    },
    camera,
    chosen,
    loose,
    view: () => view!,
    plan: () => plan!,
    placed: () => placed,
    phone: () => phone || !plan,
    size: () => size,
    smallest,
    idOf,
    point: (event) => ({ x: event.clientX - size.left, y: event.clientY - size.top }),
    owner,
    areaAt(x, y) {
      const { at } = camera;
      const [left, top] = phone ? [x, y - size.inset.top] : [(x - at.x) / at.k, (y - at.y) / at.k];
      return plan?.areas.find((area) => left >= area.x && top >= area.y && left <= area.x + area.w && top <= area.y + area.h);
    },
    light(area) {
      const el = area && areas.get(area.group.key)?.el;
      if (el === lit) return;
      lit?.classList.remove('board-target');
      el?.classList.add('board-target');
      lit = el;
    },
    pan(dx, dy) {
      where = undefined;
      camera.go({ ...camera.to, x: camera.to.x + dx, y: camera.to.y + dy });
    },
    leave: () => (where = undefined),
    fit,
    quiet: leaveTile,
    choose,
    land() {
      const back = placed.filter((item) => item.shown && loose.has(item.shown));
      for (const item of back) {
        lift(item, 0);
        if (calm.matches) rest(item.shown!);
      }
      if (back.length > 0) landed();
      catchUp();
    },
  };
  const hands = takeHands(ground, signal);
  const watch = new ResizeObserver(measure);
  watch.observe(host);
  // The host can stand elsewhere without having another size.
  const moved = () => {
    const box = host.getBoundingClientRect();
    size = { ...size, left: box.left, top: box.top };
    if (phone && (!drawn || Math.abs(box.top - drawn.y) > MARGIN / 2)) {
      render();
      drawn!.y = box.top;
    }
    if (phone) setNames();
    soon();
  };
  addEventListener('scroll', () => requestAnimationFrame(moved), { signal, passive: true });
  void document.fonts.ready.then(() => {
    widths.clear();
    for (const label of names.values()) label.width = widthOf(label.area.group);
    if (view?.beside) {
      beside.element = undefined;
      measureBeside();
      if (plan) setAreas(false);
    }
    setNames();
  });
  measure();

  return {
    show: (next) => show(next),
    progress(referenceId, part) {
      sent.set(referenceId, part);
      for (const { shown, tile } of placed) if (shown && tile.file.referenceId === referenceId) move(shown, part);
    },
    fit,
    zoomBy,
    select(ids) {
      const wanted = new Set(ids.map((id) => view?.keys?.get(id) ?? id));
      choose(new Map(placed.filter((item) => wanted.has(item.id)).reverse().map((item) => [item.id, item.area.group.key])), false);
    },
    focus: (id) => reach(placed.find((item) => item.id === (view?.keys?.get(id) ?? id))),
    rectOf(id) {
      const key = view?.keys?.get(id) ?? id;
      const box = inView(camera.at, 0);
      const item = placed.find((other) => other.id === key && across(other.tile, box));
      if (!item) return null;
      const { x, y, k } = camera.at;
      const { tile } = item;
      return new DOMRect(size.left + x + tile.x * k, size.top + (phone ? size.inset.top : 0) + y + tile.y * k, tile.w * k, tile.h * k);
    },
    destroy() {
      hands.letGo();
      over.abort();
      watch.disconnect();
      camera.stop();
      pictures.stop();
      clearTimeout(waiting);
      clearTimeout(filling);
      clearTimeout(landing);
      clearTimeout(calmed);
      reachableAgain.disconnect();
      cancelAnimationFrame(more);
      cancelAnimationFrame(remade);
      leaveTile();
      host.replaceChildren();
      host.classList.remove('board', 'board-phone', 'board-dragging', 'board-panning', 'board-taking');
      host.style.height = '';
      view = plan = undefined;
    },
  };
}
