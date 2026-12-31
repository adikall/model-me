import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { after, afterEach, before, test } from 'node:test';
import type pg from 'pg';
import { runStorageRecount } from '../../src/cli/storage-recount-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { asOwner } from '../../src/db/tx.ts';
import { createLogger } from '../../src/logger.ts';
import { noteMissed, sendNotices } from '../../src/quota/notices.ts';
import { createStorage, recountStorage, sweepReservations } from '../../src/quota/storage.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, find, ok, pressed, save } from '../support/asking.ts';
import type { Waiting } from '../support/asking.ts';
import { errorCode, soon, startCloud } from '../support/cloud.ts';
import type { Cloud, Person } from '../support/cloud.ts';
import { fixture } from '../support/library.ts';
import type { Browser, TestAgent } from '../support/library.ts';

/** What an account stores and may store (decision 0028), with the real file routes. */
const TRIAL = 2_000_000_000;
let cloud: Cloud;
before(async () => { cloud = await startCloud(); });
afterEach(() => { cloud.stripe.state.mail = 'up'; cloud.stripe.state.mode = 'up'; });
after(async () => { await cloud.stop(); });

const photo = async (bytes: number): Promise<Buffer> => {
  const head = await readFile(fixture('face.jpg'));
  return Buffer.concat([head, Buffer.alloc(bytes - head.length, 7)]);
};
/** As if a workspace held this much already. */
const holds = async (agent: TestAgent, bytes: number): Promise<void> => {
  await cloud.service.database.query('INSERT INTO model_me.storage_used (workspace_id, bytes) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET bytes = EXCLUDED.bytes', [agent.workspaceId, bytes]);
};
const counted = async (agent: TestAgent): Promise<number> => Number((await cloud.service.database.query<{ bytes: string }>('SELECT bytes FROM model_me.storage_used WHERE workspace_id = $1', [agent.workspaceId]))[0]?.bytes ?? 0);
const reservations = async (): Promise<number> => (await cloud.service.database.query('SELECT 1 FROM model_me.storage_reserved')).length;
const addressFor = async (agent: TestAgent): Promise<string> => (await agent.op<{ files: { url: string }[] }>('upload_prepare', { fileNames: ['file'] })).result.files[0]?.url ?? assert.fail();
/** Sends a file without saying how large it is. */
const sendUnannounced = (url: string, bytes: Buffer): Promise<{ status: number; body: Record<string, unknown> }> =>
  new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': createHash('sha256').update(bytes).digest('hex'), 'transfer-encoding': 'chunked' } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }); });
    });
    req.on('error', reject);
    req.end(bytes);
  });

test('without a plan an agent is told before it sends anything, and everything else goes on', async () => {
  const who = await cloud.person();
  const [agent] = who.agents;
  const refused = await agent.op('upload_prepare', { fileNames: ['face.jpg'] });
  assert.deepEqual([refused.status, refused.error.code], [409, 'no_plan']);
  const { message } = refused.error as unknown as { message: string };
  assert.match(message, /no trial or plan running.*in the library now can still be searched.*Whether their files are kept without a plan, and until when, is on the page \/plan.*Whether to start a plan is for them to decide/);
  assert.doesNotMatch(message, /upgrade|\$|buy/i);
  await define(agent, 'Mara');
  assert.equal((await find(agent)).characters.length, 1);
  assert.deepEqual((await who.plan()).storage, { usedBytes: 0, limitBytes: null, reached: null });
});

