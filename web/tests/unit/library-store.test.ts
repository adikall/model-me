import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Board, BoardFile, Change } from '../../src/lib/board/model.ts';
import { Refused, Unreachable, type LibraryServer } from '../../src/lib/library/server.ts';
import { groupAt, groupsOf, moveTo } from '../../src/lib/board/groups.ts';
import { after, inParts, isDone, joined, type Step } from '../../src/lib/library/steps.ts';
import { createStore } from '../../src/lib/library/store.ts';
import { doneTo, filesStay, takenBack } from '../../src/lib/library/words.ts';

const file = (referenceId: string, more: Partial<BoardFile> = {}): BoardFile => ({ referenceId, version: 1, name: `${referenceId}.webp`, mediaType: 'image', format: 'webp', width: 10, height: 10, durationMs: null, sizeBytes: 5, picture: 'made', colour: '#aaaaaa', hue: null, description: '', fileName: null, origin: 'unknown', savedBy: null, sceneId: null, projectIds: [], tags: [], characters: [], createdAt: '2026-12-29T10:00:00.000Z', ...more });
const board = (files: BoardFile[], more: Partial<Board> = {}): Board => ({ workspaces: [{ workspaceId: 'w', name: 'Mine' }], workspaceId: 'w', characters: [], scenes: [], projects: [], files, fileCount: files.length, ...more });
const change = (referenceId: string, more: Partial<Change>): Change => ({ referenceId, expectedVersion: 0, ...more });
const move = (referenceId: string, sceneId: string | null): Step => ({ kind: 'change', changes: [change(referenceId, { sceneId })] });
/** To a shoot, and back to none. */
const toShoot = (referenceId: string, sceneId: string): [Change[], Change[]] => [[change(referenceId, { sceneId })], [change(referenceId, { sceneId: null })]];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A server that answers when the test says so. */
function stage(first: Board) {
  let now = structuredClone(first);
  let edition = 1;
  const asked: { what: string; body?: unknown; answer: () => void; fail: (error: Error) => void }[] = [];
  const held = <T>(what: string, body: unknown, work: () => T) =>
    new Promise<T>((resolve, reject) =>
      asked.push({
        what,
        body,
        answer: () => {
          try {
            resolve(structuredClone(work()));
          } catch (error) {
            reject(error as Error);
          }
        },
        fail: reject,
      }),
    );
  const stale = (refs: { referenceId: string; expectedVersion: number }[]) => {
    if (refs.some((ref) => now.files.find((f) => f.referenceId === ref.referenceId)?.version !== ref.expectedVersion)) throw new Refused('version_conflict', 'Stale.');
  };
  const same = (projectId: string, version: number) => {
    if (now.projects.find((p) => p.projectId === projectId)?.version !== version) throw new Refused('version_conflict', 'Stale.');
  };
  const set = (next: Board) => {
    now = next;
    edition += 1;
  };
  const server: LibraryServer = {
    board: (_id, etag) => held('board', etag ?? null, () => (etag === String(edition) ? ('unchanged' as const) : { board: now, etag: String(edition) })),
    change: (_id, changes: Change[]) =>
      held('change', changes, () => {
        stale(changes);
        const next = after(now, { kind: 'change', changes });
        const ids = changes.map((c) => c.referenceId);
        set(next);
        return now.files.filter((f) => ids.includes(f.referenceId));
      }),
    removal: (_id, files) =>
      held('removal', files, () => {
        stale(files);
        return { seen: String(edition), scenes: [], characters: [] };
      }),
    remove: (_id, files, seen) =>
      held('remove', files, () => {
        stale(files);
        set(after(now, { kind: 'delete', files, seen }));
        return { removed: files.map((f) => f.referenceId) };
      }),
    makeProject: (_id, name) =>
      held('make', name, () => {
        if (now.projects.some((p) => p.name === name)) throw new Refused('name_taken', 'Taken.');
        const project = { projectId: `prj_${now.projects.length + 1}`, name, version: 1 };
        set({ ...now, projects: [...now.projects, project] });
        return project;
      }),
    renameProject: (_id, projectId, version, name) =>
      held('rename', name, () => {
        same(projectId, version);
        const project = { projectId, name, version: version + 1 };
        set({ ...now, projects: now.projects.map((p) => (p.projectId === projectId ? project : p)) });
        return project;
      }),
    removeProject: (_id, projectId, expectedVersion, expectedFiles) =>
      held('drop', expectedVersion, () => {
        same(projectId, expectedVersion);
        if (now.files.filter((f) => f.projectIds.includes(projectId)).length !== expectedFiles) throw new Refused('version_conflict', 'Stale.');
        set(after(now, { kind: 'drop', projectId, expectedVersion, expectedFiles }));
        return { projectId };
      }),
  };
  const log: string[] = [];
  const real = createStore(server, undefined, { changed: () => undefined, sent: () => undefined, undone: (how, later) => log.push(`${takenBack(how)}${later ? ' and later ones' : ''}`), refused: (step, code, _message, later) => log.push(`refused ${step.kind} ${code}${later ? ' and later ones' : ''}`), reachable: (yes) => log.push(yes ? 'back' : 'gone'), signedOut: () => log.push('signed out'), missing: () => log.push('missing'), named: (a, b) => log.push(`${a} is ${b}`) }, tick);
  /** As the page does it: a change without a version is worked out from the board as it is at that moment. */
  const store: typeof real = Object.create(real, {
    change: {
      value: (changes: Change[], undo: Change[]) => {
        const versions = new Map(real.board.files.map((f) => [f.referenceId, f.version]));
        return real.change(changes.map((one) => ({ ...one, expectedVersion: one.expectedVersion || versions.get(one.referenceId)! })), undo);
      },
    },
  });
  /** Lets the oldest waiting request through, or fail. */
  const next = async (what: string, error?: Error) => {
    for (let i = 0; i < 20 && !asked.length; i += 1) await tick();
    const request = asked.shift();
    assert.equal(request?.what, what);
    if (error) request!.fail(error);
    else request!.answer();
    for (let i = 0; i < 5; i += 1) await tick();
    return request!.body;
  };
  const scene = (id: string) => store.board.files.find((f) => f.referenceId === id)?.sceneId;
  return { store, asked, next, log, scene, agent: (change: (board: Board) => Board) => set(change(now)), get server() { return now; } };
}
const opened = async (first: Board) => {
  const all = stage(first);
  void all.store.refresh();
  await all.next('board');
  return all;
};
/** An agent changes a file: its version goes up. */
const touched = (id: string, more: Partial<BoardFile>) => (b: Board): Board => ({ ...b, files: b.files.map((f) => (f.referenceId === id ? { ...f, ...more, version: f.version + 1 } : f)) });

