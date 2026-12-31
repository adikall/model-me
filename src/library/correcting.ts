import type * as z from 'zod';
import type { Tx } from '../db/tx.ts';
import { OperationError } from '../ops/errors.ts';
import type { InputIssue } from '../ops/errors.ts';
import { addToProjects, projectsThere, takeFromProjects } from './projects.ts';
import { MAIN_NEEDS_ROLE } from './saving.ts';
import type { referenceCorrectInput } from './schemas.ts';
import * as store from './store.ts';

/**
 * Changing what is recorded about files: up to twenty for an agent (reference_correct), up to a hundred for a
 * person who drags them on the board. Both go by the same rules, and it takes the same number of statements
 * however many files there are, because other writes may wait for it.
 */
type FromAgent = z.output<typeof referenceCorrectInput>['files'][number];
type OneFile = Omit<FromAgent, 'characters'>;
type Shown = NonNullable<FromAgent['characters']>['set'][number];
export interface Correction extends OneFile {
  characters?: {
    /** 'if_free' takes the mark of a main file only where no other file has it. Undoing sends it, so that it takes back nobody's later choice. */
    set: (Omit<Shown, 'main'> & { main?: boolean | 'if_free' | undefined })[];
    remove: string[];
  } | undefined;
  projects?: { add: string[]; remove: string[] } | undefined;
}

export interface Corrections {
  /** Whether it has to take its turn alone (see store.takeTurn). */
  alone: boolean;
  /** Does it in a transaction that has its turn. Whatever is wrong refuses all of it, except for the files in `stale` and `behind`, which are left as they are. */
  apply: (tx: Tx) => Promise<Done>;
}
export interface Done {
  /** The files that were changed, in the order of the call, and the ones that lost the mark of a main file, all at their new version. */
  files: { referenceId: string; version: number }[];
  noLongerMain: (store.Mark & { version: number })[];
  /** They have another version than expected. */
  stale: { index: number; referenceId: string }[];
  /** They were to replace a main file that is left itself. Whoever marked that one may have done it after the caller read it, so nothing takes the mark away. */
  behind: string[];
}

/**
 * Checks what can be checked without the library, and throws what is wrong. `list` is the field of the input
 * the files stand in, for the paths of issues.
 */
