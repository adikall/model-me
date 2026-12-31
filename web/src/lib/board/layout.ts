/**
 * Where everything stands. An area is as wide as its place allows and holds rows of pictures, every one in its own shape. The
 * areas are put on a ground of the same proportions as the window. All of it is numbers: at zoom 1 one of them is one pixel.
 */
import { isMain, type Group } from './groups.ts';
import type { BoardFile } from './model.ts';

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Tile extends Box {
  file: BoardFile;
  /** The main photo of the character: about twice as tall as the others. */
  big: boolean;
}
export interface Area extends Box {
  group: Group;
  tint: string;
  tiles: Tile[];
  wide: number;
}
/** The place an area got when the sort was chosen. It is measured from there every time, so what is undone looks as it did. */
interface Place extends Box {
  tint: string;
  /** How wide its rows were asked to be, and for how many files. */
  wide: number;
  count: number;
}
export interface Plan {
  areas: Area[];
  box: Box;
  /** How tall a row is, about. */
  row: number;
  /** The room above the pictures of an area, for its name. */
  head: number;
  /** How large the letters of a name are taken to be: as large as they are on the screen where everything is in view. */
  name: number;
  /** The same when the sort was chosen. More files make everything smaller and the names larger beside it; undone, it is as it was. */
  first: number;
  /** In the order of the areas, also of those that are empty now and might come back. */
  places: Map<string, Place>;
}

const ROW = 178;
const GAP = 11;
const PAD = 26;
/** Between two areas. */
const APART = 26;
/** The name of an area is this large on the screen at every zoom, so that much room is kept for it where everything is in view. */
export const NAME = 16;
/** At this zoom faces can be told apart. */
export const FACES = 0.62;
/**
 * With more areas than this, as when every file has a number of its own, there is no room for all the names where everything is in
 * view. They get the room they need where faces can be told apart, and one arrangement is worked out and not a hundred.
 */
const MANY = 150;
export const crowded = (groups: { length: number }) => groups.length > MANY;
/** How wide the name of a group is on the screen, with what stands beside it. The stage measures it; this is about right. */
export type Wide = (group: Group) => number;
const about: Wide = ({ name, files }) => Math.min(420, (name.length * 0.54 + 1 + String(files.length).length * 0.6) * NAME);