test('two uploads at once in two workspaces of one account cannot both take the last megabyte', async () => {
  const who = await cloud.person();
  await who.trial();
  const [one, two] = who.agents;
  for (let round = 0; round < 5; round += 1) {
    await holds(one, 1_200_000_000);
    await holds(two, TRIAL - 1_200_000_000 - 1_000_000);
    const bytes = await photo(700_000);
    // The addresses first, so that both files are really on their way together.
    const answers = await Promise.all([one, two].map((agent) => agent.upload(bytes)));
    assert.deepEqual(answers.map((item) => item.status).sort(), [201, 409], `round ${round}`);
    assert.equal(errorCode(answers.find((item) => item.status === 409) ?? assert.fail()), 'storage_full');
    assert.equal((await counted(one)) + (await counted(two)), TRIAL - 300_000);
  }
  assert.equal(await reservations(), 0, 'nothing stays held');
  // To the last byte, and not one more.
  await holds(one, TRIAL - 700_000);
  await holds(two, 0);
  assert.equal((await two.upload(await photo(700_001))).status, 409);
  assert.equal((await two.upload(await photo(700_000))).status, 201);
  assert.deepEqual((await who.plan()).storage, { usedBytes: TRIAL, limitBytes: TRIAL, reached: 100 });
  assert.equal((await who.plan()).uploads, 'storage_full');
});

test('many small files at once: as many as fit, whatever the order', async () => {
  const who = await cloud.person();
  await who.trial();
  await holds(who.agents[0], TRIAL - 350_000);
  const bytes = await photo(100_000);
  const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => (n % 2 ? who.agents[0] : who.agents[1]).upload(bytes)));
  assert.equal(answers.filter((item) => item.status === 201).length, 3);
  assert.ok(answers.every((item) => item.status === 201 || errorCode(item) === 'storage_full'));
  assert.equal((await who.plan()).storage.usedBytes, TRIAL - 50_000);
});

test('one account’s files take nothing from another’s', async () => {
  const [full, other] = [await cloud.person(), await cloud.person()];
  await full.trial();
  await other.trial();
  await holds(full.agents[0], TRIAL);
  assert.equal((await full.agents[1].upload(await photo(20_000))).status, 409);
  assert.equal((await other.agents[0].upload(await photo(20_000))).status, 201);
  assert.equal((await other.plan()).storage.usedBytes, 20_000);
});

test('a file that does not say how large it is stops where the space ends', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent, second] = who.agents;
  const address = await addressFor(agent);
  await holds(second, TRIAL - 100_000);
  const refused = await sendUnannounced(address, await photo(400_000));
  assert.deepEqual([refused.status, errorCode(refused)], [409, 'storage_full']);
  assert.equal(await counted(agent), 0);
  assert.equal(await reservations(), 0);
  assert.equal((await sendUnannounced(await addressFor(agent), await photo(90_000))).status, 201);
  assert.equal(await counted(agent), 90_000);
});

test('when it is full, reading, searching, correcting, exporting and deleting go on, and deleting makes room', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  const { characterId } = await define(agent, 'Mara');
  const saved = await save(agent, 'face.jpg', { characters: [{ characterId, role: 'primary_identity' }] });
  const { referenceId } = saved;
  const size = await counted(agent);
  assert.ok(size > 0);
  await holds(agent, TRIAL);

  const refused = await agent.op('upload_prepare', { fileNames: ['face.jpg'] });
  assert.equal(refused.error.code, 'storage_full');
  assert.match((refused.error as unknown as { message: string }).message, /Everything saved is still there.*library_remove asks them/);
  await ok(agent, 'library_search');
  await ok(agent, 'reference_retrieve', { characters: [{ by: 'id', characterId }], intent: { kind: 'new_scene' } });
  await ok(agent, 'download_prepare', { referenceIds: [referenceId] });
  const { files: [corrected] } = await ok<{ files: { version: number }[] }>(agent, 'reference_correct', { mutationKey: agent.nextKey(), files: [{ referenceId, expectedVersion: saved.version, description: 'At the window' }] });
  await ok(agent, 'library_export');
  await define(agent, 'Ivo');
  assert.equal((await agent.download(referenceId)).status, 200);

  const { approvalUrl } = await ok<Waiting>(agent, 'library_remove', { references: [{ referenceId, expectedVersion: corrected?.version }], mutationKey: agent.nextKey() });
  const press = (method: string, path: string, body?: unknown) => who.browser.request(method, path, body);
  assert.deepEqual((await pressed(press as Browser, approvalUrl)).body, { deleted: true });
  assert.equal(await counted(agent), TRIAL - size, 'given back in the same moment');
  assert.equal((await agent.upload(await readFile(fixture('face.jpg')))).status, 201);
});

