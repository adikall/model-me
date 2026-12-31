import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { loadBackupConfig } from '../../src/backup/command-config.ts';
import { turnHasCome } from '../../src/backup/create.ts';
import type { Created } from '../../src/backup/create.ts';
import { newBackupId } from '../../src/backup/manifest.ts';
import { createPlace, holdsNothing } from '../../src/backup/place.ts';
import type { Place } from '../../src/backup/place.ts';
import { createRemovalLog, joined } from '../../src/backup/removal-log.ts';
import { backupsToKeep } from '../../src/backup/retention.ts';
import { startSchedule } from '../../src/backup/schedule.ts';
import { CHUNK_BYTES, seal, sealedSize, unseal } from '../../src/backup/seal.ts';
import { createVault } from '../../src/backup/vault.ts';
import { inWords } from '../../src/backup/words.ts';
import { ConfigError, loadConfig, loadDatabaseConfig } from '../../src/config/index.ts';
import { ClassifiedError, diagnose } from '../../src/diagnostics.ts';
import { createLogger } from '../../src/logger.ts';

/** The parts of a backup that need neither a database nor a bucket (decision 0026). */
const KEY = randomBytes(32);
let folder: string;
before(async () => { folder = await mkdtemp(join(tmpdir(), 'model-me-backup-unit-')); });
after(async () => { await rm(folder, { recursive: true, force: true }); });

const all = async (source: AsyncIterable<Buffer>): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const sealed = (content: Buffer, name = 'media/one', key = KEY): Promise<Buffer> => all(seal(key, name, [content]));
const opened = (content: Buffer, name = 'media/one', key = KEY): Promise<Buffer> => all(unseal(key, name, [content]));
const fails = (work: Promise<unknown>, reason: string): Promise<void> => assert.rejects(work, (error) => { assert.equal(diagnose(error).reason, reason); return true; });
const emptyPlace = async (): Promise<{ root: string; place: Place }> => { const root = await mkdtemp(join(folder, 'place-')); return { root, place: createPlace({ kind: 'folder', path: root }) }; };

test('what is sealed comes back exactly, whatever its size and however it arrives, and its size is known before', async () => {
  for (const size of [0, 1, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, 2 * CHUNK_BYTES, 2 * CHUNK_BYTES + 777]) {
    const content = randomBytes(size);
    const locked = await sealed(content);
    assert.equal(locked.length, sealedSize(size), `${size} bytes`);
    assert.ok((await opened(locked)).equals(content), `${size} bytes`);
    const drops = Array.from({ length: Math.ceil(locked.length / 70_001) }, (_, index) => locked.subarray(index * 70_001, (index + 1) * 70_001));
    assert.ok((await all(unseal(KEY, 'media/one', drops))).equals(content), `${size} bytes in pieces`);
  }
  assert.ok(!(await sealed(Buffer.from('a canary in plain words'))).includes('canary'));
});

test('nothing that was changed, cut off, reordered, renamed or sealed with another key opens', async () => {
  const content = randomBytes(2 * CHUNK_BYTES + 10);
  const locked = await sealed(content);
  const header = 28;
  const piece = CHUNK_BYTES + 16;
  for (const at of [0, 13, header, header + CHUNK_BYTES + 3, locked.length - 1]) {
    const changed = Buffer.from(locked);
    changed[at] = (changed[at] ?? 0) ^ 1;
    await fails(opened(changed), 'backup_damaged');
  }
  const swapped = Buffer.concat([locked.subarray(0, header), locked.subarray(header + piece, header + 2 * piece), locked.subarray(header, header + piece), locked.subarray(header + 2 * piece)]);
  await fails(opened(swapped), 'backup_damaged');
  for (const end of [0, 5, header, header + 5, header + piece, header + 2 * piece, locked.length - 1]) await fails(opened(locked.subarray(0, end)), 'backup_damaged');
  await fails(opened(Buffer.concat([locked, Buffer.from('x')])), 'backup_damaged');
  await fails(opened(locked, 'media/two'), 'backup_damaged');
  await fails(opened(locked, 'media/one', randomBytes(32)), 'backup_key_wrong');
});

