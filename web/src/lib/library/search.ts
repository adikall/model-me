/** Finding files in what the page has already. */
import type { Board, BoardFile } from '../board/model.ts';

/** Capitals and accents make no difference. */
const plain = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
/** The words of each file are put together once for each board. */
const known = new WeakMap<Board, Map<BoardFile, string>>();

function wordsOf(board: Board): Map<BoardFile, string> {
  let words = known.get(board);
  if (!words) {
    const names = new Map<string, string>([...board.characters.map((c) => [c.characterId, c.name] as const), ...board.scenes.map((s) => [s.sceneId, s.name] as const), ...board.projects.map((p) => [p.projectId, p.name] as const)]);
    words = new Map(
      board.files.map((file) => {
        const ids = [...file.characters.map((c) => c.characterId), ...(file.sceneId ? [file.sceneId] : []), ...file.projectIds];
        const tags = [...file.tags, ...file.characters.flatMap((c) => c.tags)].map((tag) => `${tag.category} ${tag.value}`);
        return [file, plain([...ids.map((id) => names.get(id) ?? ''), file.description, ...tags, file.fileName ?? '', file.name].join('\n'))];
      }),
    );
    known.set(board, words);
  }
  return words;
}

/** The files every word of `find` occurs in. */
export function found(board: Board, find: string): BoardFile[] {
  const wanted = plain(find).split(/\s+/).filter(Boolean);
  if (!wanted.length) return board.files;
  const words = wordsOf(board);
  return board.files.filter((file) => wanted.every((word) => words.get(file)!.includes(word)));
}
