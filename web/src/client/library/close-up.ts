/** One file up close: it comes forward from its place, shows what is there already and then the sharp picture, and flies back. */
import { isMain } from '../../lib/board/groups.ts';
import type { Board, BoardFile, PictureSize } from '../../lib/board/model.ts';
import { clock, spoken } from '../../lib/board/words.ts';
import { bytes, KINDS, ORIGINS, savedLine } from '../../lib/library/words.ts';
import { button, copy, el, one, still } from './ui.ts';

export interface CloseUpOptions {
  picture(file: BoardFile, size: PictureSize): string | null;
  original(file: BoardFile): string;
  rectOf(id: string): DOMRect | null;
  close(): void;
  /** To the next file of the same area, or the one before. */
  step(by: 1 | -1): void;
  addToProject(file: BoardFile, beside: HTMLElement): void;
  move(file: BoardFile, beside: HTMLElement): void;
  delete(file: BoardFile): void;
}

/** As on the canvas: the server makes a picture when somebody first asks for it, and has no answer for those that wait too long. */
const AGAIN = 2000;
const SELDOM = 30_000;

/** Asks for the pictures of one file until they come, each one sharper than the last. Only one that is there goes to `put`, so nobody sees a broken one. `first`: what is shown already. */
function keepAsking(sizes: PictureSize[], first: string | undefined, address: (file: BoardFile, size: PictureSize) => string | null, put: (picture: HTMLImageElement) => void) {
  let file: BoardFile;
  let ended = false;
  /** The place in `sizes` of the one that is there. */
  let there = sizes.findIndex((size) => first?.endsWith(`/${size}`));
  const asked = new Map<number, { picture: BoardFile['picture']; times: number; later?: ReturnType<typeof setTimeout> }>();
  function ask(at: number, times: number): void {
    const url = address(file, sizes[at]!);
    if (ended || at <= there || !url) return;
    const one: NonNullable<ReturnType<typeof asked.get>> = { picture: file.picture, times };
    asked.set(at, one);
    const image = el('img', { src: url, alt: '' });
    image.decode().then(
      () => {
        if (ended || at <= there) return;
        there = at;
        put(image);
      },
      () => {
        if (!ended) one.later = setTimeout(() => ask(at, times + 1), madeSince(one) ? 0 : Math.min(SELDOM, AGAIN * 2 ** times));
      },
    );
  }
  const madeSince = (one: { picture: BoardFile['picture'] }) => one.picture !== 'made' && file.picture === 'made';
  return {
    /** What the board says of the file now. */
    look(now: BoardFile): void {
      file = now;
      sizes.forEach((_, at) => {
        const one = asked.get(at);
        if (!one) return ask(at, 0);
        if (one.later === undefined || !madeSince(one)) return;
        clearTimeout(one.later);
        ask(at, one.times + 1);
      });
    },
    end(): void {
      ended = true;
      for (const { later } of asked.values()) clearTimeout(later);
    },
  };
}

const MAIN = { image: 'Main photo', video: 'Main video', audio: 'Main voice' };