test('a step shows at once, is sent with the version the server gave last, and one at a time', async () => {
  const { store, next, scene, asked } = await opened(board([file('a')]));
  store.change(...toShoot('a', 's1'));
  store.change(...toShoot('a', 's2'));
  assert.equal(scene('a'), 's2');
  assert.equal(asked.length, 1);
  assert.deepEqual(await next('change'), [{ referenceId: 'a', sceneId: 's1', expectedVersion: 1 }]);
  assert.equal(scene('a'), 's2', 'the answer to the first does not undo the second');
  assert.deepEqual(await next('change'), [{ referenceId: 'a', sceneId: 's2', expectedVersion: 2 }]);
  assert.equal(store.waiting, false);
  assert.equal(scene('a'), 's2');
});

test('a read from before a step is thrown away, and while something is sent nobody reads', async () => {
  const { store, next, scene, asked } = await opened(board([file('a')]));
  void store.refresh();
  store.change(...toShoot('a', 's1'));
  const [late] = asked.splice(0, 1);
  await next('change');
  late!.answer();
  await tick();
  assert.equal(scene('a'), 's1');
  store.change(...toShoot('a', 's2'));
  await store.refresh();
  assert.equal(asked.length, 1, 'only the change');
});

test('of two reads the older one never comes out on top', async () => {
  const { store, asked, agent } = await opened(board([file('a')]));
  void store.refresh();
  agent((b) => ({ ...b, files: [file('b'), ...b.files] }));
  void store.refresh();
  const [older, newer] = asked.splice(0);
  newer!.answer();
  await tick();
  older!.fail(new Unreachable());
  await tick();
  assert.deepEqual(store.board.files.map((f) => f.referenceId), ['b', 'a']);
});

test('an unchanged board costs nothing and draws nothing', async () => {
  const { store, next } = await opened(board([file('a')]));
  const before = store.board;
  void store.refresh();
  assert.equal(await next('board'), '1');
  assert.equal(store.board, before);
});

test('an agent was quicker: the step is taken back with the reason, on the fresh board, and so is what was built on it', async () => {
  const { store, next, scene, log, agent, asked } = await opened(board([file('a'), file('b')]));
  store.change(...toShoot('a', 's1'));
  store.change(...toShoot('b', 's1'));
  store.change(...toShoot('a', 's2'));
  agent(touched('a', { description: 'By the agent' }));
  await next('change');
  await next('board');
  assert.deepEqual(log, ['refused change version_conflict and later ones']);
  assert.equal(scene('a'), null);
  assert.equal(store.board.files[0]!.description, 'By the agent');
  await next('change');
  assert.equal(scene('b'), 's1');
  assert.equal(asked.length, 0);
  assert.ok(store.undo());
  assert.equal(scene('b'), null, 'what is left to undo is the one that happened');
  assert.equal(store.undo(), null);
});