export const across = (box: Box, other: Box, by = 0) => box.x < other.x + other.w + by && other.x < box.x + box.w + by && box.y < other.y + other.h + by && other.y < box.y + box.h + by;
export const around = (boxes: Box[]): Box => {
  if (boxes.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
  const [x, y] = [Math.min(...boxes.map((b) => b.x)), Math.min(...boxes.map((b) => b.y))];
  return { x, y, w: Math.max(...boxes.map((b) => b.x + b.w)) - x, h: Math.max(...boxes.map((b) => b.y + b.h)) - y };
};
/** How large `box` can be shown in `room`. */
export const scaleTo = (box: { w: number; h: number }, room: { w: number; h: number }) => Math.min(room.w / box.w, room.h / box.h);

/** A voice has no shape, and neither has a file the server could not measure. */
const shapeOf = (file: BoardFile): number => (file.width && file.height ? file.width / file.height : file.mediaType === 'audio' ? 1.5 : 1);

interface Rows {
  wide: number;
  tiles: Tile[];
  w: number;
  h: number;
}

/** Rows as wide as `width`, each of one height. The main picture stands at the left of the first two. */
function rowsOf(group: Group, width: number, row: number): Rows {
  const { files } = group;
  const tiles: Tile[] = [];
  const line = { from: 0, to: 0, shapes: 0 };
  let next = 0;
  /** Takes as many files as fit best into `room`. */
  const take = (room: number) => {
    line.from = next;
    line.shapes = 0;
    let used = 0;
    while (next < files.length) {
      const shape = shapeOf(files[next]);
      if (used > 0 && used + shape * row * 0.55 > room) break;
      used += shape * row + GAP;
      line.shapes += shape;
      next += 1;
    }
    line.to = next;
    return { ...line, gaps: GAP * Math.max(0, line.to - line.from - 1) };
  };
  const put = ({ from, to }: { from: number; to: number }, x: number, y: number, h: number) => {
    for (let i = from; i < to; i += 1) {
      const w = shapeOf(files[i]) * h;
      tiles.push({ file: files[i], big: false, x, y, w, h });
      x += w + GAP;
    }
  };
  /** Full rows end at the same edge. One that would get too tall for that, such as the last, keeps the usual height. */
  const height = (line: { shapes: number; gaps: number }, room: number, last: boolean) => {
    const full = (room - line.gaps) / line.shapes;
    return full > row * (last ? 1.12 : 1.35) ? row : full;
  };
  let y = 0;
  const main = files[0];
  if (main && main.mediaType !== 'audio' && isMain(main, group.key)) {
    next = 1;
    const shape = shapeOf(main);
    const beside = width - shape * (2 * row + GAP) - GAP;
    let h = Math.min(2 * row + GAP, width / shape);
    if (files.length > 1 && beside > row * 0.6) {
      const a = take(beside);
      const b = take(beside);
      // Both rows end at the edge, and together they are as tall as the main picture: three equations with one answer.
      const [ra, rb] = [width - GAP - a.gaps, width - GAP - b.gaps];
      h = b.shapes > 0 ? (GAP + ra / a.shapes + rb / b.shapes) / (1 + shape / a.shapes + shape / b.shapes) : 0;
      let [ha, hb] = [(ra - shape * h) / a.shapes, (rb - shape * h) / b.shapes];
      if (!(Math.min(ha, hb) > row * 0.6 && Math.max(ha, hb) < row * 1.4)) {
        ha = Math.min(row, (ra - shape * GAP) / (a.shapes + 2 * shape));
        hb = b.shapes > 0 ? Math.min(ha, (rb - shape * (2 * ha + GAP)) / b.shapes) : ha;
        h = ha + GAP + hb;
      }
      put(a, shape * h + GAP, 0, ha);
      put(b, shape * h + GAP, ha + GAP, hb);
    }
    tiles.unshift({ file: main, big: true, x: 0, y: 0, w: shape * h, h });
    y = h + GAP;
  }
  while (next < files.length) {
    const line = take(width);
    const h = height(line, width, next === files.length);
    put(line, 0, y, h);
    y += h + GAP;
  }
  return { wide: width, tiles, w: tiles.reduce((most, tile) => Math.max(most, tile.x + tile.w), 0), h: Math.max(0, y - GAP) };
}

/** How wide the rows of a group want to be when the area should be `shape` times as wide as high. */
function wish(group: Group, shape: number): number {
  let total = 0;
  let widest = 0;
  for (const [i, file] of group.files.entries()) {
    const big = i === 0 && file.mediaType !== 'audio' && isMain(file, group.key);
    const w = shapeOf(file) * (big ? 2 * ROW + GAP : ROW);
    total += (w + GAP) * (big ? 2 : 1);
    widest = Math.max(widest, Math.min(w, 4 * ROW) + (big && group.files.length > 1 ? GAP + 0.8 * ROW : 0));
  }
  const rows = Math.max(1, Math.round(Math.sqrt(total / (ROW * shape))));
  return Math.max(total / rows - GAP, widest);
}

/** Rows about as wide as wished. In a small area a last row with one picture in it is seen at once, so there the width that fills best is taken. */
function tidy(group: Group, shape: number): Rows {
  const ideal = wish(group, shape);
  const first = rowsOf(group, ideal, ROW);
  if (group.files.length > 60) return first;
  const filled = ({ tiles, w, h }: Rows) => tiles.reduce((sum, tile) => sum + (tile.w + GAP) * (tile.h + GAP), 0) / ((w + GAP) * (h + GAP));
  return [1.12, 0.9, 1.25, 1.4, 0.8].reduce((best, part) => {
    const other = rowsOf(group, ideal * part, ROW);
    return filled(other) > filled(best) + 0.03 ? other : best;
  }, first);
}

const areaOf = (group: Group, rows: Rows, name: number, wide: Wide, tint = ''): Area => ({
  group,
  tint,
  tiles: rows.tiles,
  wide: rows.wide,
  x: 0,
  y: 0,
  w: Math.max(rows.w, (wide(group) * name) / NAME) + 2 * PAD,
  h: headOf(name) + (rows.h || ROW * 0.6) + PAD,
});
const placeOf = ({ group, x, y, w, h, tint, wide }: Area): Place => ({ x, y, w, h, tint, wide, count: group.files.length });
const headOf = (name: number) => PAD * 0.6 + name * 2;

/** A piece of the lower edge of what stands already. */
interface Step {
  x: number;
  y: number;
  w: number;
}
/**
 * Puts areas on a ground of this width, each at the highest free place and there as far left as it goes. Each keeps its distance to what
 * stands at its right as well: follow() asks for it and would push down one that is nearer, although nobody has changed it.
 */
function settle(areas: Area[], width: number, left = 0, top = 0, line: Step[] = [{ x: left, y: top, w: width }]): void {
  for (const area of areas) {
    let best = { x: left, y: Infinity };
    for (const [i, start] of line.entries()) {
      if (i > 0 && start.x + area.w > left + width + 1) break;
      let y = 0;
      for (let j = i; j < line.length && line[j].x < start.x + area.w + APART - 0.5 && y < best.y; j += 1) y = Math.max(y, line[j].y);
      if (i === 0) y = Math.max(y, top);
      if (y < best.y - 1) best = { x: start.x, y };
    }
    area.x = best.x;
    area.y = best.y;
    raise(line, area.x, area.x + area.w + APART, area.y + area.h + APART);
  }
}
/** From here to there the ground is taken down to y. */
function raise(line: Step[], from: number, to: number, y: number): void {
  let i = 0;
  while (i < line.length && line[i].x + line[i].w <= from) i += 1;
  let j = i;
  while (j < line.length && line[j].x < to) j += 1;
  const [first, last] = [line[i], line[j - 1]];
  const before = first && first.x < from ? [{ ...first, w: from - first.x }] : [];
  const after = last && j > i && last.x + last.w > to ? [{ x: to, y: last.y, w: last.x + last.w - to }] : [];
  line.splice(i, j - i, ...before, { x: from, y, w: to - from }, ...after);
}

/** Tiles are placed within their area first and get their place on the ground here, together with it. */
const finish = (areas: Area[], row: number, inset: number, head: number, places: Plan['places'], name = 0, first = name): Plan => {
  for (const area of areas) for (const tile of area.tiles) [tile.x, tile.y] = [tile.x + area.x + inset, tile.y + area.y + head];
  return { areas, box: around(areas), row, head, name, first, places };
};

/** A new arrangement for a window with this much room. `least`: it is not shown smaller than this at first, so names need no more room than there. */
export function arrange(groups: Group[], room: { w: number; h: number }, wide = about, least = 0): Plan {
  const shown = tints(groups);
  const many = crowded(groups);
  const shapes = many ? [groups.map((group) => rowsOf(group, wish(group, 1.5), ROW))] : (groups.length > 1 ? [1, 1.5, 2.2] : [room.w / room.h]).map((shape) => groups.map((group) => tidy(group, shape)));
  let best: { scale: number; name: number; areas: Area[] } | undefined;
  // The name needs a size that can be read where everything is in view, and how small that is depends on the arrangement.
  let name = many ? NAME / FACES : 24;
  for (let turn = 0; turn < 6; turn += 1) {
    best = undefined;
    for (const rows of shapes) {
      const areas = groups.map((group, i) => areaOf(group, rows[i], name, wide, shown[i]));
      const widest = Math.max(...areas.map((area) => area.w));
      const even = Math.sqrt((areas.reduce((sum, area) => sum + (area.w + APART) * (area.h + APART), 0) * room.w) / room.h);
      for (const part of many ? [1.05] : [0.85, 0.95, 1.05, 1.15, 1.3, 1.5]) {
        settle(areas, Math.max(widest, even * part));
        const scale = scaleTo(around(areas), room);
        if (!best || scale > best.scale * 1.001) best = { scale, name, areas: many ? areas : areas.map((area) => ({ ...area })) };
      }
    }
    if (many) break;
    const need = NAME / (Math.max(best?.scale ?? 0, least) || 1);
    if (need <= name) break;
    name = need * 1.03;
  }
  const areas = best?.areas ?? [];
  const places = new Map(areas.map((area) => [area.group.key, placeOf(area)]));
  return finish(areas, ROW, PAD, headOf(best?.name ?? 24), places, best?.name ?? 24);
}

/**
 * The same arrangement with other files in it: every area stays where it was, and only what is in the way moves down. Areas that are
 * new come beside or below, wherever everything together then fits best into the window. `whole`: everything is in view, so the names
 * need as much room as they have on the screen at that scale.
 */
export function rearrange(groups: Group[], before: Plan, room = { w: 16, h: 9 }, wide = about, whole = false): Plan {
  if (!whole || crowded(groups)) return follow(groups, before, room, wide, before.name);
  let plan = follow(groups, before, room, wide, before.first);
  for (let turn = 0; turn < 6; turn += 1) {
    const need = NAME / scaleTo(plan.box, room);
    if (need <= plan.name) break;
    plan = follow(groups, before, room, wide, need * 1.03);
  }
  return plan;
}

function follow(groups: Group[], before: Plan, room: { w: number; h: number }, wide: Wide, name: number): Plan {
  const places = new Map(before.places);
  const missing = tints(groups);
  const now = new Map(groups.map((group) => [group.key, group]));
  // Without New, which stands above them when it came later.
  const others = around([...places].flatMap(([key, place]) => (now.get(key)?.kind === 'new' ? [] : [place])));
  const areas = groups.map((group, i) => {
    const place = places.get(group.key);
    const above = group.kind === 'new' && (place ? place.y + place.h < others.y : others.w > 0);
    const ideal = wish(group, 1.5);
    // With more files than it had it may get wider, where nobody stands beside it.
    const wider = (old: Place) => Math.max(old.wide, Math.min(ideal, ...[...places.values()].filter((other) => other.x >= old.x + old.w && other.y < old.y + old.h && old.y < other.y + other.h).map((other) => other.x - APART - old.x - 2 * PAD)));
    const width = above ? Math.max(ideal, others.w - 2 * PAD) : !place ? ideal : group.files.length <= place.count ? place.wide : wider(place);
    const area = areaOf(group, rowsOf(group, width, ROW), name, wide, place && !place.tint.endsWith(GREY) ? place.tint : missing[i]);
    // Above everything it grows upwards, so nothing has to move for it.
    if (above) [area.x, area.y] = [others.x, others.y - APART - area.h];
    else if (place) [area.x, area.y] = [place.x, place.y];
    return area;
  });
  const known = (area: Area) => places.has(area.group.key) || area.group.kind === 'new';
  const settled: Area[] = [];
  for (const area of areas.filter(known).sort((a, b) => a.y - b.y || a.x - b.x)) {
    for (let other; (other = settled.find((item) => across(area, item, APART - 0.5))); ) area.y = other.y + other.h + APART;
    settled.push(area);
  }
  // A place that is empty now might be needed again.
  const kept = [...places].flatMap(([key, place]) => (now.has(key) ? [] : [place]));
  const fresh = areas.filter((area) => !known(area));
  if (crowded(groups)) below(fresh, [...settled, ...kept], room);
  else
    for (const area of fresh) {
      [area.x, area.y] = placeFor(area, settled, kept, room);
      settled.push(area);
    }
  for (const area of areas) if (!places.has(area.group.key)) places.set(area.group.key, placeOf(area));
  const order = new Map([...places.keys()].map((key, n) => [key, n]));
  return finish(areas.sort((a, b) => order.get(a.group.key)! - order.get(b.group.key)!), ROW, PAD, headOf(name), places, name, before.first);
}

/** The highest places under the others or at their right, on a ground of the proportions of the window. For many: it looks at the lower edge of all and not at each. */
function below(fresh: Area[], others: Box[], room: { w: number; h: number }): void {
  const { x, y, w, h } = around(others);
  const ground = [...others, ...fresh].reduce((sum, box) => sum + (box.w + APART) * (box.h + APART), 0);
  const width = Math.max(w, ...fresh.map((area) => area.w), 1.05 * Math.sqrt((Math.max(ground, w * h) * room.w) / room.h));
  const line = [{ x, y, w: width + APART }];
  for (const box of others.toSorted((a, b) => a.y + a.h - b.y - b.h)) raise(line, box.x, box.x + box.w + APART, box.y + box.h + APART);
  settle(fresh, width, x, y, line);
}

/** The free place beside or below the others with which all of them can be shown largest, and of equal ones the highest. */
function placeFor(area: Box, others: Box[], kept: Box[], room: { w: number; h: number }): [x: number, y: number] {
  const all = [...others, ...kept];
  if (all.length === 0) return [0, 0];
  const now = around(others);
  const top = Math.min(...all.map((box) => box.y));
  const [xs, ys] = [new Set(all.flatMap((box) => [box.x, box.x + box.w + APART])), new Set(all.flatMap((box) => [box.y, box.y + box.h + APART]))].map((edges) => [...edges].sort((a, b) => a - b));
  let best = { x: now.x, y: Math.max(...all.map((box) => box.y + box.h)) + APART, scale: 0 };
  for (const y of ys.filter((one) => one >= top))
    for (const x of xs) {
      const here = { x, y, w: area.w, h: area.h };
      const scale = scaleTo(others.length > 0 ? both(now, here) : here, room);
      if (scale > best.scale * 1.001 && !all.some((box) => across(here, box, APART - 0.5))) best = { x, y, scale };
    }
  return [best.x, best.y];
}
/** How large the box around the two is. */
const both = (a: Box, b: Box) => ({ w: Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x), h: Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y) });