export function createCloseUp(options: CloseUpOptions) {
  const box = one('[data-close-up]');
  const place = one('[data-picture]');
  const facts = one('[data-facts]');
  /** Everything else on the page rests while a file is in front. What was just done can still be undone. */
  const behind = [...document.querySelectorAll<HTMLElement>('[data-canvas], .float')];
  let shown: BoardFile | undefined;
  let pictures: ReturnType<typeof keepAsking> | undefined;

  box.addEventListener('click', ({ target }) => {
    if (target === box || target === place) options.close();
  });
  one('[data-close]').addEventListener('click', () => options.close());
  // Of the whole page: with Tab one gets out of the box, and Escape still closes it. A list or a question over it has its own Escape.
  document.addEventListener('keydown', (event) => {
    if (!shown || (event.target as Element).closest('dialog, [popover]')) return;
    if (event.key === 'Escape') options.close();
    // A video and a voice use these keys themselves.
    else if ((event.key === 'ArrowRight' || event.key === 'ArrowLeft') && !(event.target instanceof HTMLMediaElement)) options.step(event.key === 'ArrowRight' ? 1 : -1);
    else return;
    event.preventDefault();
  });

  function media(board: Board, file: BoardFile): HTMLElement {
    const failed = () => frame.replaceChildren(el('p', { textContent: 'This browser can’t play this file. You can download it.' }));
    const frame = el('div', { className: `frame ${file.mediaType}` });
    // The one on the canvas is there at once.
    const first = document.querySelector<HTMLImageElement>(`[data-canvas] img[src*="/${file.referenceId}/"]`)?.src;
    if (file.width && file.height) frame.style.setProperty('--ratio', String(file.width / file.height));
    if (file.colour) frame.style.backgroundColor = file.colour;
    if (file.mediaType === 'image') {
      // The frame says what it is, also while nothing is in it.
      frame.role = 'img';
      frame.ariaLabel = spoken(board, file);
      if (first) frame.append(el('img', { src: first, alt: '' }));
      pictures = keepAsking(['small', 'large'], first, options.picture, (picture) => frame.replaceChildren(picture));
    } else {
      const player = el(file.mediaType, { controls: true, preload: 'metadata', src: options.original(file), ariaLabel: spoken(board, file) });
      if (player instanceof HTMLVideoElement) {
        player.playsInline = true;
        if (first) player.poster = first;
        pictures = keepAsking(['large'], first, options.picture, ({ src }) => (player.poster = src));
      }
      player.addEventListener('error', failed);
      frame.append(player);
    }
    pictures?.look(file);
    return frame;
  }

  function describe(board: Board, file: BoardFile): void {
    const name = (id: string, list: { name: string }[], key: string) => list.find((item) => (item as unknown as Record<string, string>)[key] === id)?.name;
    const people = file.characters.map((label) => el('span', {}, name(label.characterId, board.characters, 'characterId') ?? '', isMain(file, label.characterId) && el('b', { textContent: MAIN[file.mediaType] })));
    const labels = [
      ...file.tags.map((tag) => el('span', { textContent: `${tag.category}: ${tag.value}` })),
      ...file.characters.flatMap((label) => label.tags.map((tag) => el('span', { textContent: `${tag.category}: ${tag.value}${file.characters.length > 1 ? ` (${name(label.characterId, board.characters, 'characterId')})` : ''}` }))),
    ];
    const size = [file.width && file.height ? `${file.width} × ${file.height} pixels` : '', file.durationMs === null ? '' : clock(file.durationMs), bytes(file.sizeBytes)].filter(Boolean).join(' · ');
    const rows: [string, (Node | string)[]][] = [
      ['Who', people],
      ['Shoot', [name(file.sceneId ?? '', board.scenes, 'sceneId') ?? '']],
      ['Labels', labels],
      ['Made', [ORIGINS[file.origin]]],
      [KINDS[file.mediaType], [size]],
      ['Came as', [file.fileName ?? '']],
      ['Projects', file.projectIds.map((id) => el('span', { textContent: name(id, board.projects, 'projectId') ?? '' }))],
    ];
    // The buttons stay the same ones while the file does, so that whoever is on one is not thrown off it by an answer of the server.
    const about = el('div', { className: 'about' }, file.description && el('p', { className: 'description', textContent: file.description }), el('dl', {}, ...rows.filter(([, values]) => values.some((value) => value !== '')).map(([term, values]) => el('div', {}, el('dt', { textContent: term }), el('dd', {}, ...values)))), el('p', { className: 'quiet', textContent: savedLine(file) }));
    const before = facts.querySelector('.about');
    if (before && shown?.referenceId === file.referenceId) {
      facts.querySelector('.name code')!.textContent = file.name;
      return before.replaceWith(about);
    }
    const download = el('a', { className: 'line-button', href: `${options.original(file)}?download=1`, download: '', textContent: 'Download' });
    const now = () => shown!;
    facts.replaceChildren(
      el('div', { className: 'name' }, el('code', { textContent: file.name }), button('Copy', () => void copy(now().name, 'Name copied. Your agent finds the file by it.'), { className: 'line-button', ariaLabel: 'Copy the name' })),
      about,
      el('div', { className: 'does' }, download, button('Add to project', () => options.addToProject(now(), one('[data-facts] [data-does=project]')), { className: 'line-button', data: { does: 'project' } }), button('Move to', () => options.move(now(), one('[data-facts] [data-does=move]')), { className: 'line-button', data: { does: 'move' } }), button('Delete', () => options.delete(now()), { className: 'line-button red' })),
    );
  }

  /** From where the file stands to where it is shown, or the other way round. */
  function fly(id: string, back: boolean): Promise<unknown> {
    const [from, frame] = [options.rectOf(id), place.firstElementChild as HTMLElement | null];
    if (!from || !frame || still()) return Promise.resolve();
    const to = frame.getBoundingClientRect();
    const away = { transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` };
    const steps = [away, { transform: 'none' }];
    frame.style.transformOrigin = '0 0';
    box.animate(back ? [{ backgroundColor: 'rgb(255 255 255 / 0)' }] : [{ backgroundColor: 'rgb(255 255 255 / 0)' }, {}], { duration: 240 });
    return frame.animate(back ? steps.reverse() : steps, { duration: 260, easing: 'cubic-bezier(.2,.8,.2,1)' }).finished;
  }

  return {
    get id() {
      return shown?.referenceId;
    },
    show(board: Board, file: BoardFile): void {
      const [first, other] = [!shown, shown?.referenceId !== file.referenceId];
      describe(board, file);
      shown = file;
      box.ariaLabel = spoken(board, file);
      if (!other) {
        const named = place.querySelector('[aria-label]');
        if (named) named.ariaLabel = box.ariaLabel;
        return pictures?.look(file);
      }
      pictures?.end();
      pictures = undefined;
      place.replaceChildren(media(board, file));
      if (!first) return;
      box.hidden = false;
      delete box.dataset.leaving;
      behind.forEach((part) => (part.inert = true));
      one('[data-close]').focus();
      void fly(file.referenceId, false);
    },
    async hide(): Promise<string | undefined> {
      const id = shown?.referenceId;
      if (!id) return undefined;
      shown = undefined;
      pictures?.end();
      behind.forEach((part) => (part.inert = false));
      facts.replaceChildren();
      box.dataset.leaving = '';
      await fly(id, true);
      delete box.dataset.leaving;
      // Another one may have been opened meanwhile.
      if (shown) return undefined;
      box.hidden = true;
      place.replaceChildren();
      return id;
    },
  };
}
