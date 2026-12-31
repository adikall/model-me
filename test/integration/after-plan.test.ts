import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { after, afterEach, before, test } from 'node:test';
import pg from 'pg';
import sharp from 'sharp';
import { blockAccount, unblockAccount } from '../../src/auth/blocks.ts';
import { createRemovalOutbox } from '../../src/backup/outbox.ts';
import { openStore } from '../../src/backup/place.ts';
import { createAfterPlan } from '../../src/billing/after-plan.ts';
import { createPlans } from '../../src/billing/plans.ts';
import { createStripe } from '../../src/billing/stripe.ts';
import type { Stripe } from '../../src/billing/stripe.ts';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import type { MediaStore } from '../../src/media/store.ts';
import { createMailer } from '../../src/quota/mail.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, find, ok, save, shoot } from '../support/asking.ts';
import { command, create, emptyTarget, logOf, serve } from '../support/backups.ts';
import type { Backups } from '../support/backups.ts';
import { AGREED, errorIn, idOf, inOrder, mentions, OPEN_ENV, personOf, press, shownTo, somebodyAt, writesOf } from '../support/closing.ts';
import type { Somebody } from '../support/closing.ts';
import { at, drop } from '../support/board-files.ts';
import { googlePerson } from '../support/fake-providers.ts';
import { visitorTo } from '../support/visitor.ts';
import { soon, startCloud } from '../support/cloud.ts';
import type { Cloud, PlanAnswer } from '../support/cloud.ts';
import type { FakeSubscription } from '../support/fake-stripe.ts';
import { startFakeS3 } from '../support/fake-s3.ts';
import type { TestService } from '../support/library.ts';
import { mortal } from '../support/mortal.ts';

/** Files 30 days after a trial or plan ended (decision 0032). Days pass by moving everything that is written down into the past. */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let cloud: Cloud;
let service: TestService;
let place: Backups;
let pool: pg.Pool;
before(async () => {
  cloud = await startCloud({ ...OPEN_ENV, DELETE_AFTER_PLAN: 'on' });
  ({ service } = cloud);
  place = cloud.backups ?? assert.fail('no backups');
  // The clock of the database, which a test can set wrong. Every new connection finds these functions before PostgreSQL's own.
  await service.database.query(`CREATE SCHEMA clock; CREATE TABLE clock.off (by interval NOT NULL); INSERT INTO clock.off VALUES ('0');
    CREATE FUNCTION clock.now() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT pg_catalog.now() + by FROM clock.off';
    CREATE FUNCTION clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT pg_catalog.clock_timestamp() + by FROM clock.off';
    GRANT USAGE ON SCHEMA clock TO PUBLIC; GRANT SELECT ON clock.off TO PUBLIC;
    DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET search_path = clock, pg_catalog, public', current_database()); END $$`);
  pool = new pg.Pool({ connectionString: service.appUrl, max: 4 });
});
afterEach(async () => {
  Object.assign(cloud.stripe.state, { mode: 'up', mail: 'up', dated: true, unlisted: new Set(), before: undefined, after: undefined, refuse: undefined });
  cloud.stripe.letGo();
  cloud.s3.recover();
  await service.database.query("UPDATE clock.off SET by = '0'");
  // Nobody of one test is looked at in another.
  await service.database.query('DELETE FROM model_me.file_countdowns');
});
after(async () => { await pool.end(); await cloud.stop(); });

interface Answer extends PlanAnswer { afterPlan?: { keepDays: number; files: { state: string; at: string } | null } }
type Known = Somebody & { userId: string; plan: FakeSubscription };
const settings = () => loadConfig(service.env);
type Point = <T>(work: () => Promise<T>) => Promise<T>;
/** What the service puts together for this, on any pool, with a place to put something between two steps. */
function worker(on: pg.Pool = pool, point: Point = (work) => work(), now?: () => number, asks: (stripe: Stripe) => Stripe = (stripe) => stripe) {
  const lines: string[] = [];
  const logger = createLogger('info', (line) => lines.push(line));
  const { cloud: config, media } = settings();
  if (!config || media.store.kind !== 's3') return assert.fail('not cloud');
  const files: MediaStore = openStore(media.store);
  const log = logOf(place, service);
  const send = createMailer(config.mail);
  const plans = createPlans({ pool: on, logger, stripe: asks(createStripe(config.stripe)), prices: config.stripe.prices, automaticTax: false, site: 'https://www.model-me.test', deleteAfterPlan: true });
  const afterPlan = createAfterPlan({
    pool: on, logger, plans, site: 'https://www.model-me.test', taxAdded: false, now,
    store: { remove: (workspaceId, mediaId) => point(() => files.remove(workspaceId, mediaId)) },
    removals: createRemovalOutbox({ pool: on, logger, log: { record: (entry) => point(() => log.record(entry)) } }),
    send: (mail) => point(() => send(mail)),
  });
  return { plans, lines, look: () => afterPlan.look(new AbortController().signal) };
}
const planOf = async ({ browser }: Pick<Somebody, 'browser'>): Promise<Answer> => (await browser.request('GET', '/v1/account/plan')).body as unknown as Answer;
const start = async (one: Pick<Somebody, 'browser'>) => one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: (await planOf(one)).offer?.trialEndsAt ?? null });
const pageOf = async (one: Pick<Somebody, 'browser'>): Promise<string> => { const answer = await start(one); assert.equal(answer.status, 200, JSON.stringify(answer.body)); return answer.body.url as string; };
const read = (one: Known): Promise<unknown> => worker().plans.sync(one.plan.customer);
/** Somebody in a trial, with a character, a scene, a project and two files, one of them the main file of the character. */
async function customer(): Promise<Known> {
  const one = await somebodyAt(service, cloud.providers);
  const known = { ...one, userId: await idOf(service, one.email), plan: cloud.stripe.pay(await pageOf(one)) };
  await read(known);
  const { characterId } = await define(one.agent, 'Marlene Quist');
  const { sceneId } = await shoot(one.agent, 'Harbour at dawn');
  const face = await save(one.agent, 'face.jpg', { characters: [{ characterId, role: 'primary_identity', main: true }], description: 'portrait with the red scarf' });
  const side = await save(one.agent, 'side.png', { sceneId });
  await ok(one.agent, 'project_update', { mutationKey: one.agent.nextKey(), name: 'Winter campaign', create: true, add: [face.referenceId, side.referenceId] });
  // The small copies belong to it, and nothing here is about when they are made.
  await soon(async () => (await service.database.query("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND picture = 'not_yet'", [one.workspaceId])).length === 0);
  return known;
}
const end = (one: Known): void => { Object.assign(one.plan, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) }); };
const ended = async (): Promise<Known> => { const one = await customer(); end(one); await read(one); return one; };
/** This much time goes by for this person: everything that is written down is that much older. */
async function pass(one: Pick<Known, 'userId' | 'plan'>, days: number): Promise<void> {
  const by = `${days * 24} hours`;
  if (one.plan.ended_at !== null) one.plan.ended_at -= days * 86_400;
  const all = (columns: string[]): string => columns.map((name) => `${name} = ${name} - $2::interval`).join(', ');
  await service.database.query(`UPDATE model_me.file_countdowns SET ${all(['ended_at', 'delete_at', 'held_until', 'erasing_at', 'finished_at'])} WHERE user_id = $1`, [one.userId, by]);
  await service.database.query(`UPDATE model_me.countdown_mails SET ${all(['says', 'first_try_at', 'next_try_at', 'accepted_at'])} WHERE user_id = $1`, [one.userId, by]);
  await inOwner(one.userId, `UPDATE model_me.billing_accounts SET access_ended_at = access_ended_at - '${by}'::interval WHERE user_id = '${one.userId}'`);
}
async function inOwner(userId: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: service.database.connectionString });
  await client.connect();
  try { await client.query("SELECT set_config('model_me.owner_id', $1, false)", [userId]); await client.query(sql); } finally { await client.end(); }
}
interface Row { delete_at: Date; ended_at: Date; erasing: boolean; finished: boolean }
const rowOf = async (one: Pick<Known, 'userId'>, of: Pick<TestService, 'database'> = service): Promise<Row | undefined> =>
  (await of.database.query<Row>('SELECT delete_at, ended_at, erasing_at IS NOT NULL AS erasing, finished_at IS NOT NULL AS finished FROM model_me.file_countdowns WHERE user_id = $1', [one.userId]))[0];
