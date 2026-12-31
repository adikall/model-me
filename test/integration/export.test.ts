import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, unlink } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import type pg from 'pg';
import { denyAllAuthenticator } from '../../src/auth/principal.ts';
import { loadSetupConfig } from '../../src/config/index.ts';
import { buildContract } from '../../src/contract/build.ts';
import { createPool } from '../../src/db/pool.ts';
import { ClassifiedError } from '../../src/diagnostics.ts';
import { createApp } from '../../src/http/app.ts';
import { createLogger, silentLogger } from '../../src/logger.ts';
import { createFileRoutes } from '../../src/media/routes.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import type { MediaStore } from '../../src/media/store.ts';
import { entryBytes } from '../../src/media/tar.ts';
import { noUsage } from '../../src/monitoring/usage.ts';
import type { Usage } from '../../src/monitoring/usage.ts';
import { EXPORT_PART_BYTES } from '../../src/library/export.ts';
import { executeOperation } from '../../src/ops/execute.ts';
import { buildRegistry } from '../../src/ops/index.ts';
import { define, find, ok, save, shoot, viaMcp } from '../support/asking.ts';
import type { Named, Saved, Shoot } from '../support/asking.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** library_export (AGE-169), fetched with the real curl and unpacked with the real tar. */
interface Part { part: number; fileCount: number; sizeBytes: number; fileName: string; url: string; command: string }
interface Export { fileCount: number; sizeBytes: number; parts: Part[]; expiresAt: string; nextStep: string }
interface Library {
  format: string; formatVersion: number; exportedAt: string; contractVersion: string;
  characters: (Named & { createdAt: string })[]; projects: { name: string; createdAt: string }[]; scenes: (Shoot & { createdAt: string })[]; references: (Saved & { file: string; sha256: string; sizeBytes: number; createdAt: string })[];
}

let service: TestService;
let browser: Browser;
let pool: pg.Pool;
const folders: string[] = [];
const stops: (() => Promise<void>)[] = [];
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
});
after(async () => {
  for (const stop of stops) await stop();
  await pool.end();
  await service.stop();
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});

const lone = async (name: string, scopes?: string[]): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name), 'Agent', scopes);
const freshFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'model-me-export-'));
  folders.push(folder);
  return folder;
};
const shell = (command: string, cwd: string): Promise<number> =>
  promisify(execFile)('sh', ['-c', command], { cwd }).then(() => 0, (error: unknown) => (error as { code: number }).code);
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** The file routes over the same database with another store, and an export that cuts parts of `partBytes`. */
async function other(options: { store?: Partial<MediaStore>; partBytes?: number; usage?: Usage; logs?: string[] } = {}): Promise<{ export: (who: TestAgent) => Promise<Export> }> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const publicUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const store = { ...createLocalMediaStore(service.mediaRoot), ...options.store };
  const logger = options.logs ? createLogger('debug', (line) => options.logs?.push(line)) : silentLogger;
  const ready = () => Promise.resolve({ database: 'ok', schema: 'current', media: 'ok' } as const);
  const registry = buildRegistry({ version: 'test', edition: 'community', readiness: ready, pool, publicUrl, ...(options.partBytes === undefined ? {} : { exportPartBytes: options.partBytes }) });
  const { app, close } = createApp({
    http: { allowedHosts: ['127.0.0.1'], allowedOrigins: ['127.0.0.1'], maxBodyBytes: 65_536 },
    version: 'test', registry, authenticator: denyAllAuthenticator, logger, readiness: ready, contract: buildContract(registry),
    files: (authenticate) => createFileRoutes({ pool, store, logger, usage: options.usage ?? noUsage, admitted: () => true, pictures: { soon: () => undefined }, removeFiles: () => undefined, browserOrigins: [], maxUploadBytes: 1, abandonAfterMs: 1, idleTimeoutMs: 10_000, active: new Set() }, authenticate),
  });
  server.on('request', (req, res) => { app(req, res); });
  stops.push(async () => {
    await close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  });
  return {
    export: async (who) => {
      const outcome = await executeOperation(registry, 'library_export', {}, { principal: { id: who.agentId, workspaceId: who.workspaceId, scopes: ['library:read'], bySignIn: false }, requestId: 'test' });
      assert.ok(outcome.ok, JSON.stringify(outcome));
      return outcome.result as Export;
    },
  };
}

