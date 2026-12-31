import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type pg from 'pg';
import { createBackup } from '../../src/backup/create.ts';
import type { CreateOptions } from '../../src/backup/create.ts';
import { NOT_COPIED } from '../../src/backup/database.ts';
import { mediaName, readManifest } from '../../src/backup/manifest.ts';
import { createRemovalOutbox } from '../../src/backup/outbox.ts';
import { createRemovalLog, joined } from '../../src/backup/removal-log.ts';
import type { Vault } from '../../src/backup/vault.ts';
import { holdsNothing, openStore } from '../../src/backup/place.ts';
import { restoreBackup } from '../../src/backup/restore.ts';
import { runMigrateCommand } from '../../src/cli/migrate-command.ts';
import { loadConfig, loadSetupConfig } from '../../src/config/index.ts';
import { getSchemaStatus, loadMigrations, migrate } from '../../src/db/migrations.ts';
import type { MigrationSet } from '../../src/db/migrations.ts';
import { createPool } from '../../src/db/pool.ts';
import { diagnose } from '../../src/diagnostics.ts';
import { createLogger, silentLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, find, ok, opened, pressed, refusal, removeFor, save, shoot } from '../support/asking.ts';
import type { Named, Saved, Waiting } from '../support/asking.ts';
import { backdated, backupFolder, command, create, emptyTarget, logOf, moveTo, readerOf, serve, storedIn, writer } from '../support/backups.ts';
import type { Backups, Target } from '../support/backups.ts';
import { browserFor, connectAsApp, createAgent, createWorkspace, OWNER, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** Backups and restores (AGE-124, decision 0026), on real PostgreSQL and a folder. The bucket is in test/s3/backup.test.ts. */
let backups: Backups;
let service: TestService;
let browser: Browser;
let pool: pg.Pool;
let reader: string;
const targets: Target[] = [];
before(async () => {
  backups = await backupFolder();
  service = await startTestService(backups.env);
  browser = await signIn(service);
  reader = await readerOf(service.database);
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, silentLogger);
});
after(async () => {
  await pool.end();
  await service.stop();
  await backups.close();
  for (const target of targets) await target.close();
});

const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const files = (...references: Pick<Saved, 'referenceId' | 'version'>[]) => ({ references: references.map(({ referenceId, version }) => ({ referenceId, expectedVersion: version })) });
const target = async (): Promise<Target> => { const made = await emptyTarget(service); targets.push(made); return made; };
const make = (more: Partial<CreateOptions> = {}, into = backups) =>
  createBackup({ vault: into.vault, connection: { connectionString: reader }, connectionTimeoutMs: 5_000, store: openStore({ kind: 'local', root: service.mediaRoot }), keepDays: 28, ...more });
const fails = (work: Promise<unknown>, reason: string): Promise<void> => assert.rejects(work, (error) => { assert.equal(diagnose(error).reason, reason, String(error)); return true; });
const mediaOf = async (...references: { referenceId: string }[]): Promise<string[]> =>
  (await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.refs WHERE id = ANY ($1)', [references.map((item) => item.referenceId)])).map((row) => row.media_id);
const untouched = async (into: Target): Promise<void> => {
  assert.deepEqual(await into.database.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'model\\_me%'"), [], 'nothing was written to the database');
  assert.ok(await holdsNothing({ kind: 'local', root: into.mediaRoot }), 'nor to the store');
};
/** Restores, and answers the library of one workspace as its person finds it. */
async function restored(which: string, workspaceId: string): Promise<{ code: number; printed: string; into: Target; service: TestService; who: TestAgent; references: Saved[]; characters: Named[] }> {
  const into = await target();
  const { code, printed, logs } = await command(['restore', which], { ...into.env, ...backups.env });
  assert.ok([0, 3].includes(code), printed + logs);
  targets.splice(targets.indexOf(into), 1);
  const again = await serve(into);
  const person = await signIn(again);
  const who = await createAgent(again, person, workspaceId, 'After');
  return { code, printed, into, service: again, who, ...(await find(who, { limit: 50 })) };
}

test('the whole round: save, back up, remove, restore, and what was removed stays away', async () => {
  const who = await lone('Round');
  const [mina, tom] = [await define(who, 'Mina', ['Minnie']), await define(who, 'Tom')];
  const roof = await shoot(who, 'Roof');
  const face = await save(who, 'face.jpg', { description: 'a "quoted" line\\with\nbreaks, ünïcode 🎬 and {braces}', characters: [{ characterId: mina.characterId, role: 'primary_identity', tags: [{ category: 'outfit', value: 'red coat' }] }] });
  const side = await save(who, 'side.png', { sceneId: roof.sceneId, characters: [{ characterId: tom.characterId }] });
  const voice = await save(who, 'voice.wav');
  await ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, referenceId: side.referenceId, expectedVersion: roof.version, mutationKey: who.nextKey() });
  await who.sent('face.jpg');
  const before = await find(who, { limit: 50 });
  const [goneMedia = ''] = await mediaOf(voice);
  const kept = await storedIn(service.mediaRoot);

  const { code, printed, logs } = await command(['create'], { ...service.env, ...backups.env, BACKUP_DATABASE_URL: reader });
  assert.equal(code, 0, printed);
  const id = /^Finished: (\S+)/m.exec(printed)?.[1] ?? '';
  assert.ok(!/Mina|Roof|quoted|face\.jpg|@example/.test(printed + logs), 'no name in what it prints or logs');

  await removeFor(browser, who, { ...files(voice), characters: [{ characterId: tom.characterId, expectedVersion: tom.version }], keepFiles: true });
  const later = await save(who, 'face.jpg', { description: 'saved after the backup' });

  const { service: again, who: after, references, characters, into } = await restored(id, who.workspaceId);
  try {
    assert.deepEqual(characters, [mina], 'the removed character stays away');
    assert.deepEqual(references.map((item) => item.referenceId).sort(), [face.referenceId, side.referenceId].sort(), 'and so does the removed file');
    assert.ok(!references.some((item) => item.referenceId === later.referenceId), 'what came after the backup is not in it');
    assert.deepEqual(references.find((item) => item.referenceId === face.referenceId), before.references.find((item) => item.referenceId === face.referenceId), 'every word and tag as it was');
    assert.deepEqual((await find(after)).scenes, (await find(who)).scenes, 'the scene has its anchor, which was not removed');
    const back = await storedIn(into.mediaRoot);
    assert.equal(back[goneMedia], undefined, 'its bytes were not even written');
    for (const mediaId of await mediaOf(face, side)) assert.equal(back[mediaId], kept[mediaId]);
    const theirs = await again.database.query<{ media_id: string }>('SELECT media_id FROM model_me.refs');
    assert.deepEqual(Object.keys(back).sort(), theirs.map((row) => row.media_id).sort(), 'one file for every record and one record for every file');
    assert.deepEqual(Buffer.from(await (await after.download(face.referenceId)).arrayBuffer()), await readFile(new URL('../fixtures/media/face.jpg', import.meta.url)));

    // Nobody who was in is still in.
    const old = browserFor(again.baseUrl);
    assert.equal((await old('GET', '/v1/account/session', undefined, { cookie: browser.cookie() })).body.signedIn, false);
    assert.equal((await fetch(`${again.baseUrl}/v1/ops/library_search`, { method: 'POST', headers: { authorization: `Bearer ${who.key}`, 'content-type': 'application/json' }, body: '{}' })).status, 401);
    assert.equal((await again.database.query('SELECT 1 FROM model_me.agents WHERE revoked_at IS NULL')).length, 1, 'only the one connected since');
    // And it is a whole installation: it saves, removes, and is backed up into the same place.
    await save(after, 'side.png');
    assert.deepEqual(await again.database.query("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'model_me' AND c.relrowsecurity AND NOT c.relforcerowsecurity"), [], 'row security is forced again');
    assert.equal((await again.database.query("SELECT 1 FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'D'")).length, 0, 'and every trigger is on again');
  } finally {
    await again.stop();
  }
});