interface Board { files: { referenceId: string; version: number; characters: { characterId: string; main?: true }[]; projectIds: string[] }[]; characters: { characterId: string }[]; projects: { projectId: string; name: string }[]; afterPlan?: Answer['afterPlan'] }
const boardOf = async (one: Pick<Known, 'browser' | 'workspaceId'>): Promise<Board> => (await one.browser.request('GET', `/v1/workspaces/board?workspaceId=${one.workspaceId}`)).body as unknown as Board;
const board = (who: Pick<Known, 'browser' | 'workspaceId'>, path: string, body: object) => who.browser.request('POST', `/v1/workspaces/${path}`, { workspaceId: who.workspaceId, ...body });
const mailsTo = (one: Pick<Known, 'email'>) => cloud.stripe.mails.filter((mail) => mail.to[0] === one.email);
const COUNTED = ['characters', 'scenes', 'refs', 'media', 'projects', 'project_refs'] as const;
/** How much there is in their workspace: characters, scenes, files, projects and what is in them, and of how many files something is stored, be it only a small copy. */
const left = async (one: Pick<Known, 'workspaceId'>, of: Pick<TestService, 'database'> = service): Promise<number[]> => {
  const counts: number[] = [];
  for (const table of COUNTED) counts.push((await of.database.query(`SELECT 1 FROM model_me.${table} WHERE workspace_id = $1`, [one.workspaceId])).length);
  return [...counts, new Set([...cloud.s3.objects.keys()].filter((key) => key.includes(one.workspaceId)).map((key) => key.replace(/\.(tiny|small|large)$/, ''))).size];
};
const ALL = [1, 1, 2, 2, 1, 2, 2];
const NONE = [0, 0, 0, 0, 0, 0, 0];
/** Up to the moment the days are over, with both mails accepted. */
async function due(): Promise<Known> {
  const one = await ended();
  const { look } = worker();
  await look();
  await pass(one, 22.8);
  await look();
  await pass(one, 7.3);
  assert.equal(mailsTo(one).length, 2);
  return one;
}
/** What was written down for the removal log. The rows stay for a day after the log has them. */
const notedOf = (one: Pick<Known, 'workspaceId'>) =>
  service.database.query<{ records: string[]; media: string[]; logged: boolean }>('SELECT record_ids AS records, media_ids AS media, logged_at IS NOT NULL AS logged FROM model_me.removal_outbox WHERE workspace_id = $1', [one.workspaceId]);
const letGo = () => service.database.query('UPDATE model_me.file_countdowns SET held_until = NULL WHERE finished_at IS NULL');
/** The command itself asks Stripe at once. Here it leaves that to the service, unless a test wants it. */
const LEFT_TO_THE_SERVICE = [() => Promise.resolve()] as const;
async function admin(args: string[], env = service.env, endPlan: readonly [] | typeof LEFT_TO_THE_SERVICE = LEFT_TO_THE_SERVICE): Promise<string> {
  const lines: string[] = [];
  assert.equal(await runAccountCommand(args, env, (line) => lines.push(line), createLogger('info', () => undefined), ...endPlan), 0, lines.join('\n'));
  return lines.join('\n');
}

test('the whole way: two mails with the date, everything goes on meanwhile, and after 30 days the files are gone and the account is there, empty', { timeout: 60_000 }, async () => {
  const one = await customer();
  assert.deepEqual((await planOf(one)).afterPlan, { keepDays: 30, files: null });
  // Cancelled and still running: the end is what counts.
  Object.assign(one.plan, { cancel_at_period_end: true });
  await read(one);
  assert.equal(await rowOf(one), undefined);
  end(one);
  await read(one);
  const row = await rowOf(one) ?? assert.fail('no countdown');
  assert.equal(row.ended_at.getTime(), (one.plan.ended_at ?? 0) * 1_000);
  const kept = row.delete_at.getTime() - row.ended_at.getTime() - 30 * DAY;
  assert.ok(kept >= 0 && kept <= 60_000, String(kept));
  assert.deepEqual((await planOf(one)).afterPlan, { keepDays: 30, files: { state: 'kept', at: row.delete_at.toISOString() } });

  const { look, lines } = worker();
  await look();
  await look();
  const [begun, ...more] = mailsTo(one);
  assert.equal(more.length, 0);
  assert.match(begun?.subject ?? '', /^Your Model Me files are kept until [A-Z][a-z]+ \d+, 20\d\d$/);
  for (const part of ['https://www.model-me.test/account', 'Get a copy', 'https://www.model-me.test/plan', '$29 every month or $276 every year', 'deleted for good', 'one more mail', ' UTC']) assert.ok(begun?.text.includes(part), part);
  await pass(one, 15);
  await look();
  assert.equal(mailsTo(one).length, 1);

  // Meanwhile all but new files goes on.
  assert.equal((await find(one.agent)).references.length, 2);
  await ok(one.agent, 'library_export');
  assert.equal((await one.agent.op('upload_prepare', { fileNames: ['new.jpg'] })).error.code, 'no_plan');

  await pass(one, 7.8);
  await look();
  const week = mailsTo(one)[1];
  assert.match(week?.subject ?? '', /^Your Model Me files will be deleted on /);
  assert.match(week?.text ?? '', /last mail before the deletion/);
  assert.doesNotMatch(week?.text ?? '', /another date/);
  await pass(one, 7.1);
  await look();
  assert.deepEqual(await left(one), ALL, 'a few hours before the 30 days');
  await pass(one, 0.2);
  await look();
  assert.deepEqual(await left(one), NONE, lines.join(''));
  assert.deepEqual(await mentions(service.database, ['marlene', 'harbour', 'winter', 'scarf', 'face.jpg', 'side.png']), []);
  assert.deepEqual([(await one.browser.session()).workspaces.length, (await one.agent.op('library_search')).status], [1, 200]);
  const entries = [...(await logOf(place, service).readAll()).values()].filter((entry) => entry.workspaceId === one.workspaceId);
  assert.deepEqual([entries.flatMap((entry) => entry.recordIds).length, entries.flatMap((entry) => entry.mediaIds).length, entries.some((entry) => entry.wholeWorkspace)], [5, 2, false]);
  assert.match(lines.join(''), /billing\.files_deleted/);

  // Whoever still has the page from before is not sold a plan for files that are gone. The library page says it and does not count as that page.
  assert.equal((await boardOf(one)).afterPlan?.files?.state, 'deleted');
  const early = await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null });
  assert.equal(errorIn(early), 'offer_changed');
  assert.equal((await planOf(one)).afterPlan?.files?.state, 'deleted');
  // It stays finished, also when Stripe is read again and a character is made.
  await define(one.agent, 'Somebody new');
  await read(one);
  await look();
  assert.equal((await rowOf(one))?.finished, true);
  assert.equal(mailsTo(one).length, 2);
  one.plan = cloud.stripe.pay(await pageOf(one));
  await read(one);
  assert.equal(await rowOf(one), undefined);
  end(one);
  await read(one);
  assert.ok(((await rowOf(one))?.delete_at.getTime() ?? 0) > Date.now() + 29 * DAY, 'a later end, 30 days of its own');
});