/** From one area to another, as the page works it out. */
const across = (referenceId: string, from: string | null, to: string): Change => change(referenceId, { projects: { ...(from && { remove: [from] }), add: [to] } });
const inProjects = (all: Awaited<ReturnType<typeof opened>>) => Object.fromEntries(all.server.files.map((f) => [f.referenceId, f.projectIds]));

test('what built on a step that fell with the refused one falls too, also when it names no file of the refused one', async () => {
  const all = await opened(board([file('f2', { projectIds: ['aria'] }), file('f5', { projectIds: ['aria'] }), file('f7', { projectIds: ['aria'] })]));
  const { store, next, log } = all;
  all.agent(touched('f2', { description: 'New.' }));
  store.change([across('f2', 'aria', 'bao')], [across('f2', 'bao', 'aria')]);
  store.change([across('f2', 'bao', 'chloe'), across('f5', 'aria', 'chloe')], [across('f2', 'chloe', 'bao'), across('f5', 'chloe', 'aria')]);
  store.change([across('f5', 'chloe', 'rin')], [across('f5', 'rin', 'chloe')]);
  store.change([across('f7', 'aria', 'rin')], [across('f7', 'rin', 'aria')]);
  await next('change');
  await next('board');
  // Only the one that has nothing to do with them is left.
  assert.deepEqual((await next('change') as Change[]).map((one) => one.referenceId), ['f7']);
  assert.deepEqual([store.waiting, inProjects(all)], [false, { f2: ['aria'], f5: ['aria'], f7: ['rin'] }]);
  assert.deepEqual(log, ['refused change version_conflict and later ones']);
  store.undo();
  assert.equal(store.canUndo, false);
  await next('change');
});

test('a project that is not removed after all takes the moves back that were worked out without it', async () => {
  const all = await opened(board([file('a', { projectIds: ['p'] }), file('b')], { projects: [{ projectId: 'p', name: 'P', version: 1 }, { projectId: 'q', name: 'Q', version: 1 }] }));
  const { store, next, log } = all;
  all.agent((b) => ({ ...b, projects: b.projects.map((p) => (p.projectId === 'p' ? { ...p, name: 'Spring', version: 2 } : p)) }));
  store.do({ kind: 'drop', projectId: 'p', expectedVersion: 1, expectedFiles: 1 });
  store.change([across('a', null, 'q')], [change('a', { projects: { remove: ['q'] } })]);
  store.change([across('b', null, 'q')], [change('b', { projects: { remove: ['q'] } })]);
  await next('drop');
  await next('board');
  assert.deepEqual((await next('change') as Change[]).map((one) => one.referenceId), ['b']);
  assert.deepEqual([store.waiting, inProjects(all)], [false, { a: ['p'], b: ['q'] }]);
  assert.deepEqual(log, ['refused drop version_conflict and later ones']);
});

test('a file that Undo leaves alone takes the moves back that were worked out from it being back', async () => {
  const all = await opened(board([file('a', { projectIds: ['p'] })], { projects: [{ projectId: 'x', name: 'X', version: 1 }] }));
  const { store, next, log } = all;
  store.change([across('a', 'p', 'q')], [across('a', 'q', 'p')]);
  await next('change');
  // The agent has changed the file and the project, and the page hears of it only when the new name is refused.
  all.agent(touched('a', { description: 'New.' }));
  all.agent((b) => ({ ...b, projects: [{ projectId: 'x', name: 'Theirs', version: 2 }] }));
  store.do({ kind: 'rename', projectId: 'x', name: 'Mine', expectedVersion: 1 });
  store.makeProject('Next');
  assert.deepEqual(store.undo(), { back: 1, kept: 0, gone: 0 });
  await next('rename');
  await next('board');
  // Worked out while the board still shows the file as Undo is going to leave it.
  assert.deepEqual(store.board.files[0]!.projectIds, ['p']);
  store.change([across('a', 'p', 'r')], [across('a', 'r', 'p')]);
  await next('make');
  assert.deepEqual([store.waiting, all.asked.length, inProjects(all)], [false, 0, { a: ['q'] }]);
  assert.deepEqual(log.at(-1), 'It was changed since, so it stays as it is. and later ones');
  assert.equal(store.canUndo, false);
});

test('taking back what fell anyway is no later change that somebody has to hear of', async () => {
  const { store, next, log, agent } = await opened(board([file('a')]));
  agent(touched('a', { description: 'New.' }));
  store.change(...toShoot('a', 's1'));
  store.undo();
  await next('change');
  await next('board');
  assert.deepEqual([log, store.waiting], [['refused change version_conflict'], false]);
});