test('a file that was refused, broken off or not what it said gives its space back', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  assert.equal((await agent.upload(await photo(30_000), { 'x-content-sha256': '0'.repeat(64) })).status, 422);
  assert.equal((await agent.upload(Buffer.from('no picture at all, only words'))).status, 415);
  cloud.s3.fail((method) => method === 'PUT', { status: 403 });
  assert.equal((await agent.upload(await photo(30_000))).status, 503);
  cloud.s3.fail(() => false);
  assert.equal(await reservations(), 0);
  assert.equal(await counted(agent), 0);
});

test('a file that was let in is kept although the plan ended while it arrived', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  const ended = (): Promise<unknown> => cloud.service.database.query("UPDATE model_me.billing_accounts SET status = 'canceled' WHERE user_id = $1", [who.userId]);
  let resolve: (() => void) | undefined;
  const bytes = await photo(300_000);
  const url = await addressFor(agent);
  const arrived = new Promise<number>((done, reject) => {
    const req = http.request(url, { method: 'PUT', headers: { 'content-type': 'application/octet-stream', 'content-length': bytes.length, 'x-content-sha256': createHash('sha256').update(bytes).digest('hex') } }, (res) => { res.resume(); done(res.statusCode ?? 0); });
    req.on('error', reject);
    req.write(bytes.subarray(0, 100_000));
    resolve = () => { req.end(bytes.subarray(100_000)); };
  });
  await soon(reservations, (count) => count === 1);
  await ended();
  resolve?.();
  assert.equal(await arrived, 201);
  assert.equal((await agent.upload(bytes)).status, 409);
  assert.equal(await counted(agent), 300_000);
});

test('space held by a process that ended comes back by itself', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  const hold = (until: string): Promise<unknown> => cloud.service.database.query(`INSERT INTO model_me.storage_reserved (workspace_id, media_id, bytes, expires_at) VALUES ($1, 'med_gone', ${TRIAL}, now() + interval '${until}') ON CONFLICT (workspace_id, media_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`, [agent.workspaceId]);
  await hold('1 minute');
  assert.equal((await agent.upload(await photo(20_000))).status, 409);
  await hold('-1 second');
  assert.equal((await agent.upload(await photo(20_000))).status, 201, 'not waiting for the cleanup');
  const pool = createPool({ connection: { connectionString: cloud.service.appUrl }, connectionTimeoutMs: 5_000, idleTimeoutMs: 1_000, statementTimeoutMs: 5_000, migrationStatementTimeoutMs: 5_000, poolMax: 1 }, createLogger('info', () => undefined));
  // Somebody else's transaction, which acts for a person, neither sees it nor can delete it. The cleanup acts for nobody.
  const other = await cloud.person();
  assert.deepEqual(await asOwner(pool, other.userId, async (tx) => [(await tx.query('SELECT 1 FROM model_me.storage_reserved')).rowCount, (await tx.query('DELETE FROM model_me.storage_reserved')).rowCount]), [0, 0]);
  assert.equal(await reservations(), 1);
  await sweepReservations(pool);
  await pool.end();
  assert.equal(await reservations(), 0);
});

test('a workspace that is deleted takes its count with it', async () => {
  const who = await cloud.person();
  await who.trial();
  const [one, two] = who.agents;
  await one.upload(await photo(50_000));
  await two.upload(await photo(20_000));
  await cloud.service.database.query('DELETE FROM model_me.workspaces WHERE id = $1', [one.workspaceId]);
  assert.equal((await who.plan()).storage.usedBytes, 20_000);
});