test('everything of the last day stays, of the last week one a day, before that one a week, nothing over the limit, and always the newest', () => {
  const now = new Date('2026-12-29T12:00:00Z');
  const DAY = 86_400_000;
  // Twice a day for sixty days.
  const ids = Array.from({ length: 120 }, (_, index) => newBackupId(new Date(now.getTime() - index * DAY / 2)));
  const age = (id: string): number => ids.indexOf(id) / 2;
  const kept = [...backupsToKeep(ids, now, 28)].map(age).sort((a, b) => a - b);
  assert.ok(kept.every((days) => days <= 28), 'none is older than the limit');
  assert.equal(kept.filter((days) => days <= 7).length, 9, 'both of the last 24 hours, and the newest of each calendar day the last seven days touch');
  assert.deepEqual(kept.slice(0, 3), [0, 0.5, 1]);
  const older = kept.filter((days) => days > 7);
  assert.ok(older.length >= 3 && older.length <= 4, String(kept));
  // What is thinned every day comes to the same: no backup that is needed later goes too early.
  let held: string[] = [];
  for (let day = 59; day >= 0; day -= 1) held = [...backupsToKeep([...held, newBackupId(new Date(now.getTime() - day * DAY))], new Date(now.getTime() - day * DAY), 28)];
  assert.ok(held.length >= 10 && held.length <= 12, String(held.length));
  const old = newBackupId(new Date(now.getTime() - 400 * DAY));
  assert.deepEqual([...backupsToKeep([old], now, 28)], [old], 'the only one there is stays');
  assert.deepEqual([...backupsToKeep([], now, 28)], []);
});