test('a plan ends the countdown completely, at any time; one that never had a trial, or is empty, has none', async () => {
  const one = await ended();
  await worker().look();
  await pass(one, 26);
  const plan = cloud.stripe.pay(await pageOf(one));
  await read(one);
  assert.equal(await rowOf(one), undefined);
  assert.deepEqual((await planOf(one)).afterPlan?.files, null);
  await worker().look();
  assert.deepEqual([mailsTo(one).length, await left(one)], [1, ALL]);
  Object.assign(plan, { status: 'unpaid' });
  await read(one);
  assert.equal(await rowOf(one), undefined, 'Stripe holds it, so it has not ended');
  Object.assign(plan, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  await read(one);
  const again = await rowOf(one) ?? assert.fail('none');
  assert.ok(again.delete_at.getTime() > Date.now() + 30 * DAY - 60_000);

  // A first payment that failed and nothing before it: no trial, no plan, no countdown.
  const never = await somebodyAt(service, cloud.providers);
  const known = { ...never, userId: await idOf(service, never.email), plan: cloud.stripe.pay(await pageOf(never), 'processing') };
  await define(never.agent, 'Kept');
  Object.assign(known.plan, { status: 'incomplete_expired', ended_at: 5, trial_start: null, trial_end: null });
  await read(known);
  assert.equal(await rowOf(known), undefined);
  // A project without a file is something as well: it has a name.
  const named = await somebodyAt(service, cloud.providers);
  const only = { ...named, userId: await idOf(service, named.email), plan: cloud.stripe.pay(await pageOf(named)) };
  await ok(named.agent, 'project_update', { mutationKey: named.agent.nextKey(), name: 'Only a name', create: true });
  end(only);
  await read(only);
  assert.ok(await rowOf(only));
  // Nothing there, nothing to warn about. Also when they delete it themselves in between.
  const empty = await somebodyAt(service, cloud.providers);
  const nothing = { ...empty, userId: await idOf(service, empty.email), plan: cloud.stripe.pay(await pageOf(empty)) };
  end(nothing);
  await read(nothing);
  assert.equal(await rowOf(nothing), undefined);
  await service.database.query('DELETE FROM model_me.refs WHERE workspace_id = $1', [one.workspaceId]);
  for (const table of ['media', 'characters', 'scenes', 'projects']) await service.database.query(`DELETE FROM model_me.${table} WHERE workspace_id = $1`, [one.workspaceId]);
  await worker().look();
  assert.deepEqual([await rowOf(one), mailsTo(one).length], [undefined, 1]);
});

test('a blocked account has no countdown and nothing on the board: the files wait for the operator, and after the block is lifted the library is back and all 30 days begin anew', async () => {
  const [one, midway] = [await due(), await ended()];
  const before = await boardOf(one);
  assert.deepEqual([before.files.length, before.projects.map((project) => project.name), before.files.filter((file) => file.characters.some((who) => who.main)).length, before.afterPlan], [2, ['Winter campaign'], 1, undefined]);
  const views = [`/v1/workspaces/board?workspaceId=${one.workspaceId}`, ...['tiny', 'original'].map((what) => at(one.workspaceId, before.files[0]?.referenceId ?? '', what)), '/v1/account/plan'];
  const client = new pg.Client({ connectionString: service.appUrl });
  await client.connect();
  await blockAccount(client, one.email, 'legal_order');
  await blockAccount(client, midway.email, 'legal_order');
  await read(one);
  await read(midway);
  await worker().look();
  assert.deepEqual([await rowOf(one), await rowOf(midway), await left(one)], [undefined, undefined, ALL]);
  assert.match(await admin(['countdowns']), new RegExp(`no date .*blocked: kept until the operator decides {2}${one.email}`));
  for (const path of views) assert.equal((await one.browser.request('GET', path)).status, 401, path);
  assert.equal((await board(one, 'projects', { name: 'No' })).status, 401);
  await unblockAccount(client, one.email);
  await client.end();
  await read(one);
  cloud.providers.people.google = googlePerson(one.email);
  assert.equal(await one.browser.signIn('google', 'approve', AGREED), '/library');
  assert.deepEqual(await boardOf(one), before, 'the same library, to the last mark');
  const { uploads, plan } = await planOf(one);
  assert.deepEqual([uploads, plan?.state], ['no_plan', 'ended'], 'without the plan');
  assert.ok(((await rowOf(one))?.delete_at.getTime() ?? 0) > Date.now() + 30 * DAY - 60_000);
  await worker().look();
  assert.deepEqual(await left(one), ALL);
});

test('while mail fails nothing is deleted and the date moves, and the mail that arrives in the end names the day that counts', async () => {
  const one = await ended();
  await worker().look();
  await pass(one, 22.8);
  cloud.stripe.state.mail = 'down';
  const { look, lines } = worker();
  await look();
  assert.match(lines.join(''), /countdown_mail_not_sent.*"mail":"week","attempts":1.*mail_refused/);
  await pass(one, 7.5);
  await look();
  assert.deepEqual(await left(one), ALL);
  const moved = await rowOf(one) ?? assert.fail('none');
  assert.ok(moved.delete_at.getTime() >= Date.now() + 7 * DAY + 5 * HOUR);
  cloud.stripe.state.mail = 'up';
  await pass(one, 0.05);
  await look();
  const mail = mailsTo(one).at(-1) ?? assert.fail('no mail');
  const { delete_at: counts } = await rowOf(one) ?? assert.fail('none');
  assert.ok(mail.text.includes(`is kept until ${counts.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })} UTC`), 'the day that is written down');
  assert.match(mail.text, /An earlier mail named another date\. The one in this mail counts\./);
  await pass(one, 6.9);
  await look();
  assert.deepEqual(await left(one), ALL);
  await pass(one, 0.5);
  await look();
  assert.deepEqual(await left(one), NONE);
});

test('a mail that was accepted without the answer arriving, and a day of trying: never deleted without seven days between the answer and the day', async () => {
  const one = await ended();
  await pass(one, 22.8);
  // Accepted, and the answer is lost: the same mail goes again, and arrives once.
  let lost = true;
  const { look } = worker(pool, async (work) => { const result = await work(); if (lost) { lost = false; throw new Error('lost'); } return result; });
  await look();
  assert.equal(mailsTo(one).length, 1);
  await service.database.query('UPDATE model_me.countdown_mails SET next_try_at = now()');
  await look();
  assert.equal(mailsTo(one).length, 1);
  const [state] = await service.database.query<{ ok: boolean; moved: boolean }>("SELECT accepted_at IS NOT NULL AS ok, moved FROM model_me.countdown_mails WHERE user_id = $1 AND kind = 'week'", [one.userId]);
  assert.deepEqual(state, { ok: true, moved: false });
  // Accepted only six days before, however that came to be: warned again, and deleted on another day.
  await service.database.query("UPDATE model_me.countdown_mails SET accepted_at = says - interval '6 days' WHERE user_id = $1 AND kind = 'week'", [one.userId]);
  await pass(one, 7.4);
  await look();
  assert.deepEqual([await left(one), mailsTo(one).length], [ALL, 2]);
  assert.ok(((await rowOf(one))?.delete_at.getTime() ?? 0) > Date.now() + 7 * DAY);
});

test('switched off for a long time after the last mail: whoever was warned long ago is warned again first', async () => {
  const one = await due();
  await pass(one, 40);
  await worker().look();
  assert.deepEqual([await left(one), mailsTo(one).length], [ALL, 3]);
  // Ended long before anybody counted: all of the days from now on.
  const late = await customer();
  Object.assign(late.plan, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) - 200 * 86_400 });
  await read(late);
  assert.ok(((await rowOf(late))?.delete_at.getTime() ?? 0) > Date.now() + 30 * DAY - 60_000);
});

test('directly before deleting, every answer but a clear one means that nothing is deleted', { timeout: 60_000 }, async () => {
  const one = await due();
  const { stripe } = cloud;
  const waits = async (why: string, prepare: () => unknown, back: () => unknown): Promise<void> => {
    await letGo();
    await prepare();
    await worker().look();
    assert.deepEqual(await left(one), ALL, why);
    await back();
  };
  const up = (): void => { Object.assign(stripe.state, { mode: 'up', before: undefined, after: undefined, refuse: undefined }); };
  await waits('Stripe is away', () => { stripe.state.mode = 'down'; }, up);
  await waits('nonsense', () => { stripe.state.mode = 'garbled'; }, up);
  await waits('away in the middle', () => { stripe.state.before = (path) => { if (path === '/v1/subscriptions') stripe.state.mode = 'down'; }; }, up);
  // Another key at Stripe, or another account there: nobody is known. That is no answer about this person.
  await waits('nobody is known there', () => { stripe.state.refuse = (_method, path) => (path === '/v1/subscriptions' ? { status: 400, code: 'resource_missing' } : undefined); }, up);
  const all = new Map(stripe.subscriptions);
  await waits('no subscription is said', () => { stripe.subscriptions.clear(); }, () => { for (const [id, item] of all) stripe.subscriptions.set(id, item); });
  await read(one);
  const page = await pageOf(one);
  await waits('a page is open where somebody may be paying', () => undefined, () => undefined);
  const paying = stripe.pay(page, 'processing');
  await waits('a first payment is being processed', () => undefined, () => undefined);
  assert.equal((await rowOf(one))?.erasing, false);
  assert.match(await admin(['countdowns']), new RegExp(`waits: a first payment is being processed {2}${one.email}`));
  Object.assign(paying, { status: 'incomplete_expired', ended_at: Math.floor(Date.now() / 1_000) });
  // Something is heard after Stripe was read.
  await waits('a message came', () => { stripe.state.after = async (path) => { if (path === '/v1/subscriptions') await service.database.query("UPDATE model_me.billing_customers SET check_at = now() - interval '1 second', turn = turn + 1 WHERE user_id = $1", [one.userId]); }; }, up);
  await waits('restored, and Stripe not read', () => inOwner(one.userId, `UPDATE model_me.billing_accounts SET restored_at = now() WHERE user_id = '${one.userId}'`).then(() => { stripe.state.mode = 'down'; }), up);
  await letGo();
  await read(one);
  await worker().look();
  assert.deepEqual(await left(one), NONE, 'and then it goes on');
});