/** At least this much larger the pictures have to be, for everything to be arranged anew under the eyes of somebody who looks at it. */
export const WORTH = 1.25;
/** How much larger everything could be shown if it were arranged anew. */
export function anew(groups: Group[], now: Plan, room: { w: number; h: number }, wide = about): { plan: Plan; gain: number } {
  const plan = arrange(groups, room, wide);
  return { plan, gain: groups.length > 0 ? scaleTo(plan.box, room) / scaleTo(now.box, room) : 1 };
}

/** For a phone: one area under the other, as wide as the screen. */
export function stack(groups: Group[], width: number, before?: Plan): Plan {
  const [side, inset, head, row] = [8, 12, 46, 112];
  const known = [...(before?.places.keys() ?? [])];
  const at = (group: Group) => (group.kind === 'new' ? -1 : known.includes(group.key) ? known.indexOf(group.key) : known.length);
  const shown = tints(groups);
  let y = 0;
  const areas = groups
    .map((group, i): Area => {
      const { tiles, h, wide } = rowsOf(group, width - 2 * (side + inset), row);
      return { group, wide, tint: before?.places.get(group.key)?.tint ?? shown[i], tiles, x: side, y: 0, w: width - 2 * side, h: head + (h || row * 0.4) + inset };
    })
    .sort((a, b) => at(a.group) - at(b.group));
  for (const area of areas) {
    area.y = y;
    y += area.h + 10;
  }
  return finish(areas, row, inset, head, new Map([...(before?.places ?? []), ...areas.map((area) => [area.group.key, placeOf(area)] as const)]));
}

