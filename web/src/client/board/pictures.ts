/** Loads the pictures of the tiles: the smallest size that is sharp, those in the middle first, and the next one only once it is decoded. */
import type { BoardFile, PictureSize } from '../../lib/board/model.ts';

const SIDES: [PictureSize, number][] = [['tiny', 96], ['small', 480], ['large', Infinity]];
/** A picture may be shown this much larger than it is before anybody sees it. */
const SLACK = 1.15;
/** Decoding takes a frame, so with few at once a wall of small pictures would fill slowly. */
const AT_ONCE = 32;
/** Every one that comes in makes the browser draw the ground again, so they come in together, this many milliseconds apart. */
const TOGETHER = 150;
/** The server makes a picture when somebody first asks for it, a few at a time, and has no answer for those that wait too long. */
const AGAIN = 2000;
const SELDOM = 30_000;

export interface Framed {
  file: BoardFile;
  button: HTMLElement;
  image?: HTMLImageElement;
  /** The address of the picture that is there, and its place in SIDES. */
  url?: string;
  rank: number;
  /** The one on its way. */
  asked?: string;
  /** The one that did not come, how often, what the board said of the picture then, and when it is asked for again. */
  failed?: { url: string; times: number; picture: BoardFile['picture']; at: number };
}
export interface Wanted {
  shown: Framed;
  /** The longer side in pixels of this screen. */
  side: number;
  /** From the middle of the view. */
  far: number;
  /** In view, and not only near it. */
  seen: boolean;
}

/** `look`: want() is to be called again. */
export function createPictures(address: (file: BoardFile, size: PictureSize) => string | null, look: () => void) {
  let queue: { shown: Framed; url: string; rank: number }[] = [];
  let loading = 0;
  let ready: (() => void)[] = [];
  let next: ReturnType<typeof setTimeout> | undefined;
  /** The first ones at once, and those after them with the next lot. */
  function hang() {
    if (next !== undefined || ready.length === 0) return;
    for (const one of ready) one();
    ready = [];
    next = setTimeout(() => {
      next = undefined;
      hang();
    }, TOGETHER);
  }

  let later: ReturnType<typeof setTimeout> | undefined;
  function want(tiles: Wanted[]) {
    const now = performance.now();
    let soonest = Infinity;
    queue = tiles
      .sort((a, b) => a.far - b.far)
      .flatMap(({ shown, side, seen }) => {
        const { file } = shown;
        // The server never enlarges, so beyond the file's own size there is nothing more to get.
        const longest = Math.min(side, Math.max(file.width ?? Infinity, file.height ?? Infinity));
        const least = SIDES.findIndex(([, most]) => longest <= most * SLACK);
        const has = shown.url !== undefined && shown.url === address(file, SIDES[shown.rank][0]);
        if (has && shown.rank >= least) return [];
        const url = address(file, SIDES[least][0]);
        if (url === null || url === shown.asked || url === shown.url) return [];
        const { failed } = shown;
        // One that is made by now comes at once, and any other only while somebody sees where it is missing.
        if (failed?.url === url && (failed.picture === 'made' || file.picture !== 'made') && !(seen && failed.at <= now)) {
          if (seen) soonest = Math.min(soonest, failed.at);
          return [];
        }
        return [{ shown, url, rank: least }];
      });
    clearTimeout(later);
    if (soonest < Infinity) later = setTimeout(look, soonest - now);
    while (loading < AT_ONCE && queue.length > 0) load(queue.shift()!);
  }

  function load({ shown, url, rank }: (typeof queue)[number]) {
    const { picture } = shown.file;
    const image = new Image();
    image.alt = '';
    image.draggable = false;
    image.src = url;
    shown.asked = url;
    loading += 1;
    image
      .decode()
      .then(() => {
        ready.push(() => {
          if (shown.asked !== url) return;
          if (shown.image) shown.image.replaceWith(image);
          else shown.button.prepend(image);
          Object.assign(shown, { image, url, rank, asked: undefined, failed: undefined });
        });
        hang();
      })
      // Until then it stays its colour, or the smaller picture.
      .catch(() => {
        if (shown.asked !== url) return;
        const times = shown.failed?.url === url ? shown.failed.times + 1 : 0;
        Object.assign(shown, { asked: undefined, failed: { url, times, picture, at: performance.now() + Math.min(SELDOM, AGAIN * 2 ** times) } });
        look();
      })
      .finally(() => {
        loading -= 1;
        while (loading < AT_ONCE && queue.length > 0) load(queue.shift()!);
      });
  }
  function stop() {
    queue = [];
    ready = [];
    clearTimeout(next);
    clearTimeout(later);
  }
  return { want, stop };
}