test('a clock two days off, of the database, of this computer, or of both: no mail and no deletion', async () => {
  const one = await ended();
  await worker().look();
  await pass(one, 22);
  const off = (by: string) => service.database.query('UPDATE clock.off SET by = $1', [by]);
  await off('2 days');
  const first = worker();
  await first.look();
  assert.match(first.lines.join(''), /"level":"error","event":"billing\.clocks_differ"/);
  assert.equal(mailsTo(one).length, 1);
  await off('0');
  await worker(pool, undefined, () => Date.now() + 2 * DAY).look();
  assert.equal(mailsTo(one).length, 1);
  await pass(one, 0.8);
  await worker().look();
  assert.equal(mailsTo(one).length, 2);
  await pass(one, 5.5);
  await off('2 days');
  await worker().look();
  assert.deepEqual(await left(one), ALL);
  // Both ahead, and the mail and the day look long past. Stripe says what time it is.
  const real = Date.now;
  Date.now = () => real() + 2 * DAY;
  const both = worker(pool, undefined, Date.now);
  try { await both.look(); } finally { Date.now = real; }
  assert.match(both.lines.join(''), /billing\.clocks_differ/);
  assert.deepEqual(await left(one), ALL);
});

test('the storage or the place of the backups goes away in the middle: it is finished only once both have answered', async () => {
  const one = await due();
  cloud.s3.fail((method) => method === 'DELETE');
  await worker().look();
  assert.deepEqual([await left(one), (await rowOf(one))?.finished, (await planOf(one)).afterPlan?.files?.state], [[0, 0, 0, 0, 0, 0, 2], false, 'being_deleted']);
  assert.deepEqual((await boardOf(one)).afterPlan, (await planOf(one)).afterPlan, 'the board says what the plan page says');
  assert.equal(errorIn(await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null })), 'rate_limited');
  cloud.s3.recover();
  await letGo();
  await worker().look();
  assert.deepEqual([await left(one), (await rowOf(one))?.finished], [NONE, true]);

  const two = await due();
  await rename(place.root, `${place.root}.away`);
  try {
    await worker().look();
    assert.deepEqual([await left(two), (await rowOf(two))?.finished], [NONE, false]);
    assert.deepEqual([(await boardOf(two)).afterPlan?.files?.state, (await boardOf(two)).files.length], ['being_deleted', 0], 'gone here, and not finished while the log does not have it');
  } finally {
    await rename(`${place.root}.away`, place.root);
  }
  await letGo();
  await worker().look();
  assert.equal((await rowOf(two))?.finished, true);
  assert.equal((await notedOf(two)).every((entry) => entry.logged), true);
});

test('whoever chooses a plan in the very moment of the deletion: either the plan is first and nothing goes, or it is told that the files are gone', async () => {
  // The plan is being started first.
  const one = await due();
  await planOf(one);
  const [started] = await inOrder(service.database, personOf(one.userId), () => one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null }), () => worker().look());
  assert.equal(started.status, 200);
  assert.deepEqual(await left(one), ALL);
  await letGo();
  let paid: FakeSubscription | undefined;
  // Paid on the page while the deletion asks whether one is open.
  cloud.stripe.state.before = (path) => { if (path === '/v1/checkout/sessions') paid ??= cloud.stripe.pay(started.body.url as string); };
  await worker().look();
  assert.equal(paid?.status, 'active');
  assert.deepEqual([await left(one), await rowOf(one)], [ALL, undefined]);

  // The deletion is first.
  const two = await due();
  await planOf(two);
  let during: { status: number; body: Record<string, unknown> } | undefined;
  cloud.stripe.state.before = async (path) => { if (path === '/v1/subscriptions') during ??= await two.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null }); };
  await worker().look();
  assert.equal(errorIn(during ?? assert.fail('nobody tried')), 'rate_limited');
  assert.deepEqual(await left(two), NONE);
  assert.equal(errorIn(await two.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null })), 'offer_changed');

  // Between two pieces somebody makes a plan by hand, blocks the account, or the person closes it: the rest stays.
  for (const [what, act] of [
    ['a plan', async (who: Known) => { cloud.stripe.subscriptions.set(`sub_${who.userId}`, { ...who.plan, id: `sub_${who.userId}`, status: 'active', ended_at: null }); await read(who); }],
    ['a block', async (who: Known) => { const client = await pool.connect(); try { await blockAccount(client, who.email, 'other'); } finally { client.release(); } }],
    ['a closing', async (who: Known) => { assert.equal((await press(who.browser, (await shownTo(who.browser)).seen)).status, 200); }],
  ] as const) {
    const who = await due();
    let done = false;
    await worker(pool, async (work) => { if (!done) { done = true; await act(who); } return work(); }).look();
    assert.equal(done, true);
    const [characters, scenes] = await left(who);
    if (what === 'a closing') assert.equal((await service.database.query('SELECT 1 FROM model_me.workspaces WHERE id = $1', [who.workspaceId])).length, 0);
    else assert.deepEqual([characters, scenes, await rowOf(who)], [1, 1, undefined], what);
  }
});