/** Runs every command, unpacks every part, and checks each file against library.json. */
async function fetchAll(prepared: Export, leftOut: string[] = []): Promise<{ folder: string; library: Library }> {
  const folder = await freshFolder();
  for (const part of prepared.parts) {
    assert.equal(await shell(part.command, folder), 0, part.fileName);
    assert.equal(await shell(`tar -xf ${part.fileName}`, folder), 0, part.fileName);
  }
  const library = JSON.parse(await readFile(join(folder, 'model-me-library', 'library.json'), 'utf8')) as Library;
  for (const item of library.references) {
    if (leftOut.includes(item.referenceId)) continue;
    const bytes = await readFile(join(folder, 'model-me-library', item.file));
    assert.deepEqual([sha(bytes), bytes.length], [item.sha256, item.sizeBytes], item.file);
  }
  const unpacked = await readdir(join(folder, 'model-me-library', 'files')).catch(() => []);
  assert.deepEqual(unpacked.sort(), library.references.filter((item) => !leftOut.includes(item.referenceId)).map((item) => item.file.replace('files/', '')).sort(), 'nothing more and nothing less');
  return { folder, library };
}
/** A saved reference whose stored file is `bytes`, put there directly: much faster than ten thousand uploads. */
const insertMany = (who: TestAgent, count: number, size: number, digest: string): Promise<unknown> =>
  service.database.query(
    `WITH n AS (SELECT i, lpad(i::text, 24, '0') AS s, lpad(i::text, 26, '0') AS u FROM generate_series(1, $2::int) i),
          m AS (INSERT INTO model_me.media (workspace_id, id, status, media_type, format, size_bytes, sha256, created_by, completed_at) SELECT $1, 'mh_' || s, 'ready', 'image', 'png', $3, decode($4, 'hex'), $5, now() FROM n RETURNING id)
     INSERT INTO model_me.refs (workspace_id, id, media_id, origin, description, created_by, created_at) SELECT $1, 'ref_' || n.u, m.id, 'captured', 'number ' || n.i, $5, timestamptz '2026-01-01' + n.i * interval '1 second' FROM n JOIN m ON m.id = 'mh_' || n.s`,
    [who.workspaceId, count, size, digest, who.agentId],
  );

test('the whole library, with the commands as they are returned, over both transports and for an agent that may only read', async () => {
  const who = await lone('Whole');
  const [mina, tom] = [await define(who, 'Mina', ['Minnie']), await define(who, 'Tom')];
  const [roof, bar] = [await shoot(who, 'Roof ü'), await shoot(who, 'Bar')];
  const face = await save(who, 'face.jpg', {
    fileName: 'IMG_2041.jpg', description: 'Portrait “one”\nwith a second line', sceneId: roof.sceneId, tags: [{ category: 'shot type', value: 'portrait' }],
    characters: [{ characterId: mina.characterId, role: 'primary_identity', tags: [{ category: 'outfit', value: 'red coat' }] }, { characterId: tom.characterId }],
  });
  const others = [await save(who, 'side.png'), await save(who, 'clip.mp4'), await save(who, 'voice.wav')];
  await ok(who, 'scene_anchor_set', { sceneId: roof.sceneId, expectedVersion: 1, mutationKey: who.nextKey(), referenceId: face.referenceId });
  const stranger = await lone('Stranger');
  await save(stranger, 'still.webp', { description: 'not theirs' });

  const reader = await createAgent(service, browser, who.workspaceId, 'Reader', ['library:read']);
  const prepared = await ok<Export>(reader, 'library_export');
  const viaTool = await viaMcp(service, who, 'library_export', {}) as Export;
  assert.deepEqual({ ...viaTool, parts: [], expiresAt: '' }, { ...prepared, parts: [], expiresAt: '' });
  assert.deepEqual([prepared.fileCount, prepared.parts.length, prepared.parts[0]?.fileCount, prepared.parts[0]?.fileName], [4, 1, 4, 'model-me-library-1-of-1.tar']);
  assert.match(prepared.nextStep, /tar -xf/);
  assert.match(prepared.nextStep, /browser/);
  assert.match(prepared.nextStep, /only the parts you lack/);
  assert.match(prepared.nextStep, /cannot load an export back yet/);
  assert.match(prepared.nextStep, /In Windows PowerShell, write curl\.exe in place of curl\./);
  const lasts = new Date(prepared.expiresAt).getTime() - Date.now();
  assert.ok(lasts > 9.5 * 60_000 && lasts <= 10 * 60_000 + 1_000);

  const { library } = await fetchAll(prepared);
  assert.deepEqual([library.format, library.formatVersion], ['model-me-library', 1]);
  assert.ok(Math.abs(new Date(library.exportedAt).getTime() - Date.now()) < 60_000);
  const shown = await find(who, { limit: 50 });
  const plain = ({ createdAt, ...rest }: { createdAt: string }): object => { assert.match(createdAt, /^20/); return rest; };
  assert.deepEqual(library.characters.map(plain), [mina, tom].sort((a, b) => (a.characterId < b.characterId ? -1 : 1)));
  assert.deepEqual(library.scenes.map(plain), [{ ...roof, anchorReferenceId: face.referenceId, version: 2 }, bar].sort((a, b) => (a.sceneId < b.sceneId ? -1 : 1)));
  assert.deepEqual(library.references.map(({ file, sha256, ...reference }) => { assert.ok(file && sha256); return reference; }), [...shown.references].reverse(), 'in the order of saving, with the field names of the contract');
  assert.equal(library.references.length, others.length + 1);
  assert.equal(prepared.sizeBytes, library.references.reduce((sum, item) => sum + item.sizeBytes, 0));
  await fetchAll(viaTool);
  assert.doesNotMatch(service.logs.join(''), /IMG_2041|Roof|once\/[A-Za-z0-9_-]{43}/);
});