test('a step that waits is refused as well when somebody else has changed its file before, and nobody’s change is written over', async () => {
  const all = await opened(board([file('a'), file('b')], { projects: [{ projectId: 'p', name: 'Spring', version: 1 }] }));
  const { store, next, log, agent } = all;
  agent(touched('a', { origin: 'captured' }));
  agent(touched('b', { origin: 'captured' }));
  agent((b) => ({ ...b, projects: [{ projectId: 'p', name: 'Summer', version: 2 }] }));
  for (const id of ['a', 'b']) store.change([change(id, { origin: 'generated' })], [change(id, { origin: 'unknown' })]);
  store.do({ kind: 'rename', projectId: 'p', name: 'Winter', expectedVersion: 1 });
  await next('change');
  await next('board');
  assert.deepEqual(((await next('change')) as Change[]).map((c) => [c.referenceId, c.expectedVersion]), [['b', 1]]);
  await next('board');
  await next('rename');
  await next('board');
  assert.deepEqual(log, ['refused change version_conflict', 'refused change version_conflict', 'refused rename version_conflict']);
  assert.deepEqual([store.board.files.map((f) => f.origin), store.board.projects[0]!.name], [['captured', 'captured'], 'Summer']);
  assert.deepEqual(all.server.files.map((f) => f.version), [2, 2]);
  assert.equal(store.canUndo, false);
});

test('this person’s own steps raise the version of those that wait: a removed project, a second name and a lost answer too', async () => {
  const { store, next, log, agent } = await opened(board([file('a', { projectIds: ['p'] })], { projects: ['p', 'q'].map((projectId) => ({ projectId, name: projectId, version: 1 })) }));
  store.do({ kind: 'drop', projectId: 'p', expectedVersion: 1, expectedFiles: 1 });
  store.change(...toShoot('a', 's1'));
  store.do({ kind: 'rename', projectId: 'q', name: 'Summer', expectedVersion: 1 });
  store.do({ kind: 'rename', projectId: 'q', name: 'Winter', expectedVersion: 1 });
  await next('drop');
  await next('board');
  assert.deepEqual(await next('change'), [{ referenceId: 'a', sceneId: 's1', expectedVersion: 2 }]);
  await next('rename');
  await next('rename');
  assert.deepEqual([log, store.board.projects.map((p) => p.name)], [[], ['Winter']]);

  store.change([change('a', { sceneId: 's2' })], [change('a', { sceneId: 's1' })]);
  store.change([change('a', { origin: 'captured' })], [change('a', { origin: 'unknown' })]);
  agent(touched('a', { sceneId: 's2' }));
  await next('change', new Unreachable());
  await next('change');
  await next('board');
  assert.deepEqual(await next('change'), [{ referenceId: 'a', origin: 'captured', expectedVersion: 4 }]);
  assert.deepEqual([log, store.waiting], [['gone', 'back'], false]);
});

test('no answer: it says so once, keeps what was done, tries again, and says when the server is back', async () => {
  const { store, next, scene, log } = await opened(board([file('a')]));
  store.change(...toShoot('a', 's1'));
  await next('change', new Unreachable());
  await next('change', new Unreachable());
  assert.equal(scene('a'), 's1');
  assert.deepEqual(log, ['gone']);
  await next('change');
  assert.deepEqual(log, ['gone', 'back']);
  assert.equal(store.waiting, false);
});

test('the answer got lost, the change did not: sending it again is no conflict', async () => {
  const { store, next, scene, log, agent } = await opened(board([file('a')]));
  store.change(...toShoot('a', 's1'));
  agent(touched('a', { sceneId: 's1' }));
  await next('change', new Unreachable());
  await next('change');
  await next('board');
  assert.deepEqual(log, ['gone', 'back']);
  assert.equal(scene('a'), 's1');
  assert.equal(store.waiting, false);
});

test('undo takes back several steps, newest first, with everything the change had touched', async () => {
  const people = ['mina', 'ivo'].map((id) => ({ characterId: id, name: id, version: 1 }));
  const start = file('a', { origin: 'captured', characters: [{ characterId: 'mina', role: 'primary_identity', main: true, tags: [{ category: 'outfit', value: 'coat' }] }] });
  const { store, next } = await opened(board([start, file('b', { origin: 'generated', characters: [{ characterId: 'ivo', role: 'secondary_context', tags: [] }] })], { characters: people }));
  for (const [by, to] of [['character', 'ivo'], ['origin', 'generated']] as const) {
    const groups = groupsOf(store.board, store.board.files, { by });
    const a = store.board.files[0]!;
    const { changes, undo } = moveTo(store.board, [a], { by }, groups.find((g) => g.files.includes(a))!, groups.find((g) => g.key === to)!, 'move')!;
    store.change(changes, undo);
  }
  store.undo();
  assert.deepEqual([store.board.files[0]!.origin, store.board.files[0]!.characters[0]!.characterId], ['captured', 'ivo']);
  store.undo();
  assert.deepEqual({ ...store.board.files[0], version: 1 }, start);
  for (let i = 0; i < 4; i += 1) await next('change');
  assert.deepEqual({ ...store.board.files[0], version: 1 }, start);
  assert.equal(store.canUndo, false);
});

