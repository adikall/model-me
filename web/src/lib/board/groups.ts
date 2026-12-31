/** What a library can be sorted by, which files then stand together, and what it means to move one. No screen here. */
import type { Board, BoardFile, Change, Label, Tag, TagPatch } from './model.ts';

export type SortBy = { by: 'character' | 'shoot' | 'origin' | 'media' | 'project' } | { by: 'tag'; category: string };

export interface Group {
  /** Stays the same while the sort does: an id, or what the files have in common. */
  key: string;
  name: string;
  /** new: nobody has said anything about these files yet. rest: they have nothing of what is sorted by. */
  kind: 'new' | 'named' | 'rest';
  files: BoardFile[];
  /** Whether something can be dropped here at all. */
  takes: boolean;
}

export interface Move {
  /** One for each file that is different afterwards. The server takes 100 at a time. */
  changes: Change[];
  /** The exact way back. Its versions are those of `after`; the server's answer has the real ones. */
  undo: Change[];
  after: BoardFile[];
}

const NEW = ':new';
const REST = ':rest';
const ORIGINS: Record<string, string> = { captured: 'Originals', generated: 'AI-made' };
const MEDIA: Record<string, string> = { image: 'Photos', video: 'Videos', audio: 'Sound' };
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What a sort is called in the row to choose from. */
export const sortName = (sort: SortBy): string =>
  sort.by === 'tag' ? capital(sort.category) : { character: 'Character', shoot: 'Shoot', origin: 'Original or AI', media: 'Photo or video', project: 'Project' }[sort.by];

const restName = (sort: SortBy): string =>
  sort.by === 'tag' ? `No ${sort.category}` : { character: 'No character', shoot: 'No shoot', origin: 'Not sure', media: 'Other', project: 'No project' }[sort.by];

/** Nobody has said anything about it. Being in a project says nothing about what it shows. */
export const isNew = (file: BoardFile): boolean => file.origin === 'unknown' && file.sceneId === null && file.description === '' && file.tags.length === 0 && file.characters.length === 0;

const valuesIn = (tags: Tag[], category: string): string[] => tags.filter((tag) => tag.category === category).map((tag) => tag.value);

/** As people count: 17 before 169. */
const byName = new Intl.Collator(undefined, { numeric: true }).compare;

/** What a file has of what is sorted by. A picture of two people has two. */
function keysOf(file: BoardFile, sort: SortBy): string[] {
  switch (sort.by) {
    case 'character':
      return file.characters.map((label) => label.characterId);
    case 'shoot':
      return file.sceneId === null ? [] : [file.sceneId];
    case 'origin':
      return file.origin === 'unknown' ? [] : [file.origin];
    case 'media':
      return isNew(file) ? [] : [file.mediaType];
    case 'project':
      return file.projectIds;
    case 'tag':
      return [...new Set([...valuesIn(file.tags, sort.category), ...file.characters.flatMap((label) => valuesIn(label.tags, sort.category))])];
  }
}
const placesOf = (file: BoardFile, sort: SortBy): string[] => {
  const keys = keysOf(file, sort);
  return keys.length > 0 ? keys : [isNew(file) ? NEW : REST];
};

/** What can be sorted by here. A sort that would show one group or none is left out. */
export function sortsOf(board: Board, files: BoardFile[]): SortBy[] {
  const uses = new Map<string, number>();
  for (const file of files) for (const category of new Set([...file.tags, ...file.characters.flatMap((label) => label.tags)].map((tag) => tag.category))) uses.set(category, (uses.get(category) ?? 0) + 1);
  const categories = [...uses].sort(([a, m], [b, n]) => n - m || byName(a, b)).map(([category]) => category);
  const all: SortBy[] = [{ by: 'character' }, { by: 'shoot' }, { by: 'origin' }, { by: 'media' }, { by: 'project' }, ...categories.map((category) => ({ by: 'tag' as const, category }))];
  return all.filter((sort) => {
    const seen = new Set<string>();
    // Two are enough, and in most sorts the first few files have them.
    for (const file of files) {
      for (const key of placesOf(file, sort)) seen.add(key);
      if (seen.size > 1) return true;
    }
    return seen.size + emptyOnes(board, files, sort).length > 1;
  });
}