test('library.json holds the projects, also an empty one, and each file the names of its own', async () => {
  const who = await lone('With projects');
  const [face, side] = [await save(who, 'face.jpg'), await save(who, 'side.png')];
  for (const [name, add] of [['Nike spring', [face.referenceId]], ['Hermes', [face.referenceId]], ['Empty', []]] as const) await ok(who, 'project_update', { mutationKey: who.nextKey(), name, create: true, add });
  const { library } = await fetchAll(await ok<Export>(who, 'library_export'));
  assert.deepEqual(library.projects.map((project) => [Object.keys(project), project.name]), ['Nike spring', 'Hermes', 'Empty'].map((name) => [['name', 'createdAt'], name]));
  assert.deepEqual(library.references.map((item) => [item.referenceId, (item as unknown as { projects: string[] }).projects]), [[face.referenceId, ['Nike spring', 'Hermes']], [side.referenceId, []]]);
});

test('several parts and a file larger than a part unpack into one folder; the boundaries stay where they were when files are added', async () => {
  const who = await lone('Parts');
  const small = [await save(who, 'side.png'), await save(who, 'side.png'), await save(who, 'side.png')];
  const large = await save(who, 'clip.mp4');
  const last = await save(who, 'face.jpg');
  const sizes = new Map((await find(who)).references.map((item) => [item.referenceId, (item as unknown as { sizeBytes: number }).sizeBytes]));
  const smallest = sizes.get(small[0]?.referenceId ?? '') ?? 0;
  // Room for two small files. The film is larger than that by itself.
  const partBytes = 2 * (smallest + 100_000) + 10;
  assert.ok((sizes.get(large.referenceId) ?? 0) > 0 && (sizes.get(last.referenceId) ?? 0) > 0);
  const cut = await other({ partBytes });
  const prepared = await cut.export(who);
  assert.ok(prepared.parts.length >= 3, JSON.stringify(prepared.parts.map((part) => part.fileCount)));
  assert.equal(prepared.parts.reduce((sum, part) => sum + part.fileCount, 0), 5);
  const { library } = await fetchAll(prepared);
  assert.equal(library.references.length, 5);

  const alone = await other({ partBytes: 100_001 });
  const tiny = await alone.export(who);
  assert.deepEqual(tiny.parts.map((part) => part.fileCount), [1, 1, 1, 1, 1], 'every file is larger than such a part, and alone in it');
  await fetchAll(tiny);
  await save(who, 'voice.mp3');
  const later = await cut.export(who);
  const shape = ({ part, fileCount, sizeBytes }: Part): number[] => [part, fileCount, sizeBytes];
  assert.deepEqual(later.parts.slice(0, prepared.parts.length - 1).map(shape), prepared.parts.slice(0, -1).map(shape));
});