/** What else can happen at that moment, each with what stands afterwards. */
const RIVALS: Record<string, (who: Known) => Promise<unknown>> = {
  'a plan is started': (who) => who.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null }),
  'a block': async (who) => { const client = await pool.connect(); try { return await blockAccount(client, who.email, 'other'); } finally { client.release(); } },
  'a closing': async (who) => press(who.browser, (await shownTo(who.browser)).seen),
  'a project made on the board': (who) => board(who, 'projects', { name: 'Late' }),
  'Stripe is read': (who) => read(who),
};
const deadlocks = async (): Promise<number> => Number((await service.database.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()'))[0]?.n);

test('a deletion beside a start of a plan, a block, a closing, a write on the board and a reading of Stripe, each first and each second: nobody waits for ever, and nothing half done stays', { timeout: 180_000 }, async () => {
  for (const [what, act] of Object.entries(RIVALS)) {
    for (const first of [true, false]) {
      const who = await due();
      const where = `${what}, ${first ? 'after' : 'before'} the deletion`;
      await planOf(who);
      // The project on the board does not touch the person, so there the two meet at the library.
      const meet = what.includes('board') ? writesOf(who.workspaceId) : personOf(who.userId);
      const { look, lines } = worker();
      const [one, two]: (() => Promise<unknown>)[] = first ? [look, () => act(who)] : [() => act(who), look];
      await inOrder(service.database, meet, one ?? look, two ?? look);
      const answers = lines.join('');
      assert.doesNotMatch(answers, /deletion_failed|countdown_failed/, where);
      const [characters, , refs, media] = await left(who);
      assert.equal(refs, media, where);
      // Whatever is gone is in the note for the log.
      if (what !== 'a closing') assert.equal((await notedOf(who)).flatMap((entry) => entry.media).length, 2 - (media ?? 0), where);
      if (what === 'a project made on the board' || what === 'Stripe is read') {
        await letGo();
        await worker().look();
        assert.deepEqual([(await rowOf(who))?.finished, await left(who)], [true, NONE], where);
      } else if (!first && what !== 'a closing') assert.deepEqual([characters, media], [1, 2], where);
    }
  }
  assert.equal(await deadlocks(), 0);
});

test('all of it at once, over and over: the database never has to end one of them for another', { timeout: 180_000 }, async () => {
  for (let round = 0; round < 12; round += 1) {
    const who = await due();
    await planOf(who);
    const [file] = (await find(who.agent)).references;
    const works = [
      ...Object.entries(RIVALS).filter(([what]) => round % 3 === 0 || what !== 'a closing').filter(([what]) => round % 3 === 1 || what !== 'a block').map(([, act]) => () => act(who)),
      () => worker().look(), () => worker().look(), () => read(who), () => define(who.agent, 'Late as well').catch(() => undefined),
      () => who.agent.op('project_update', { mutationKey: who.agent.nextKey(), name: 'Winter campaign', remove: [file?.referenceId] }),
      () => board(who, 'projects', { name: `Late ${round}` }),
    ];
    // Another order every time.
    const turned = [...works.slice(round % works.length), ...works.slice(0, round % works.length)];
    const answers = await Promise.all(turned.map((work) => work()));
    for (const answer of answers) if (typeof answer === 'object' && answer !== null && 'status' in answer) assert.ok(Number(answer.status) < 500, `round ${round}: ${JSON.stringify(answer)}`);
  }
  assert.equal(await deadlocks(), 0);
});

test('a stop before and after every single step, mails included: nothing goes without the log knowing, and the next look finishes it', { timeout: 600_000 }, async () => {
  let steps = 0;
  for (const side of ['before', 'after'] as const) {
    for (let at = 1; ; at += 1) {
      const one = await due();
      const where = `died ${side} point ${at}`;
      const dying = mortal(service.appUrl, at, side);
      await worker(dying.pool, dying.point).look();
      steps = dying.count();
      dying.bury();
      await soon(async () => (await service.database.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).length === 0);
      // Whatever is gone from the library is written down for the log, or in it already.
      const gone = 2 - ((await left(one))[2] ?? 0);
      assert.equal((await notedOf(one)).flatMap((entry) => entry.media).length, gone, where);
      if ((await rowOf(one))?.finished) assert.deepEqual(await left(one), NONE, where);
      await service.database.query('UPDATE model_me.file_countdowns SET held_until = NULL');
      await inOwner(one.userId, `UPDATE model_me.billing_accounts SET busy_until = NULL WHERE user_id = '${one.userId}'`);
      const { look, lines } = worker();
      await look();
      assert.deepEqual([(await rowOf(one))?.finished, await left(one)], [true, NONE], `${where}: ${lines.join('')}`);
      const entries = await notedOf(one);
      assert.deepEqual([entries.flatMap((entry) => [...entry.records, ...entry.media]).length, entries.every((entry) => entry.logged)], [7, true], where);
      if (steps < at) break;
    }
  }
  assert.ok(steps >= 40, String(steps));
  for (const side of ['before', 'after'] as const) {
    for (let at = 1; ; at += 1) {
      const one = await ended();
      await pass(one, 22.8);
      const dying = mortal(service.appUrl, at, side);
      await worker(dying.pool, dying.point).look();
      const count = dying.count();
      dying.bury();
      await service.database.query('UPDATE model_me.countdown_mails SET next_try_at = now()');
      await soon(async () => (await service.database.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).length === 0);
      await worker().look();
      assert.equal(mailsTo(one).length, 1, `died ${side} point ${at}`);
      assert.equal((await service.database.query("SELECT 1 FROM model_me.countdown_mails WHERE user_id = $1 AND kind = 'week' AND accepted_at IS NOT NULL", [one.userId])).length, 1);
      if (count < at) break;
    }
  }
});

/** The pool, with a place to put something before every statement. */
const between = (held: <T>(sql: string, work: () => Promise<T>) => Promise<T>): pg.Pool => new Proxy(pool, {
  get: (target, name) => {
    if (name === 'query') return (sql: string, params?: unknown[]) => held(sql, () => target.query(sql, params));
    if (name === 'connect') return async () => { const client = await target.connect(); return new Proxy(client, { get: (inner, key) => { if (key === 'query') return (sql: string, params?: unknown[]) => held(sql, () => inner.query(sql, params)); const value: unknown = Reflect.get(inner, key); return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(inner) : value; } }); };
    return Reflect.get(target, name) as unknown;
  },
});

test('two processes at the same person, one of them held between any two steps for longer than it has them to itself: it is done once and completely', { timeout: 600_000 }, async () => {
  let steps = 0;
  for (let at = 1; ; at += 1) {
    const one = await due();
    const other = worker();
    let seen = 0;
    let second: Promise<void> | undefined;
    const held: Point = async (work) => {
      seen += 1;
      if (seen === at) {
        // Where the first one holds a lock, the second one gets on only once it is let go.
        second = letGo().then(() => inOwner(one.userId, `UPDATE model_me.billing_accounts SET busy_until = NULL WHERE user_id = '${one.userId}'`)).then(() => other.look());
        await Promise.race([second, new Promise((resolve) => { setTimeout(resolve, 400); })]);
      }
      return work();
    };
    const first = worker(between((_sql, work) => held(work)), held);
    await first.look();
    await second;
    steps = Math.max(steps, seen);
    await soon(async () => { await letGo(); await worker().look(); return (await rowOf(one))?.finished === true; }, Boolean, 15_000);
    assert.deepEqual([await left(one), mailsTo(one).length], [NONE, 2], `held at step ${at}`);
    assert.equal((await notedOf(one)).flatMap((entry) => entry.media).length, 2, 'each file is written down once');
    if (seen < at) break;
  }
  assert.ok(steps >= 40, String(steps));
});

test('more than fits into one piece goes in several, and an account that is being deleted from is not sold a plan', async () => {
  const one = await due();
  await service.database.query("INSERT INTO model_me.characters (workspace_id, id, name) SELECT $1, 'chr_' || lpad(n::text, 26, '0'), 'Extra ' || n FROM generate_series(1, 1100) n", [one.workspaceId]);
  await service.database.query("INSERT INTO model_me.projects (workspace_id, id, name) SELECT $1, 'prj_' || lpad(n::text, 26, '0'), 'Extra ' || n FROM generate_series(1, 700) n", [one.workspaceId]);
  await worker().look();
  assert.deepEqual([await left(one), (await rowOf(one))?.finished], [NONE, true]);
});

test('a backup from before the deletion brings no file back, and one from during the 30 days begins them anew once Stripe was read', { timeout: 120_000 }, async () => {
  const [gone, waiting] = [await due(), await ended()];
  const id = await create({ env: { ...service.env, DATABASE_URL: service.database.connectionString } }, place);
  await worker().look();
  assert.deepEqual([await left(gone), await left(waiting)], [NONE, ALL]);
  const into = await emptyTarget(service);
  const files = await startFakeS3();
  let back: TestService | undefined;
  try {
    const env: NodeJS.ProcessEnv = { ...service.env, ...into.env, S3_ENDPOINT: files.endpoint, BILLING_CHECK_SECONDS: '1' };
    delete env.PORT;
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    const target = { database: into.database };
    const rows = async (one: Known): Promise<number[]> => (await left(one, target)).slice(0, 6);
    assert.deepEqual([await rows(gone), await rows(waiting)], [[0, 0, 0, 0, 0, 0], [1, 1, 2, 2, 1, 2]]);
    assert.equal([...files.objects.keys()].filter((key) => key.includes(gone.workspaceId)).length, 0);
    assert.deepEqual(await into.database.query('SELECT 1 FROM model_me.file_countdowns'), []);
    cloud.stripe.state.mode = 'down';
    back = await serve(into, env);
    const running = back;
    await soon(() => running.logs.join('').includes('billing.check_failed'));
    assert.equal(await rowOf(waiting, target), undefined, 'nothing counts before Stripe was read');
    cloud.stripe.state.mode = 'up';
    await into.database.query('UPDATE model_me.billing_customers SET check_at = now()');
    const row = await soon(() => rowOf(waiting, target), Boolean, 15_000);
    assert.ok((row?.delete_at.getTime() ?? 0) > Date.now() + 29 * DAY);
    assert.deepEqual([await rowOf(gone, target), await rows(waiting)], [undefined, [1, 1, 2, 2, 1, 2]]);
  } finally {
    if (back) await back.stop(); else await into.close();
    await files.close();
  }
});

test('the whole of it, from the board and an agent to a restore: whoever lets the days pass finds an empty account and no backup brings anything back, and a plan on the last day keeps everything', { timeout: 120_000 }, async () => {
  const names = ['ottilie', 'greenhouse', 'spring', 'autumn', 'freckles', 'from-the-phone', 'side.png'];
  /** What this person has: two files of their own from the board, one of an agent, two projects, and a main file each of them picked. */
  const begin = async (): Promise<Known> => {
    const one = await somebodyAt(service, cloud.providers);
    const known = { ...one, userId: await idOf(service, one.email), plan: cloud.stripe.pay(await pageOf(one)) };
    await read(known);
    const asBrowser = Object.assign((method: 'GET' | 'POST', path: string, body?: unknown) => one.browser.request(method, path, body), { cookie: one.browser.cookie });
    const { projectId } = (await board(one, 'projects', { name: 'Spring' })).body as { projectId: string };
    const photo = (shade: number) => sharp({ create: { width: 90, height: 60, channels: 3, background: { r: shade, g: 90, b: 40 } } }).jpeg().toBuffer();
    const first = await drop(asBrowser, one.workspaceId, 'from-the-phone.jpg', await photo(10), projectId);
    await drop(asBrowser, one.workspaceId, 'from-the-phone-2.jpg', await photo(90), projectId);
    const { characterId } = await define(one.agent, 'Ottilie');
    const { sceneId } = await shoot(one.agent, 'Greenhouse');
    const side = await save(one.agent, 'side.png', { sceneId, description: 'freckles in the sun', characters: [{ characterId, role: 'secondary_context' }] });
    await ok(one.agent, 'project_update', { mutationKey: one.agent.nextKey(), name: 'Autumn', create: true, add: [side.referenceId, first.file.referenceId] });
    const file = (await boardOf(one)).files.find((item) => item.referenceId === first.file.referenceId) ?? assert.fail();
    const picked = await board(one, 'files/change', { changes: [{ referenceId: file.referenceId, expectedVersion: file.version, characters: { set: [{ characterId, role: 'primary_identity', main: true }] } }] });
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
    await soon(async () => (await service.database.query("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND picture = 'not_yet'", [one.workspaceId])).length === 0);
    return known;
  };
  const [goes, keeps] = [await begin(), await begin()];
  const [all, kept] = [[1, 1, 3, 3, 2, 4, 3], await boardOf(keeps)];
  assert.deepEqual([await left(goes), await left(keeps)], [all, all]);
  assert.deepEqual([kept.files.filter((file) => file.characters.some((who) => who.main)).length, kept.files.map((file) => file.projectIds.length).sort()], [1, [1, 1, 2]]);
  const id = await create({ env: { ...service.env, DATABASE_URL: service.database.connectionString } }, place);

  for (const one of [goes, keeps]) { end(one); await read(one); }
  await worker().look();
  for (const one of [goes, keeps]) await pass(one, 22.8);
  await worker().look();
  assert.deepEqual([mailsTo(goes).length, mailsTo(keeps).length], [2, 2]);
  for (const one of [goes, keeps]) await pass(one, 7.1);
  // The last hours: one of them chooses a plan on the page that says until when.
  assert.equal((await planOf(keeps)).afterPlan?.files?.state, 'kept');
  keeps.plan = cloud.stripe.pay(await pageOf(keeps));
  await read(keeps);
  for (const one of [goes, keeps]) await pass(one, 0.2);
  const { look, lines } = worker();
  await look();
  assert.deepEqual([await left(goes), await left(keeps)], [NONE, all], lines.join(''));
  assert.deepEqual([(await planOf(keeps)).uploads, (await planOf(keeps)).afterPlan?.files, await boardOf(keeps)], ['open', null, kept]);
  const empty = await boardOf(goes);
  assert.deepEqual([empty.files, empty.projects, empty.characters, empty.afterPlan?.files?.state], [[], [], [], 'deleted']);
  assert.deepEqual([(await goes.browser.session()).workspaces.length, (await goes.agent.op('library_search')).status], [1, 200]);
  const own = (of: Pick<TestService, 'database'>, who: Known) => of.database.query<{ all: string }>(`SELECT lower(concat((SELECT string_agg(c::text, ' ') FROM model_me.characters c WHERE workspace_id = $1), (SELECT string_agg(s::text, ' ') FROM model_me.scenes s WHERE workspace_id = $1),
    (SELECT string_agg(p::text, ' ') FROM model_me.projects p WHERE workspace_id = $1), (SELECT string_agg(r::text, ' ') FROM model_me.refs r WHERE workspace_id = $1), (SELECT string_agg(m::text, ' ') FROM model_me.mutations m WHERE workspace_id = $1))) AS all`, [who.workspaceId]).then(([row]) => names.filter((name) => row?.all.includes(name)));
  assert.deepEqual([await own(service, goes), (await own(service, keeps)).length], [[], names.length]);

  // The backup is from before all of that.
  const into = await emptyTarget(service);
  const files = await startFakeS3();
  let back: TestService | undefined;
  try {
    const env: NodeJS.ProcessEnv = { ...service.env, ...into.env, S3_ENDPOINT: files.endpoint };
    delete env.PORT;
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    const target = { database: into.database };
    const storedOf = (who: Known): number => [...files.objects.keys()].filter((key) => key.includes(who.workspaceId)).length;
    assert.deepEqual([(await left(goes, target)).slice(0, 6), storedOf(goes), await own(target, goes)], [[0, 0, 0, 0, 0, 0], 0, []]);
    assert.deepEqual([(await left(keeps, target)).slice(0, 6), storedOf(keeps), (await own(target, keeps)).length], [all.slice(0, 6), 3, names.length]);
    back = await serve(into, env);
    for (const [who, count] of [[goes, 0], [keeps, 3]] as const) {
      cloud.providers.people.google = googlePerson(who.email);
      const browser = visitorTo(back, cloud.providers);
      assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
      const there = await boardOf({ browser, workspaceId: who.workspaceId });
      assert.deepEqual([(await browser.session()).workspaces.map((item) => item.workspaceId), there.files.length, there.projects.length, there.files.filter((file) => file.characters.some((label) => label.main)).length], [[who.workspaceId], count, count ? 2 : 0, count ? 1 : 0]);
    }
    assert.equal(storedOf(goes), 0, 'no small copy is made of what is gone');
  } finally {
    if (back) await back.stop(); else await into.close();
    await files.close();
  }
});

test('the running service does all of it by itself, and the operator can look without anything being deleted', async () => {
  const [one, next] = [await due(), await ended()];
  const said = await admin(['countdowns']);
  assert.match(said, /^Files are deleted 30 days after[^\n]*deletes nothing\.\n/);
  assert.match(said, new RegExp(`due since \\S+ {2}0\\.00 GB {2}ended \\S+ {2}first mail accepted \\S+, last mail accepted \\S+, deleted at the next look unless Stripe says otherwise {2}${one.email}`));
  assert.match(said, new RegExp(`not before \\S+ .*first mail not accepted, last mail not due yet {2}${next.email}`));
  assert.deepEqual(await left(one), ALL);
  const config = settings();
  config.http.port = 0;
  const lines: string[] = [];
  const { stop } = await startRuntime(config, createLogger('info', (line) => lines.push(line)), undefined, () => Promise.resolve(new Map()));
  try {
    await soon(async () => (await rowOf(one))?.finished === true && mailsTo(next).length === 1, Boolean, 10_000);
  } finally {
    await stop();
  }
  assert.deepEqual(await left(one), NONE);
  assert.doesNotMatch(lines.join(''), new RegExp(`${one.email}|${one.userId}|${one.workspaceId}`));
  assert.match(await admin(['countdowns']), new RegExp(`deleted \\S+ .*finished {2}${one.email}`));
});

test('without the setting nothing of it is there: no date, no mail, no field, and the operator sees whom it would be about', async () => {
  const one = await ended();
  await service.database.query('DELETE FROM model_me.file_countdowns');
  await pass(one, 60);
  const env = { ...service.env, BILLING_CHECK_SECONDS: '1' };
  delete (env as NodeJS.ProcessEnv).DELETE_AFTER_PLAN;
  delete (env as NodeJS.ProcessEnv).PORT;
  const config = loadConfig(env);
  config.http.port = 0;
  const { stop, port } = await startRuntime(config, createLogger('info', () => undefined), undefined, () => Promise.resolve(new Map()));
  try {
    await service.database.query('UPDATE model_me.billing_customers SET check_at = now(), asked_at = NULL WHERE user_id = $1', [one.userId]);
    await soon(async () => (await service.database.query('SELECT 1 FROM model_me.billing_customers WHERE user_id = $1 AND asked_at IS NOT NULL AND check_at > now()', [one.userId])).length === 1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const page = await fetch(`http://127.0.0.1:${port}/v1/account/plan`, { headers: { cookie: one.browser.cookie(), 'sec-fetch-site': 'same-origin' } });
    const body = (await page.json()) as Answer;
    assert.deepEqual([page.status, 'afterPlan' in body, body.plan?.state], [200, false, 'ended']);
  } finally {
    await stop();
  }
  assert.deepEqual([await rowOf(one), mailsTo(one).length, await left(one)], [undefined, 0, ALL]);
  assert.match(await admin(['countdowns'], env), new RegExp(`^Nothing is deleted here[\\s\\S]*no date .*would get a date, and 30 days from then on {2}${one.email}`));
});

/** A new plan for somebody whose files are due, as Stripe has it from this moment on. */
const planAgain = (one: Known, over: Partial<FakeSubscription> = {}): FakeSubscription => {
  const made: FakeSubscription = { ...one.plan, id: `sub_${one.userId}`, status: 'active', ended_at: null, created: one.plan.created + 60, trial_start: null, trial_end: null, ...over };
  cloud.stripe.subscriptions.set(made.id, made);
  return made;
};
const endLease = (one: Known) => inOwner(one.userId, `UPDATE model_me.billing_accounts SET busy_until = now() - interval '1 second' WHERE user_id = '${one.userId}'`);

/**
 * One whole deletion for every statement of it: before that statement `act` begins, and the deletion goes on once it has ended, or waits for a line that the
 * deletion holds. As soon as the deletion begins another transaction, `act` is through. What is there then has to stay. Answers how many statements there are.
 */
async function beforeEveryStatement(act: (one: Known) => Promise<{ goes: boolean; after?: () => Promise<void> }>): Promise<{ steps: number; stopped: number }> {
  let stopped = 0;
  for (let at = 1; ; at += 1) {
    const one = await due();
    await planOf(one);
    let seen = 0;
    let acting: ReturnType<typeof act> | undefined;
    let there: number[] | undefined;
    const held = async <T>(work: () => Promise<T>, outside: boolean): Promise<T> => {
      seen += 1;
      if (seen === at) {
        acting = act(one);
        acting.catch(() => undefined);
        if (!outside) await Promise.race([acting, new Promise((resolve) => { setTimeout(resolve, 150); })]);
      }
      // Nothing is held by the deletion here, so what was begun can end.
      if (acting && !there && outside) {
        await acting;
        there = (await left(one)).slice(0, 6);
      }
      return work();
    };
    let inside = false;
    const { look, lines } = worker(between(async (sql, work) => {
      const outside = !inside || sql === 'BEGIN';
      if (sql === 'BEGIN') inside = true;
      const result = await held(work, outside);
      if (sql === 'COMMIT' || sql === 'ROLLBACK') inside = false;
      return result;
    }));
    await look();
    if (!acting) return { steps: seen, stopped };
    const done = await acting;
    const where = `before statement ${at}: ${lines.join('')}`;
    if (done.goes && there) {
      const now = await left(one);
      assert.deepEqual(now.slice(0, 6), there, where);
      if (now.slice(0, 6).some((count) => count > 0)) stopped += 1;
    }
    await done.after?.();
    if (done.goes) assert.ok((await left(one)).slice(0, 6).every((count, n) => there === undefined || count === there[n]), `later, ${where}`);
    assert.ok(seen < 500);
  }
}

test('a message from Stripe before every single statement of a deletion: from then on nothing more is deleted, although what it is about is not read yet', { timeout: 600_000 }, async () => {
  const { steps, stopped } = await beforeEveryStatement(async (one) => {
    planAgain(one);
    // Another process hears of it, and its reading of Stripe is still going on when the deletion ends.
    let answers: () => void = () => undefined;
    const waits = new Promise<void>((resolve) => { answers = resolve; });
    let asked: () => void = () => undefined;
    const isAsked = new Promise<void>((resolve) => { asked = resolve; });
    const other = worker(pool, undefined, undefined, (stripe) => ({ ...stripe, subscriptions: async (...args) => { asked(); await waits; return stripe.subscriptions(...args); } }));
    assert.deepEqual(await other.plans.heard(`evt_${one.userId}`, one.plan.customer), { first: true, known: true });
    const reading = other.plans.sync(one.plan.customer);
    await isAsked;
    return {
      goes: true,
      after: async () => {
        answers();
        await reading;
        await worker().look();
        assert.equal(await rowOf(one), undefined, 'the plan ends the countdown');
      },
    };
  });
  assert.ok(steps >= 40 && stopped >= 25, `${steps} statements, ${stopped} stopped it`);
});

test('a deletion that is held up before any statement for longer than it has the person to itself, while they choose a plan and pay: it finds that it is not alone any more', { timeout: 600_000 }, async () => {
  const { steps, stopped } = await beforeEveryStatement(async (one) => {
    await endLease(one);
    const answer = await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null });
    if (answer.status !== 200) {
      // Once something is deleted no plan is sold.
      assert.ok(['rate_limited', 'offer_changed'].includes(errorIn(answer) ?? ''), JSON.stringify(answer.body));
      return { goes: false };
    }
    assert.equal(cloud.stripe.pay(answer.body.url as string).status, 'active');
    return { goes: true, after: async () => { await letGo(); await worker().look(); await read(one); assert.equal((await planOf(one)).plan?.state, 'running'); } };
  });
  assert.ok(steps >= 40 && stopped >= 10, `${steps} statements, ${stopped} stopped it`);
});

test('a deletion whose time ran out right after it read Stripe, and a plan that another process is starting when it goes on: nothing goes, and the plan is there', async () => {
  const one = await due();
  await planOf(one);
  const { stripe } = cloud;
  let open: () => void = () => undefined;
  const isOpen = new Promise<void>((resolve) => { open = resolve; });
  let making = false;
  stripe.state.before = async (path) => {
    if (path !== '/v1/checkout/sessions' || stripe.requests.at(-1)?.method !== 'POST') return;
    making = true;
    await isOpen;
  };
  let hasRead = false;
  let starting: ReturnType<typeof start> | undefined;
  const { look } = worker(between(async (sql, work) => {
    if (hasRead && !starting) {
      await endLease(one);
      starting = one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null });
      await soon(() => making);
    }
    const result = await work();
    // The last thing a reading does: it writes down when the next one is.
    if (sql.includes('SET check_at = LEAST')) hasRead = true;
    return result;
  }));
  await look();
  assert.deepEqual(await left(one), ALL);
  open();
  const answer = await (starting ?? assert.fail('nobody started'));
  assert.equal(answer.status, 200);
  assert.equal(stripe.pay(answer.body.url as string).status, 'active');
  await read(one);
  await letGo();
  await worker().look();
  assert.deepEqual([(await planOf(one)).plan?.state, await rowOf(one), await left(one)], ['running', undefined, ALL]);
});