const base = { APP_DATABASE_URL: 'postgres://model_me_app:pw@127.0.0.1:5432/modelme', AUTH_SECRET: 'x'.repeat(32) };
const inFolder = { BACKUP_STORE: 'folder', BACKUP_FOLDER: '/srv/backups', BACKUP_KEY: KEY.toString('base64') };
const inBucket = { BACKUP_STORE: 's3', BACKUP_S3_ENDPOINT: 'https://second.example.test', BACKUP_S3_BUCKET: 'backups', BACKUP_S3_ACCESS_KEY_ID: 'id', BACKUP_S3_SECRET_ACCESS_KEY: 'a-secret', BACKUP_KEY: KEY.toString('base64') };
const READER = 'postgres://model_me_backup:pw@127.0.0.1:5432/modelme';
const problems = (extra: NodeJS.ProcessEnv): string[] => {
  try {
    loadConfig({ ...base, ...extra });
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  return [];
};

test('backups are off until a place is chosen, and then complete or refused by the name of the setting', () => {
  assert.equal(loadConfig(base).backup, undefined);
  assert.deepEqual(loadConfig({ ...base, ...inFolder }).backup, { place: { kind: 'folder', path: '/srv/backups' }, key: KEY, keepDays: 28 }, 'a place alone makes no backup by itself');
  assert.equal(loadConfig({ ...base, ...inFolder, BACKUP_EVERY_HOURS: '24', BACKUP_DATABASE_URL: READER }).backup?.everyHours, 24);
  assert.equal(loadConfig({ ...base, ...inBucket }).backup?.place.kind, 's3');
  for (const [name, value] of Object.entries({ ...inBucket, BACKUP_KEEP_DAYS: '28', BACKUP_EVERY_HOURS: '24' })) if (name !== 'BACKUP_STORE') assert.deepEqual(problems({ [name]: value }), ['BACKUP_STORE'], `${name} alone`);
  assert.deepEqual(problems({ BACKUP_STORE: 'tape' }), ['BACKUP_STORE']);
  assert.deepEqual(problems({ ...inFolder, BACKUP_KEY: 'too-short' }), ['BACKUP_KEY']);
  assert.deepEqual(problems({ ...inFolder, BACKUP_KEY: '' }), ['BACKUP_KEY or BACKUP_KEY_FILE']);
  assert.deepEqual(problems({ ...inFolder, BACKUP_FOLDER: 'relative' }), ['BACKUP_FOLDER']);
  assert.deepEqual(problems({ ...inFolder, BACKUP_FOLDER: '/data/media/backups', MEDIA_ROOT: '/data/media' }), ['BACKUP_FOLDER'], 'not inside the files it is there to outlive');
  assert.deepEqual(problems({ ...inFolder, BACKUP_EVERY_HOURS: '24' }), ['BACKUP_DATABASE_URL'], 'the service never gets the owner’s connection');
  assert.deepEqual(problems({ ...inFolder, BACKUP_DATABASE_URL: 'postgres://postgres:pw@127.0.0.1/modelme' }), ['BACKUP_DATABASE_URL'], 'no other role');
  assert.deepEqual(problems({ ...inFolder, BACKUP_KEEP_DAYS: '3' }), ['BACKUP_KEEP_DAYS']);
  assert.deepEqual(problems({ ...inBucket, BACKUP_S3_ENDPOINT: 'http://second.example.test' }), ['BACKUP_S3_ENDPOINT'], 'credentials do not cross a network in the clear');
  const library = { MEDIA_STORE: 's3', S3_ENDPOINT: 'https://second.example.test', S3_BUCKET: 'backups', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'a-secret' };
  assert.deepEqual(problems({ ...library, ...inBucket }), ['BACKUP_S3_BUCKET'], 'not the bucket of the library itself');
  for (const other of ['https://SECOND.example.test', 'https://second.example.test/', 'https://second.example.test:443']) {
    assert.deepEqual(problems({ ...library, ...inBucket, BACKUP_S3_ENDPOINT: other }), ['BACKUP_S3_BUCKET'], other);
    assert.equal(problems({ ...library, S3_ENDPOINT: other, ...inBucket }).length, 1, `${other}, refused for one of the two`);
  }
  assert.deepEqual(problems({ ...inFolder, BACKUP_FOLDER: '/data/media/..backups', MEDIA_ROOT: '/data/media' }), ['BACKUP_FOLDER'], 'inside, whatever it is called');
  assert.deepEqual(problems({ ...inFolder, BACKUP_FOLDER: '/data/backups', MEDIA_ROOT: '/data/media' }), []);
  assert.equal(loadDatabaseConfig({ DATABASE_URL: 'postgres://o:pw@127.0.0.1/x', BACKUP_DATABASE_URL: READER }).backupRolePassword, 'pw');
});

test('each command asks for the settings it needs and no others', () => {
  const owner = { DATABASE_URL: 'postgres://owner:pw@127.0.0.1/modelme' };
  assert.ok(loadBackupConfig('list', inFolder));
  assert.ok(loadBackupConfig('check', inFolder));
  assert.deepEqual(loadBackupConfig('create', { ...inFolder, ...owner, BACKUP_DATABASE_URL: READER }).connection, { connectionString: READER }, 'the reading role where there is one');
  assert.deepEqual(loadBackupConfig('create', { ...inFolder, ...owner }).connection, { connectionString: owner.DATABASE_URL });
  assert.deepEqual(loadBackupConfig('restore', { ...inFolder, ...owner, BACKUP_DATABASE_URL: READER }).connection, { connectionString: owner.DATABASE_URL });
  assert.throws(() => loadBackupConfig('restore', { ...inFolder, BACKUP_DATABASE_URL: READER }), ConfigError);
  assert.throws(() => loadBackupConfig('list', {}), (error: ConfigError) => error.problems.includes('BACKUP_STORE'));
});

test('a folder keeps an object whole or not at all, and a disk that is not mounted is no empty place', async () => {
  const { root, place } = await emptyPlace();
  const cutOff = async function* (): AsyncGenerator<Buffer> { yield Buffer.from('half'); await wait(1); throw new ClassifiedError('storage_refused'); };
  await fails(place.put('media/half', cutOff()), 'storage_refused');
  assert.equal((await place.list('media')).size, 0);
  assert.deepEqual(await readdir(join(root, 'arriving')), [], 'nothing is left of it');
  await place.put('media/one', [Buffer.from('first')]);
  await fails(place.put('media/one', cutOff()), 'storage_refused');
  assert.equal(await readFile(join(root, 'media', 'one'), 'utf8'), 'first', 'the earlier one stays');
  await place.put('media/one', [Buffer.from('second')]);
  assert.deepEqual([...(await place.list('media'))].map(([name, { size }]) => [name, size]), [['one', 6]]);
  await fails(place.read('media/none'), 'stored_file_missing');
  await place.remove('media/none');
  await assert.rejects(place.put('media/../../out', []), /unsafe/);

  await writeFile(join(root, 'arriving', 'media.old.0'), 'x');
  await writeFile(join(root, 'arriving', 'media.new.0'), 'x');
  await utimes(join(root, 'arriving', 'media.old.0'), new Date(0), new Date(0));
  await place.tidy(Date.now() - 60_000);
  assert.deepEqual(await readdir(join(root, 'arriving')), ['media.new.0']);

  const unmounted = createPlace({ kind: 'folder', path: join(folder, 'not-mounted') });
  await fails(unmounted.list('manifests'), 'ENOENT');
  await fails(unmounted.read('manifests/x'), 'ENOENT');
  await fails(unmounted.put('manifests/x', []), 'ENOENT');
});

test('a store counts as empty with its folders alone, and not with one file', async () => {
  const root = await mkdtemp(join(folder, 'store-'));
  assert.ok(await holdsNothing({ kind: 'local', root: join(root, 'not-there') }));
  await mkdir(join(root, 'blobs', 'wsp_x'), { recursive: true });
  assert.ok(await holdsNothing({ kind: 'local', root }));
  await writeFile(join(root, 'blobs', 'wsp_x', 'mh_x'), 'x');
  assert.equal(await holdsNothing({ kind: 'local', root }), false);
  await rm(join(root, 'blobs'), { recursive: true });
  await mkdir(join(root, 'lost+found'));
  assert.ok(await holdsNothing({ kind: 'local', root }), 'a new disk has this folder of its own');
  await writeFile(join(root, 'notes.txt'), 'x');
  assert.equal(await holdsNothing({ kind: 'local', root }), false, 'nor with a file of somebody else');
  await rm(join(root, 'notes.txt'));
  await mkdir(join(root, 'photos', 'old'), { recursive: true });
  await writeFile(join(root, 'photos', 'old', 'x.jpg'), 'x');
  assert.equal(await holdsNothing({ kind: 'local', root }), false);
});

const removal = (removalId: string) => ({ removalId, workspaceId: 'wsp_a', recordIds: ['ref_a'], mediaIds: ['mh_a'], wholeWorkspace: false, at: new Date('2026-12-01T00:00:00Z') });
/** What is said is one removal for each id, however many entries say it. */
const said = async (log: { readAll: () => Promise<Map<string, ReturnType<typeof removal>>> }) => joined((await log.readAll()).values()).sort((a, b) => (a.removalId < b.removalId ? -1 : 1));

test('the removal log: the same id twice is one removal that forgets nothing, and what is lost shows', async () => {
  const { root, place } = await emptyPlace();
  const vault = createVault(place, KEY);
  const log = createRemovalLog(vault, () => Promise.resolve('here'));
  await fails(log.readAll(), 'removal_log_missing');
  await fails(log.record(removal('one')), 'removal_log_missing');
  assert.equal((await place.list('removals')).size, 0, 'and a removal never begins one');
  await log.begin();
  await Promise.all([log.record(removal('one')), log.record({ ...removal('one'), recordIds: ['ref_b'], mediaIds: [], wholeWorkspace: true })]);
  await log.record(removal('two'));
  await log.record(removal('two'));
  assert.equal((await place.list('removals')).size, 3, 'the very same again is the very same entry');
  assert.deepEqual(await said(log), [{ ...removal('one'), recordIds: ['ref_a', 'ref_b'], wholeWorkspace: true }, removal('two')]);
  const text = (await Promise.all((await readdir(join(root, 'removals'))).map((name) => readFile(join(root, 'removals', name))))).join('');
  assert.ok(!/ref_|wsp_|mh_/.test(text), 'not even the ids can be read without the key');

  await fails(createRemovalLog(vault, () => Promise.resolve('elsewhere')).record(removal('three')), 'backup_of_another_installation');
  await fails(createRemovalLog(createVault(place, randomBytes(32)), () => Promise.resolve('here')).record(removal('three')), 'backup_key_wrong');
  const [name = ''] = await readdir(join(root, 'removals'));
  const kept = await readFile(join(root, 'removals', name));
  await rm(join(root, 'removals', name));
  await fails(log.readAll(), 'removal_log_damaged');
  await writeFile(join(root, 'removals', name), kept.subarray(0, 40));
  await fails(log.readAll(), 'removal_log_damaged');
  await writeFile(join(root, 'removals', name), kept);
  await rm(join(root, 'about', 'removal-log'));
  await fails(createRemovalLog(vault, () => Promise.resolve('here')).record(removal('three')), 'removal_log_missing');
});

test('the removal log: what is lost shows wherever it was lost, what can be put back is, and a wrong id is refused before it is written', async () => {
  const { root, place } = await emptyPlace();
  const vault = createVault(place, KEY);
  const log = createRemovalLog(vault, () => Promise.resolve('here'));
  await log.begin();
  for (const id of ['one', 'two']) await log.record(removal(id));
  for (const wrong of [{ removalId: 'bad:id' }, { recordIds: ['ref a'] }, { mediaIds: [''] }, { at: new Date(NaN) }]) await assert.rejects(log.record({ ...removal('three'), ...wrong }), /not one of ours/);
  assert.equal((await log.readAll()).size, 2, 'and the log can still be read');

  const [name = ''] = await readdir(join(root, 'removals'));
  const entry = await readFile(join(root, 'removals', name));
  // The entry with its mark, and the entry with its name in the index: the third place still knows it.
  for (const with_ of ['removal-marks', 'removal-index']) {
    await rm(join(root, 'removals', name));
    await rm(join(root, with_, name));
    await fails(log.readAll(), 'removal_log_damaged');
    await fails(log.repair(), 'removal_log_damaged');
    await writeFile(join(root, 'removals', name), entry);
    assert.deepEqual(await log.incomplete(), [name], 'an entry alone is whole, and told');
    assert.equal((await log.readAll()).size, 2);
    assert.equal(await log.repair(), 1);
    assert.deepEqual(await log.incomplete(), []);
  }
  // The mark of the key in the head of an entry: the beginning opened with this key, so the entry is damaged.
  const wrongHead = Buffer.from(entry);
  wrongHead[5] = (wrongHead[5] ?? 0) ^ 1;
  await writeFile(join(root, 'removals', name), wrongHead);
  await fails(log.readAll(), 'removal_log_damaged');
  await writeFile(join(root, 'removals', name), entry);
  // Several processes at the same moment, and somebody who reads meanwhile.
  const others = Array.from({ length: 4 }, () => createRemovalLog(createVault(place, KEY), () => Promise.resolve('here')));
  await Promise.all([...others.flatMap((other, process) => Array.from({ length: 10 }, (_, index) => other.record(removal(`p${process}-${index}`)))), ...Array.from({ length: 10 }, () => log.readAll())]);
  assert.equal((await log.readAll()).size, 42);
  await log.record({ ...removal('young'), at: new Date('2026-12-20T00:00:00Z') });
  await log.forgetBefore(new Date('2026-12-10T00:00:00Z'));
  assert.deepEqual([(await said(log)).map((one) => one.removalId), await log.incomplete()], [['young'], []]);
});

test('the removal log: a stop between any two writes leaves it whole, for who writes and for who forgets, and nothing is acknowledged', async () => {
  const LATER = new Date('2026-12-10T00:00:00Z');
  const start = async () => {
    const { place } = await emptyPlace();
    const vault = createVault(place, KEY);
    const log = createRemovalLog(vault, () => Promise.resolve('here'));
    await log.begin();
    await log.record(removal('before'));
    return { place, vault, log };
  };
  for (const stopAt of [1, 2, 3, 4, 5]) {
    const { vault, log } = await start();
    let left = stopAt;
    const step = (): void => { left -= 1; if (left === 0) throw new ClassifiedError('storage_refused'); };
    const stopping = { ...vault,
      putJson: async (...what: Parameters<typeof vault.putJson>) => { step(); return vault.putJson(...what); },
      getJson: (async (...what: Parameters<typeof vault.getJson>) => { if (left <= 2 && what[0].startsWith('remov')) step(); return vault.getJson(...what); }) as typeof vault.getJson };
    await fails(createRemovalLog(stopping, () => Promise.resolve('here')).record(removal('new')), 'storage_refused');
    assert.ok([1, 2].includes((await log.readAll()).size), `stopped at ${stopAt}`);
    await log.repair();
    await log.record(removal('new'));
    assert.deepEqual([(await said(log)).map((one) => one.removalId), await log.incomplete()], [['before', 'new'], []]);
  }
  for (const stopAt of [1, 2, 3]) {
    const { place, vault, log } = await start();
    let left = stopAt;
    const stopping = { ...vault, place: { ...place, remove: async (...what: Parameters<typeof place.remove>) => { left -= 1; if (left === 0) throw new ClassifiedError('storage_refused'); return place.remove(...what); } } };
    await fails(createRemovalLog(stopping, () => Promise.resolve('here')).forgetBefore(LATER), 'storage_refused');
    assert.equal((await log.readAll()).size, 1, `stopped at ${stopAt}, the entry is whole`);
    await log.repair();
    await log.forgetBefore(LATER);
    for (const kind of ['removals', 'removal-index', 'removal-marks'] as const) assert.equal((await place.list(kind)).size, 0);
  }
});

test('the removal log: a writer that is held up while its entry is forgotten closes nothing, and is not told that it is done', async () => {
  const LATER = new Date('2026-12-10T00:00:00Z');
  const { place } = await emptyPlace();
  const vault = createVault(place, KEY);
  const log = createRemovalLog(vault, () => Promise.resolve('here'));
  await log.begin();
  const held = { ...vault, putJson: async (...what: Parameters<typeof vault.putJson>) => {
    if (what[0].startsWith('removal-index/')) await log.forgetBefore(LATER);
    return vault.putJson(...what);
  } };
  await fails(createRemovalLog(held, () => Promise.resolve('here')).record(removal('late')), 'removal_log_damaged');
  assert.deepEqual([(await place.list('removals')).size, (await place.list('removal-index')).size], [0, 1], 'its companions are left alone');
  assert.equal((await log.readAll(LATER)).size, 0, 'which is no loss to a backup from after it');
  await fails(log.readAll(new Date('2026-11-01T00:00:00Z')), 'removal_log_damaged');
  await log.forgetBefore(LATER);
  assert.equal((await place.list('removal-index')).size, 0, 'and goes with the next backup');
  // Forgotten while somebody reads it.
  await log.record(removal('one'));
  const reading = { ...vault, getJson: (async (...what: Parameters<typeof vault.getJson>) => { if (what[0].startsWith('removals/')) await log.forgetBefore(LATER); return vault.getJson(...what); }) as typeof vault.getJson };
  assert.equal((await createRemovalLog(reading, () => Promise.resolve('here')).readAll(LATER)).size, 0);
});

test('an empty place is a first start only where none ever was, and a removal is never written into it', async () => {
  const { root, place } = await emptyPlace();
  const vault = createVault(place, KEY);
  let known = false;
  const begun = { known: () => Promise.resolve(known), remember: () => { known = true; return Promise.resolve(); } };
  const log = createRemovalLog(vault, () => Promise.resolve('here'), begun);
  await log.begin();
  assert.ok(known);
  await log.record(removal('one'));
  // The disk is no longer mounted, and an empty folder is left where it was.
  await rm(root, { recursive: true });
  await mkdir(root);
  await fails(log.record(removal('two')), 'removal_log_missing');
  await fails(createRemovalLog(vault, () => Promise.resolve('here'), begun).begin(), 'removal_log_missing');
  assert.deepEqual(await readdir(root), []);
});

test('every file in the place has its turn within about a month, a small share a day, and none is passed over after a pause', () => {
  const DAY = 86_400_000;
  const names = Array.from({ length: 2_000 }, () => randomBytes(24).toString('hex'));
  const start = Date.parse('2026-12-29T12:00:00Z');
  const last = new Map(names.map((name) => [name, start]));
  let until = start;
  let longest = 0;
  // Never at the same hour, and nothing at all for a week.
  for (let day = 1; day <= 120; day += 1) {
    if (day > 50 && day < 57) continue;
    const at = start + day * DAY + (day * 7_919 % 24) * 3_600_000 / 4;
    const due = names.filter((name) => turnHasCome(name, until, at));
    if (day !== 57) assert.ok(due.length < 200, `${due.length} on one day`);
    for (const name of due) { longest = Math.max(longest, at - (last.get(name) ?? 0)); last.set(name, at); }
    until = at;
  }
  assert.ok([...last.values()].every((at) => until - at < 30 * DAY));
  assert.ok(longest <= 36 * DAY && longest > 20 * DAY, String(longest / DAY));
  assert.ok(!names.some((name) => turnHasCome(name, until, until)));
});

test('a source is closed when the head of an object is refused', async () => {
  const locked = await sealed(randomBytes(100));
  const wrongHead = Buffer.from(locked);
  wrongHead[5] = (wrongHead[5] ?? 0) ^ 1;
  for (const [content, reason] of [[Buffer.concat([Buffer.from('X'), locked]), 'backup_damaged'], [wrongHead, 'backup_key_wrong']] as const) {
    let closed = false;
    // eslint-disable-next-line @typescript-eslint/require-await -- a stream, without the waiting
    const source = async function* (): AsyncGenerator<Buffer> { try { yield content; yield Buffer.from('more'); } finally { closed = true; } };
    await fails(all(unseal(KEY, 'media/one', source())), reason);
    assert.ok(closed);
  }
});

test('uploads that were cut off are cleared away beyond the first page of them', async () => {
  const upload = (key: string, id: string): string => `<Upload><Key>${key}</Key><UploadId>${id}</UploadId><Initiated>2026-01-01T00:00:00Z</Initiated></Upload>`;
  const deleted: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '', 'http://x');
    if (req.method === 'DELETE') {
      deleted.push(`${url.pathname}?${url.searchParams.get('uploadId') ?? ''}`);
      res.writeHead(204).end();
    } else if (url.searchParams.get('key-marker') === null) {
      res.end(`<R><IsTruncated>true</IsTruncated><NextKeyMarker>it&apos;s &amp; more</NextKeyMarker><NextUploadIdMarker>u1</NextUploadIdMarker>${upload('media/one', 'u1')}</R>`);
    } else {
      assert.deepEqual([url.searchParams.get('key-marker'), url.searchParams.get('upload-id-marker')], ["it's & more", 'u1']);
      // It says that it goes on, and then names the same page again.
      res.end(`<R><IsTruncated>true</IsTruncated><NextKeyMarker>it&apos;s &amp; more</NextKeyMarker><NextUploadIdMarker>u1</NextUploadIdMarker>${upload('media/two', 'u2')}${upload('theirs/x', 'u3')}</R>`);
    }
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    await createPlace({ kind: 's3', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bucket: 'b-b-b', region: 'auto', accessKeyId: 'id', secretAccessKey: 'x' }).tidy(Date.now() - 1_000);
    assert.deepEqual(deleted, ['/b-b-b/media/one?u1', '/b-b-b/media/two?u2']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

const madeAt = (at: number): Created => ({
  // The database is two days behind this computer, which is nothing to warn about.
  manifest: { format: 1, backupId: newBackupId(new Date(at)), instanceId: 'i', takenAt: new Date(at - 2 * 86_400_000).toISOString(), version: '0', migrations: [], database: { size: 0, sha256: '', rows: {} }, files: [], goneMeanwhile: [], missing: [], removals: [], readAgainUntil: new Date(at).toISOString() },
  copied: 0, copiedBytes: 0, there: 0, readAgain: 0, repaired: 0, thinned: 0,
});
const eventually = async (check: () => boolean): Promise<void> => {
  for (let tries = 0; tries < 200 && !check(); tries += 1) await wait(5);
  assert.ok(check(), 'it did not happen in time');
};

test('the schedule: nothing while the newest is young, one when it is due, and a fixed code when it fails or is overdue', async () => {
  const HOUR = 3_600_000;
  let clock = 1_000 * HOUR;
  let newest: number | undefined = clock - 2 * HOUR;
  let made = 0;
  let failure: Error | undefined;
  const lines: string[] = [];
  const reports: { event: string; fields: unknown }[] = [];
  const told = (event: string) => reports.filter((item) => item.event === event);
  const schedule = startSchedule({
    everyMs: 24 * HOUR, firstAfterMs: 1, lookEveryMs: 5, now: () => clock,
    logger: createLogger('info', (line) => lines.push(line), ({ event, fields }) => reports.push({ event, fields })),
    newest: () => Promise.resolve(newest === undefined ? undefined : new Date(newest)),
    make: () => { made += 1; if (failure) return Promise.reject(failure); newest = clock; return Promise.resolve(madeAt(clock)); },
  });
  try {
    await wait(40);
    assert.equal(made, 0);
    clock += 23 * HOUR;
    await eventually(() => made === 1);
    await wait(30);
    assert.equal(made, 1, 'not again');
    assert.equal(reports.length, 0);

    failure = Object.assign(new Error('a private canary'), { code: 'ECONNREFUSED' });
    clock += 25 * HOUR;
    await eventually(() => reports.length > 1);
    assert.deepEqual(reports[0], { event: 'backup.failed', fields: { reason: 'ECONNREFUSED' } });
    assert.equal(told('backup.overdue').length, 0, 'late, but not yet overdue');
    clock += 12 * HOUR;
    await eventually(() => told('backup.overdue').length > 0);
    await wait(40);
    assert.deepEqual(told('backup.overdue'), [{ event: 'backup.overdue', fields: { reason: 'backup_overdue', hours: 37 } }], 'once a day, not at every look');

    failure = new ClassifiedError('backup_already_running');
    await eventually(() => lines.some((line) => line.includes('backup.already_running')));
    assert.ok(!reports.some(({ fields }) => (fields as { reason: string }).reason === 'backup_already_running'), 'somebody else is making one, which is no fault');
    assert.ok(!lines.join('').includes('canary'));
  } finally {
    await schedule.stop(100);
  }
});

test('a schedule that is stopped interrupts its backup and does not wait for ever', async () => {
  let interrupted = false;
  let begun = false;
  const reports: string[] = [];
  const schedule = startSchedule({
    everyMs: 1_000, firstAfterMs: 1, logger: createLogger('info', () => undefined, ({ event }) => reports.push(event)), newest: () => Promise.resolve(undefined),
    make: (signal) => { begun = true; return new Promise((_, reject) => { signal.addEventListener('abort', () => { interrupted = true; reject(new ClassifiedError('interrupted')); }); }); },
  });
  await eventually(() => begun);
  await schedule.stop(1_000);
  assert.ok(interrupted);
  assert.deepEqual(reports, [], 'the end of the service is no failed backup');
});

test('every reason a backup can fail with is explained, and none offers a way around the checks', async () => {
  const source = await readFile('src/diagnostics.ts', 'utf8');
  const union = /export type BackupReason =([\s\S]*?);/.exec(source)?.[1] ?? '';
  const reasons = [...union.matchAll(/'([a-z_]+)'/g)].map((match) => match[1] ?? '').filter((reason) => !['backup_overdue', 'backup_files_missing'].includes(reason));
  assert.ok(reasons.length > 10);
  assert.match(inWords({ reason: 'removal_log_damaged' }), /`removal-index`/);
  for (const reason of reasons) assert.ok(!inWords({ reason }).startsWith('It failed for another reason'), reason);
  const command = await readFile('src/cli/backup-command.ts', 'utf8');
  assert.ok(!/--(?:force|skip|ignore|no-)/.test(command));
});