test('the size a part aims at is the one the texts name, and a part of that size arrives at 2.5 Mbit/s before the hosting ends it', async () => {
  const who = await lone('Default size');
  await insertMany(who, 5, 100_000_000, sha(Buffer.from('never read')));
  const prepared = await ok<Export>(who, 'library_export');
  assert.deepEqual(prepared.parts.map((part) => part.fileCount), [2, 2, 1]);
  const description = buildRegistry({ version: 'test', edition: 'community', readiness: () => Promise.reject(new Error('not asked')) }).get('library_export')?.description ?? '';
  const said = Number(/about (\d+) MB/.exec(description)?.[1]) * 1_000_000;
  assert.equal(said, EXPORT_PART_BYTES);
  assert.match(await readFile(new URL('../../SKILL.md', import.meta.url), 'utf8'), new RegExp(`about ${String(said / 1_000_000)} MB`));
  assert.ok((said * 8) / 2_500_000 < 15 * 60);
  assert.match(description, /cannot load an export back yet/);
  assert.match(prepared.nextStep, /reference id.*SHA-256.*a little larger/);
});

test('never more than fifty parts: a very large library gets larger ones', async () => {
  const who = await lone('Fifty');
  await insertMany(who, 1_234, 5_000, '0'.repeat(64));
  const prepared = await (await other({ partBytes: 110_000 })).export(who);
  assert.ok(prepared.parts.length > 25 && prepared.parts.length <= 50, String(prepared.parts.length));
  assert.deepEqual([prepared.fileCount, prepared.parts.reduce((sum, part) => sum + part.fileCount, 0)], [1_234, 1_234]);
  assert.equal(new Set(prepared.parts.map((part) => part.url)).size, prepared.parts.length);
});

test('an empty library, and one with only names', async () => {
  const who = await lone('Empty');
  const nothing = await ok<Export>(who, 'library_export');
  assert.deepEqual([nothing.fileCount, nothing.sizeBytes, nothing.parts.length], [0, 0, 1]);
  const { library } = await fetchAll(nothing);
  assert.deepEqual([library.characters, library.scenes, library.references], [[], [], []]);
  await define(who, 'Mina');
  const names = await fetchAll(await ok<Export>(who, 'library_export'));
  assert.deepEqual(names.library.characters.map((item) => item.name), ['Mina']);
});

test('no file name keeps a library from leaving: many people, roles and a long own name arrive whole and under the names in library.json', async () => {
  const who = await lone('Long names');
  const [maxi, alex, tom] = [await define(who, 'Maximiliane Hohenstein'), await define(who, 'Alexander Waldburg'), await define(who, 'Tom')];
  const { sceneId } = await shoot(who, 'Identity of a summer campaign in the mountains');
  const defining = [maxi, alex].map(({ characterId }) => ({ characterId, role: 'primary_identity' }));
  const everybody = [maxi, alex, tom].map(({ characterId }) => ({ characterId }));
  const saved = [
    await save(who, 'still.webp', { fileName: 'identity1234.webp', characters: [...defining, { characterId: tom.characterId }] }),
    await save(who, 'side.png', { fileName: 'identity1234.png', sceneId, characters: everybody }),
    await save(who, 'face.jpg', { fileName: 'Client delivery identity and others final 0815.jpg', characters: defining }),
  ];
  const { library } = await fetchAll(await ok<Export>(who, 'library_export'));
  assert.deepEqual(library.references.map((item) => item.referenceId), saved.map((item) => item.referenceId));
  const { files } = await ok<{ files: { fileName: string }[] }>(who, 'download_prepare', { referenceIds: saved.map((item) => item.referenceId) });
  assert.deepEqual(library.references.map((item) => item.file), files.map(({ fileName }) => `files/${fileName}`), 'a download has the same name');
  assert.match(library.references[0]?.file ?? '', /^files\/max[a-z-]*_identity-and-others_[a-z0-9-]*1234_ref_/);
});

test('a file storage no longer has is left out and named in a note, and everything else arrives', async () => {
  const who = await lone('Missing');
  const [first, gone, last] = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'voice.wav')];
  const [{ media_id: mediaId } = { media_id: '' }] = await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.refs WHERE id = $1', [gone.referenceId]);
  await unlink(join(service.mediaRoot, 'blobs', who.workspaceId, mediaId));
  const { folder, library } = await fetchAll(await ok<Export>(who, 'library_export'), [gone.referenceId]);
  assert.deepEqual(library.references.map((item) => item.referenceId), [first.referenceId, gone.referenceId, last.referenceId]);
  const note = await readFile(join(folder, 'model-me-library', 'missing-files-1-of-1.txt'), 'utf8');
  assert.ok(note.includes(`files/side_${gone.referenceId}.png`) && !note.includes(last.referenceId), note);
});