test('a new project is there at once, and what is put into it waits for its id', async () => {
  const { store, next, log } = await opened(board([file('a')]));
  const id = store.makeProject('Nike spring');
  store.change([change('a', { projects: { add: [id] } })], [change('a', { projects: { remove: [id] } })]);
  assert.deepEqual(store.board.files[0]!.projectIds, [id]);
  await next('make');
  assert.deepEqual(log, [`${id} is prj_1`]);
  assert.deepEqual(await next('change'), [{ referenceId: 'a', expectedVersion: 1, projects: { add: ['prj_1'] } }]);
  assert.deepEqual([store.board.files[0]!.projectIds, store.board.projects], [['prj_1'], [{ projectId: 'prj_1', name: 'Nike spring', version: 1 }]]);
  store.undo();
  assert.deepEqual(await next('change'), [{ referenceId: 'a', projects: { remove: ['prj_1'] }, expectedVersion: 2 }]);
});

test('a taken name: the project and what was put into it go again, and an answer that got lost does not make it twice', async () => {
  const { store, next, log, server } = await opened(board([file('a')], { projects: [{ projectId: 'prj_1', name: 'Nike spring', version: 1 }] }));
  const id = store.makeProject('Nike spring');
  store.change([change('a', { projects: { add: [id] } })], [change('a', { projects: { remove: [id] } })]);
  await next('make');
  await next('board');
  assert.deepEqual(log, ['refused make name_taken and later ones']);
  assert.deepEqual([store.board.projects.length, store.board.files[0]!.projectIds], [1, []]);

  const lost = await opened(server);
  const other = lost.store.makeProject('Autumn');
  lost.agent((b) => ({ ...b, projects: [...b.projects, { projectId: 'prj_9', name: 'Autumn', version: 1 }] }));
  await lost.next('make', new Unreachable());
  await lost.next('make');
  await lost.next('board');
  assert.deepEqual(lost.log, ['gone', 'back', `${other} is prj_9`].sort((a, b) => lost.log.indexOf(a) - lost.log.indexOf(b)));
  assert.equal(lost.store.board.projects.length, 2);
});

test('deleting asks for what else changes on the fresh files, takes a shoot its picture, reads the board after it, and cannot be undone', async () => {
  const { store, next, agent } = await opened(board([file('a'), file('b')], { scenes: [{ sceneId: 's1', name: 'Pink', anchorReferenceId: 'a', version: 1 }] }));
  agent(touched('a', { description: 'New words' }));
  const asked = store.removal(['a', 'gone']);
  await next('removal');
  await next('board');
  await next('removal');
  const { files, removal } = (await asked)!;
  assert.deepEqual(files, [{ referenceId: 'a', expectedVersion: 2 }]);
  store.do({ kind: 'delete', files, seen: removal.seen });
  assert.deepEqual([store.board.files.length, store.board.fileCount, store.board.scenes[0]!.anchorReferenceId], [1, 1, null]);
  assert.equal(store.canUndo, false);
  await next('remove');
  await next('board');
  assert.equal(store.waiting, false);
  assert.equal(store.board.files.length, 1);
  assert.equal(await store.removal(['a']), null, 'gone already');
});

test('a file that has arrived is there at once, and a read from before it does not take it away', async () => {
  const { store, next } = await opened(board([file('a')]));
  void store.refresh();
  store.add([file('b')]);
  await next('board');
  assert.deepEqual([store.board.files.map((f) => f.referenceId), store.board.fileCount], [['b', 'a'], 2]);
  store.add([file('b', { version: 2 })]);
  assert.equal(store.board.fileCount, 2);
});

test('signed out, or a library that is not there: told once, and nothing more is sent', async () => {
  const one = await opened(board([file('a')]));
  one.store.change(...toShoot('a', 's1'));
  one.store.change(...toShoot('a', 's2'));
  await one.next('change', new Refused('unauthenticated', ''));
  assert.deepEqual([one.log, one.asked.length, one.store.waiting], [['signed out'], 0, false]);
  const two = stage(board([]));
  void two.store.refresh();
  await two.next('board', new Refused('not_found', ''));
  assert.deepEqual(two.log, ['missing']);
});

