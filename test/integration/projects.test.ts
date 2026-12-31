import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type pg from 'pg';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { inWorkspace } from '../../src/db/tx.ts';
import type { Tx } from '../../src/db/tx.ts';
import { addToProjects, createProject, joinProject, projectsThere, removeProject, renameProject, takeFromProjects } from '../../src/library/projects.ts';
import { takeTurn } from '../../src/library/store.ts';
import { createLogger } from '../../src/logger.ts';
import { OperationError } from '../../src/ops/errors.ts';
import { recordsOf, save } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** Projects in the database (AGE-182, decision 0022). The routes of the board are in board.test.ts. */
let service: TestService;
let browser: Browser;
let pool: pg.Pool;
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
});
after(async () => {
  await pool.end();
  await service.stop();
});

const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const act = <T>(who: TestAgent, work: (tx: Tx) => Promise<T>, alone = false): Promise<T> =>
  inWorkspace(pool, who.workspaceId, async (tx) => {
    await takeTurn(tx, alone);
    return work(tx);
  });
const refused = (code: string) => (error: unknown): boolean => error instanceof OperationError && error.code === code;
const versions = async (who: TestAgent, ...ids: string[]): Promise<number[]> => (await recordsOf(who, ids)).map((file) => file.version);
const members = async (who: TestAgent): Promise<string[]> =>
  (await service.database.query<{ m: string }>("SELECT project_id || ' ' || reference_id AS m FROM model_me.project_refs WHERE workspace_id = $1 ORDER BY 1", [who.workspaceId])).map((row) => row.m);

test('a name belongs to one project of a library, in whatever case, accents and spaces, also when two ask at once', async () => {
  const [who, other] = [await lone('Names'), await lone('Other names')];
  const spring = await act(who, (tx) => createProject(tx, 'Café  Spring'));
  assert.match(spring.projectId, /^prj_[0-9a-hjkmnp-tv-z]{26}$/);
  assert.deepEqual(spring, { projectId: spring.projectId, name: 'Café  Spring', version: 1 });
  await assert.rejects(act(who, (tx) => createProject(tx, 'CAFÉ spring')), refused('name_taken'));
  assert.equal((await act(other, (tx) => createProject(tx, 'Café Spring'))).version, 1, 'another library has its own names');

  const both = await Promise.allSettled([1, 2].map(() => act(who, (tx) => createProject(tx, 'Autumn'))));
  assert.deepEqual(both.map((item) => item.status).sort(), ['fulfilled', 'rejected']);

  await assert.rejects(act(who, (tx) => renameProject(tx, { ...spring, expectedVersion: 1, name: 'autumn' }), true), refused('name_taken'));
  const renamed = await act(who, (tx) => renameProject(tx, { projectId: spring.projectId, expectedVersion: 1, name: 'CAFÉ SPRING' }), true);
  assert.deepEqual(renamed, { projectId: spring.projectId, name: 'CAFÉ SPRING', version: 2 }, 'its own name in another spelling is free');
  await assert.rejects(act(who, (tx) => renameProject(tx, { projectId: spring.projectId, expectedVersion: 1, name: 'Late' }), true), refused('version_conflict'));
  await assert.rejects(act(other, (tx) => renameProject(tx, { projectId: spring.projectId, expectedVersion: 2, name: 'Theirs' }), true), refused('not_found'));
});

test('a file joins several projects, with a new version each time it really does, and never one that is gone or belongs to somebody else', async () => {
  const [who, other] = [await lone('Joining'), await lone('Not joining')];
  const [one, two] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  const [spring, autumn] = [await act(who, (tx) => createProject(tx, 'Spring')), await act(who, (tx) => createProject(tx, 'Autumn'))];
  assert.equal(await act(who, (tx) => joinProject(tx, spring.projectId, [one.referenceId])), true);
  assert.equal(await act(who, (tx) => joinProject(tx, spring.projectId, [one.referenceId, two.referenceId])), true);
  assert.deepEqual(await versions(who, one.referenceId, two.referenceId), [2, 2], 'a file that is in it already did not change');
  assert.equal(await act(who, (tx) => joinProject(tx, autumn.projectId, [one.referenceId])), true);
  assert.equal((await members(who)).length, 3);

  assert.equal(await act(who, (tx) => joinProject(tx, 'prj_00000000000000000000000000', [one.referenceId])), false);
  assert.equal(await act(other, (tx) => joinProject(tx, spring.projectId, [one.referenceId])), false);
  assert.deepEqual([...(await act(other, (tx) => projectsThere(tx, [spring.projectId])))], []);
  const theirs = await act(other, (tx) => createProject(tx, 'Spring'));
  await assert.rejects(act(other, (tx) => addToProjects(tx, [{ projectId: theirs.projectId, referenceId: one.referenceId }])), { code: '23503' }, 'the database refuses a file of another library');

  await act(who, (tx) => takeFromProjects(tx, [{ projectId: spring.projectId, referenceId: one.referenceId }]));
  assert.deepEqual(await members(who), [`${spring.projectId} ${two.referenceId}`, `${autumn.projectId} ${one.referenceId}`].sort());
  assert.deepEqual(await versions(who, one.referenceId), [3], 'the caller raises the version');
});

test('removing a project leaves its files, each with a new version, and touches no other file', async () => {
  const who = await lone('Removing');
  const [one, two, three] = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'voice.wav')];
  const [spring, autumn] = [await act(who, (tx) => createProject(tx, 'Spring')), await act(who, (tx) => createProject(tx, 'Autumn'))];
  await act(who, (tx) => joinProject(tx, spring.projectId, [one.referenceId, two.referenceId]));
  await act(who, (tx) => joinProject(tx, autumn.projectId, [one.referenceId]));
  await assert.rejects(act(who, (tx) => removeProject(tx, { projectId: spring.projectId, expectedVersion: 2, expectedFiles: 2 }), true), refused('version_conflict'));
  await act(who, (tx) => removeProject(tx, { projectId: spring.projectId, expectedVersion: 1, expectedFiles: 2 }), true);
  assert.deepEqual(await versions(who, one.referenceId, two.referenceId, three.referenceId), [4, 3, 1]);
  assert.deepEqual(await members(who), [`${autumn.projectId} ${one.referenceId}`]);
  await assert.rejects(act(who, (tx) => removeProject(tx, { projectId: spring.projectId, expectedVersion: 1, expectedFiles: 2 }), true), refused('not_found'));
  assert.equal((await act(who, (tx) => createProject(tx, 'Spring'))).version, 1, 'its name is free again');
});

test('a file that is on its way into a project when the person removes it is counted, because the removal waits for its turn', async () => {
  const who = await lone('Filling');
  const file = await save(who, 'face.jpg');
  const spring = await act(who, (tx) => createProject(tx, 'Spring'));
  let [joined, finish] = [(): void => {}, (): void => {}];
  const inside = new Promise<void>((resolve) => { joined = resolve; });
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const putting = act(who, async (tx) => {
    await joinProject(tx, spring.projectId, [file.referenceId]);
    joined();
    await held;
  });
  await inside;
  const remove = (expectedFiles: number) => act(who, (tx) => removeProject(tx, { projectId: spring.projectId, expectedVersion: 1, expectedFiles }), true);
  const removing = assert.rejects(remove(0), refused('version_conflict'));
  await wait(150);
  finish();
  await Promise.all([putting, removing]);
  assert.deepEqual(await members(who), [`${spring.projectId} ${file.referenceId}`]);
  await remove(1);
  assert.deepEqual(await members(who), []);
});