/** The characters, shoots or projects there are, with their names. For the other sorts the files say what there is. */
const known = (board: Board, sort: SortBy): [key: string, name: string][] =>
  sort.by === 'character'
    ? board.characters.map((item) => [item.characterId, item.name])
    : sort.by === 'shoot'
      ? board.scenes.map((item) => [item.sceneId, item.name])
      : sort.by === 'project'
        ? board.projects.map((item) => [item.projectId, item.name])
        : [];

/** With the whole library on the page, a project that was just made stands there empty, because otherwise nothing could be dropped into it. */
function emptyOnes(board: Board, files: BoardFile[], sort: SortBy): string[] {
  if (files.length < board.files.length) return [];
  const used = new Set(files.flatMap((file) => keysOf(file, sort)));
  return known(board, sort).flatMap(([key]) => (used.has(key) ? [] : [key]));
}

const nameOf = (sort: SortBy, key: string): string => (sort.by === 'origin' ? ORIGINS[key] : sort.by === 'media' ? MEDIA[key] : undefined) ?? key;

/** Each page and stage asks for the groups of the same list several times in a row, so the last answer for a list is kept as long as the list is. */
const answers = new WeakMap<BoardFile[], { board: Board; sort: string; groups: Group[] }>();
/**
 * New first, then the named groups, the largest first, and last what has nothing of this. The answer may be the one given before, so
 * nobody changes it, and a list of files that is different is another list.
 */
export function groupsOf(board: Board, files: BoardFile[], sort: SortBy): Group[] {
  const [last, asked] = [answers.get(files), JSON.stringify(sort)];
  const same = last?.sort === asked && last.board.characters === board.characters && last.board.scenes === board.scenes && last.board.projects === board.projects && last.board.files.length === board.files.length;
  if (same) return last.groups;
  const groups = grouped(board, files, sort);
  answers.set(files, { board, sort: asked, groups });
  return groups;
}
/** The group with this key, also when no file has the value any more: a value is what it says. A character, a shoot or a project that is gone is gone. */
export function groupAt(board: Board, files: BoardFile[], sort: SortBy, key: string): Group | undefined {
  const there = groupsOf(board, files, sort).find((group) => group.key === key);
  if (there || key === NEW || (key !== REST && sort.by !== 'tag' && sort.by !== 'origin')) return there;
  return { key, kind: key === REST ? 'rest' : 'named', name: key === REST ? restName(sort) : nameOf(sort, key), files: [], takes: sort.by !== 'media' };
}
function grouped(board: Board, files: BoardFile[], sort: SortBy): Group[] {
  const names = new Map(known(board, sort));
  const groups = new Map<string, Group>();
  const put = (key: string): Group => {
    let group = groups.get(key);
    if (!group) {
      const kind = key === NEW ? 'new' : key === REST ? 'rest' : 'named';
      group = { key, kind, name: kind === 'new' ? 'New' : kind === 'rest' ? restName(sort) : (names.get(key) ?? nameOf(sort, key)), files: [], takes: kind !== 'new' && sort.by !== 'media' };
      groups.set(key, group);
    }
    return group;
  };
  for (const file of files) for (const key of placesOf(file, sort)) put(key).files.push(file);
  for (const key of emptyOnes(board, files, sort)) put(key);
  if (sort.by === 'character') {
    const first = { image: 0, video: 1, audio: 2 };
    const rank = (file: BoardFile, key: string) => (isMain(file, key) ? first[file.mediaType] : 3);
    for (const group of groups.values()) group.files.sort((a, b) => rank(a, group.key) - rank(b, group.key));
  }
  const order = { new: 0, named: 1, rest: 2 };
  return [...groups.values()].sort((a, b) => order[a.kind] - order[b.kind] || b.files.length - a.files.length || byName(a.name, b.name));
}

/** Whether this is the main photo, video or voice of the character a group stands for. */
export const isMain = (file: BoardFile, groupKey: string): boolean => file.characters.some((label) => label.characterId === groupKey && label.main === true);