test('the server takes a hundred at once, so more go in parts, and one Undo takes them all back', async () => {
  assert.deepEqual(inParts(Array.from({ length: 201 }, (_, i) => i)).map((part) => part.length), [100, 100, 1]);
  const files = Array.from({ length: 150 }, (_, i) => file(`f${i}.`));
  const { store, next } = await opened(board(files));
  store.change(files.map((f) => change(f.referenceId, { sceneId: 's1' })), files.map((f) => change(f.referenceId, { sceneId: null })));
  assert.equal(((await next('change')) as unknown[]).length, 100);
  assert.equal(((await next('change')) as unknown[]).length, 50);
  store.undo();
  assert.ok(store.board.files.every((f) => f.sceneId === null));
});

test('a part that is refused goes back alone, and Undo still takes the other one back', async () => {
  const files = Array.from({ length: 150 }, (_, i) => file(`f${i}.`));
  const { store, next, agent, log } = await opened(board(files));
  store.change(files.map((f) => change(f.referenceId, { sceneId: 's1' })), files.map((f) => change(f.referenceId, { sceneId: null })));
  agent(touched('f149.', {}));
  await next('change');
  await next('change');
  await next('board');
  assert.deepEqual([log, store.board.files.filter((f) => f.sceneId).length], [['refused change version_conflict'], 100]);
  store.undo();
  assert.equal(store.board.files.filter((f) => f.sceneId).length, 0);
});

/** What Undo says, and the shoots the files are in then. */
const pressed = (all: Awaited<ReturnType<typeof opened>>) => {
  const how = all.store.undo();
  return [how && takenBack(how), ...all.store.board.files.map((f) => f.sceneId)];
};
const both = (sceneId: string | null) => ['a', 'b'].map((id) => change(id, { sceneId }));

test('Undo leaves a file alone that somebody has changed since, and takes back the others', async () => {
  const one = await opened(board([file('a'), file('b')]));
  one.store.change(both('s1'), both(null));
  await one.next('change');
  one.agent(touched('a', { tags: [{ category: 'mood', value: 'calm' }] }));
  void one.store.refresh();
  await one.next('board');
  assert.deepEqual(pressed(one), ['1 file taken back. 1 was changed since and stays as it is.', 's1', null]);
  assert.deepEqual(((await one.next('change')) as Change[]).map((c) => c.referenceId), ['b']);
  assert.deepEqual([one.server.files[0]!.sceneId, one.server.files[0]!.tags.length, one.log], ['s1', 1, []]);

  const alone = await opened(board([file('a')]));
  alone.store.change(...toShoot('a', 's1'));
  await alone.next('change');
  alone.agent(touched('a', { description: 'x' }));
  void alone.store.refresh();
  await alone.next('board');
  assert.deepEqual(pressed(alone), ['It was changed since, so it stays as it is.', 's1']);
  assert.equal(alone.store.waiting, false);
});

test('an Undo that is refused, because the page had not heard of the change, is sent once more without it and says so', async () => {
  const all = await opened(board([file('a'), file('b')]));
  all.store.change(both('s1'), both(null));
  await all.next('change');
  all.agent(touched('a', { description: 'x' }));
  assert.deepEqual(pressed(all), ['Taken back.', null, null]);
  await all.next('change');
  await all.next('board');
  assert.deepEqual(all.store.board.files.map((f) => f.sceneId), ['s1', null]);
  assert.deepEqual(((await all.next('change')) as Change[]).map((c) => c.referenceId), ['b']);
  assert.deepEqual([all.log, all.server.files.map((f) => f.sceneId), all.store.waiting], [['1 file taken back. 1 was changed since and stays as it is.'], ['s1', null], false]);
});

test('Undo knows a person’s own later steps, and does not reach past somebody else’s change to an older one', async () => {
  const mine = await opened(board([file('a', { projectIds: ['p'] })], { projects: [{ projectId: 'p', name: 'Spring', version: 1 }] }));
  mine.store.change(...toShoot('a', 's1'));
  mine.store.change([change('a', { origin: 'captured' })], [change('a', { origin: 'unknown' })]);
  await mine.next('change');
  await mine.next('change');
  // Removing the project raises the version of the file as well.
  mine.store.do({ kind: 'drop', projectId: 'p', expectedVersion: 1, expectedFiles: 1 });
  await mine.next('drop');
  mine.agent((b) => b);
  await mine.next('board');
  assert.equal(pressed(mine)[0], 'Taken back.');
  await mine.next('change');
  assert.deepEqual(pressed(mine), ['Taken back.', null]);

  const between = await opened(board([file('a')]));
  between.store.change(...toShoot('a', 's1'));
  await between.next('change');
  between.agent(touched('a', { sceneId: 's2' }));
  void between.store.refresh();
  await between.next('board');
  between.store.change([change('a', { sceneId: 's3' })], [change('a', { sceneId: 's2' })]);
  await between.next('change');
  assert.deepEqual(pressed(between), ['Taken back.', 's2']);
  await between.next('change');
  assert.deepEqual(pressed(between), ['It was changed since, so it stays as it is.', 's2']);
});