test('a stored file that is shorter or longer than it was does not shift the ones after it, and is named', async () => {
  const who = await lone('Damaged');
  const [short, long, whole] = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'voice.mp3')];
  const ids = new Map((await service.database.query<{ id: string; media_id: string }>('SELECT id, media_id FROM model_me.refs WHERE workspace_id = $1', [who.workspaceId])).map((row) => [row.media_id, row.id]));
  const local = createLocalMediaStore(service.mediaRoot);
  const app = await other({ store: { read: async (workspaceId, mediaId) => {
    const id = ids.get(mediaId);
    if (id === short.referenceId) return Readable.from([Buffer.from('short')]);
    if (id === long.referenceId) return Readable.from([await readFile(join(service.mediaRoot, 'blobs', workspaceId, mediaId)), randomBytes(5_000)]);
    return local.read(workspaceId, mediaId);
  } } });
  const folder = await freshFolder();
  const [part] = (await app.export(who)).parts;
  assert.ok(part);
  assert.equal(await shell(`${part.command} && tar -xf ${part.fileName}`, folder), 0);
  const note = await readFile(join(folder, 'model-me-library', 'missing-files-1-of-1.txt'), 'utf8');
  assert.ok(note.includes(short.referenceId) && note.includes(long.referenceId) && !note.includes(whole.referenceId), note);
  const library = JSON.parse(await readFile(join(folder, 'model-me-library', 'library.json'), 'utf8')) as Library;
  const kept = library.references.find((item) => item.referenceId === whole.referenceId);
  assert.ok(kept);
  assert.equal(sha(await readFile(join(folder, 'model-me-library', kept.file))), kept.sha256);
});

test('a transfer that is cut half way ends curl with an error, and calling again gives that part', async () => {
  const who = await lone('Cut');
  await save(who, 'face.jpg');
  await save(who, 'side.png');
  const local = createLocalMediaStore(service.mediaRoot);
  const logs: string[] = [];
  let reads = 0;
  const app = await other({ logs, store: { read: async (workspaceId, mediaId) => {
    reads += 1;
    if (reads !== 2) return local.read(workspaceId, mediaId);
    return Readable.from((async function* () { yield randomBytes(100); await Promise.resolve(); throw new ClassifiedError('storage_timeout'); })());
  } } });
  const prepared = await app.export(who);
  const [part] = prepared.parts;
  assert.ok(part);
  const folder = await freshFolder();
  assert.notEqual(await shell(part.command, folder), 0);
  assert.match(logs.join(''), /"event":"files.export_interrupted".*"reason":"storage_timeout"/);
  assert.doesNotMatch(logs.join(''), /mh_|ref_|once\/[A-Za-z0-9_-]{43}/);
  assert.equal((await fetch(part.url)).status, 410, 'used up');
  const again = await app.export(who);
  assert.deepEqual([again.fileCount, again.sizeBytes], [prepared.fileCount, prepared.sizeBytes]);
  await fetchAll(again);
});

test('storage or database that is away before the first byte is an answer, and the address still works afterwards', async () => {
  const who = await lone('Away');
  await save(who, 'face.jpg');
  let usable = false;
  const app = await other({ store: { usable: () => Promise.resolve(usable) } });
  const prepared = await app.export(who);
  const refused = await fetch(prepared.parts[0]?.url ?? '');
  assert.deepEqual([refused.status, ((await refused.json()) as { error: { code: string } }).error.code], [503, 'service_unavailable']);
  usable = true;
  await fetchAll(prepared);
});