export function corrections(changes: Correction[], list: 'files' | 'changes'): Corrections {
  const at = (index: number, field: string): string => [list, String(index), field].filter((part) => part !== '').join('.');
  const refuse = (code: 'invalid_input' | 'not_found', issues: InputIssue[]): void => {
    if (issues.length > 0) throw new OperationError(code, { issues });
  };
  const twice = (ids: string[]): boolean => new Set(ids).size !== ids.length;

  const files = changes.map((change, index) => ({ ...change, index, set: change.characters?.set ?? [], gone: change.characters?.remove ?? [], projects: change.projects ?? { add: [], remove: [] } }));
  const ids = files.map((file) => file.referenceId);
  refuse('invalid_input', files.filter((file) => ids.indexOf(file.referenceId) !== file.index).map((file) => ({ path: at(file.index, 'referenceId'), message: 'It is listed more than once.' })));
  refuse('invalid_input', files.flatMap(({ index, set, gone, projects, ...change }) => {
    const patched = (change.tags?.add.length ?? 0) + (change.tags?.remove.length ?? 0) + set.length + gone.length + projects.add.length + projects.remove.length > 0;
    const nothing = !patched && change.description === undefined && change.fileName === undefined && change.origin === undefined && change.sceneId === undefined;
    return [
      ...(twice([...set.map((item) => item.characterId), ...gone]) ? [{ path: at(index, 'characters'), message: 'The same character is listed more than once.' }] : []),
      ...(twice([...projects.add, ...projects.remove]) ? [{ path: at(index, 'projects'), message: 'The same project is listed more than once.' }] : []),
      ...(nothing ? [{ path: at(index, ''), message: `Name at least one change: ${list === 'files' ? 'description, fileName, origin, sceneId, tags or characters' : 'origin, sceneId, tags, characters or projects'}.` }] : []),
    ];
  }));
  const marks = files.flatMap(({ index, referenceId, set }) => set.flatMap((item, place) => (item.main === true || item.main === 'if_free' ? [{ referenceId, characterId: item.characterId, role: item.role, main: item.main, path: at(index, `characters.set.${place}.main`) }] : [])));

  const apply: Corrections['apply'] = async (tx) => {
    const current = await store.lockReferences(tx, ids);
    const scenes = await store.scenesThere(tx, files.flatMap((file) => file.sceneId ?? []));
    const known = await store.charactersById(tx, files.flatMap((file) => file.set.map((item) => item.characterId)));
    const added = files.flatMap((file) => file.projects.add);
    const projects = added.length === 0 ? new Set() : await projectsThere(tx, added);
    const unknown = (index: number, field: string, what: string): InputIssue => ({ path: at(index, field), message: `No such ${what} in this workspace.` });
    refuse('not_found', files.flatMap((file) => [
      ...(current.has(file.referenceId) ? [] : [unknown(file.index, 'referenceId', 'reference')]),
      ...(typeof file.sceneId !== 'string' || scenes.has(file.sceneId) ? [] : [unknown(file.index, 'sceneId', 'scene')]),
      ...file.set.flatMap((item, place) => (known.has(item.characterId) ? [] : [unknown(file.index, `characters.set.${place}.characterId`, 'character')])),
      ...file.projects.add.flatMap((id, place) => (projects.has(id) ? [] : [unknown(file.index, `projects.add.${place}`, 'project')])),
    ]));
    const isStale = ({ referenceId, expectedVersion }: OneFile): boolean => current.get(referenceId)?.version !== expectedVersion;
    const stale = files.filter(isStale).map(({ index, referenceId }) => ({ index, referenceId }));
    const left = new Set(stale.map((file) => file.referenceId));
    const isFresh = ({ referenceId }: { referenceId: string }): boolean => !left.has(referenceId);
    const behind: string[] = [];
    if (marks.length > 0) {
      const labels = await store.labelsOn(tx, ids);
      // What role somebody has in a stale file is not what the caller saw, so only a role that was sent counts against it.
      refuse('invalid_input', marks.filter((mark) => (mark.role ?? (isFresh(mark) ? labels.get(`${mark.referenceId} ${mark.characterId}`)?.role : 'primary_identity')) !== 'primary_identity').map(({ path }) => ({ path, message: MAIN_NEEDS_ROLE })));
      const firm = marks.filter((mark) => mark.main === true);
      const kinds = firm.map((mark) => `${mark.characterId} ${current.get(mark.referenceId)?.mediaType ?? ''}`);
      refuse('invalid_input', firm.filter((_, index) => kinds.indexOf(kinds[index] ?? '') !== index).map(({ path }) => ({ path, message: 'Another file in this call is to be the main one of this character already, and there is one for each media type.' })));
      const replacesLeft = (mark: store.Mark): boolean => [...left].some((id) => id !== mark.referenceId && labels.get(`${id} ${mark.characterId}`)?.mainOf === current.get(mark.referenceId)?.mediaType);
      // A file that is left can be the main one of somebody else, whom a third file was to get: so again until nothing is added.
      const nextBehind = (): store.Mark | undefined => firm.find((mark) => isFresh(mark) && replacesLeft(mark));
      for (let next = nextBehind(); next !== undefined; next = nextBehind()) {
        left.add(next.referenceId);
        behind.push(next.referenceId);
      }
    }
    const fresh = files.filter(isFresh);

    if (fresh.length === 0) return { files: [], noLongerMain: [], stale, behind };

    const shown = fresh.flatMap(({ referenceId, set }) => set.map((item) => ({ ...item, referenceId })));
    const tagsTo = (which: 'add' | 'remove'): store.PlacedTag[] => [
      ...fresh.flatMap(({ referenceId, tags }) => (tags?.[which] ?? []).map((tag) => ({ ...tag, referenceId, characterId: null }))),
      ...shown.flatMap(({ referenceId, characterId, tags }) => (tags?.[which] ?? []).map((tag) => ({ ...tag, referenceId, characterId }))),
    ];
    const pairs = (which: 'add' | 'remove') => fresh.flatMap(({ referenceId, projects }) => projects[which].map((projectId) => ({ projectId, referenceId })));
    await store.updateReferences(tx, fresh);
    await store.removeLabels(tx, fresh.flatMap(({ referenceId, gone }) => gone.map((characterId) => ({ referenceId, characterId }))));
    await store.setLabels(tx, shown);
    await store.removeTags(tx, tagsTo('remove'));
    await store.putTags(tx, tagsTo('add'));
    await takeFromProjects(tx, pairs('remove'));
    await addToProjects(tx, pairs('add'));
    await store.unmarkMain(tx, shown.filter((item) => item.main === false));
    const noLongerMain = await store.markMain(tx, marks.filter((mark) => mark.main === true && isFresh(mark)));
    // After everything else, so that a place this same call gives up counts as free.
    await store.markMainIfFree(tx, marks.filter((mark) => mark.main === 'if_free' && isFresh(mark)));

    const freshIds = fresh.map((file) => file.referenceId);
    const sizes = await store.referenceSizes(tx, freshIds);
    refuse('invalid_input', fresh.flatMap(({ index, referenceId }) => {
      const { labels, tags, characterTags } = sizes.get(referenceId) ?? { labels: 0, tags: 0, characterTags: 0 };
      return [
        ...(labels > 16 ? [{ path: at(index, 'characters.set'), message: 'A reference holds at most 16 characters.' }] : []),
        ...(tags > 32 ? [{ path: at(index, 'tags.add'), message: 'A reference holds at most 32 tags of its own.' }] : []),
        ...(characterTags > 32 ? [{ path: at(index, 'characters.set'), message: 'A character holds at most 32 tags on one reference.' }] : []),
      ];
    }));
    // Words that were replaced or taken away are not kept in what the version before 0.15.0 recorded of its answers either.
    await store.forgetWords(tx, fresh.filter((file) => {
      const before = current.get(file.referenceId);
      return (
        (file.description !== undefined && file.description !== before?.description) ||
        (file.fileName !== undefined && before?.fileName !== null && file.fileName !== before?.fileName) ||
        [file.tags, ...file.set.map((item) => item.tags)].some((tags) => (tags?.remove.length ?? 0) > 0) ||
        file.gone.length > 0
      );
    }).map((file) => file.referenceId));
    // Read again, because a file that was changed can have lost a mark in the same call and been raised twice.
    const now = await store.lockReferences(tx, freshIds);
    return { files: freshIds.map((referenceId) => ({ referenceId, version: now.get(referenceId)?.version ?? 0 })), noLongerMain, stale, behind };
  };
  return { alone: marks.length > 0, apply };
}