test('after a lost answer Undo takes back only what is surely this person’s own', async () => {
  for (const [more, says] of [[{}, 'Taken back.'], [{ description: 'x' }, 'It was changed since, so it stays as it is.']] as const) {
    const all = await opened(board([file('a')]));
    all.store.change(...toShoot('a', 's1'));
    // It arrived, or somebody did the same and more.
    all.agent(touched('a', { sceneId: 's1', ...more }));
    await all.next('change', new Unreachable());
    await all.next('change');
    await all.next('board');
    assert.equal(pressed(all)[0], says);
  }
  // The answer to Undo itself got lost: it is not done twice, and not called a change of somebody else.
  const back = await opened(board([file('a')]));
  back.store.change(...toShoot('a', 's1'));
  await back.next('change');
  assert.deepEqual(pressed(back), ['Taken back.', null]);
  back.agent(touched('a', { sceneId: null }));
  await back.next('change', new Unreachable());
  await back.next('change');
  await back.next('board');
  assert.deepEqual([back.log, back.store.waiting], [['gone', 'back'], false]);
});

test('a project goes only in the version that was shown, and what this person did to it meanwhile is no hindrance', async () => {
  const spring = { projectId: 'p', name: 'Spring', version: 1 };
  const all = await opened(board([], { projects: [spring] }));
  all.agent((b) => ({ ...b, projects: [{ ...spring, name: 'Summer', version: 2 }] }));
  void all.store.refresh();
  await all.next('board');
  all.store.do({ kind: 'drop', projectId: 'p', expectedVersion: 1, expectedFiles: 0 });
  assert.equal(await all.next('drop'), 1);
  await all.next('board');
  assert.deepEqual([all.log, all.store.board.projects.map((p) => p.name)], [['refused drop version_conflict'], ['Summer']]);

  const own = await opened(board([]));
  const id = own.store.makeProject('Spring');
  own.store.do({ kind: 'rename', projectId: id, name: 'Summer', expectedVersion: 1 });
  own.store.do({ kind: 'drop', projectId: id, expectedVersion: 2, expectedFiles: 0 });
  await own.next('make');
  await own.next('rename');
  assert.equal(await own.next('drop'), 2);
  await own.next('board');
  assert.deepEqual([own.server.projects, own.store.waiting], [[], false]);
});

test('a change that was worked out from an older version is not sent, and what somebody else did stays', async () => {
  const all = await opened(board([file('a'), file('b')]));
  const made = change('a', { sceneId: 's1', expectedVersion: 1 });
  all.agent(touched('a', { sceneId: 'theirs' }));
  void all.store.refresh();
  await all.next('board');
  assert.equal(all.store.change([made, change('b', { sceneId: 's1', expectedVersion: 1 })], [change('a', { sceneId: null, expectedVersion: 2 }), change('b', { sceneId: null, expectedVersion: 2 })]), false);
  assert.deepEqual([all.log, all.scene('a'), all.scene('b'), all.store.waiting, all.store.canUndo, all.asked.length], [['refused change version_conflict'], 'theirs', null, false, false, 0]);
  assert.equal(all.store.change([change('gone', { sceneId: 's1', expectedVersion: 1 })], [change('gone', { sceneId: null, expectedVersion: 2 })]), false);
  assert.deepEqual(all.log.slice(1), ['refused change not_found']);
  // One that builds on a step of this person that is still on its way counts for the board as they see it.
  assert.equal(all.store.change([change('b', { sceneId: 's1', expectedVersion: 1 })], [change('b', { sceneId: null, expectedVersion: 2 })]), true);
  assert.equal(all.store.change([change('b', { sceneId: 's2', expectedVersion: 2 })], [change('b', { sceneId: 's1', expectedVersion: 3 })]), true);
  await all.next('change');
  await all.next('change');
  assert.deepEqual([all.scene('b'), all.log.length], ['s2', 2]);
});

test('the late answer of an upload does not cover what the board knows already, and a file that has gone meanwhile does not stay', async () => {
  const { store, agent, next } = await opened(board([]));
  agent((b) => ({ ...b, files: [file('a', { version: 2, sceneId: 'theirs' })], fileCount: 1 }));
  void store.refresh();
  await next('board');
  store.add([file('a')]);
  assert.deepEqual([store.board.files.map((f) => [f.version, f.sceneId]), store.board.fileCount], [[[2, 'theirs']], 1]);
  store.add([file('b')]);
  assert.equal(store.board.fileCount, 2);
  void store.refresh();
  await next('board');
  assert.deepEqual([store.board.files.map((f) => f.referenceId), store.board.fileCount], [['a'], 1], 'b was deleted before its answer was taken in');
});

