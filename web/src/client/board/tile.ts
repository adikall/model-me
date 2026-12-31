/** One file on the board: a control with its picture, and what a picture cannot say. */
import type { Board, BoardFile } from '../../lib/board/model.ts';
import { clock, heard, spoken } from '../../lib/board/words.ts';
import type { Framed } from './pictures.ts';

export function make(tag: string, name: string, text = ''): HTMLElement {
  const element = document.createElement(tag);
  element.className = name;
  element.textContent = text;
  return element;
}

export interface Shown extends Framed {
  el: HTMLElement;
  button: HTMLButtonElement;
  busy?: number | 'failed';
  notes: HTMLElement[];
  chosen?: boolean;
  /** The characters whose names it was described with. */
  people?: Board['characters'];
}

let count = 0;
export function createTile(): Omit<Shown, 'file'> {
  const el = make('div', 'board-file');
  el.role = 'listitem';
  // An area says by these which files belong to it.
  el.id = `board-file-${(count += 1)}`;
  const button = document.createElement('button');
  button.type = 'button';
  button.tabIndex = -1;
  el.append(button);
  return { el, button, rank: 0, notes: [] };
}

/** Everything about a file that can be seen or heard, except where it stands. */
export function dress(shown: Shown, board: Board, file: BoardFile, busy: Shown['busy'], chosen: boolean): void {
  const { button } = shown;
  if (shown.file === file && shown.busy === busy && shown.chosen === chosen && shown.people === board.characters) return;
  Object.assign(shown, { chosen, people: board.characters });
  shown.el.classList.toggle('board-chosen', chosen);
  button.ariaLabel = [spoken(board, file), ...(busy === undefined ? [] : [busy === 'failed' ? 'not uploaded' : 'uploading']), ...(chosen ? ['chosen'] : [])].join(', ');
  if (shown.file === file && shown.busy === busy) return;
  if (shown.file === file && typeof busy === 'number' && typeof shown.busy === 'number') return move(shown, busy);
  shown.file = file;
  shown.busy = busy;
  button.style.backgroundColor = file.colour ?? '';
  // Nobody knows the shape of every file: WebM videos come without one. Such a picture stands whole in its square, on its colour.
  shown.el.classList.toggle('board-whole', !file.width || !file.height);
  const notes: HTMLElement[] = [];
  if (file.mediaType === 'audio') {
    const voice = make('span', 'board-voice');
    const sign = make('span', 'board-sound');
    sign.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 10v4M7.5 6v12M12 3v18M16.5 7.5v9M21 10v4"/></svg>';
    sign.append(file.durationMs === null ? '' : clock(file.durationMs));
    voice.append(make('b', '', heard(file)), sign);
    notes.push(voice);
  } else if (file.mediaType === 'video') notes.push(make('span', 'board-length', file.durationMs === null ? 'Video' : clock(file.durationMs)));
  if (busy === 'failed') {
    // The words where they fit, and otherwise the sign.
    const failed = make('span', 'board-failed');
    failed.append(make('b', '', 'Not uploaded'), make('i', '', '!'));
    notes.push(failed);
  } else if (busy !== undefined) {
    const bar = make('span', 'board-busy');
    bar.append(make('i', ''));
    notes.push(bar);
  }
  for (const old of shown.notes) old.remove();
  button.append(...notes);
  shown.notes = notes;
  if (typeof busy === 'number') move(shown, busy);
}
/** How far the file is on its way: the bar goes on, and nothing else is touched. */
export function move(shown: Shown, part: number): void {
  const bar = shown.notes.find((note) => note.className === 'board-busy')?.firstElementChild as HTMLElement | undefined;
  if (!bar) return;
  shown.busy = part;
  bar.style.transform = `scaleX(${part})`;
}
