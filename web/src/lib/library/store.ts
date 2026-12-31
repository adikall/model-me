/**
 * What the server said last, and what this person has done since. The board is always the two together: a step shows at
 * once, is sent after the ones before it, and is dropped again when the server refuses it.
 */
import type { Board, BoardFile, Change } from '../board/model.ts';
import { Refused, Unreachable, type LibraryServer, type Project, type Removal, type Seen } from './server.ts';
import { about, after, changedBy, inParts, isDone, type ChangeStep, type Step } from './steps.ts';

export interface StoreEvents {
  /** The board is another one. */
  changed(board: Board): void;
  /** A step was taken back, and why. `later`: so were others, which had been worked out from it. */
  refused(step: Step, code: string, message: string, later: boolean): void;
  /** Undo went otherwise than it had answered, because the page had not heard of a change yet. `later`: as with a refusal. */
  undone(how: Undone, later: boolean): void;
  /** The server has done it. */
  sent(step: Step): void;
  /** Whether the server answers. Told only when that changes. */
  reachable(yes: boolean): void;
  signedOut(): void;
  /** The server has given a new project its id. */
  named(madeUp: string, projectId: string): void;
  /** Asked for a library that is not there, or not this person's. */
  missing(): void;
}
/** One thing somebody did, in the parts it was sent in, each with its way back. */
type Undo = { done: ChangeStep; back: ChangeStep }[];
/** How many files Undo takes back, how many stay as they are because somebody has changed them since, and how many are not there any more. */
export interface Undone {
  back: number;
  kept: number;
  gone: number;
}

/** A project that the server has not named yet. */
export const isMadeUp = (projectId: string) => projectId.startsWith('new-project-');

const EMPTY: Board = { workspaces: [], workspaceId: null, characters: [], scenes: [], projects: [], files: [], fileCount: 0 };
/** How long to wait before a step is sent again that got no answer. */
const AGAIN = 4000;

/** An answer can come late: what the board has heard since stays. */
const newer = (file: BoardFile, answer?: BoardFile) => (answer && answer.version > file.version ? answer : file);