test('a message is answered and Stripe is being read, by the service itself, while a deletion goes by what it read before', async () => {
  const one = await due();
  let answers: () => void = () => undefined;
  const waits = new Promise<void>((resolve) => { answers = resolve; });
  let readings = 0;
  // The first reading is that of the deletion. It has its answer, and then the plan begins.
  cloud.stripe.state.after = async (path) => {
    if (path !== '/v1/subscriptions') return;
    readings += 1;
    if (readings === 1) {
      planAgain(one);
      assert.equal(await cloud.stripe.tell(service.baseUrl, cloud.stripe.message('customer.subscription.created', one.plan.customer)), 200);
      await soon(() => readings === 2);
    } else if (readings === 2) await waits;
  };
  await worker().look();
  assert.deepEqual(await left(one), ALL);
  answers();
  await soon(async () => (await planOf(one)).plan?.state === 'running');
  assert.deepEqual([await rowOf(one), await left(one)], [undefined, ALL]);
});

test('a start of a plan that is held up for longer than it has the person to itself: it opens no page, and gives back only what is its own', async () => {
  const { stripe } = cloud;
  /** Holds the request that makes a page, one after the other. */
  const gates: { asked: Promise<void>; open: () => void }[] = [];
  const holds: (() => Promise<void>)[] = [];
  const gate = (): void => {
    let asked: () => void = () => undefined;
    let open: () => void = () => undefined;
    const [isAsked, isOpen] = [new Promise<void>((resolve) => { asked = resolve; }), new Promise<void>((resolve) => { open = resolve; })];
    gates.push({ asked: isAsked, open });
    holds.push(async () => { asked(); await isOpen; });
  };
  stripe.state.before = async (path) => { if (path === '/v1/checkout/sessions' && stripe.requests.at(-1)?.method === 'POST') await holds.shift()?.(); };
  const open = (one: Known) => [...stripe.sessions.values()].filter((page) => page.customer === one.plan.customer && page.status === 'open').length;

  // Meanwhile the files are deleted.
  const one = await due();
  await planOf(one);
  gate();
  const late = one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null });
  await gates[0]?.asked;
  await endLease(one);
  await worker().look();
  assert.deepEqual(await left(one), NONE);
  gates[0]?.open();
  assert.equal(errorIn(await late), 'rate_limited');
  assert.equal(open(one), 0, 'no page is left where a card could be entered');

  // Meanwhile somebody else begins. The first one ends, and the second one still has the person to itself.
  const two = await ended();
  const start = () => two.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null });
  gate();
  const first = start();
  await gates[1]?.asked;
  await endLease(two);
  gate();
  const second = start();
  await gates[2]?.asked;
  gates[1]?.open();
  assert.equal(errorIn(await first), 'rate_limited');
  assert.equal(errorIn(await start()), 'rate_limited');
  gates[2]?.open();
  assert.deepEqual([(await second).status, open(two)], [200, 1]);
});