const same = (a: Tag, b: Tag) => a.category === b.category && a.value === b.value;
const has = (tags: Tag[], tag: Tag) => tags.some((item) => same(item, tag));
const byWord = (a: Tag, b: Tag) => (a.category === b.category ? (a.value < b.value ? -1 : a.value > b.value ? 1 : 0) : a.category < b.category ? -1 : 1);
const patched = (tags: Tag[], patch: TagPatch = {}): Tag[] => {
  const kept = tags.filter((tag) => !has(patch.remove ?? [], tag));
  return [...kept, ...(patch.add ?? []).filter((tag) => !has(kept, tag))].sort(byWord);
};
const inOrder = (ids: string[], order: string[]) => ids.sort((a, b) => order.indexOf(a) - order.indexOf(b));

/** One file after a change. `main` says for which characters 'if_free' gives it the mark. */
function changed(board: Board, file: BoardFile, change: Change, main: (characterId: string) => boolean = () => true): BoardFile {
  const { set = [], remove = [] } = change.characters ?? {};
  const labels = new Map(file.characters.filter((label) => !remove.includes(label.characterId)).map((label) => [label.characterId, label]));
  for (const { characterId, role, main: mark, tags } of set) {
    const before = labels.get(characterId);
    const next: Label = { characterId, role: role ?? before?.role ?? 'secondary_context', tags: patched(before?.tags ?? [], tags) };
    if (next.role === 'primary_identity' && (mark === 'if_free' ? before?.main || main(characterId) : (mark ?? before?.main))) next.main = true;
    labels.set(characterId, next);
  }
  const gone = change.projects?.remove ?? [];
  return {
    ...file,
    version: file.version + 1,
    origin: change.origin ?? file.origin,
    sceneId: change.sceneId === undefined ? file.sceneId : change.sceneId,
    tags: change.tags ? patched(file.tags, change.tags) : file.tags,
    characters: change.characters ? inOrder([...labels.keys()], board.characters.map((item) => item.characterId)).map((id) => labels.get(id)!) : file.characters,
    projectIds: change.projects ? inOrder([...new Set([...file.projectIds.filter((id) => !gone.includes(id)), ...(change.projects.add ?? [])])], board.projects.map((item) => item.projectId)) : file.projectIds,
  };
}

/**
 * What the server will answer to these changes, worked out here so that it can be shown at once: the changed files in the order of
 * the call, then those that lose the mark main to one of them. `board.files` has to hold every file as it is now, not only those shown.
 */
export function answerTo(board: Board, changes: Change[]): BoardFile[] {
  const now = new Map(board.files.map((file) => [file.referenceId, file]));
  const answer = new Map<string, BoardFile>();
  const others = (file: BoardFile, characterId: string) => [...now.values()].filter((other) => other.referenceId !== file.referenceId && other.mediaType === file.mediaType && isMain(other, characterId));
  const put = (file: BoardFile) => {
    now.set(file.referenceId, file);
    answer.set(file.referenceId, file);
  };
  for (const change of changes) {
    const file = now.get(change.referenceId);
    if (!file) continue;
    const next = changed(board, file, change, (characterId) => others(file, characterId).length === 0);
    put(next);
    for (const label of next.characters)
      if (label.main && !isMain(file, label.characterId))
        for (const other of others(file, label.characterId))
          put({ ...other, version: other.version + 1, characters: other.characters.map(({ main, ...rest }) => (rest.characterId === label.characterId || !main ? rest : { ...rest, main })) });
  }
  const called = new Set(changes.map((change) => change.referenceId));
  return [...answer.values()].sort((a, b) => Number(!called.has(a.referenceId)) - Number(!called.has(b.referenceId)));
}

/** What a change is about, without the file and its version. */
type What = Omit<Change, 'referenceId' | 'expectedVersion'>;

/** A label as it was. The mark main comes back unless somebody has given it to another file meanwhile: that choice is newer. */
const whole = ({ characterId, role, main, tags }: Label) => ({ characterId, role, ...(main && { main: 'if_free' as const }), ...(tags.length > 0 && { tags: { add: tags } }) });