/** One library. Another one is another page, so nothing on its way can end up in the wrong one. Without an id it is the person's oldest. */
export function createStore(server: LibraryServer, workspaceId: string | undefined, events: StoreEvents, wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) {
  let said = EMPTY;
  let etag: string | null = null;
  let queue: Step[] = [];
  let undos: Undo[] = [];
  let sending = false;
  let reachable = true;
  /** Goes up with everything a person does: an answer from before that is not used. */
  let turn = 0;
  /** Reads are numbered, so that of two on their way the older one never comes out on top. */
  let [asked, used] = [0, 0];
  let shown = EMPTY;
  let made = 0;
  /**
   * What only this person has done to a file, one step after the other: from the version the first of these steps gave to the last.
   * And the versions that each step gave. Undo needs both, because what somebody else did in between is not theirs to take back.
   */
  const own = new Map<string, { from: number; to: number }>();
  const gave = new Map<number, Map<string, number>>();
  let [steps, presses] = [0, 0];
  /** By the press of Undo: what it answered, and what has become of it so far. */
  const undoing = new Map<number, { told: Undone; so: Undone; later: boolean }>();

  const show = () => {
    shown = queue.reduce(after, said);
    events.changed(shown);
  };
  const answers = (yes: boolean) => {
    if (reachable === yes) return;
    reachable = yes;
    events.reachable(yes);
  };

  /** Reads the board. A read that is still on its way while somebody acts is thrown away: the next one has both. */
  async function read(): Promise<void> {
    const mine = turn;
    const number = (asked += 1);
    const answer = await server.board(workspaceId, etag);
    answers(true);
    if (answer === 'unchanged' || mine !== turn || number < used) return;
    used = number;
    ({ board: said, etag } = answer);
    show();
  }
  function lost(error: unknown): void {
    if (error instanceof Unreachable) answers(false);
    else if (error instanceof Refused && error.code === 'unauthenticated') events.signedOut();
    else if (error instanceof Refused) events.missing();
    else throw error;
  }
  /** Asks again. Not while something is being sent: that answer is on its way already. */
  const refresh = async (): Promise<void> => {
    if (sending) return;
    await read().catch(lost);
  };

  /** Takes in a project as this person has just made it. Those of their steps that wait were about this version. */
  function take(project: Project, before: number): void {
    said = { ...said, projects: said.projects.some((p) => p.projectId === project.projectId) ? said.projects.map((p) => (p.projectId === project.projectId ? project : p)) : [...said.projects, project] };
    queue = queue.map((step) => ((step.kind === 'drop' || step.kind === 'rename') && step.projectId === project.projectId && step.expectedVersion === before ? { ...step, expectedVersion: project.version } : step));
  }
  /**
   * These files are now as this person's step has left them. Only that raises the versions of the steps that wait: one that was
   * meant for a file as it was before somebody else changed it is refused.
   */
  function claim(files: BoardFile[], before: Board, n?: number): void {
    const was = new Map(before.files.map((file) => [file.referenceId, file.version]));
    const versions = (n !== undefined && gave.get(n)) || new Map<string, number>();
    for (const { referenceId, version } of files) {
      const last = own.get(referenceId);
      own.set(referenceId, { from: last && last.to === was.get(referenceId) ? last.from : version, to: version });
      versions.set(referenceId, version);
    }
    const now = new Map(files.map((file) => [file.referenceId, file.version]));
    const raised = (change: Change): Change => (now.has(change.referenceId) && change.expectedVersion === was.get(change.referenceId) ? { ...change, expectedVersion: now.get(change.referenceId)! } : change);
    queue = queue.map((step) => (step.kind === 'change' ? { ...step, changes: step.changes.map(raised) } : step));
    if (n !== undefined) gave.set(n, versions);
  }
  /** What of a step back can be done now. The rest is counted. */
  function sift(step: ChangeStep, so: Undone): ChangeStep {
    const now = new Map(said.files.map((file) => [file.referenceId, file.version]));
    const { n } = step.undoes!;
    const pending = queue.some((other) => other.kind === 'change' && other.n === n);
    const changes = step.changes.flatMap((change): Change[] => {
      const expectedVersion = now.get(change.referenceId);
      const [mine, then] = [own.get(change.referenceId), gave.get(n)?.get(change.referenceId)];
      if (expectedVersion === undefined) so.gone += 1;
      else if (pending || (mine && then !== undefined && mine.to === expectedVersion && then >= mine.from)) return [{ ...change, expectedVersion }];
      else so.kept += 1;
      return [];
    });
    return { ...step, changes };
  }
  /**
   * Takes what was worked out from something that does not happen out of the queue, behind its first step. In the order of the queue,
   * because what built on a step that falls here falls too. `before`: the board they were worked out from. Says whether more has gone than ways back.
   */
  function fall(ids: string[], before: Board, refused?: Step): boolean {
    const fallen: Step[] = refused ? [refused] : [];
    const lost = new Set(ids);
    const undone = (n?: number) => n !== undefined && fallen.some((other) => other.kind === 'change' && other.n === n);
    // Taking back a step that stays is worked out anew when its turn comes.
    const builds = (other: Step) => {
      if (other.kind === 'change' && other.undoes) return undone(other.undoes.n);
      const says = JSON.stringify(other);
      return [...lost].some((id) => says.includes(`"${id}"`));
    };
    const drop = (step: Step) => {
      about(step).forEach((id) => lost.add(id));
      // Its files were shown without the project, and it names none of them.
      if (step.kind === 'drop') for (const file of before.files) if (file.projectIds.includes(step.projectId)) lost.add(file.referenceId);
    };
    fallen.forEach(drop);
    const rest = queue.slice(1).filter((step) => {
      if (!builds(step)) return true;
      fallen.push(step);
      drop(step);
      return false;
    });
    queue = [...queue.slice(0, 1), ...rest];
    undos = undos.map((undo) => undo.filter((part) => !undone(part.done.n))).filter((undo) => undo.length);
    return fallen.some((step) => step !== refused && !(step.kind === 'change' && step.undoes));
  }
  /** Goes on with an Undo without the files that it leaves alone. They were shown as taken back, so what was worked out from that goes. */
  function goOnWith(left: ChangeStep, all: Change[]): void {
    queue = [left, ...queue.slice(1)];
    const stay = new Set(left.changes.map((change) => change.referenceId));
    const dropped = all.flatMap(({ referenceId }) => (stay.has(referenceId) ? [] : [referenceId]));
    if (dropped.length && fall(dropped, said)) undoing.get(left.undoes!.press)!.later = true;
  }
  /** Everything waiting that names the project by its made-up id gets the real one. */
  function rename(madeUp: string, projectId: string): void {
    const real = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(madeUp, projectId)) as T;
    [queue, undos] = [real(queue), real(undos)];
    events.named(madeUp, projectId);
  }

  async function send(step: Step): Promise<void> {
    const here = said.workspaceId!;
    switch (step.kind) {
      case 'change': {
        const files = await server.change(here, step.changes);
        const fresh = new Map(files.map((file) => [file.referenceId, file]));
        claim(step.changes.flatMap((change) => fresh.get(change.referenceId) ?? []), said, step.n);
        said = { ...said, files: said.files.map((file) => newer(file, fresh.get(file.referenceId))) };
        return;
      }
      case 'make': {
        const project = await server.makeProject(here, step.name);
        rename(step.projectId, project.projectId);
        return take(project, 0);
      }
      case 'rename':
        return take(await server.renameProject(here, step.projectId, step.expectedVersion, step.name), step.expectedVersion);
      case 'delete':
        await server.remove(here, step.files, step.seen);
        return reread();
      case 'drop': {
        const before = said;
        await server.removeProject(here, step.projectId, step.expectedVersion, step.expectedFiles);
        await reread();
        return claim(changedBy(step, before, said), before);
      }
    }
  }
  /** While steps wait, only this reads the board: what else a step has changed, and what is true after a refusal. */
  async function reread(): Promise<void> {
    const answer = await server.board(workspaceId, etag);
    if (answer !== 'unchanged') ({ board: said, etag } = answer);
  }

  /** After a refusal: the fresh board says whether the step had arrived after all, because its answer got lost. Null: a part of it is sent once more. */
  async function settle(step: Step, error: Refused, tried: boolean): Promise<(() => void) | null> {
    const before = said;
    await reread();
    // A new project of that name may as well be one from before, so only a lost answer says that it is this one.
    const arrived = isDone(said, step) && (tried || (step.kind !== 'make' && !(step.kind === 'change' && step.undoes)));
    if (arrived) {
      if (step.kind === 'make') {
        const project = said.projects.find((p) => p.name === step.name)!;
        rename(step.projectId, project.projectId);
        take(project, 0);
      }
      else if (tried && step.kind === 'rename') {
        const project = said.projects.find((p) => p.projectId === step.projectId)!;
        if (project.version === step.expectedVersion + 1) take(project, step.expectedVersion);
      }
      // A file that somebody else has changed as well cannot be told from one where only they did.
      else if (tried) claim(changedBy(step, before, said), before, step.kind === 'change' ? step.n : undefined);
      return () => finish(step);
    }
    if (step.kind === 'change' && step.undoes) {
      const { so } = undoing.get(step.undoes.press)!;
      // It had arrived, and one of its files was changed again since.
      const came = tried ? changedBy(step, before, said) : [];
      claim(came, before);
      so.back += came.length;
      const rest = step.changes.filter((change) => !came.some((file) => file.referenceId === change.referenceId));
      const left = sift({ ...step, changes: rest }, so);
      if (left.changes.length < step.changes.length) {
        goOnWith(left, rest);
        return null;
      }
    }
    const later = fall([], before, step);
    return () => events.refused(step, error.code, error.message, later);
  }
  /** The server has done it. The last part of an Undo says how it went, when that is not what the person was told. */
  function finish(step: Step): void {
    events.sent(step);
    if (step.kind !== 'change' || !step.undoes) return;
    const { press } = step.undoes;
    const { told, so, later } = undoing.get(press)!;
    so.back += step.changes.length;
    if (queue.some((other) => other.kind === 'change' && other.undoes?.press === press)) return;
    undoing.delete(press);
    if (later || JSON.stringify(so) !== JSON.stringify(told)) events.undone(so, later);
  }

  async function sendAll(): Promise<void> {
    if (sending) return;
    sending = true;
    let refusal: Refused | undefined;
    let tried = false;
    while (queue[0]) {
      try {
        let step = queue[0];
        let tell: (() => void) | null = () => finish(step);
        if (refusal) tell = await settle(step, refusal, tried);
        else {
          if (step.kind === 'change' && step.undoes) {
            const { changes } = step;
            goOnWith((step = sift(step, undoing.get(step.undoes.press)!.so)), changes);
          }
          if (step.kind !== 'change' || step.changes.length) await send(step);
        }
        answers(true);
        if (!tell) {
          [refusal, tried] = [undefined, false];
          show();
          continue;
        }
        queue = queue.slice(1);
        [refusal, tried] = [undefined, false];
        show();
        // Only now, so that whoever hears of it sees the board as it is.
        tell();
      } catch (error) {
        if (error instanceof Refused && error.code !== 'unauthenticated' && !refusal) refusal = error;
        else if (error instanceof Unreachable) {
          answers(false);
          tried = true;
          await wait(Math.max(AGAIN, error.seconds * 1000));
        } else {
          sending = false;
          queue = [];
          return lost(error);
        }
      }
    }
    sending = false;
  }

  /** Shows it, and sends it when its turn comes. */
  function begin(some: Step[]): void {
    turn += 1;
    queue = [...queue, ...some];
    show();
    void sendAll();
  }

  /**
   * Changes files, with the way back for Undo: one for each change, in the same order. False, and nothing is sent, when one was worked
   * out from another version than the board shows: it would write over what somebody else has done since.
   */
  function change(changes: Change[], undo: Change[]): boolean {
    const seen = new Map(shown.files.map((file) => [file.referenceId, file.version]));
    const stale = changes.filter((one) => seen.get(one.referenceId) !== one.expectedVersion);
    if (stale.length) {
      events.refused({ kind: 'change', changes }, stale.some((one) => seen.has(one.referenceId)) ? 'version_conflict' : 'not_found', '', false);
      return false;
    }
    // What is shown is ahead of the server by the steps that wait.
    const versions = new Map(said.files.map((file) => [file.referenceId, file.version]));
    const [there, back] = [inParts(changes.map((one) => ({ ...one, expectedVersion: versions.get(one.referenceId) ?? 0 }))), inParts(undo)];
    const parts = there.map((part, i) => ({ done: { kind: 'change' as const, changes: part, n: (steps += 1) }, back: { kind: 'change' as const, changes: back[i]! } }));
    undos = [...undos, parts];
    begin(parts.map((part) => part.done));
    return true;
  }
  /** What a person was shown of a project is ahead of the server by the steps that wait. Another version goes as it is, and is refused. */
  function asSaid(step: Step): Step {
    if (step.kind !== 'rename' && step.kind !== 'drop') return step;
    const version = (board: Board) => board.projects.find((p) => p.projectId === step.projectId)?.version;
    return version(shown) === step.expectedVersion ? { ...step, expectedVersion: version(said) ?? 0 } : step;
  }

  return {
    get board() {
      return shown;
    },
    /** False until the first answer. */
    get loaded() {
      return said !== EMPTY;
    },
    get canUndo() {
      return undos.length > 0;
    },
    /** True while something is not on the server yet. */
    get waiting() {
      return queue.length > 0;
    },
    refresh,
    do: (step: Step) => begin([asSaid(step)]),
    change,
    /** What else changes when these files go. Asked of the server, because an agent may have changed it a moment ago. */
    async removal(referenceIds: string[]): Promise<{ files: Seen[]; removal: Removal } | null> {
      while (queue.length) {
        if (!reachable) throw new Unreachable();
        await wait(100);
      }
      for (let tries = 0; tries < 3; tries += 1) {
        const files = said.files.filter((file) => referenceIds.includes(file.referenceId)).map((file) => ({ referenceId: file.referenceId, expectedVersion: file.version }));
        if (!files.length) return null;
        try {
          return { files, removal: await server.removal(said.workspaceId!, files) };
        } catch (error) {
          if (!(error instanceof Refused) || error.code === 'unauthenticated') throw error;
          await reread();
          show();
        }
      }
      return null;
    },
    /** Files that have just arrived, as the server answered. `give`: what they get at once, worked out from the board with them. */
    add(files: BoardFile[], give: (board: Board) => { changes: Change[]; undo: Change[] } = () => ({ changes: [], undo: [] })): void {
      turn += 1;
      const came = new Map(files.map((file) => [file.referenceId, file]));
      const there = said.files.map((file) => {
        const now = newer(file, came.get(file.referenceId));
        came.delete(file.referenceId);
        return now;
      });
      said = { ...said, files: [...came.values(), ...there], fileCount: said.fileCount + came.size };
      // It is no longer the board of that tag: one that has gone since the answer would stay for good.
      if (came.size) etag = null;
      shown = queue.reduce(after, said);
      const { changes, undo } = give(shown);
      if (!changes.length || !change(changes, undo)) show();
    },
    /** Answers the id it has until the server gives it one. */
    makeProject(name: string): string {
      const projectId = `new-project-${(made += 1)}.`;
      begin([{ kind: 'make', projectId, name }]);
      return projectId;
    },
    /** Takes back the last thing, in every file that nobody else has changed since, and says what becomes of it as far as this page knows. */
    undo(): Undone | null {
      const last = undos.at(-1);
      if (!last) return null;
      undos = undos.slice(0, -1);
      const press = (presses += 1);
      const so: Undone = { back: 0, kept: 0, gone: 0 };
      const parts = last.map(({ done, back }) => sift({ ...back, undoes: { n: done.n!, press } }, so)).filter((part) => part.changes.length);
      const told = { ...so, back: parts.reduce((sum, part) => sum + part.changes.length, 0) };
      if (parts.length) {
        undoing.set(press, { told, so, later: false });
        begin(parts);
      }
      return told;
    },
  };
}
export type Store = ReturnType<typeof createStore>;