const GREY = '94.5%)';
const NEUTRAL = `hsl(0 0% ${GREY}`;
/** The tint of an area comes from its pictures: the hue most of them share and no other area has yet. Skin is in all of them, so it counts less. */
function tints(groups: Group[]): string[] {
  let free = Array.from({ length: 72 }, (_, n) => n);
  const apart = Math.min(30, 300 / groups.length);
  const away = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  return groups.map(({ kind, files }) => {
    if (kind !== 'named' || free.length === 0) return NEUTRAL;
    const many = new Float64Array(72);
    let any = false;
    for (const { hue } of files) {
      if (hue === null) continue;
      any = true;
      const n = Math.floor(hue / 5) % 72;
      const weight = hue >= 5 && hue < 45 ? 0.35 : 1;
      for (let by = -2; by <= 2; by += 1) many[(n + by + 72) % 72] += weight * (3 - Math.abs(by));
    }
    let best = -1;
    // Where all its hues are taken, the nearest free one to its strongest.
    if (any) {
      const strongest = many.indexOf(Math.max(...many));
      best = free.reduce((a, n) => (a < 0 || many[n] > many[a] || (many[n] === many[a] && away(n * 5, strongest * 5) < away(a * 5, strongest * 5)) ? n : a), -1);
    }
    if (best >= 0) free = free.filter((n) => away(best * 5, n * 5) >= apart);
    return best >= 0 ? `hsl(${best * 5} 62% 93.5%)` : NEUTRAL;
  });
}