/** Moves files from one group to another, or adds them to it. Null when nothing would be different afterwards. */
export function moveTo(board: Board, files: BoardFile[], sort: SortBy, from: Group, to: Group, how: 'move' | 'add'): Move | null {
  if (!to.takes || to.key === from.key) return null;
  const target = to.kind === 'named' ? to.key : null;
  const move: Move = { changes: [], undo: [], after: [] };
  const worn = sort.by === 'tag' && target !== null && wornByCharacters(board.files, { category: sort.category, value: target });
  for (const file of files) {
    const keys = keysOf(file, sort);
    // Several can be chosen in different groups. One that does not stand in the group it is dragged out of leaves its own.
    const source = keys.includes(from.key) ? from.key : (keys[0] ?? null);
    if (source === target) continue;
    const step = stepOf(file, sort, source, target, how === 'add', worn);
    if (!step) continue;
    const change = { referenceId: file.referenceId, expectedVersion: file.version, ...step.change };
    const after = changed(board, file, change);
    move.changes.push(change);
    move.undo.push({ referenceId: file.referenceId, expectedVersion: after.version, ...step.undo });
    move.after.push(after);
  }
  return move.changes.length > 0 ? move : null;
}

function stepOf(file: BoardFile, sort: SortBy, from: string | null, to: string | null, add: boolean, worn: boolean): { change: What; undo: What } | null {
  switch (sort.by) {
    case 'media':
      return null;
    // A file has one shoot and one origin, so there adding one is the same as moving.
    case 'shoot':
      return { change: { sceneId: to }, undo: { sceneId: file.sceneId } };
    case 'origin':
      return { change: { origin: (to ?? 'unknown') as BoardFile['origin'] }, undo: { origin: file.origin } };
    case 'project': {
      const [joins, leaves] = [to !== null && !file.projectIds.includes(to) ? [to] : [], from !== null && !add ? [from] : []];
      if (joins.length + leaves.length === 0) return null;
      const patch = (added: string[], removed: string[]) => ({ projects: { ...(added.length > 0 && { add: added }), ...(removed.length > 0 && { remove: removed }) } });
      return { change: patch(joins, leaves), undo: patch(leaves, joins) };
    }
    case 'character': {
      const old = add ? undefined : file.characters.find((label) => label.characterId === from);
      const joins = to !== null && !file.characters.some((label) => label.characterId === to);
      if (!old && !joins) return null;
      // The picture showed somebody else than it said, so role and tags go along. Which file is the main one was said about the other person.
      const label = !joins ? undefined : old ? { ...whole({ ...old, main: undefined }), characterId: to } : { characterId: to };
      return {
        change: { characters: { ...(label && { set: [label] }), ...(old && { remove: [old.characterId] }) } },
        undo: { characters: { ...(old && { set: [whole(old)] }), ...(label && { remove: [label.characterId] }) } },
      };
    }
    case 'tag':
      return tagStep(file, sort.category, from, to, worn);
  }
}

/** The value is replaced wherever it stood: on the file, or on the character who wears it. `worn`: where it goes when the file had none. */
function tagStep(file: BoardFile, category: string, from: string | null, to: string | null, worn: boolean): { change: What; undo: What } | null {
  const old = from === null ? null : { category, value: from };
  const next = to === null ? null : { category, value: to };
  const swap = (tags: Tag[]): { there: TagPatch; back: TagPatch } => {
    const added = next && !has(tags, next) ? [next] : [];
    const removed = old && has(tags, old) ? [old] : [];
    const patch = (add: Tag[], remove: Tag[]) => ({ ...(add.length > 0 && { add }), ...(remove.length > 0 && { remove }) });
    return { there: patch(added, removed), back: patch(removed, added) };
  };
  const onFile = old ? has(file.tags, old) : next !== null && !(worn && file.characters.length === 1);
  const on = old ? file.characters.filter((label) => has(label.tags, old)) : onFile || !next ? [] : file.characters;
  if (!onFile && on.length === 0) return null;
  const labels = on.map((label) => ({ characterId: label.characterId, ...swap(label.tags) }));
  const patch = (way: 'there' | 'back'): What => ({
    ...(onFile && { tags: swap(file.tags)[way] }),
    ...(labels.length > 0 && { characters: { set: labels.map((label) => ({ characterId: label.characterId, tags: label[way] })) } }),
  });
  return { change: patch('there'), undo: patch('back') };
}

/** Whether more files have this value on a character than on the file as a whole. */
function wornByCharacters(files: BoardFile[], tag: Tag): boolean {
  let more = 0;
  for (const file of files) more += Number(file.characters.some((label) => has(label.tags, tag))) - Number(has(file.tags, tag));
  return more > 0;
}