test('the recount works out from the files what was counted wrong, and says numbers only', async () => {
  const who = await cloud.person();
  await who.trial();
  const [one, two] = who.agents;
  await one.upload(await photo(50_000));
  await two.upload(await photo(20_000));
  await holds(one, 7);
  await cloud.service.database.query('DELETE FROM model_me.storage_used WHERE workspace_id = $1', [two.workspaceId]);
  const run = async (): Promise<string> => {
    const lines: string[] = [];
    assert.equal(await runStorageRecount(cloud.service.env, (line) => lines.push(line), createLogger('info', (line) => lines.push(line))), 0);
    return lines.join('');
  };
  assert.match(await run(), /^Counted \d+ workspaces\. Corrected: [1-9]\d*\.$/);
  assert.deepEqual([await counted(one), await counted(two)], [50_000, 20_000]);
  assert.match(await run(), /Corrected: 0\.$/);
  // It asks for the database and for nothing else.
  assert.equal(await runStorageRecount({ APP_DATABASE_URL: cloud.service.env.APP_DATABASE_URL, HOST: '0.0.0.0' }, () => undefined, createLogger('info', () => undefined)), 0);
  const failed: string[] = [];
  assert.equal(await runStorageRecount({ ...cloud.service.env, APP_DATABASE_URL: undefined }, () => undefined, createLogger('info', (line) => failed.push(line))), 1);
  assert.match(failed.join(''), /storage_recount\.config_invalid/);
});

test('a workspace that is deleted while the recount runs is left out, and the others are counted', async () => {
  const [gone, stays] = [await cloud.person(), await cloud.person()];
  await stays.trial();
  await stays.agents[0].upload(await photo(20_000));
  await holds(stays.agents[0], 7);
  const pool = createPool({ connection: { connectionString: cloud.service.appUrl }, connectionTimeoutMs: 5_000, idleTimeoutMs: 1_000, statementTimeoutMs: 5_000, migrationStatementTimeoutMs: 5_000, poolMax: 1 }, createLogger('info', () => undefined));
  const [doomed] = gone.agents;
  // Deleted after the workspaces were listed and before this one is counted.
  // `pool.query` asks for a connection with a callback; a transaction asks for a promise, and only that one is wrapped.
  const plain = pool.connect.bind(pool) as (callback?: unknown) => Promise<pg.PoolClient>;
  let deleted = false;
  const wrapped = async (): Promise<pg.PoolClient> => {
    const client = await plain();
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<pg.QueryResult>;
    client.query = (async (...args: unknown[]) => {
      if (!deleted && String(args[0]).startsWith('INSERT INTO model_me.storage_used') && (args[1] as string[])[0] === doomed.workspaceId) {
        deleted = true;
        await cloud.service.database.query('DELETE FROM model_me.workspaces WHERE id = $1', [doomed.workspaceId]);
      }
      return query(...args);
    }) as typeof client.query;
    return client;
  };
  pool.connect = ((callback?: unknown) => (callback === undefined ? wrapped() : plain(callback))) as typeof pool.connect;
  const { corrected } = await recountStorage(pool);
  await pool.end();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by the query above
  assert.ok(deleted && corrected >= 1);
  assert.equal(await counted(stays.agents[0]), 20_000);
});