test('an address gives its part once, in time, to a connected agent, with GET, and is never an upload', async () => {
  const who = await lone('Rules');
  await save(who, 'face.jpg');
  const one = async (): Promise<string> => (await ok<Export>(who, 'library_export')).parts[0]?.url ?? '';
  const uploads = async (): Promise<number> => (await service.database.query('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [who.workspaceId])).length;
  const url = await one();
  for (const method of ['PUT', 'POST']) {
    const refused = await fetch(url, { method, body: await readFile(new URL('../fixtures/media/face.jpg', import.meta.url)) });
    assert.deepEqual([refused.status, refused.headers.get('allow')], [405, 'GET, HEAD'], method);
  }
  assert.equal(await uploads(), 1, 'nothing was taken');
  const head = await fetch(url, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-type'), head.headers.get('content-disposition')], [200, 'application/x-tar', 'attachment; filename="model-me-library-1-of-1.tar"']);
  const twice = await Promise.all([fetch(url), fetch(url)]);
  assert.deepEqual(twice.map((response) => response.status).sort(), [200, 410]);
  for (const response of twice) await response.arrayBuffer();

  const late = await one();
  await service.database.query("UPDATE model_me.export_addresses SET expires_at = now() - interval '1 second'");
  assert.equal((await fetch(late)).status, 410);

  // The other way round: an upload address gives no export, and one of a file gives that file.
  const upload = await ok<{ files: { url: string }[] }>(who, 'upload_prepare', { fileNames: ['face.jpg'] });
  assert.equal((await fetch(upload.files[0]?.url ?? '')).status, 405);

  const cut = await one();
  assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: who.agentId })).status, 200);
  assert.equal((await fetch(cut)).status, 410, 'nor after the agent was disconnected');
  assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.export_addresses WHERE agent_id = $1', [who.agentId]), []);
});

test('an agent that is disconnected during the transfer gets no more, and the transfer ends with an error', async () => {
  const who = await lone('Disconnected meanwhile');
  const bytes = randomBytes(1_000);
  await insertMany(who, 450, bytes.length, sha(bytes));
  let reads = 0;
  const app = await other({ store: { read: async () => {
    reads += 1;
    if (reads === 100) assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: who.agentId })).status, 200);
    return Readable.from([bytes]);
  } } });
  const [part] = (await app.export(who)).parts;
  assert.notEqual(await shell(part?.command ?? '', await freshFolder()), 0);
  assert.equal(reads, 200, 'it ended with the page it was on');
});

test('an export is not counted as the download of a file', async () => {
  const who = await lone('Counting');
  await save(who, 'face.jpg');
  const events: string[] = [];
  const usage: Usage = { ...noUsage, record: (event) => { events.push(event); } };
  await fetchAll(await (await other({ usage })).export(who));
  assert.deepEqual(events, []);
});

test('ten thousand references travel without being held in memory, and without holding a database connection', async () => {
  const who = await lone('Ten thousand');
  const bytes = randomBytes(64 * 1024);
  await insertMany(who, 10_000, bytes.length, sha(bytes));
  let busiest = 0;
  const app = await other({ store: { read: () => {
    busiest = Math.max(busiest, pool.totalCount - pool.idleCount);
    return Promise.resolve(Readable.from([bytes]));
  } } });
  const prepared = await app.export(who);
  assert.equal(prepared.fileCount, 10_000);
  global.gc?.();
  const used = (): number => { const { heapUsed, arrayBuffers } = process.memoryUsage(); return heapUsed + arrayBuffers; };
  const start = used();
  let peak = 0;
  let files = 0;
  let received = 0;
  for (const part of prepared.parts) {
    const response = await fetch(part.url);
    assert.ok(response.body);
    let sent = 0;
    // Every header starts on a block, so counting 'ustar' at its place in each entry is enough to count files.
    let next = 0;
    let head = Buffer.alloc(0);
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const piece = Buffer.from(chunk);
      while (next < sent + piece.length) {
        const from = Math.max(next, sent) - sent;
        head = Buffer.concat([head, piece.subarray(from, from + 512 - head.length)]);
        if (head.length < 512) break;
        const size = head.toString('latin1', 257, 262) === 'ustar' ? Number.parseInt(head.toString('latin1', 124, 135), 8) : -1;
        if (size === bytes.length) files += 1;
        next = size < 0 ? Infinity : (Math.floor(next / 512) * 512) + entryBytes(size);
        head = Buffer.alloc(0);
      }
      sent += piece.length;
      if (received % 64 === 0) peak = Math.max(peak, used());
      received += 1;
    }
    assert.equal(sent, Number(response.headers.get('content-length')));
  }
  assert.equal(files, 10_000);
  assert.equal(busiest, 0, 'no connection is held while a file is sent');
  assert.ok(peak - start < 250_000_000, `${String(Math.round((peak - start) / 1e6))} MB for 655 MB sent`);
});
