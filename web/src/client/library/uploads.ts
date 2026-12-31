/**
 * Files on their way from this computer. They stand on the board at once, each where it was dropped, and stay there until the
 * page is loaded anew, in whatever order they arrive. What arrived is taken in together, at most twice a second, because every
 * time lays the whole board out. How a file is sent and how a still is taken is in ../files.
 */
import { groupAt, moveTo, type Move, type SortBy } from '../../lib/board/groups.ts';
import type { Board, BoardFile } from '../../lib/board/model.ts';
import { arrived, didNotArrive, neverTaken, notTaken, underWay, type More, type Never } from '../../lib/library/sending.ts';
import { joined } from '../../lib/library/steps.ts';
import { isMadeUp, type Store } from '../../lib/library/store.ts';
import { createStills } from '../files/still.ts';
import { createUploads as createSender, type Sending, type Why } from '../files/upload.ts';
import { button, el, one, say } from './ui.ts';

/** An area files were dropped on: they get what it stands for once they are saved. */
export interface Target {
  sort: SortBy;
  to: string;
}
interface Item {
  /** What the board knows it by. The canvas goes on doing so when it is saved. */
  key: string;
  /** As it stands on the board until it is saved. */
  tile: BoardFile;
  /** Let go of once it is saved. */
  file?: File;
  /** A small copy. The whole picture would take 50 MB of memory and the time of the page. */
  copy?: string;
  project?: string;
  target?: Target;
  /** Not there yet while its project waits for an id. */
  sending?: Sending;
  /** What was last heard of that. */
  heard?: Pick<Sending, 'state' | 'sent'>;
  /** The file it is in the library. */
  id?: string;
  /** The library had it. It leaves its place when the others are there too, so that nothing moves before. */
  already?: boolean;
}

export interface UploadOptions {
  store: Store;
  address(file: { referenceId: string }, what: string): string;
  /** Another tile, or a tile that is different. */
  changed(): void;
  /** Bytes have moved, and nothing else. */
  progress(key: string, part: number): void;
}

/** What is said once and not tried again. An empty file comes back as one of the wrong size. */
const NEVER: Partial<Record<Why, Never>> = { type: 'type', size: 'size', full: 'full', 'no-plan': 'no-plan' };
const EVERY_MS = 500;
const COPY_WIDTH = 480;
const COPIES_AT_ONCE = 2;