test('a clock that is set in the middle of a round, and a Stripe that does not say its time: nothing begins, and nothing goes on', async () => {
  // 41 hours before the day of one of them, somebody else gets a mail. While it is sent, the clock of the database jumps.
  const one = await ended();
  await worker().look();
  await pass(one, 22.8);
  await worker().look();
  await pass(one, 5.5);
  const other = await ended();
  const jump = (by: string) => service.database.query('UPDATE clock.off SET by = $1', [by]);
  const { look, lines } = worker(pool, async (work) => { await jump('2 days'); return work(); });
  await look();
  assert.deepEqual([mailsTo(other).length, await left(one), (await rowOf(one))?.erasing], [1, ALL, false]);
  assert.match(lines.join(''), /billing\.clocks_differ/);
  await jump('0');

  // Between two pieces.
  const two = await due();
  await worker(pool, async (work) => { const result = await work(); await jump('2 hours'); return result; }).look();
  assert.deepEqual((await left(two)).slice(0, 6), [1, 1, 0, 0, 1, 0]);
  await jump('0');
  await letGo();
  await worker().look();
  assert.deepEqual(await left(two), NONE);

  // Stripe without a date.
  const three = await due();
  cloud.stripe.state.dated = false;
  const undated = worker();
  await undated.look();
  assert.deepEqual([await left(three), (await rowOf(three))?.erasing], [ALL, false]);
  assert.match(undated.lines.join(''), /billing\.clocks_differ/);
  cloud.stripe.state.dated = true;
  await letGo();
  await worker().look();
  assert.deepEqual(await left(three), NONE);
});