test('a removal is done when the log has it: until then person and agent hear that it is not finished', async () => {
  const who = await lone('Not logged');
  const [one, two] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  const call = { ...files(one), mutationKey: who.nextKey() };
  const { approvalUrl } = await ok<Waiting>(who, 'library_remove', call);
  const { seen } = (await opened(browser, approvalUrl)).body;
  const approval = new URL(approvalUrl).searchParams.get('approval') ?? '';
  const press = () => browser('POST', '/v1/account/approval/answer', { approval, delete: true, seen });
  await rename(backups.root, `${backups.root}.away`);
  try {
    const first = await press();
    assert.equal(first.status, 503);
    assert.equal((first.body.error as { code: string }).code, 'removal_not_logged');
    assert.equal((await press()).status, 503, 'pressed again it is still not finished');
    assert.deepEqual((await find(who)).references.map((item) => item.referenceId), [two.referenceId], 'it is deleted from the library all the same');
    assert.deepEqual(await refusal(who, 'library_remove', call), [503, 'removal_not_logged', []]);
    const client = new Client({ name: 'backups', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${who.key}` } } }));
    const told = await client.callTool({ name: 'library_remove', arguments: call });
    await client.close();
    assert.equal(told.isError, true);
    assert.match(JSON.stringify(told.content), /removal_not_logged.*not finished.*in a minute/s);
    assert.ok(service.logs.some((line) => line.includes('"removals.not_logged"') && line.includes('"ENOENT"')), 'and it is reported');
  } finally {
    await rename(`${backups.root}.away`, backups.root);
  }
  // Nobody presses, nobody asks: it is written all the same, and the person who comes back hears yes.
  await createRemovalOutbox({ pool, log: logOf(backups, service), logger: silentLogger }).drain();
  assert.equal((await ok(who, 'library_remove', call)).outcome, 'removed');
  assert.deepEqual([(await press()).body, (await press()).status], [{ deleted: true }, 410], 'yes once, and then the link is over as ever');
  const entry = [...(await logOf(backups, service).readAll()).values()].find((item) => item.removalId === approval);
  assert.deepEqual([entry?.workspaceId, entry?.recordIds], [who.workspaceId, [one.referenceId]]);
  assert.equal(entry?.mediaIds.length, 1);
  assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.removal_outbox'), []);
});

test('a log that never answers does not hold the person for ever, and a deletion that fails leaves no entry', async () => {
  const who = await lone('Silence');
  const outbox = createRemovalOutbox({ pool, logger: silentLogger, patienceMs: 50, log: { record: () => new Promise(() => undefined) } });
  await service.database.query("INSERT INTO model_me.removal_outbox (removal_id, workspace_id, record_ids, media_ids, whole_workspace) VALUES ('silent', $1, '{}', '{}', false)", [who.workspaceId]);
  assert.equal(await outbox.settled(who.workspaceId), false);
  await service.database.query("DELETE FROM model_me.removal_outbox WHERE removal_id = 'silent'");
  const file = await save(who, 'face.jpg');
  const { approvalUrl } = await ok<Waiting>(who, 'library_remove', { ...files(file), mutationKey: who.nextKey() });
  await save(who, 'side.png');
  const answer = await browser('POST', '/v1/account/approval/answer', { approval: new URL(approvalUrl).searchParams.get('approval'), delete: true, seen: 'something else' });
  assert.equal(answer.status, 409);
  assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.removal_outbox'), []);
});

test('saved or removed between the two copies: no file is lost and no record points at nothing', async () => {
  const who = await lone('Between');
  const [stays, goes] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  let during: Saved | undefined;
  const { manifest } = await make({
    afterSnapshot: async () => {
      during = await save(who, 'voice.wav');
      await removeFor(browser, who, files(goes));
      // The stored file goes right after the answer.
      for (let tries = 0; tries < 200 && Object.keys(await storedIn(service.mediaRoot)).length > (await service.database.query('SELECT 1 FROM model_me.media')).length; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    },
  });
  assert.deepEqual(manifest.goneMeanwhile.map((file) => file.referenceId), [goes.referenceId]);
  assert.deepEqual(manifest.missing, [], 'a removal is no loss');
  assert.ok(!manifest.files.some((file) => file.referenceId === during?.referenceId), 'the new one is not in this backup');
  const first = await restored(manifest.backupId, who.workspaceId);
  try {
    assert.equal(first.code, 0);
    assert.deepEqual(first.references.map((item) => item.referenceId), [stays.referenceId]);
    assert.equal((await first.who.download(stays.referenceId)).status, 200);
  } finally {
    await first.service.stop();
  }
  const next = await restored(await create(service, { env: { ...backups.env, BACKUP_DATABASE_URL: reader } }), who.workspaceId);
  try {
    assert.deepEqual(next.references.map((item) => item.referenceId).sort(), [stays.referenceId, during?.referenceId].sort(), 'but in the next');
  } finally {
    await next.service.stop();
  }
});

test('while a backup copies, saving and removing go on, a second backup is refused, and so is a migration in between', async () => {
  const who = await lone('Meanwhile');
  const file = await save(who, 'face.jpg');
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let goOn = (): void => undefined;
  const more = new Promise<void>((resolve) => { goOn = resolve; });
  let reached = (): void => undefined;
  const inside = new Promise<void>((resolve) => { reached = resolve; });
  let last = (): void => undefined;
  const ending = new Promise<void>((resolve) => { last = resolve; });
  // The place takes the first bytes of the database and then nothing more: the snapshot stays open. Later it holds back the manifest.
  const slow = { ...backups.vault, put: async (...given: Parameters<typeof backups.vault.put>) => { if (given[0].startsWith('database/')) { reached(); await held; } return backups.vault.put(...given); }, putJson: async (...given: Parameters<typeof backups.vault.putJson>) => { if (given[0].startsWith('manifests/')) { last(); await more; } return backups.vault.putJson(...given); } };
  const running = make({ vault: slow });
  await inside;
  const started = performance.now();
  await save(who, 'side.png');
  await removeFor(browser, who, files(file));
  const took = performance.now() - started;
  assert.ok(took < 5_000, `saving and removing took ${took} ms`);
  await fails(make(), 'backup_already_running');
  assert.equal((await command(['create'], { ...service.env, ...backups.env, BACKUP_DATABASE_URL: reader })).code, 1);
  await assert.rejects(migrate({ connectionString: service.database.connectionString }, await loadMigrations(), { lockTimeoutMs: 200 }), /lock_timeout/);
  release();
  await ending;
  // Everything is copied, the log was read, and the manifest is on its way.
  const again = performance.now();
  await removeFor(browser, who, files(await save(who, 'voice.wav')));
  assert.ok(performance.now() - again < 5_000);
  goOn();
  assert.equal((await running).manifest.missing.length, 0);
  await make();
});

test('an interrupted backup counts as none, and the next one goes on with what was copied', async () => {
  const into = await backupFolder();
  try {
    await moveTo(into, service);
    const ending = new AbortController();
    await fails(make({ signal: ending.signal, afterSnapshot: () => { ending.abort(); return Promise.resolve(); } }, into), 'interrupted');
    const [unfinished = ''] = [...(await into.vault.place.list('database')).keys()];
    assert.notEqual(unfinished, '');
    assert.match((await command(['list'], { ...into.env })).printed, /no finished backup/);
    const empty = await target();
    for (const [which, words] of [[unfinished, /never finished/], ['latest', /no such backup/]] as const) {
      const answer = await command(['restore', which], { ...empty.env, ...into.env });
      assert.equal(answer.code, 1);
      assert.match(answer.printed, words);
    }
    await untouched(empty);

    // Cut off by the loss of its connection, in the middle of everything.
    await fails(make({ heartbeatMs: 20, afterSnapshot: async () => {
      await service.database.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()");
      await new Promise((resolve) => setTimeout(resolve, 100));
    } }, into), 'backup_lock_lost');
    assert.equal((await into.vault.place.list('manifests')).size, 0);
    const finished = await make({}, into);
    const copies = async () => [...(await into.vault.place.list('database')).keys()].sort();
    assert.equal((await copies()).length, 3, 'what was never finished is left alone for a day: nobody knows whether it is still being made');
    for (const name of await copies()) await utimes(join(into.root, 'database', name), new Date(0), new Date(0));
    const following = await make({}, into);
    assert.equal(following.copied, 0, 'files that are there are not copied again');
    assert.deepEqual(await copies(), [finished.manifest.backupId, following.manifest.backupId].sort(), 'and then it is cleared away');
  } finally {
    await into.close();
  }
});

/** One byte in the middle of an object, changed. */
async function damage(path: string): Promise<() => Promise<void>> {
  const good = await readFile(path);
  const bad = Buffer.from(good);
  const at = Math.floor(bad.length / 2);
  bad[at] = (bad[at] ?? 0) ^ 0xff;
  await writeFile(path, bad);
  return () => writeFile(path, good);
}

test('a damaged or missing file is found, named and reported, and everything else comes back', async () => {
  const who = await lone('Damaged file');
  const [hurt, lost, fine] = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'voice.wav')];
  const { manifest } = await make();
  const at = (reference: Saved): string => join(backups.root, mediaName(backups.vault, manifest.files.find((file) => file.referenceId === reference.referenceId) ?? assert.fail()));
  await damage(at(hurt));
  await unlink(at(lost));
  const check = await command(['check', manifest.backupId], backups.env);
  assert.equal(check.code, 3);
  assert.match(check.printed, new RegExp(`${hurt.referenceId}  damaged`));
  assert.match(check.printed, new RegExp(`${lost.referenceId}  missing`));

  const back = await restored(manifest.backupId, who.workspaceId);
  try {
    assert.equal(back.code, 3, 'a restore with gaps does not end as if everything were there');
    assert.match(back.printed, /2 files are not there/);
    assert.match(back.printed, new RegExp(`${who.workspaceId}  ${hurt.referenceId}  damaged`));
    assert.equal(back.references.length, 3, 'the records are kept, and say what is missing');
    assert.equal((await (await back.who.download(fine.referenceId)).arrayBuffer()).byteLength > 0, true);
    assert.notEqual((await back.who.download(hurt.referenceId)).status, 200, 'damaged bytes are never handed out');
  } finally {
    await back.service.stop();
  }
  // As long as the library has the file, one more copy heals the place.
  await create(service, { env: { ...backups.env, BACKUP_DATABASE_URL: reader } }, '--copy-again');
  assert.equal((await command(['check'], backups.env)).code, 0);
});

test('a file that the library itself has lost is reported by the backup, which is finished all the same', async () => {
  const who = await lone('Lost by the library');
  const file = await save(who, 'face.jpg');
  const [mediaId = ''] = await mediaOf(file);
  const path = join(service.mediaRoot, 'blobs', who.workspaceId, mediaId);
  const good = await readFile(path);
  await writeFile(path, Buffer.from('not what was saved'));
  const answer = await command(['create'], { ...service.env, ...backups.env, BACKUP_DATABASE_URL: reader });
  assert.equal(answer.code, 3);
  assert.match(answer.printed, new RegExp(file.referenceId));
  assert.match(answer.logs, /"level":"error","event":"backup\.files_missing","reason":"backup_files_missing","count":1/);
  await writeFile(path, good);
  assert.equal((await make()).copied, 1);
});

test('without its manifest, its database, its removal log or the right key nothing is restored, and nothing is written', async () => {
  const who = await lone('Refused');
  const [one, two] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  await removeFor(browser, who, files(one));
  await removeFor(browser, who, files(two));
  const { manifest } = await make();
  const into = await target();
  const refused = async (words: RegExp, env: NodeJS.ProcessEnv = {}): Promise<void> => {
    const answer = await command(['restore', manifest.backupId], { ...into.env, ...backups.env, ...env });
    assert.equal(answer.code, 1);
    assert.match(answer.printed, words);
    assert.match(answer.printed, /Nothing was written\./);
    await untouched(into);
  };
  const at = (...path: string[]): string => join(backups.root, ...path);

  for (const [path, words] of [[at('manifests', manifest.backupId), /is damaged/], [at('database', manifest.backupId), /is damaged/], [at('about', 'removal-log'), /damaged/]] as const) {
    const heal = await damage(path);
    await refused(words);
    await heal();
  }
  for (const [path, words] of [[at('manifests', manifest.backupId), /never finished/], [at('database', manifest.backupId), /is damaged/], [at('about', 'removal-log'), /removal log is not there/], [at('removals'), /entry of the removal log is missing/]] as const) {
    await rename(path, `${path}.away`);
    await refused(words);
    await rename(`${path}.away`, path);
  }
  // One entry of the log, damaged; then gone, with its mark and without.
  const [name = ''] = await readdir(at('removals'));
  const heal = await damage(at('removals', name));
  await refused(/entry of the removal log/);
  await heal();
  const [entry, mark] = [await readFile(at('removals', name)), await readFile(at('removal-marks', name))];
  await unlink(at('removals', name));
  await refused(/entry of the removal log/);
  await unlink(at('removal-marks', name));
  await refused(/entry of the removal log/);
  await writeFile(at('removals', name), entry);
  await writeFile(at('removal-marks', name), mark);
  await refused(/sealed with another key/, { BACKUP_KEY: Buffer.alloc(32, 7).toString('base64') });
  assert.equal((await command(['restore', manifest.backupId], { ...into.env, ...backups.env })).code, 0, 'with everything back in its place it goes through');
});

test('a target that is not empty is refused, whether it is the database or the store', async () => {
  const { manifest } = await make();
  const into = await target();
  await mkdir(join(into.mediaRoot, 'blobs', 'wsp_x'), { recursive: true });
  await writeFile(join(into.mediaRoot, 'blobs', 'wsp_x', 'mh_x'), 'x');
  const answer = await command(['restore', manifest.backupId], { ...into.env, ...backups.env });
  assert.equal(answer.code, 1);
  assert.match(answer.printed, /not empty/);
  assert.deepEqual(await into.database.query("SELECT 1 FROM pg_namespace WHERE nspname = 'model_me'"), []);
  await rm(into.mediaRoot, { recursive: true });
  await migrate({ connectionString: into.database.connectionString }, await loadMigrations());
  assert.match((await command(['restore', manifest.backupId], { ...into.env, ...backups.env })).printed, /not empty/);
  assert.ok(await holdsNothing({ kind: 'local', root: into.mediaRoot }));
  // The live installation itself, by mistake.
  assert.match((await command(['restore', 'latest'], { ...service.env, ...backups.env, DATABASE_URL: service.database.connectionString })).printed, /not empty/);
});

const extra = (sql: string): MigrationSet['versioned'][number] => ({ kind: 'versioned', name: 'V9999__later', version: 9999, checksum: 'c'.repeat(64), sql });

test('a restore that fails half way leaves the service closed, also after migrate up; an older backup is brought up to date', async () => {
  const who = await lone('Half way');
  await save(who, 'face.jpg');
  const { manifest } = await make();
  const migrations = await loadMigrations();
  const run = (into: Target, set: MigrationSet) => restoreBackup({
    vault: backups.vault, which: manifest.backupId, connection: { connectionString: into.database.connectionString }, limits: { connectionTimeoutMs: 5_000 },
    store: openStore({ kind: 'local', root: into.mediaRoot }), storeIsEmpty: () => holdsNothing({ kind: 'local', root: into.mediaRoot }), migrations: set,
  });
  const half = await target();
  await mkdir(half.mediaRoot);
  await assert.rejects(run(half, { ...migrations, versioned: [...migrations.versioned, extra('SELECT nonsense')] }), /migration_failed/);
  assert.ok((await half.database.query('SELECT 1 FROM model_me.refs')).length > 0, 'the rows are there');
  await assert.rejects(migrate({ connectionString: half.database.connectionString }, migrations), /restore_unfinished/);
  const app = await connectAsApp(half.env.APP_DATABASE_URL ?? '');
  for (const table of ['model_me_meta.schema_migrations', 'model_me.refs', 'model_me_auth."user"']) await assert.rejects(app.query(`SELECT 1 FROM ${table}`), /permission denied for schema/, 'and the service cannot reach them');
  await app.end();
  targets.splice(targets.indexOf(half), 1);
  const closed = await serve(half);
  assert.equal((await fetch(`${closed.baseUrl}/readyz`)).status, 503);
  await closed.stop();

  const newer = await target();
  await mkdir(newer.mediaRoot);
  await run(newer, { ...migrations, versioned: [...migrations.versioned, extra('ALTER TABLE model_me.refs ADD COLUMN later text DEFAULT \'x\'')] });
  assert.ok((await newer.database.query<{ later: string }>('SELECT later FROM model_me.refs')).every((row) => row.later === 'x'));
  const older = await target();
  await fails(run(older, { ...migrations, versioned: migrations.versioned.slice(0, -1) }), 'backup_from_newer_version');
  await untouched(older);
});

test('a whole account in the log: its workspaces, its files and the person stay away, everybody else is there', async () => {
  const into = await backupFolder();
  const other = await startTestService(into.env);
  try {
    const person = await signIn(other);
    const workspaceId = await createWorkspace(person, 'Theirs');
    await save(await createAgent(other, person, workspaceId), 'face.jpg');
    const userId = 'second-person';
    await other.database.query(`INSERT INTO model_me_auth."user" ("id", "name", "email", "emailVerified") VALUES ($1, 'Second', 'second@example.test', true)`, [userId]);
    await other.database.query(`INSERT INTO model_me_auth."account" ("id", "accountId", "providerId", "userId", "updatedAt") VALUES ('acc', '77', 'github', $1, now())`, [userId]);
    await createBackup({ vault: into.vault, connection: { connectionString: await readerOf(other.database) }, connectionTimeoutMs: 5_000, store: openStore({ kind: 'local', root: other.mediaRoot }), keepDays: 28 });
    const log = logOf(into, other);
    const owner = (await other.database.query<{ id: string }>(`SELECT "id" AS id FROM model_me_auth."user" WHERE "email" = $1`, [OWNER.email]))[0]?.id ?? '';
    const all = { recordIds: [owner], mediaIds: [], wholeWorkspace: true, at: new Date() };
    const run = async (): Promise<Target> => {
      const empty = await target();
      const answer = await command(['restore', 'latest'], { ...empty.env, ...into.env });
      assert.equal(answer.code, 0, answer.printed);
      return empty;
    };
    const people = async (where: Target) => (await where.database.query<{ email: string }>('SELECT "email" AS email FROM model_me_auth."user" ORDER BY 1')).map((row) => row.email);
    await log.record({ ...all, removalId: 'first', workspaceId });
    const once = await run();
    assert.deepEqual(await people(once), ['second@example.test']);
    for (const table of ['workspaces', 'agents', 'refs', 'media', 'owner']) assert.deepEqual(await once.database.query(`SELECT 1 FROM model_me.${table}`), [], table);
    assert.deepEqual(await storedIn(once.mediaRoot), {});
    // Somebody who never had a workspace is named by their own id.
    await log.record({ ...all, recordIds: [], removalId: 'second', workspaceId: userId });
    assert.deepEqual(await people(await run()), []);
    // What this version does not know it does not pass over.
    await log.record({ ...all, recordIds: ['xyz_unknown'], wholeWorkspace: false, removalId: 'third', workspaceId });
    const empty = await target();
    assert.match((await command(['restore', 'latest'], { ...empty.env, ...into.env })).printed, /newer version/);
    await untouched(empty);
  } finally {
    await other.stop();
    await into.close();
  }
});

test('a person named by their own id takes everything of theirs along; a workspace that was deleted leaves its person', async () => {
  const into = await backupFolder();
  const other = await startTestService(into.env);
  try {
    const person = await signIn(other);
    const [first, second] = [await createWorkspace(person, 'First'), await createWorkspace(person, 'Second')];
    for (const workspaceId of [first, second]) await save(await createAgent(other, person, workspaceId), 'face.jpg');
    const owner = (await other.database.query<{ id: string }>('SELECT "id" AS id FROM model_me_auth."user"'))[0]?.id ?? '';
    // A later version may have tables that hold on to a person or a workspace without going with it.
    const loaded = await loadMigrations();
    const migrations: MigrationSet = { ...loaded, versioned: [...loaded.versioned, extra(`CREATE TABLE model_me.holds (id text PRIMARY KEY, user_id text NOT NULL REFERENCES model_me_auth."user" ("id"), workspace_id text REFERENCES model_me.workspaces (id))`)] };
    await migrate({ connectionString: other.database.connectionString }, migrations);
    await other.database.query(`INSERT INTO model_me.holds VALUES ('a', $1, NULL), ('b', $1, $2), ('c', $1, $3)`, [owner, first, second]);
    await createBackup({ vault: into.vault, connection: { connectionString: await readerOf(other.database) }, connectionTimeoutMs: 5_000, store: openStore({ kind: 'local', root: other.mediaRoot }), keepDays: 28 });
    const run = async () => {
      const empty = await target();
      const media = { kind: 'local', root: empty.mediaRoot } as const;
      await mkdir(empty.mediaRoot);
      const restored = await restoreBackup({ vault: into.vault, which: 'latest', connection: { connectionString: empty.database.connectionString }, limits: { connectionTimeoutMs: 5_000 }, store: openStore(media), storeIsEmpty: () => holdsNothing(media), migrations });
      const count = async (table: string) => (await empty.database.query(`SELECT 1 FROM ${table}`)).length;
      return { files: restored.files, stored: Object.keys(await storedIn(empty.mediaRoot)).length, people: await count('model_me_auth."user"'), workspaces: await count('model_me.workspaces'), refs: await count('model_me.refs'), holds: await count('model_me.holds') };
    };
    const log = logOf(into, other);
    const all = { mediaIds: [], wholeWorkspace: true, at: new Date() };
    await log.record({ ...all, removalId: 'one', workspaceId: first, recordIds: [] });
    assert.deepEqual(await run(), { files: 1, stored: 1, people: 1, workspaces: 1, refs: 1, holds: 2 });
    await log.record({ ...all, removalId: 'two', workspaceId: second, recordIds: [] });
    assert.deepEqual(await run(), { files: 0, stored: 0, people: 1, workspaces: 0, refs: 0, holds: 1 }, 'who deletes their last workspace still has an account');
    for (const [name, one] of await log.readAll()) if (one.removalId === 'two') await lose(into, name, 'removals', 'removal-marks', 'removal-index');
    // The account was closed, and the service ended before its workspaces were written down one by one.
    await log.record({ ...all, removalId: 'three', workspaceId: owner, recordIds: [owner] });
    assert.deepEqual(await run(), { files: 0, stored: 0, people: 0, workspaces: 0, refs: 0, holds: 0 });
  } finally {
    await other.stop();
    await into.close();
  }
});

test('old backups go, and what was removed for good leaves the place at the next backup', async () => {
  const into = await backupFolder();
  const who = await lone('Thinning');
  try {
    await moveTo(into, service);
    const DAY = 86_400_000;
    const start = Date.now() - 60 * DAY;
    const [stays, goes] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
    const day = async (index: number) => backdated(into, await make({ now: () => new Date(start + index * DAY) }, into));
    const first = await day(0);
    const media = async (): Promise<number> => (await into.vault.place.list('media')).size;
    const whole = await media();
    await day(1);
    const [mediaId = ''] = await mediaOf(goes);
    await logOf(into, service).record({ removalId: 'x', workspaceId: who.workspaceId, recordIds: [goes.referenceId], mediaIds: [mediaId], wholeWorkspace: false, at: new Date(start + 1.5 * DAY) });
    await removeFor(browser, who, files(goes));
    await day(2);
    assert.equal(await media(), whole - 1, 'the bytes are gone although two older backups still name the file');
    assert.equal((await into.vault.place.list('manifests')).size, 3);
    const older = await target();
    const answer = await command(['restore', first.manifest.backupId], { ...older.env, ...into.env });
    assert.equal(answer.code, 0, 'and those are still whole: what is gone would not have come back');
    assert.deepEqual((await older.database.query<{ id: string }>('SELECT id FROM model_me.refs WHERE workspace_id = $1', [who.workspaceId])).map((row) => row.id), [stays.referenceId]);

    let last = first;
    for (let index = 3; index <= 40; index += 1) last = await day(index);
    const kept = [...(await into.vault.place.list('manifests')).keys()].sort();
    assert.ok(!kept.includes(first.manifest.backupId) && kept.length >= 10 && kept.length <= 12, String(kept.length));
    assert.deepEqual([...(await into.vault.place.list('database')).keys()].sort(), kept, 'no copy of the database is left without its manifest');
    assert.equal((await into.vault.place.list('removals')).size, 0, 'an entry goes once no backup is as old as it');
    assert.equal((await readManifest(into.vault, last.manifest.backupId)).removals.length, 0);
    assert.equal((await command(['check'], into.env)).code, 0);
    // A manifest that cannot be read stops the thinning and is told: nobody knows what it needs.
    await damage(join(into.root, 'manifests', kept.at(-2) ?? ''));
    const careful = await day(41);
    assert.equal(diagnose(careful.thinningFailed).reason, 'backup_damaged');
  } finally {
    await into.close();
  }
});

test('the place belongs to one installation', async () => {
  const other = await startTestService(backups.env);
  try {
    const answer = await command(['create'], { ...other.env, ...backups.env, DATABASE_URL: other.database.connectionString });
    assert.equal(answer.code, 1);
    assert.match(answer.printed, /another installation/);
    assert.ok(other.logs.some((line) => line.includes('"level":"error","event":"removals.log_unusable","reason":"backup_of_another_installation"')), 'and its service says so at the start');
  } finally {
    await other.stop();
  }
});

test('the reading role sees every row that is copied, no session and no key, and can write nothing', async () => {
  const client = await connectAsApp(reader);
  try {
    assert.ok(((await client.query('SELECT 1 FROM model_me.refs')).rowCount ?? 0) > 0);
    for (const table of ['model_me_auth."session"', 'model_me.agent_keys', 'model_me.setup_codes', 'model_me_auth."jwks"']) await assert.rejects(client.query(`SELECT 1 FROM ${table}`), /permission denied/, table);
    for (const statement of ['DELETE FROM model_me.refs', "UPDATE model_me.workspaces SET name = 'x'", 'INSERT INTO model_me.instance DEFAULT VALUES', 'CREATE TABLE model_me.x ()']) await assert.rejects(client.query(statement), /permission denied/, statement);
  } finally {
    await client.end();
  }
  // The service's own role never sees more for it.
  const app = await connectAsApp(service.appUrl);
  assert.equal((await app.query('SELECT 1 FROM model_me.refs')).rowCount, 0);
  await app.end();
  // A table made later, whose rows this role does not see yet, stops the backup instead of leaving a gap.
  await service.database.query('CREATE TABLE model_me.later (id text); ALTER TABLE model_me.later ENABLE ROW LEVEL SECURITY; GRANT SELECT ON model_me.later TO model_me_backup');
  try {
    await fails(make(), 'backup_rows_hidden');
    await readerOf(service.database);
    await make();
  } finally {
    await service.database.query('DROP TABLE model_me.later');
  }
  await fails(make({ connection: { connectionString: service.appUrl } }), 'backup_rows_hidden');
});

test('nothing that is copied depends on what is not, and there is nothing a copy of the rows would miss', async () => {
  const tables = (await service.database.query<{ name: string }>("SELECT schemaname || '.' || tablename AS name FROM pg_tables WHERE schemaname IN ('model_me', 'model_me_auth')")).map((row) => row.name);
  for (const name of NOT_COPIED) assert.ok(tables.includes(name), `${name} exists`);
  const links = await service.database.query<{ child: string; parent: string }>(
    `SELECT cn.nspname || '.' || c.relname AS child, pn.nspname || '.' || p.relname AS parent FROM pg_constraint k
       JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace JOIN pg_class p ON p.oid = k.confrelid JOIN pg_namespace pn ON pn.oid = p.relnamespace WHERE k.contype = 'f'`,
  );
  assert.deepEqual(links.filter((link) => !NOT_COPIED.includes(link.child) && NOT_COPIED.includes(link.parent)), []);
  assert.deepEqual(await service.database.query("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('model_me', 'model_me_auth') AND c.relkind IN ('m', 'f')"), []);
  // A restore puts the sequence of a column behind its highest number. The place of any other one would be lost.
  assert.deepEqual(await service.database.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('model_me', 'model_me_auth') AND c.relkind = 'S'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.refobjsubid > 0 AND d.deptype IN ('a', 'i'))`), []);
  // Every table is on one side, and the record says which (decision 0026).
  const record = await readFile('docs/wiki/decisions/0026-backups.md', 'utf8').catch(() => undefined);
  if (record !== undefined) {
    const side = (heading: string): string[] => [...(record.split(`#### ${heading}\n`)[1] ?? '').split('\n#')[0]?.matchAll(/^\| ([^|]+) \|/gm) ?? []].flatMap(([, cell = '']) => [...cell.matchAll(/`([^`]+)`/g)].map(([, name = '']) => name)).sort();
    assert.deepEqual([side('Copied'), side('Not copied')], [tables.filter((name) => !NOT_COPIED.includes(name)).sort(), [...NOT_COPIED].sort()]);
  }
  // Whoever deletes for good also writes it down.
  const sources = async (dir: string): Promise<string[]> => (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  for (const file of await sources('src')) {
    // It repeats what the log says.
    if (file.endsWith('backup/restore.ts')) continue;
    const text = await readFile(file, 'utf8');
    if (/\b(?:removeReferences|removeOwners)\(tx, /.test(text)) assert.match(text, /await note(?:\?\.\(tx, |\()/, `${file} deletes without a word to the removal log`);
  }
});

/** Another installation, or a database that was used by one: a service of its own on a place of its own. */
async function own<T>(work: (one: { into: Backups; service: TestService; person: Browser; who: TestAgent; make: (more?: Partial<CreateOptions>) => ReturnType<typeof createBackup> }) => Promise<T>): Promise<T> {
  const into = await backupFolder();
  const mine = await startTestService(into.env);
  try {
    const person = await signIn(mine);
    const who = await createAgent(mine, person, await createWorkspace(person, 'Own'));
    const connectionString = await readerOf(mine.database);
    return await work({
      into, service: mine, person, who,
      make: (more = {}) => createBackup({ vault: into.vault, connection: { connectionString }, connectionTimeoutMs: 5_000, store: openStore({ kind: 'local', root: mine.mediaRoot }), keepDays: 28, ...more }),
    });
  } finally {
    await mine.stop();
    await into.close();
  }
}
const lose = async (into: Backups, name: string, ...folders: string[]): Promise<void> => { for (const folder of folders) await unlink(join(into.root, folder, name)); };
const refuses = async (into: Backups, which: string, words: RegExp): Promise<void> => {
  assert.match((await command(['check', which], into.env)).printed, words);
  const empty = await target();
  const answer = await command(['restore', which], { ...empty.env, ...into.env });
  assert.equal(answer.code, 1);
  assert.match(answer.printed, words);
  await untouched(empty);
};

test('an entry that is lost with its mark is noticed, before the next backup and however many come after it', async () => {
  await own(async ({ into, service: mine, person, who, make: back }) => {
    const [goes, later] = [await save(who, 'side.png'), await save(who, 'face.jpg')];
    const first = (await back()).manifest.backupId;
    await removeFor(person, who, files(goes));
    const [name = ''] = await readdir(join(into.root, 'removals'));
    const kept = await Promise.all(['removals', 'removal-marks', 'removal-index'].map(async (folder) => [join(into.root, folder, name), await readFile(join(into.root, folder, name))] as const));
    const heal = async (): Promise<void> => { for (const [path, content] of kept) await writeFile(path, content); };
    // Before any backup knows of it: the index does.
    await lose(into, name, 'removals', 'removal-marks');
    await refuses(into, first, /entry of the removal log/);
    await fails(back(), 'removal_log_damaged');
    assert.equal((await into.vault.place.list('manifests')).size, 1, 'and no backup is made that would know less');
    await heal();
    const second = (await back()).manifest;
    assert.deepEqual(second.removals.map((item) => item.name), [name]);
    // Lost in all three folders: the backup made since names it, and none after that may hide it.
    await lose(into, name, 'removals', 'removal-marks', 'removal-index');
    await refuses(into, first, /entry of the removal log/);
    await fails(back(), 'removal_log_damaged');
    // Not only the newest is asked: here it knows nothing of the entry.
    await heal();
    const third = (await back()).manifest;
    await into.vault.putJson(`manifests/${third.backupId}`, { ...third, removals: [] });
    await lose(into, name, 'removals', 'removal-marks', 'removal-index');
    await refuses(into, first, /entry of the removal log/);
    await heal();
    // Lost while a backup is being made.
    await fails(back({ afterSnapshot: () => lose(into, name, 'removals', 'removal-marks', 'removal-index') }), 'removal_log_damaged');
    await heal();
    // A mark alone, or a name in the index: nothing is lost. It is told, and the next backup puts it back.
    await lose(into, name, 'removal-marks', 'removal-index');
    const told = await command(['check'], into.env);
    assert.equal(told.code, 0);
    assert.match(told.printed, /1 entry of the removal log had lost a companion object/);
    await removeFor(person, who, files(later));
    await back();
    assert.doesNotMatch((await command(['check'], into.env)).printed, /companion/);
    assert.equal((await logOf(into, mine).readAll()).size, 2);
  });
});

test('an entry stays known as long as an old backup needs it, also when clearing away fails', async () => {
  await own(async ({ into, service: mine, who, make: back }) => {
    const DAY = 86_400_000;
    // A Sunday, so that this backup stays as the one of its week.
    const start = Date.parse('2026-10-04T12:00:00Z');
    const goes = await save(who, 'side.png');
    const day = async (index: number) => backdated(into, await back({ now: () => new Date(start + index * DAY) }));
    const first = await day(0);
    const media = await mine.database.query<{ media_id: string }>('SELECT media_id FROM model_me.refs');
    await logOf(into, mine).record({ removalId: 'x', workspaceId: who.workspaceId, recordIds: [goes.referenceId], mediaIds: media.map((row) => row.media_id), wholeWorkspace: false, at: new Date(start + 0.5 * DAY) });
    for (const index of [1, 8, 25]) await day(index);
    const damagedOne = [...(await into.vault.place.list('manifests')).keys()].sort().at(-1) ?? '';
    await damage(join(into.root, 'manifests', damagedOne));
    const [name = ''] = await readdir(join(into.root, 'removals'));
    const failed = await day(31);
    assert.equal(diagnose(failed.thinningFailed).reason, 'backup_damaged');
    assert.ok((await into.vault.place.list('manifests')).has(first.manifest.backupId), 'so the old one is still there');
    assert.deepEqual(failed.manifest.removals.map((item) => item.name), [name], 'and the new one still names what it needs');
    await lose(into, name, 'removals', 'removal-marks', 'removal-index');
    await refuses(into, first.manifest.backupId, /entry of the removal log/);
  });
});

test('the log of another installation is refused although the key is the same, and nothing is written', async () => {
  await own(async ({ into, person, who, make: back }) => {
    const goes = await save(who, 'side.png');
    const { manifest } = await back();
    await removeFor(person, who, files(goes));
    // A second installation with the same key, and its own empty log.
    await into.vault.putJson('about/removal-log', { format: 1, instanceId: '00000000-0000-4000-8000-000000000000', begunAt: new Date().toISOString() });
    for (const folder of ['removals', 'removal-marks', 'removal-index']) await rm(join(into.root, folder), { recursive: true });
    await refuses(into, manifest.backupId, /belongs to another installation/);
    await unlink(join(into.root, 'about', 'removal-log'));
    await refuses(into, manifest.backupId, /removal log is not there/);
  });
});

test('a disk that is no longer mounted: no deletion is finished, no log is begun, also after a restart, and a new place is chosen on purpose', async () => {
  await own(async ({ into, service: mine, person, who, make: back }) => {
    const [one, two, three] = [await save(who, 'side.png'), await save(who, 'face.jpg'), await save(who, 'voice.wav')];
    await removeFor(person, who, files(one));
    await back();
    await rename(into.root, `${into.root}.disk`);
    await mkdir(into.root);
    const { approvalUrl } = await ok<Waiting>(who, 'library_remove', { ...files(two), mutationKey: who.nextKey() });
    const approval = new URL(approvalUrl).searchParams.get('approval') ?? '';
    const open = () => person('POST', '/v1/account/approval', { approval });
    const answer = await pressed(person, approvalUrl);
    assert.deepEqual([answer.status, (answer.body.error as { code: string }).code], [503, 'removal_not_logged']);
    // Opened again it says the same, and not that the link is over.
    const again = await open();
    assert.deepEqual([again.status, (again.body.error as { code: string }).code], [503, 'removal_not_logged']);
    await fails(back(), 'removal_log_missing');
    const env = { ...mine.env, ...into.env };
    // The service starts again, on the empty folder.
    const lines: string[] = [];
    const config = loadConfig(env);
    const restarted = await startRuntime({ ...config, http: { ...config.http, port: 0 } }, createLogger('info', (line) => lines.push(line)), undefined, () => Promise.resolve(new Map()));
    for (let tries = 0; tries < 200 && !lines.some((line) => line.includes('removals.log_unusable')); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await restarted.stop();
    assert.ok(lines.some((line) => line.includes('"removals.log_unusable","reason":"removal_log_missing"')), lines.join(''));
    assert.deepEqual(await readdir(into.root), [], 'nothing was written where the disk was');

    await rm(into.root, { recursive: true });
    await rename(`${into.root}.disk`, into.root);
    const theirs = createPool(loadSetupConfig({ APP_DATABASE_URL: mine.appUrl }).database, silentLogger);
    await createRemovalOutbox({ pool: theirs, log: logOf(into, mine), logger: silentLogger }).drain();
    await theirs.end();
    const done = await open();
    assert.deepEqual([done.status, done.body], [200, { deleted: true }], 'and once it is written down, that it is done');
    assert.equal((await logOf(into, mine).readAll()).size, 2);
    assert.equal((await browser('POST', '/v1/account/approval', { approval })).status, 410, 'to nobody else');

    // Another place, on purpose.
    const next = await backupFolder();
    try {
      const nextEnv = { ...mine.env, ...next.env, DATABASE_URL: mine.database.connectionString };
      assert.match((await command(['create'], nextEnv)).printed, /removal log is not there.*new-place/s);
      const begun = await command(['new-place'], nextEnv);
      assert.equal(begun.code, 0, begun.printed);
      assert.match(begun.printed, /old place get no further removals/);
      assert.equal((await command(['create'], nextEnv)).code, 0);
      // Where backups are and the log is not, it is no way around the check.
      await unlink(join(next.root, 'about', 'removal-log'));
      assert.match((await command(['new-place'], nextEnv)).printed, /removal log is not there/);
    } finally {
      await next.close();
    }
    assert.ok(three.referenceId);
  });
});

test('a damaged mark of the key in one file is a damaged file; a head like that anywhere else is no other key either', async () => {
  await own(async ({ into, who, make: back }) => {
    const [hurt, fine] = [await save(who, 'side.png'), await save(who, 'face.jpg')];
    const { manifest } = await back();
    const flip = async (path: string): Promise<() => Promise<void>> => {
      const good = await readFile(path);
      const bad = Buffer.from(good);
      bad[5] = (bad[5] ?? 0) ^ 1;
      await writeFile(path, bad);
      return () => writeFile(path, good);
    };
    const heal = await flip(join(into.root, mediaName(into.vault, manifest.files.find((file) => file.referenceId === hurt.referenceId) ?? assert.fail())));
    const checked = await command(['check'], into.env);
    assert.equal(checked.code, 3, checked.printed);
    assert.match(checked.printed, new RegExp(`${hurt.referenceId}  damaged`));
    const empty = await target();
    const answer = await command(['restore', 'latest'], { ...empty.env, ...into.env });
    assert.equal(answer.code, 3, answer.printed);
    assert.match(answer.printed, new RegExp(`${hurt.referenceId}  damaged`));
    assert.equal(Object.keys(await storedIn(empty.mediaRoot)).length, 1);
    assert.equal((await empty.database.query('SELECT 1 FROM model_me.refs')).length, 2);
    assert.ok(fine.referenceId);
    await heal();
    for (const path of ['manifests', 'database']) {
      const whole = await flip(join(into.root, path, manifest.backupId));
      await refuses(into, manifest.backupId, /This backup is damaged/);
      await whole();
    }
  });
});

test('tables and files of something else are not an empty target', async () => {
  await own(async ({ into, who, make: back }) => {
    await save(who, 'side.png');
    await back();
    const refusing = async (prepare: (into: Target) => Promise<unknown>): Promise<Target> => {
      const taken = await target();
      await prepare(taken);
      const answer = await command(['restore', 'latest'], { ...taken.env, ...into.env });
      assert.equal(answer.code, 1);
      assert.match(answer.printed, /not empty.*Nothing was written/s);
      assert.deepEqual(await taken.database.query("SELECT 1 FROM pg_namespace WHERE nspname LIKE 'model\\_me%'"), []);
      return taken;
    };
    await refusing(({ database }) => database.query('CREATE TABLE public.other_project (id int)'));
    await refusing(({ database }) => database.query('CREATE SCHEMA shop; CREATE SEQUENCE shop.numbers'));
    const files_ = await refusing(async ({ mediaRoot }) => { await mkdir(mediaRoot); await writeFile(join(mediaRoot, 'notes.txt'), 'x'); });
    assert.deepEqual(await readdir(files_.mediaRoot), ['notes.txt']);
    // What an extension brings along belongs to nobody.
    const free = await target();
    await free.database.query('CREATE EXTENSION pg_stat_statements');
    assert.equal((await command(['restore', 'latest'], { ...free.env, ...into.env })).code, 0);
  });
});

test('what a restore takes out raises the versions of what stays, as the deletion did', async () => {
  await own(async ({ into, service: mine, person, who, make: back }) => {
    const [mina, tom] = [await define(who, 'Mina'), await define(who, 'Tom')];
    const [roof, night, harbour] = [await shoot(who, 'Roof'), await shoot(who, 'Night'), await shoot(who, 'Harbour')];
    const anchorOf = async (scene: { sceneId: string; version: number }): Promise<Saved> => {
      const file = await save(who, 'side.png', { sceneId: scene.sceneId });
      await ok(who, 'scene_anchor_set', { sceneId: scene.sceneId, referenceId: file.referenceId, expectedVersion: scene.version, mutationKey: who.nextKey() });
      return file;
    };
    const [anchor, during] = [await anchorOf(roof), await anchorOf(night)];
    const both = await save(who, 'face.jpg', { sceneId: harbour.sceneId, characters: [{ characterId: mina.characterId }, { characterId: tom.characterId }] });
    await save(who, 'voice.wav');
    const state = (database: { query: Target['database']['query'] }) => database.query(
      `SELECT id, version, anchor_reference_id AS points FROM model_me.scenes UNION ALL SELECT id, version, scene_id FROM model_me.refs UNION ALL SELECT id, version, NULL FROM model_me.characters ORDER BY 1`,
    );
    const { manifest } = await back({ afterSnapshot: async () => { await removeFor(person, who, files(during)); } });
    assert.equal(manifest.goneMeanwhile.length, 1);
    await removeFor(person, who, { ...files(anchor), characters: [{ characterId: tom.characterId, expectedVersion: tom.version }], scenes: [{ sceneId: harbour.sceneId, expectedVersion: harbour.version }], keepFiles: true });
    const live = await state(mine.database);
    assert.ok(live.some((row) => (row as { id: string; version: number }).id === both.referenceId && (row as { version: number }).version === both.version + 1));
    const bringBack = async (): Promise<unknown[]> => {
      const empty = await target();
      const answer = await command(['restore', manifest.backupId], { ...empty.env, ...into.env });
      assert.equal(answer.code, 0, answer.printed);
      return state(empty.database);
    };
    assert.deepEqual(await bringBack(), live);
    // The one that went during the backup is known from the manifest alone, as when its entry was never written.
    for (const [name, entry] of await logOf(into, mine).readAll()) if (entry.recordIds.includes(during.referenceId)) await lose(into, name, 'removals', 'removal-marks', 'removal-index');
    assert.deepEqual(await bringBack().catch(() => 'refused'), 'refused', 'the manifest names its entry');
    await into.vault.putJson(`manifests/${manifest.backupId}`, { ...manifest, removals: [] });
    assert.deepEqual(await bringBack(), live);
  });
});

test('a scheduled backup reads its share again, repairs a damaged copy, and a backup by hand says that it did not', async () => {
  await own(async ({ into, service: mine, who, make: back }) => {
    const [hurt] = [await save(who, 'side.png'), await save(who, 'face.jpg')];
    const DAY = 86_400_000;
    const start = Date.now() - 40 * DAY;
    const at = (day: number, readAgain = true) => back({ now: () => new Date(start + day * DAY), readAgain });
    const { manifest } = await at(0);
    const path = join(into.root, mediaName(into.vault, manifest.files.find((file) => file.referenceId === hurt.referenceId) ?? assert.fail()));
    await damage(path);
    const byHand = await command(['create'], { ...mine.env, ...into.env, BACKUP_DATABASE_URL: await readerOf(mine.database) });
    assert.match(byHand.printed, /2 files that were there already were not read again/);
    await unlink(join(into.root, 'manifests', /^Finished: (\S+)/m.exec(byHand.printed)?.[1] ?? ''));
    // A backup by hand in between does not make a file miss its turn.
    let [read, repaired] = [0, 0];
    for (let day = 1; day <= 29; day += 1) {
      const made = await at(day, day !== 10 && day !== 20);
      read += made.readAgain;
      repaired += made.repaired;
      assert.equal(made.there, 2);
    }
    assert.ok(read >= 2 && read <= 3, String(read));
    assert.equal(repaired, 1);
    assert.equal((await command(['check'], into.env)).code, 0);
  });
});

test('a backup that ends before the first heartbeat still notices that its connection was replaced', async () => {
  await own(async ({ into, make: back }) => {
    await fails(back({ heartbeatMs: 3_600_000, afterSnapshot: async () => {
      await service.database.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()");
    } }), 'backup_lock_lost');
    assert.equal((await into.vault.place.list('manifests')).size, 0);
  });
});

test('from before the first file on the service is shut out, whatever ends the restore', async () => {
  await own(async ({ into, who, make: back }) => {
    await save(who, 'side.png');
    const { manifest } = await back();
    const half = await target();
    await mkdir(half.mediaRoot);
    const store = openStore({ kind: 'local', root: half.mediaRoot });
    const migrations = await loadMigrations();
    let looked = 0;
    const closed = async (): Promise<void> => {
      assert.deepEqual(await half.database.query("SELECT nspname FROM pg_namespace WHERE nspname LIKE 'model\\_me%' AND has_schema_privilege('model_me_app', oid, 'USAGE')"), []);
      looked += 1;
    };
    await assert.rejects(restoreBackup({
      vault: into.vault, which: manifest.backupId, connection: { connectionString: half.database.connectionString }, limits: { connectionTimeoutMs: 5_000 },
      store: { ...store, begin: async () => { await closed(); throw new Error('the power went'); } }, storeIsEmpty: () => Promise.resolve(true), migrations,
    }), /the power went/);
    await assert.rejects(migrate({ connectionString: half.database.connectionString }, migrations), /restore_unfinished/);
    await closed();
    assert.ok(looked >= 2);
  });
});

/** Removes these files with the place away, so that the person hears that it is not finished, and answers the link. */
async function unfinished(into: Backups, person: Browser, who: TestAgent, ...gone: Saved[]): Promise<string> {
  const { approvalUrl } = await ok<Waiting>(who, 'library_remove', { ...files(...gone), mutationKey: who.nextKey() });
  await rename(into.root, `${into.root}.away`);
  try {
    assert.equal((await pressed(person, approvalUrl)).status, 503);
  } finally {
    await rename(`${into.root}.away`, into.root);
  }
  return approvalUrl;
}
/** What the service does every minute, with a vault that may do something in between. */
async function drain(mine: TestService, vault: Vault): Promise<void> {
  const theirs = createPool(loadSetupConfig({ APP_DATABASE_URL: mine.appUrl }).database, silentLogger);
  const id = (await mine.database.query<{ id: string }>('SELECT instance_id AS id FROM model_me.instance'))[0]?.id ?? '';
  try {
    await createRemovalOutbox({ pool: theirs, log: createRemovalLog(vault, () => Promise.resolve(id)), logger: silentLogger }).drain();
  } finally {
    await theirs.end();
  }
}
const recordsAfter = async (into: Backups, which: string): Promise<string[]> => {
  const empty = await target();
  const answer = await command(['restore', which], { ...empty.env, ...into.env });
  assert.equal(answer.code, 0, answer.printed);
  return (await empty.database.query<{ id: string }>('SELECT id FROM model_me.refs UNION ALL SELECT id FROM model_me.characters ORDER BY 1')).map((row) => row.id);
};
const DAY = 86_400_000;

test('a place that goes away in the middle of a removal acknowledges nothing, wherever that is', async () => {
  await own(async ({ into, service: mine, person, who, make: back }) => {
    const goes = await save(who, 'side.png');
    const { manifest } = await back();
    const url = await unfinished(into, person, who, goes);
    const away = async (): Promise<void> => { await rename(into.root, `${into.root}.disk`); await mkdir(into.root); };
    const home = async (): Promise<void> => { await rm(into.root, { recursive: true }); await rename(`${into.root}.disk`, into.root); };
    // From the first write on it is another, empty folder, and it stays, or the disk is back before the last look.
    for (const comesBack of [false, true]) {
      let writes = 0;
      const swapping: Vault = { ...into.vault,
        putJson: async (...given) => { writes += 1; if (writes === 1) await away(); return into.vault.putJson(...given); },
        getJson: async (name, schema) => { if (comesBack && writes > 0) { writes = -99; await home(); } return into.vault.getJson(name, schema); } };
      await drain(mine, swapping);
      if (!comesBack) await home();
      assert.equal((await into.vault.place.list('removals')).size, 0);
      assert.equal((await opened(person, url)).status, 503, 'the person still reads that it is not finished');
    }
    await drain(mine, into.vault);
    assert.deepEqual((await opened(person, url)).body, { deleted: true });
    assert.deepEqual(await recordsAfter(into, manifest.backupId), []);
  });
});

test('a removal that is written while a backup forgets it: every backup can still be restored, and the next one is made', async () => {
  await own(async ({ into, service: mine, person, who, make: back }) => {
    const goes = await save(who, 'side.png');
    await backdated(into, await back({ now: () => new Date(Date.now() - 35 * DAY) }));
    const url = await unfinished(into, person, who, goes);
    await mine.database.query("UPDATE model_me.removal_outbox SET removed_at = now() - interval '34 days'");
    let thinned = 0;
    // The entry is there, its two companions are not. Then a backup lets the old one go, and the entry with it.
    const held: Vault = { ...into.vault, putJson: async (...given) => {
      const written = await into.vault.putJson(...given);
      if (given[0].startsWith('removals/')) { const later = await back(); assert.equal(later.thinningFailed, undefined); thinned = later.thinned; }
      return written;
    } };
    await drain(mine, held);
    assert.equal(thinned, 1);
    const sizes = () => Promise.all((['removals', 'removal-marks', 'removal-index'] as const).map(async (folder) => (await into.vault.place.list(folder)).size));
    assert.deepEqual(await sizes(), [0, 1, 1]);
    assert.equal((await opened(person, url)).status, 503, 'nothing was acknowledged');
    assert.equal((await command(['check'], into.env)).code, 0, 'and no backup is closed by what is left');
    assert.deepEqual(await recordsAfter(into, 'latest'), []);
    await back();
    assert.deepEqual(await sizes(), [0, 0, 0]);
    await drain(mine, into.vault);
    assert.deepEqual((await opened(person, url)).body, { deleted: true });
    assert.deepEqual(await sizes(), [1, 1, 1]);
    assert.equal((await back()).thinningFailed, undefined);
    assert.equal((await command(['check'], into.env)).code, 0);
  });
});

test('two processes write the same removal, one of them late and knowing less: nothing that was acknowledged is lost', async () => {
  await own(async ({ into, service: mine, who, make: back }) => {
    const [one, two] = [await save(who, 'side.png'), await save(who, 'face.jpg')];
    const { manifest } = await back();
    const instance = manifest.instanceId;
    const media = (saved: Saved): string => manifest.files.find((file) => file.referenceId === saved.referenceId)?.mediaId ?? assert.fail();
    const whole = { removalId: 'shared', workspaceId: who.workspaceId, recordIds: [one.referenceId, two.referenceId], mediaIds: [media(one), media(two)], wholeWorkspace: false, at: new Date() };
    const less = { ...whole, recordIds: [two.referenceId], mediaIds: [media(two)] };
    const [full, late, killed] = await Promise.all([writer(into, instance, whole, 'removals/'), writer(into, instance, less, 'removals/'), writer(into, instance, { ...whole, removalId: 'killed' }, 'removal-')]);
    try {
      assert.equal(await full.goOn(), 'done');
      assert.equal(await late.goOn(), 'done');
      // One that dies between its entry and the companions leaves an entry that is whole.
      killed.end();
      assert.match((await command(['check'], into.env)).printed, /1 entry of the removal log had lost a companion object/);
      const found = joined((await logOf(into, mine).readAll()).values()).find((removal) => removal.removalId === 'shared');
      assert.deepEqual([found?.recordIds, found?.mediaIds], [[...whole.recordIds].sort(), [...whole.mediaIds].sort()]);
      assert.deepEqual(await recordsAfter(into, manifest.backupId), []);
      await back();
      assert.deepEqual(await logOf(into, mine).incomplete(), []);
    } finally {
      for (const child of [full, late, killed]) child.end();
    }
  });
});

test('the clock of the computer that makes the backup decides nothing about a removal', async () => {
  for (const ahead of [2, -2]) {
    await own(async ({ into, service: mine, person, who, make: back }) => {
      const now = () => new Date(Date.now() + ahead * DAY);
      const mina = await define(who, 'Mina');
      const { manifest } = await back({ now });
      await removeFor(person, who, { characters: [{ characterId: mina.characterId, expectedVersion: mina.version }], keepFiles: true });
      const second = await back({ now });
      assert.deepEqual([second.manifest.removals.length, (await logOf(into, mine).readAll()).size], [1, 1], 'the older backup still needs it');
      assert.deepEqual(await recordsAfter(into, manifest.backupId), []);
      const [name = ''] = await readdir(join(into.root, 'removals'));
      await lose(into, name, 'removals', 'removal-marks', 'removal-index');
      await refuses(into, manifest.backupId, /entry of the removal log/);
    });
  }
});

test('a backup that loses its lock while its manifest is written takes it back, and the other one leaves its copies alone', async () => {
  await own(async ({ into, service: mine, who, make: back }) => {
    await save(who, 'side.png');
    let other = '';
    const interruptedWhile: Vault = { ...into.vault, putJson: async (...given) => {
      if (!given[0].startsWith('manifests/')) return into.vault.putJson(...given);
      await mine.database.query("SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid() AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
      other = (await back()).manifest.backupId;
      return into.vault.putJson(...given);
    } };
    await fails(back({ vault: interruptedWhile }), 'backup_lock_lost');
    assert.deepEqual([...(await into.vault.place.list('manifests')).keys()], [other], 'it does not count');
    assert.equal((await into.vault.place.list('database')).size, 2, 'and nobody took away what it had not published yet');
    assert.equal((await command(['check'], into.env)).code, 0);
  });
});

/** A way to the database that can go silent: the server sees the connection end and lets its locks go, and the client hears nothing. */
async function quietWay(connectionString: string): Promise<{ connection: { connectionString: string }; silence: () => Promise<void>; close: () => void }> {
  const url = new URL(connectionString);
  const [port, host] = [Number(url.port), url.hostname];
  const upstreams = new Set<net.Socket>();
  const downstreams = new Set<net.Socket>();
  let silent = false;
  const server = net.createServer((down) => {
    const up = net.connect(port, host);
    upstreams.add(up);
    downstreams.add(down);
    down.on('data', (bytes) => { if (!silent) up.write(bytes); });
    up.on('data', (bytes) => { if (!silent) down.write(bytes); });
    up.on('close', () => { if (!silent) down.destroy(); });
    down.on('close', () => { up.destroy(); });
    for (const socket of [up, down]) socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  url.hostname = '127.0.0.1';
  url.port = String((server.address() as net.AddressInfo).port);
  return {
    connection: { connectionString: url.toString() },
    silence: async () => {
      silent = true;
      for (const up of upstreams) up.destroy();
      await new Promise((resolve) => setTimeout(resolve, 200));
    },
    close: () => { for (const down of downstreams) down.destroy(); server.close(); },
  };
}

for (const [where, stopsAt] of [
  ['before it decides what goes', 'list manifests'], ['before its first deletion of a backup', 'remove manifests/'], ['before it deletes a copy of the database', 'remove database/'], ['before it deletes a file', 'remove media/'],
] as const) {
  test(`a backup whose connection went silent takes nothing from a newer one, stopped ${where}`, { timeout: 60_000 }, async () => {
    await own(async ({ into, service: mine, person, who, make: back }) => {
      const [shared, goes] = [await save(who, 'side.png'), await save(who, 'face.jpg')];
      // It names both files, and is over its time at the next backup.
      const { manifest } = await backdated(into, await back({ now: () => new Date(Date.now() - 35 * DAY) }));
      const of = manifest.files.find((file) => file.referenceId === shared.referenceId) ?? assert.fail();
      await removeFor(person, who, files(goes));
      // The first backup finds the copy of the shared file damaged and its original gone, and lists it as missing. The second repairs it.
      const original = join(mine.mediaRoot, 'blobs', of.workspaceId, of.mediaId);
      await rename(original, `${original}.away`);
      await damage(join(into.root, mediaName(into.vault, of)));

      const way = await quietWay(await readerOf(mine.database));
      let published = false;
      let second = '';
      let removedAfter = 0;
      const another = async (): Promise<void> => {
        await way.silence();
        await rename(`${original}.away`, original);
        await save(who, 'voice.wav');
        second = await create(mine, { env: { ...into.env, BACKUP_DATABASE_URL: await readerOf(mine.database) } });
      };
      let between: Promise<void> | undefined;
      // Whatever the first one does from here on waits until the second one is done.
      const meanwhile = async (step: string): Promise<void> => {
        if (published && step.startsWith(stopsAt)) between ??= another();
        if (between && step.startsWith('remove')) removedAfter += 1;
        await between;
      };
      const { place } = into.vault;
      const stopping: Vault = { ...into.vault,
        putJson: async (...given) => { const written = await into.vault.putJson(...given); if (given[0].startsWith('manifests/')) published = true; return written; },
        place: { ...place, list: async (folder) => { await meanwhile(`list ${folder}`); return place.list(folder); }, remove: async (name) => { await meanwhile(`remove ${name}`); return place.remove(name); } } };
      try {
        const started = performance.now();
        const first = await back({ vault: stopping, connection: way.connection, answerWithinMs: 300, copyAgain: true });
        assert.ok(performance.now() - started < 20_000);
        assert.deepEqual(first.manifest.missing.map((file) => file.referenceId), [shared.referenceId]);
        assert.match(second, /^2/, 'the second one was made in between');
        const checked = await command(['check', second], into.env);
        assert.equal(checked.code, 0, checked.printed);
        assert.match(checked.printed, /2 files/);
        assert.equal((await recordsAfter(into, 'latest')).length, 2);
        assert.ok((await into.vault.place.list('manifests')).has(first.manifest.backupId));
        assert.equal(diagnose(first.thinningFailed).reason, 'backup_lock_lost', 'and it stops');
        assert.ok(removedAfter <= 1, `${removedAfter} deletions after the lock was gone`);
      } finally {
        way.close();
      }
    });
  });
}

test('copies that nobody published are a day old by the clock of the storage, whatever this computer thinks', async () => {
  for (const hours of [-72, 72]) {
    await own(async ({ into, who, make: back }) => {
      await save(who, 'side.png');
      const ending = new AbortController();
      await fails(back({ signal: ending.signal, afterSnapshot: () => { ending.abort(); return Promise.resolve(); } }), 'interrupted');
      const { place } = into.vault;
      const elsewhen: Vault = { ...into.vault, place: { ...place, list: async (folder) => new Map([...(await place.list(folder))].map(([name, one]) => [name, { ...one, writtenAt: one.writtenAt + hours * 3_600_000 }])) } };
      assert.equal((await back({ vault: elsewhen })).thinningFailed, undefined);
      assert.equal((await place.list('database')).size, 2, 'a young one stays');
      for (const name of (await place.list('database')).keys()) if (!(await place.list('manifests')).has(name)) await utimes(join(into.root, 'database', name), new Date(Date.now() - 2 * DAY), new Date(Date.now() - 2 * DAY));
      await back({ vault: elsewhen });
      assert.equal((await place.list('database')).size, 2, 'an old one goes');
    });
  }
});

test('a restore that stops after any migration stays closed: `migrate up` says so and changes nothing, and the service is not ready', async () => {
  await own(async ({ into, who, make: back }) => {
    await save(who, 'side.png');
    const { manifest } = await back();
    const migrations = await loadMigrations();
    for (let after = 0; after < migrations.versioned.length; after += 1) {
      const half = await target();
      await mkdir(half.mediaRoot);
      // The one behind it fails, so the restore ends right after this many.
      const cut = { ...migrations, versioned: migrations.versioned.map((item, index) => (index === after ? { ...item, sql: 'SELECT nonsense' } : item)) };
      await assert.rejects(restoreBackup({
        vault: into.vault, which: manifest.backupId, connection: { connectionString: half.database.connectionString }, limits: { connectionTimeoutMs: 5_000 },
        store: openStore({ kind: 'local', root: half.mediaRoot }), storeIsEmpty: () => Promise.resolve(true), migrations: cut,
      }), /migration_failed/);
      const ledger = () => half.database.query('SELECT name FROM model_me_meta.schema_migrations ORDER BY 1');
      const before = await ledger();
      assert.equal(before.length, after + 1, 'those before it, and the mark');
      const lines: string[] = [];
      assert.equal(await runMigrateCommand('up', { ...half.env, ...into.env }, { logger: createLogger('info', (line) => lines.push(line)) }), 1);
      assert.match(lines.join(''), /"migrate.failed","code":"restore_unfinished"/);
      assert.deepEqual(await ledger(), before);
      if (after === 1 || after === migrations.versioned.length - 1) {
        assert.match((await command(['restore', 'latest'], { ...half.env, ...into.env })).printed, /not empty/);
        targets.splice(targets.indexOf(half), 1);
        const closed = await serve(half, into.env);
        assert.equal((await fetch(`${closed.baseUrl}/readyz`)).status, 503);
        await closed.stop();
      }
    }
    // Also where the service could look: the mark alone is enough.
    const done = await target();
    assert.equal((await command(['restore', 'latest'], { ...done.env, ...into.env })).code, 0);
    assert.equal(await getSchemaStatus({ connectionString: done.database.connectionString }, migrations), 'current');
    await done.database.query("INSERT INTO model_me_meta.schema_migrations (kind, name, version, checksum, execution_ms) VALUES ('versioned', 'restore_under_way', 0, '', 0)");
    assert.equal(await getSchemaStatus({ connectionString: done.database.connectionString }, migrations), 'ahead');
    assert.match((await command(['create'], { ...done.env, ...into.env })).printed, /never finished/);
  });
});

test('a copy that is known to be damaged is made anew in every backup until that works, by hand as well, and told until then', async () => {
  await own(async ({ into, service: mine, who, make: back }) => {
    const [hurt, whole] = [await save(who, 'side.png'), await save(who, 'face.jpg')];
    const { manifest } = await back();
    const of = (saved: Saved) => manifest.files.find((file) => file.referenceId === saved.referenceId) ?? assert.fail();
    const copy = join(into.root, mediaName(into.vault, of(hurt)));
    const original = (saved: Saved): string => join(mine.mediaRoot, 'blobs', who.workspaceId, of(saved).mediaId);
    await damage(copy);
    for (const saved of [hurt, whole]) await rename(original(saved), `${original(saved)}.away`);
    // Its turn comes, and the original is not there. That of the other is gone too, but its copy is good.
    const found = await back({ readAgain: true, keepDays: 60, now: () => new Date(Date.now() + 29 * DAY) });
    assert.deepEqual(found.manifest.missing.map((file) => file.referenceId), [hurt.referenceId]);
    const env = { ...mine.env, ...into.env, BACKUP_DATABASE_URL: await readerOf(mine.database) };
    for (const args of [['create'], ['create', '--copy-again']]) {
      const byHand = await command(args, env);
      assert.equal(byHand.code, 3, byHand.printed);
      assert.match(byHand.printed, new RegExp(`${hurt.referenceId}  missing`));
      assert.doesNotMatch(byHand.printed, new RegExp(`${whole.referenceId}  missing`), 'the last good copy counts');
    }
    for (const saved of [hurt, whole]) await rename(`${original(saved)}.away`, original(saved));
    const healed = await command(['create'], env);
    assert.equal(healed.code, 0, healed.printed);
    assert.match(healed.logs, /"backup.copies_repaired"/);
    assert.equal((await command(['check', /^Finished: (\S+)/m.exec(healed.printed)?.[1] ?? ''], into.env)).code, 0);
  });
});

test('the same id in two workspaces is two files, for a restore as well', async () => {
  await own(async ({ into, service: mine, person, who, make: back }) => {
    const other = await createAgent(mine, person, await createWorkspace(person, 'Other'));
    const [stays, goes] = [await save(who, 'side.png'), await save(other, 'face.jpg')];
    await mine.database.query('UPDATE model_me.refs SET id = $1 WHERE id = $2', [stays.referenceId, goes.referenceId]);
    const { manifest } = await back();
    await into.vault.putJson(`manifests/${manifest.backupId}`, { ...manifest, files: manifest.files.filter((file) => file.workspaceId === who.workspaceId), goneMeanwhile: manifest.files.filter((file) => file.workspaceId !== who.workspaceId) });
    const empty = await target();
    const answer = await command(['restore', 'latest'], { ...empty.env, ...into.env });
    assert.equal(answer.code, 0, answer.printed);
    assert.deepEqual(await empty.database.query('SELECT workspace_id, id FROM model_me.refs'), [{ workspace_id: who.workspaceId, id: stays.referenceId }]);
  });
});

test('Community with a database and a disk alone: it calls nobody, keeps no outbox and sets no limit', async () => {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- put back as it was, and called with its own `this`
  const connect = net.Socket.prototype.connect;
  const called = new Set<string>();
  net.Socket.prototype.connect = function (this: net.Socket, ...given: unknown[]) {
    const [first] = (Array.isArray(given[0]) ? given[0] : given) as [{ port?: number | string; host?: string } | number, ...unknown[]];
    called.add(typeof first === 'object' ? `${first.host ?? 'localhost'}:${String(first.port)}` : `localhost:${first}`);
    return (connect as (...values: unknown[]) => net.Socket).apply(this, given);
  };
  try {
    for (const extraEnv of [{}, backups.env]) {
      const plain = extraEnv === backups.env ? await backupFolder() : undefined;
      const alone = await startTestService(plain?.env ?? {});
      const person = await signIn(alone);
      const who = await createAgent(alone, person, await createWorkspace(person, 'Alone'));
      const file = await save(who, 'face.jpg');
      const { approvalUrl } = await ok<Waiting>(who, 'library_remove', { ...files(file), mutationKey: who.nextKey() });
      assert.deepEqual((await pressed(person, approvalUrl)).body, { deleted: true });
      if (plain) {
        await create(alone, { env: { ...plain.env, BACKUP_DATABASE_URL: await readerOf(alone.database) } });
      } else {
        assert.deepEqual(await alone.database.query('SELECT 1 FROM model_me.removal_outbox'), [], 'without a log nothing is written down');
        assert.ok(!alone.logs.some((line) => /backup|removals\./.test(line)), 'and nothing is said about backups');
      }
      const own = new Set([new URL(alone.baseUrl).port, new URL(alone.appUrl).port]);
      assert.deepEqual([...called].filter((address) => !own.has(address.split(':').at(-1) ?? '')), [], 'only its database, and this test asking it');
      assert.ok(called.size > 0, 'the recorder works');
      await alone.stop();
      await plain?.close();
      called.clear();
    }
  } finally {
    net.Socket.prototype.connect = connect;
  }
});
