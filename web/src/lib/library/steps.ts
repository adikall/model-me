/** What a person can do to their library, as data, and how each of it looks on the board before the server has answered. */
import { answerTo } from '../board/groups.ts';
import type { Board, BoardFile, Change, Tag } from '../board/model.ts';
import type { Seen } from './server.ts';

export type Step =
  /** Each change has the version of the file it was worked out from, and the store sends no other. The numbers are its own, for Undo. */
  | { kind: 'change'; changes: Change[]; n?: number; undoes?: { n: number; press: number } }
  /** Exactly what the person was shown when they were asked. */
  | { kind: 'delete'; files: Seen[]; seen: string }
  /** `projectId` is made up here until the server has given one. */
  | { kind: 'make'; projectId: string; name: string }
  /** The version that the board showed when the form for the name was opened. */
  | { kind: 'rename'; projectId: string; name: string; expectedVersion: number }
  /** The version and the number of files that the person was shown when they were asked. */
  | { kind: 'drop'; projectId: string; expectedVersion: number; expectedFiles: number };
export type ChangeStep = Extract<Step, { kind: 'change' }>;

/** The server changes this many files in one go, and deletes this many. */
const AT_ONCE = 100;
export const DELETE_AT_ONCE = 1000;
export const inParts = <T>(all: T[]): T[][] => Array.from({ length: Math.ceil(all.length / AT_ONCE) }, (_, i) => all.slice(i * AT_ONCE, (i + 1) * AT_ONCE));

type Lists<T> = { add?: T[]; remove?: T[] };

/** What is said twice is there once, and of adding and removing the same the later one counts. */
function bothOf<T>(one: Lists<T> | undefined, later: Lists<T> | undefined): Lists<T> | undefined {
  if (!one || !later) return later ?? one;
  const said = new Set([...(later.add ?? []), ...(later.remove ?? [])].map((item) => JSON.stringify(item)));
  const list = (which: 'add' | 'remove') => [...(one[which] ?? []).filter((item) => !said.has(JSON.stringify(item))), ...(later[which] ?? [])];
  const [add, remove] = [list('add'), list('remove')];
  return { ...(add.length && { add }), ...(remove.length && { remove }) };
}

type Characters = NonNullable<Change['characters']>;

function bothCharacters(one: Characters | undefined, later: Characters | undefined): Characters | undefined {
  if (!one || !later) return later ?? one;
  const set = new Map((one.set ?? []).filter((item) => !later.remove?.includes(item.characterId)).map((item) => [item.characterId, item]));
  for (const item of later.set ?? []) {
    const before = set.get(item.characterId);
    const tags = bothOf(before?.tags, item.tags);
    set.set(item.characterId, { ...before, ...item, ...(tags && { tags }) });
  }
  const remove = [...new Set([...(one.remove ?? []).filter((id) => !set.has(id)), ...(later.remove ?? [])])];
  return { ...(set.size && { set: [...set.values()] }), ...(remove.length && { remove }) };
}

/** One change for each file, because the server takes a file once in a call and the same picture can be dropped onto two areas. */
export function joined(changes: Change[]): Change[] {
  const all = new Map<string, Change>();
  for (const change of changes) {
    const before = all.get(change.referenceId);
    const [tags, projects, characters] = [bothOf(before?.tags, change.tags), bothOf(before?.projects, change.projects), bothCharacters(before?.characters, change.characters)];
    all.set(change.referenceId, { ...before, ...change, ...(tags && { tags }), ...(projects && { projects }), ...(characters && { characters }) });
  }
  return [...all.values()];
}

/** The board as it is once this has happened. What is not there any more is left alone. */
export function after(board: Board, step: Step): Board {
  switch (step.kind) {
    case 'change': {
      const answer = new Map(answerTo(board, step.changes).map((file) => [file.referenceId, file]));
      return { ...board, files: board.files.map((file) => answer.get(file.referenceId) ?? file) };
    }
    case 'delete': {
      const gone = new Set(step.files.map((file) => file.referenceId));
      const files = board.files.filter((file) => !gone.has(file.referenceId));
      const scenes = board.scenes.map((scene) => (gone.has(scene.anchorReferenceId ?? '') ? { ...scene, anchorReferenceId: null } : scene));
      return { ...board, files, scenes, fileCount: board.fileCount - (board.files.length - files.length) };
    }
    case 'make':
      return { ...board, projects: [...board.projects, { projectId: step.projectId, name: step.name, version: 1 }] };
    case 'rename':
      return { ...board, projects: board.projects.map((p) => (p.projectId === step.projectId ? { ...p, name: step.name, version: p.version + 1 } : p)) };
    case 'drop':
      return {
        ...board,
        projects: board.projects.filter((p) => p.projectId !== step.projectId),
        files: board.files.map((file) => (file.projectIds.includes(step.projectId) ? { ...file, version: file.version + 1, projectIds: file.projectIds.filter((id) => id !== step.projectId) } : file)),
      };
  }
}

/** Whether the board is like this already, so that a step whose answer got lost is known to have arrived. */
export function isDone(board: Board, step: Step): boolean {
  switch (step.kind) {
    case 'change': {
      const now = new Map(board.files.map((file) => [file.referenceId, file]));
      // Doing it once more would make nothing different.
      return step.changes.every((change) => now.has(change.referenceId)) && answerTo(board, step.changes).every((file) => JSON.stringify({ ...file, version: 0 }) === JSON.stringify({ ...now.get(file.referenceId), version: 0 }));
    }
    case 'delete':
      return after(board, step).files.length === board.files.length;
    case 'make':
      return board.projects.some((p) => p.name === step.name);
    case 'rename':
      return board.projects.some((p) => p.projectId === step.projectId && p.name === step.name);
    case 'drop':
      return !board.projects.some((p) => p.projectId === step.projectId);
  }
}

const words = (tags: Tag[]) => tags.map((tag) => JSON.stringify([tag.category, tag.value])).sort();
/** All that can be changed about a file, in an order of its own. */
const saidOf = (file: BoardFile) =>
  JSON.stringify([file.description, file.origin, file.sceneId, [...file.projectIds].sort(), words(file.tags), file.characters.map(({ characterId, role, main, tags }) => JSON.stringify([characterId, role, main === true, words(tags)])).sort()]);
/** The files that this step alone has changed between two boards: one version on, and with exactly what it gives. */
export function changedBy(step: Step, before: Board, now: Board): BoardFile[] {
  const [was, expected] = [new Map(before.files.map((file) => [file.referenceId, file])), new Map(after(before, step).files.map((file) => [file.referenceId, file]))];
  return now.files.filter((file) => was.get(file.referenceId)?.version === file.version - 1 && saidOf(expected.get(file.referenceId)!) === saidOf(file));
}

/** The ids a step is about, to find the ones that build on one that did not happen. */
export const about = (step: Step): string[] => (step.kind === 'change' ? step.changes.map((c) => c.referenceId) : step.kind === 'delete' ? step.files.map((f) => f.referenceId) : [step.projectId]);