test('a workspace that the person is deleting, and that is not through, keeps the countdown from being finished', { timeout: 60_000 }, async () => {
  const one = await due();
  const id = await create({ env: { ...service.env, DATABASE_URL: service.database.connectionString } }, place);
  await rename(place.root, `${place.root}.away`);
  try {
    assert.deepEqual((await press(one.browser, (await shownTo(one.browser, one.workspaceId)).seen, one.workspaceId)).body, { finished: false });
    await worker().look();
    assert.deepEqual([(await rowOf(one))?.finished, (await planOf(one)).afterPlan?.files?.state === 'deleted'], [false, false]);
    assert.match(await admin(['countdowns']), new RegExp(`waits for a workspace that the person deleted {2}${one.email}`));
  } finally {
    await rename(`${place.root}.away`, place.root);
  }
  // Nothing but that workspace is there, and it still counts: Stripe is read again and the countdown stays.
  await read(one);
  assert.ok(await rowOf(one));
  // A service goes on with it by itself, and then the countdown is through as well.
  await letGo();
  const config = settings();
  config.http.port = 0;
  const { stop } = await startRuntime(config, createLogger('info', () => undefined), undefined, () => Promise.resolve(new Map()));
  try {
    await soon(async () => (await service.database.query('SELECT 1 FROM model_me.closings WHERE workspace_id = $1', [one.workspaceId])).length === 0, Boolean, 10_000);
  } finally {
    await stop();
  }
  await letGo();
  await worker().look();
  assert.notEqual((await rowOf(one))?.finished, false);
  const into = await emptyTarget(service);
  const files = await startFakeS3();
  try {
    const env: NodeJS.ProcessEnv = { ...service.env, ...into.env, S3_ENDPOINT: files.endpoint };
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    assert.deepEqual((await left(one, { database: into.database })).slice(0, 6), [0, 0, 0, 0, 0, 0], 'no backup brings it back');
    assert.equal([...files.objects.keys()].filter((key) => key.includes(one.workspaceId)).length, 0);
  } finally {
    await into.close();
    await files.close();
  }
});

test('answers of Stripe that do not fit together: a used page whose plan is not listed, and an end that is not said', async () => {
  // Paid, and the list does not have it yet.
  const one = await due();
  const page = await pageOf(one);
  await read(one);
  const paid = cloud.stripe.pay(page);
  cloud.stripe.state.unlisted.add(paid.id);
  for (let round = 0; round < 3; round += 1) {
    await letGo();
    await worker().look();
    await read(one);
    assert.deepEqual(await left(one), ALL, `round ${round}`);
  }
  // The countdown stands still, and no page names a day.
  assert.deepEqual([(await planOf(one)).afterPlan?.files, (await rowOf(one))?.erasing], [null, false]);
  cloud.stripe.state.unlisted.clear();
  await read(one);
  assert.deepEqual([(await planOf(one)).plan?.state, await rowOf(one)], ['running', undefined]);

  // A newer plan that was paid for, and Stripe does not say when it ended.
  const paidFor = { status: 'canceled', ended_at: null, latest_invoice: { status: 'paid', amount_remaining: 0, currency: 'usd', next_payment_attempt: null } } as const;
  const two = await due();
  const unsaid = planAgain(two, paidFor);
  await worker().look();
  assert.deepEqual([await left(two), (await planOf(two)).afterPlan?.files, (await rowOf(two))?.erasing], [ALL, null, false]);
  // Nor does a countdown begin with it. As soon as the end is said, it does, with all of its days.
  const three = await customer();
  end(three);
  const other = planAgain(three, paidFor);
  await read(three);
  assert.equal(await rowOf(three), undefined);
  for (const [who, item] of [[two, unsaid], [three, other]] as const) {
    item.ended_at = Math.floor(Date.now() / 1_000);
    await read(who);
    assert.ok(((await rowOf(who))?.delete_at.getTime() ?? 0) > Date.now() + 29 * DAY);
  }
});

test('the list for the operator, with the deletion switched off, has everybody who has anything: also characters, shoots or projects without a file', async () => {
  const has: Record<string, (one: Known) => Promise<unknown>> = {
    character: (one) => define(one.agent, 'Alone'),
    shoot: (one) => shoot(one.agent, 'Alone'),
    project: (one) => ok(one.agent, 'project_update', { mutationKey: one.agent.nextKey(), name: 'Alone', create: true }),
    nothing: () => Promise.resolve(),
  };
  const people = new Map<string, Known>();
  for (const [what, make] of Object.entries(has)) {
    const one = await somebodyAt(service, cloud.providers);
    const known = { ...one, userId: await idOf(service, one.email), plan: cloud.stripe.pay(await pageOf(one)) };
    await make(known);
    end(known);
    await read(known);
    people.set(what, known);
  }
  await service.database.query('DELETE FROM model_me.file_countdowns');
  const env: NodeJS.ProcessEnv = { ...service.env };
  delete env.DELETE_AFTER_PLAN;
  const said = await admin(['countdowns'], env);
  assert.deepEqual([...people].filter(([, one]) => said.includes(one.email)).map(([what]) => what), ['character', 'shoot', 'project']);
});