const noticesOf = (who: Person) => cloud.stripe.mails.filter((mail) => mail.to[0] === who.email);
/** Sends what is waiting now, as the regular look does. */
const sendWaiting = async (): Promise<string[]> => {
  const lines: string[] = [];
  const logger = createLogger('debug', (line) => lines.push(line));
  const pool = createPool({ connection: { connectionString: cloud.service.appUrl }, connectionTimeoutMs: 5_000, idleTimeoutMs: 1_000, statementTimeoutMs: 5_000, migrationStatementTimeoutMs: 5_000, poolMax: 2 }, logger);
  const { createMailer } = await import('../../src/quota/mail.ts');
  const { limitOf } = await import('../../src/billing/plans.ts');
  await cloud.service.database.query("UPDATE model_me.storage_notices SET next_try_at = now() WHERE mail = 'waiting'");
  const { env } = cloud.stripe;
  await sendNotices({ pool, logger, send: createMailer({ url: env.RESEND_API_URL, key: env.RESEND_API_KEY, from: env.MAIL_FROM }), state: (userId) => createStorage({ pool, limitOf }).state(userId), planPage: 'https://www.model-me.test/plan' });
  await pool.end();
  return lines;
};
const noted = (who: Person) => cloud.service.database.query<{ percent: number; mail: string }>('SELECT percent, mail FROM model_me.storage_notices WHERE user_id = $1 ORDER BY percent', [who.userId]);

test('at 80 and at 95 percent the person is told once each, by mail and on the page', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  await holds(agent, TRIAL * 0.8 - 30_000);
  await agent.upload(await photo(20_000));
  await sendWaiting();
  assert.deepEqual([noticesOf(who).length, (await who.plan()).storage.reached], [0, null]);

  await agent.upload(await photo(20_000));
  await soon(() => noted(who), (rows) => rows.length === 1);
  await Promise.all([sendWaiting(), sendWaiting()]);
  const [first] = noticesOf(who);
  assert.equal(noticesOf(who).length, 1);
  assert.equal(first?.subject, 'Your Model Me storage is 80% full');
  assert.match(first.text, /uses 1\.6 GB of 2 GB, counted over all your workspaces/);
  assert.match(first.text, /new uploads pause\. Everything you saved stays/);
  assert.match(first.text, /https:\/\/www\.model-me\.test\/plan/);
  assert.doesNotMatch(first.text, /upgrade|bigger plan/i);
  assert.equal((await who.plan()).storage.reached, 80);

  // Below and above again: said already.
  await holds(agent, 1_000);
  await holds(agent, TRIAL * 0.85);
  await agent.upload(await photo(20_000));
  await sendWaiting();
  assert.equal(noticesOf(who).length, 1);

  await holds(agent, TRIAL * 0.95);
  await agent.upload(await photo(20_000));
  await soon(() => noted(who), (rows) => rows.length === 2);
  await sendWaiting();
  await sendWaiting();
  assert.deepEqual(noticesOf(who).map((mail) => mail.subject), ['Your Model Me storage is 80% full', 'Your Model Me storage is 95% full']);
  assert.equal((await who.plan()).storage.reached, 95);
});

test('from below 80 to above 95 at once is one mail', async () => {
  const who = await cloud.person();
  await who.trial();
  await holds(who.agents[0], TRIAL * 0.96);
  await who.agents[1].upload(await photo(20_000));
  await soon(() => noted(who), (rows) => rows.length === 2);
  await sendWaiting();
  assert.deepEqual(noticesOf(who).map((mail) => mail.subject), ['Your Model Me storage is 95% full']);
});

test('a mail that cannot be sent disturbs nothing, is tried again, arrives once and is given up after a day', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  cloud.stripe.state.mail = 'down';
  await holds(agent, TRIAL * 0.8);
  assert.equal((await agent.upload(await photo(20_000))).status, 201);
  await soon(() => noted(who), (rows) => rows.length === 1);
  const lines = await sendWaiting();
  assert.match(lines.join(''), /"event":"storage\.notice_not_sent".*"reason":"mail_refused"/);
  assert.doesNotMatch(lines.join(''), /canary-mail-text|person-\d/);
  assert.equal((await agent.upload(await photo(20_000))).status, 201);
  assert.deepEqual(await noted(who), [{ percent: 80, mail: 'waiting' }]);
  cloud.stripe.state.mail = 'up';
  await sendWaiting();
  assert.equal(noticesOf(who).length, 1);
  // Sent, but the answer was lost: the same key again, and still one mail.
  await cloud.service.database.query("UPDATE model_me.storage_notices SET mail = 'waiting' WHERE user_id = $1", [who.userId]);
  await sendWaiting();
  assert.equal(noticesOf(who).length, 1);

  await cloud.service.database.query("UPDATE model_me.storage_notices SET mail = 'waiting', first_try_at = now() - interval '24 hours' WHERE user_id = $1", [who.userId]);
  assert.match((await sendWaiting()).join(''), /storage\.notice_given_up/);
  assert.deepEqual(await noted(who), [{ percent: 80, mail: 'gave_up' }]);
});