test('what is said when some files were changed, are gone or are on their way', () => {
  const said = (counts: Partial<Parameters<typeof doneTo>[2]>) => doneTo('3 files moved to Rin.', 'moved', { count: 0, ...counts });
  assert.equal(said({ count: 3 }), '3 files moved to Rin.');
  assert.equal(said({ count: 3, kept: 1, gone: 1 }), '3 files moved to Rin. 1 was changed since and stays as it is. 1 is not there any more.');
  assert.equal(said({ count: 3, kept: 2 }), '3 files moved to Rin. 2 were changed since and stay as they are.');
  assert.equal(said({ kept: 1 }), 'Your agent changed this file at the same moment, so nothing was moved.');
  assert.equal(said({ kept: 2 }), 'They were changed since, so they stay as they are.');
  assert.equal(said({ gone: 1 }), 'That isn’t there any more, so nothing was moved.');
  assert.equal(said({ kept: 2, gone: 1 }), '2 were changed since and stay as they are. 1 is not there any more.');
  assert.equal(doneTo('', 'added', { count: 0, coming: 2 }), '2 are still on their way and not added.');
});

test('the question about a project names a number only when the board shows every file', () => {
  const older = 'Its files stay in your library, also older ones that the board does not show.';
  assert.deepEqual([0, 2].map((count) => filesStay(count, true)), [older, older]);
  assert.deepEqual([0, 1, 2].map((count) => filesStay(count, false)), ['It has no files.', 'Its 1 file stays in your library.', 'Its 2 files stay in your library.']);
});

test('an area for a value is there when the last file has lost it, and one for a person who is gone is not', () => {
  const now = board([file('a', { tags: [{ category: 'mood', value: 'calm' }] })]);
  const mood = { by: 'tag' as const, category: 'mood' };
  const goal = groupAt(now, now.files, mood, 'glad')!;
  assert.deepEqual([goal.name, goal.kind, goal.takes], ['glad', 'named', true]);
  assert.deepEqual(moveTo(now, now.files, mood, groupAt(now, now.files, mood, 'calm')!, goal, 'move')!.after[0]!.tags, [{ category: 'mood', value: 'glad' }]);
  assert.equal(groupAt(now, now.files, { by: 'character' }, 'gone'), undefined);
});

test('two changes of one file are sent as one with everything that both say', () => {
  const tag = (value: string) => ({ category: 'mood', value });
  assert.deepEqual(
    joined([
      change('a', { characters: { set: [{ characterId: 'mina', tags: { add: [tag('calm')] } }] }, tags: { add: [tag('calm')] }, sceneId: 's1' }),
      change('b', { origin: 'captured' }),
      change('a', { characters: { set: [{ characterId: 'ivo' }, { characterId: 'mina', tags: { add: [tag('glad')] } }] }, projects: { add: ['p'] }, sceneId: 's2' }),
      change('a', { projects: { add: ['q'] }, tags: { add: [tag('glad')] } }),
    ]),
    [
      change('a', { characters: { set: [{ characterId: 'mina', tags: { add: [tag('calm'), tag('glad')] } }, { characterId: 'ivo' }] }, tags: { add: [tag('calm'), tag('glad')] }, projects: { add: ['p', 'q'] }, sceneId: 's2' }),
      change('b', { origin: 'captured' }),
    ],
  );
  assert.deepEqual(joined([change('a', { characters: { remove: ['mina'] } }), change('a', { characters: { remove: ['ivo'] } })]), [change('a', { characters: { remove: ['mina', 'ivo'] } })]);
  // The server refuses a change that names a character or a project twice, so what is said twice is there once, and the last word counts.
  const twice = change('a', { characters: { set: [{ characterId: 'mina', tags: { add: [tag('calm')] } }] }, projects: { add: ['p'] }, tags: { add: [tag('calm')] } });
  assert.deepEqual(joined([twice, twice]), [twice]);
  assert.deepEqual(joined([twice, change('a', { characters: { remove: ['mina'] }, projects: { remove: ['p'] }, tags: { remove: [tag('calm')] } })]), [change('a', { characters: { remove: ['mina'] }, projects: { remove: ['p'] }, tags: { remove: [tag('calm')] } })]);
});

test('a step that has arrived is known by the board, and one about a file that is gone has not', () => {
  assert.equal(isDone(board([file('a')]), move('a', null)), true);
  assert.equal(isDone(board([file('a')]), move('a', 's1')), false);
  assert.equal(isDone(board([]), move('a', null)), false);
});