export type Direction = 'left' | 'right' | 'up' | 'down';
/** The next one in a direction: near, and rather straight ahead than aside. */
export function neighbour<T extends Box>(all: T[], from: Box, direction: Direction): T | undefined {
  const [ahead, aside] = direction === 'left' || direction === 'right' ? (['x', 'y'] as const) : (['y', 'x'] as const);
  const sign = direction === 'left' || direction === 'up' ? -1 : 1;
  const middle = (box: Box, axis: 'x' | 'y') => (axis === 'x' ? box.x + box.w / 2 : box.y + box.h / 2);
  const long = (box: Box, axis: 'x' | 'y') => (axis === 'x' ? box.w : box.h);
  let best: T | undefined;
  let least = Infinity;
  for (const box of all) {
    const way = (middle(box, ahead) - middle(from, ahead)) * sign;
    // One that lies beside it, and only its middle a little further, is no neighbour in this direction.
    if (way - (long(box, ahead) + long(from, ahead)) / 2 < -Math.min(long(box, ahead), long(from, ahead)) / 2) continue;
    const off = Math.abs(middle(box, aside) - middle(from, aside));
    const cost = Math.max(0, way - (long(box, ahead) + long(from, ahead)) / 2) + 0.2 * off + 2 * Math.max(0, off - (long(box, aside) + long(from, aside)) / 2);
    if (cost < least) [best, least] = [box, cost];
  }
  return best;
}