test('a notice that is no longer true when its turn comes is not sent, and can be sent later', async () => {
  const who = await cloud.person();
  await who.trial();
  await holds(who.agents[0], TRIAL * 0.8);
  await who.agents[0].upload(await photo(20_000));
  await soon(() => noted(who), (rows) => rows.length === 1);
  await holds(who.agents[0], 20_000);
  await sendWaiting();
  assert.deepEqual([noticesOf(who).length, await noted(who)], [0, []]);
});

test('after a jump over 95 percent that was taken back before the mail, the one for 80 is still sent, once', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  const jump = async (): Promise<void> => {
    await holds(agent, TRIAL * 0.96);
    await agent.upload(await photo(20_000));
    await soon(() => noted(who), (rows) => rows.length === 2);
  };
  // Down to nothing: neither was said, and both can be said later.
  await jump();
  await holds(agent, 20_000);
  await sendWaiting();
  assert.deepEqual([noticesOf(who).length, await noted(who)], [0, []]);
  // Down to 85 percent.
  await jump();
  await holds(agent, TRIAL * 0.85);
  await sendWaiting();
  assert.deepEqual(await noted(who), [{ percent: 80, mail: 'waiting' }]);
  await sendWaiting();
  await sendWaiting();
  assert.deepEqual(noticesOf(who).map((mail) => mail.subject), ['Your Model Me storage is 80% full']);
});

test('a notice lost with the process is written down by the regular look, right after a start', async () => {
  const who = await cloud.person();
  await who.trial();
  // As if the upload had been the last thing the process did.
  await holds(who.agents[0], TRIAL * 0.9);
  assert.deepEqual(await noted(who), []);
  const config = loadConfig(cloud.service.env);
  config.http.port = 0;
  const beside = await startRuntime(config, createLogger('info', () => undefined));
  try {
    await soon(() => noticesOf(who), (mails) => mails.length === 1);
  } finally {
    await beside.stop();
  }
  assert.deepEqual(await noted(who), [{ percent: 80, mail: 'sent' }]);
  // Told already, so looking again says nothing.
  const pool = createPool(config.database, createLogger('info', () => undefined));
  await noteMissed(pool, [who.userId], () => Promise.resolve({ usedBytes: TRIAL * 0.9, limitBytes: TRIAL }), new AbortController().signal);
  await pool.end();
  assert.equal((await noted(who)).length, 1);
});

test('the shape other parts of the service ask', async () => {
  const who = await cloud.person();
  const pool = createPool({ connection: { connectionString: cloud.service.appUrl }, connectionTimeoutMs: 5_000, idleTimeoutMs: 1_000, statementTimeoutMs: 5_000, migrationStatementTimeoutMs: 5_000, poolMax: 2 }, createLogger('info', () => undefined));
  const { limitOf } = await import('../../src/billing/plans.ts');
  const storage = createStorage({ pool, limitOf });
  assert.deepEqual(await storage.canUpload(who.userId, 1), { ok: false, reason: 'no_plan' });
  await who.trial();
  assert.deepEqual(await storage.canUpload(who.userId, TRIAL), { ok: true });
  assert.deepEqual(await storage.canUpload(who.userId, TRIAL + 1), { ok: false, reason: 'storage_full' });
  assert.equal(await asOwner(pool, who.userId, limitOf), TRIAL);
  await pool.end();
});
