/** What the board says about a file. */
import type { Board, BoardFile } from './model.ts';

/** The part of a file's name that a person can read: without the id and the ending, which only agents need. */
export const readable = (file: BoardFile): string => file.name.match(/^(.+)_ref_[0-9a-z]+\.\w+$/)?.[1] ?? file.fileName ?? file.name;

/** What a sound is, in words that mean something to a person. The name that agents know it by does not. */
export const heard = (file: BoardFile): string => file.description || file.fileName || 'Sound';

/** One line that fits: words are left out of the middle, and only a word that is too long by itself is cut. The beginning and the end say most. */
export function shortened(text: string, fits: (text: string) => boolean): string {
  if (fits(text)) return text;
  const words = text.match(/[^\s_-]+[\s_-]*/g) ?? [text];
  for (let left = words.length - 1; left > 1; left -= 1) {
    const [head, tail] = [words.slice(0, Math.ceil(left / 2)), words.slice(words.length - Math.floor(left / 2))];
    const short = `${head.join('').replace(/[\s_-]+$/, '')}…${tail.join('')}`;
    if (fits(short)) return short;
  }
  for (let left = text.length - 1; left > 1; left -= 1) {
    const short = `${text.slice(0, Math.ceil(left / 2))}…${text.slice(text.length - Math.floor(left / 2))}`;
    if (fits(short)) return short;
  }
  return '…';
}

/** 7000 → 0:07, and 3723000 → 1:02:03. */
export function clock(ms: number): string {
  const seconds = Math.max(ms > 0 ? 1 : 0, Math.round(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

const KIND = { image: { captured: 'Photo', generated: 'AI-made picture', unknown: 'Picture' }, video: { captured: 'Video', generated: 'AI-made video', unknown: 'Video' }, audio: { captured: 'Voice', generated: 'AI-made voice', unknown: 'Sound' } } as const;

/** For whoever hears the board instead of seeing it: what it is, who is in it and what it shows. */
export function spoken(board: Board, file: BoardFile): string {
  const names = file.characters.flatMap((label) => board.characters.find((item) => item.characterId === label.characterId)?.name ?? []);
  const what = KIND[file.mediaType][file.origin] + (names.length > 0 ? ` of ${names.join(' and ')}` : '');
  return [what, file.description || readable(file), ...(file.durationMs === null ? [] : [clock(file.durationMs)])].join(', ');
}