export function createUploads({ store, address, changed, progress }: UploadOptions) {
  /** In the order in which they stand. */
  let items: Item[] = [];
  const byKey = new Map<string, Item>();
  const bySending = new Map<string, Item>();
  let count = 0;
  /** The id of a saved file → the key it stood there with. */
  const keys = new Map<string, string>();
  /** What was not taken, by its reason. */
  const never = new Map<Never, string[]>();
  /** Since nothing was on its way: how many are there, and the names of those that had been. */
  let [done, already]: [number, string[]] = [0, []];
  /** Files that wait for a small copy, the next one first. */
  let uncopied: Item[] = [];
  let copying = 0;
  /** Made with the first use, and never before the board has said which library this is. */
  const once = <T>(make: (workspaceId: string) => T) => {
    let made: T | undefined;
    return (): T => {
      const { workspaceId } = store.board;
      if (!made && !workspaceId) throw new Error('No library yet');
      return (made ??= make(workspaceId!));
    };
  };
  const sender = once((workspaceId) => createSender({ workspaceId, onChange: look }));
  const stills = once((workspaceId) => createStills({ workspaceId, onMade: () => void store.refresh() }));

  const failed = (item: Item) => item.id === undefined && item.sending?.state === 'failed';
  const active = (item: Item) => item.id === undefined && !failed(item);

  /** What the area stands for, given to these files. Added and never moved: one that was there already keeps what it has. */
  function labelled(board: Board, some: BoardFile[], { sort, to }: Target): Move | null {
    const ids = new Set(some.map((file) => file.referenceId));
    const files = [...some, ...board.files.filter((file) => !ids.has(file.referenceId))];
    const group = groupAt({ ...board, files }, files, sort, to);
    return group ? moveTo({ ...board, files }, some, sort, { ...group, key: '' }, group, 'add') : null;
  }
  /** The files of each area that some were dropped on. */
  function byTarget(some: Item[]): Item[][] {
    const groups = new Map<string, Item[]>();
    for (const item of some) {
      if (!item.target) continue;
      const area = JSON.stringify(item.target);
      if (!groups.has(area)) groups.set(area, []);
      groups.get(area)!.push(item);
    }
    return [...groups.values()];
  }

  /** Worked out once for each board and each change here, because every drawing asks several times. */
  let made: { from: Board; gives: Board } | undefined;
  let different = false;
  const touch = () => {
    made = undefined;
    different = true;
  };
  function together(from: Board): Board {
    if (!items.length) return from;
    if (made?.from === from) return made.gives;
    const there = new Map(from.files.map((file) => [file.referenceId, file]));
    const standing = items.filter((item) => item.id === undefined || item.already);
    const tiles = new Map(standing.map((item) => [item.key, item.tile]));
    for (const some of byTarget(standing)) for (const file of labelled(from, some.map((item) => item.tile), some[0]!.target!)?.after ?? []) tiles.set(file.referenceId, file);
    const mine = items.flatMap((item) => tiles.get(item.key) ?? there.get(item.id!) ?? []);
    const placed = new Set(mine);
    made = { from, gives: { ...from, files: [...mine, ...from.files.filter((file) => !placed.has(file))] } };
    return made.gives;
  }

  /* What is said */
  const line = one('[data-uploading]');
  const list = one('[data-sending]');
  function tell(): void {
    const rest = items.filter(active);
    line.hidden = rest.length === 0;
    if (rest.length) line.textContent = underWay(done, rest.map((item) => item.tile.fileName!));
    const lost = items.filter(failed);
    const lines: { who: string; says: string; more?: More; leave: () => void; again: (() => void) | undefined }[] = [
      ...[...never].map(([why, names]) => ({ ...notTaken(why, names), leave: () => void never.delete(why), again: undefined })),
      ...(lost.length ? [{ ...didNotArrive(lost.map((item) => item.tile.fileName!), lost.some((item) => item.sending!.why === 'signed-out')), leave: () => remove(lost), again: () => lost.forEach((item) => sender().retry(item.sending!.key)) }] : []),
    ];
    const says = JSON.stringify(lines);
    // Made anew only when something in it is different, so that the focus stays where it is.
    if (list.dataset.says === says) return;
    list.dataset.says = says;
    list.hidden = lines.length === 0;
    const act = (what: () => void) => () => {
      what();
      update();
    };
    list.replaceChildren(
      ...lines.map(({ who, says, more, leave, again }) => el('li', {}, el('span', {}, el('bdi', { textContent: who }), ` ${says}`, more && ' ', more && el('a', { href: more.href, textContent: more.text })), again && button('Try again', act(again)), button('×', act(leave), { className: 'square', ariaLabel: `Dismiss: ${who}` }))),
    );
  }
  function update(): void {
    touch();
    tell();
    changed();
  }

  /* Small copies */
  async function copyOf(file: File): Promise<{ url: string; width: number; height: number }> {
    const bitmap = await createImageBitmap(file, { resizeWidth: COPY_WIDTH, resizeQuality: 'medium' });
    const { width, height } = bitmap;
    const canvas = el('canvas', { width, height });
    canvas.getContext('bitmaprenderer')!.transferFromImageBitmap(bitmap);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, file.type === 'image/jpeg' ? 'image/jpeg' : 'image/webp', 0.8));
    return { url: URL.createObjectURL(blob!), width, height };
  }
  function copyMore(): void {
    while (copying < COPIES_AT_ONCE && uncopied.length) {
      const item = uncopied.shift()!;
      if (!item.file) continue;
      copying += 1;
      copyOf(item.file)
        .then(({ url, width, height }) => {
          if (!item.file) return URL.revokeObjectURL(url);
          item.copy = url;
          item.tile = { ...item.tile, width, height, picture: 'made' };
          touch();
          soon();
        })
        // This browser cannot read it. It stands there plainly until the server has answered.
        .catch(() => undefined)
        .finally(() => {
          copying -= 1;
          copyMore();
        });
    }
  }

  /* On the way and back */
  function letGo(item: Item): void {
    if (item.copy) URL.revokeObjectURL(item.copy);
    item.copy = item.file = undefined;
    const { sending } = item;
    item.sending = undefined;
    if (!sending) return;
    bySending.delete(sending.key);
    sender().dismiss(sending.key);
  }
  function remove(some: Item[]): void {
    const gone = new Set(some);
    items = items.filter((item) => !gone.has(item));
    for (const item of some) {
      byKey.delete(item.key);
      letGo(item);
    }
    touch();
  }
  /** The sender has news. Bytes only move the bar, everything else waits for the others. */
  function look(all: readonly Sending[]): void {
    for (const { key, state, sent, file } of all) {
      const item = bySending.get(key);
      if (!item || (item.heard?.state === state && item.heard.sent === sent)) continue;
      if (state === 'sending') progress(item.key, sent / Math.max(1, file.size));
      else if (state !== 'waiting' && item.heard?.state !== state) soon();
      item.heard = { state, sent };
    }
  }

  let [last, waiting]: [number, ReturnType<typeof setTimeout> | undefined] = [-EVERY_MS, undefined];
  const soon = () => void (waiting ??= setTimeout(takeIn, Math.max(0, last + EVERY_MS - performance.now())));
  function takeIn(): void {
    waiting = undefined;
    const came = items.filter((item) => item.sending?.saved);
    const saved = new Map<string, BoardFile>();
    for (const item of came) {
      const file = item.sending!.saved!;
      saved.set(file.referenceId, file);
      item.id = file.referenceId;
      if (item.sending!.alreadyThere) {
        item.already = true;
        already.push(item.tile.fileName!);
      } else keys.set(file.referenceId, item.key);
      if (file.mediaType === 'video' && file.picture === 'not_yet') stills().want(file.referenceId, item.file!);
    }
    done += came.length;
    const refused = items.filter((item) => failed(item) && NEVER[item.sending!.why!]);
    for (const { sending, file, tile } of refused) note(sending!.why === 'size' && !file!.size ? 'empty' : NEVER[sending!.why!]!, tile.fileName!);
    remove(refused);
    came.forEach(letGo);
    if (came.length) touch();
    if (done && !items.some(active)) {
      say(arrived(done, already));
      [done, already] = [0, []];
      remove(items.filter((item) => item.already));
    }
    tell();
    if (came.length)
      store.add([...saved.values()], (board) => {
        const there = new Map(board.files.map((file) => [file.referenceId, file]));
        const moves = byTarget(came).flatMap((some) => labelled(board, [...new Set(some.flatMap((item) => there.get(item.id!) ?? []))], some[0]!.target!) ?? []);
        return { changes: joined(moves.flatMap((move) => move.changes)), undo: joined(moves.flatMap((move) => move.undo)) };
      });
    else if (different || items.some(failed)) changed();
    different = false;
    last = performance.now();
  }
  const note = (why: Never, name: string) => never.set(why, [...(never.get(why) ?? []), name]);

  /** Dropped before the first answer of the board. They go once it is there. */
  let early: Item[] = [];
  function start(some: Item[]): void {
    if (!store.board.workspaceId) return void early.push(...some);
    if (!some.length) return;
    const sendings = sender().add(some.map((item) => item.file!), some[0]!.project);
    some.forEach((item, i) => bySending.set((item.sending = sendings[i]!).key, item));
  }

  return {
    keys,
    /** The id a file has by now, for one that was known before it was saved. */
    now: (referenceId: string) => byKey.get(referenceId)?.id ?? referenceId,
    get busy(): Map<string, number | 'failed'> {
      return new Map(items.flatMap((item) => (item.id === undefined ? [[item.key, failed(item) ? 'failed' : (item.sending?.sent ?? 0) / Math.max(1, item.tile.sizeBytes)] as const] : [])));
    },
    get sending(): boolean {
      return items.some(active);
    },
    /** Something was dropped here that is not in the library: it is on its way, or did not arrive. */
    get missing(): boolean {
      return items.some((item) => item.id === undefined && !item.sending?.saved);
    },
    /** The library is known, so what waited for that goes now. A project that is not in it was only in the address. */
    begin({ projects }: Board): void {
      if (!early.length) return;
      const some = early;
      early = [];
      for (const item of some) {
        if (!item.project || projects.some((p) => p.projectId === item.project)) continue;
        item.project = undefined;
        item.tile = { ...item.tile, projectIds: [] };
      }
      touch();
      start(some);
    },
    has: (file: BoardFile) => byKey.has(file.referenceId),
    pictureOf: (file: BoardFile): string | null | undefined => (byKey.has(file.referenceId) ? (byKey.get(file.referenceId)!.copy ?? null) : undefined),
    with: together,
    send(files: File[], project?: string, target?: Target): void {
      const some: Item[] = [];
      for (const file of files) {
        const why = neverTaken(file.name);
        if (why) {
          note(why, file.name);
          continue;
        }
        const kind = file.type.split('/')[0];
        const key = `new-file-${(count += 1)}.`;
        const tile: BoardFile = {
          referenceId: key, version: 0, name: file.name, mediaType: kind === 'video' || kind === 'audio' ? kind : 'image', format: '', width: null, height: null, durationMs: null, sizeBytes: file.size,
          picture: 'none', colour: null, hue: null, description: '', fileName: file.name, origin: 'unknown', savedBy: null, sceneId: null, projectIds: project ? [project] : [], tags: [], characters: [], createdAt: new Date().toISOString(),
        };
        const item: Item = { key, tile, file, ...(project && { project }), ...(target && { target }) };
        byKey.set(key, item);
        some.push(item);
        if (kind === 'image') uncopied.push(item);
      }
      items = [...some, ...items];
      if (!(project && isMadeUp(project))) start(some);
      update();
      copyMore();
    },
    /** Dragged while it is on its way. */
    label(files: BoardFile[], target: Target): void {
      if (!files.length) return;
      for (const file of files) byKey.get(file.referenceId)!.target = target;
      update();
    },
    /** The files of a new project go now that it has its id. Without one it was refused, and they go into the library alone. */
    named(madeUp: string, projectId?: string): void {
      const some = items.filter((item) => item.project === madeUp);
      for (const item of some) {
        item.project = projectId;
        item.tile = { ...item.tile, projectIds: projectId ? [projectId] : [] };
      }
      for (const { target } of items) if (target?.to === madeUp && projectId) target.to = projectId;
      touch();
      // The board with the new id is a moment away.
      queueMicrotask(() => start(some));
    },
    /** What came into view: its small copies are made first, and videos that have no picture yet get theirs from this browser. */
    seen(files: BoardFile[]): void {
      const first = new Set(files.map((file) => byKey.get(file.referenceId)));
      if (uncopied.some((item) => first.has(item))) uncopied = [...uncopied.filter((item) => first.has(item)), ...uncopied.filter((item) => !first.has(item))];
      for (const file of files) if (file.mediaType === 'video' && file.picture === 'not_yet') stills().want(file.referenceId, address(file, 'original'));
    },
  };
}
