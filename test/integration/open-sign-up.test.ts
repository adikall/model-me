import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { agentProgram, connectAgent } from '../support/agent-client.ts';
import { CLIENTS, gitHubPerson, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { agentWithKey, fixture, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';
import { callbackOf, SITE, SITE_ENV, visitorTo } from '../support/visitor.ts';
import type { Visitor } from '../support/visitor.ts';

const VERSION = '2026-12-29';
const OPEN = { SIGN_UP: 'open', ACCOUNT_PAGE: 'on', TERMS_VERSION: VERSION, TERMS_URL: `${SITE}/terms`, PRIVACY_URL: `${SITE}/privacy`, SUPPORT_EMAIL: 'help@model-me.test' };
const AGREED = { agreedTo: VERSION };
let providers: FakeProviders;
let service: TestService;
before(async () => {
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService({ ...SITE_ENV, ...CLIENTS.google, ...CLIENTS.github, ...OPEN });
});
after(async () => {
  await service.stop();
  await providers.close();
});

const boardOf = (browser: Visitor) => browser.request('GET', '/v1/workspaces/board');
let people = 0;
interface Somebody { browser: Visitor; email: string; workspaceId: string; agent: TestAgent; key: string }
/** Somebody new: signed up, with their first workspace and an agent with a key in it. */
async function somebody(name = `canary-${(people += 1)}`): Promise<Somebody> {
  const email = `${name}@example.test`;
  providers.people.google = googlePerson(email);
  const browser = visitorTo(service, providers);
  assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
  const workspaceId = (await browser.session()).workspaces[0]?.workspaceId ?? assert.fail('no first workspace');
  const made = (await browser.request('POST', '/v1/agents', { workspaceId, name: `Agent of ${name}` })).body as { agentId: string; key: string };
  return { browser, email, workspaceId, key: made.key, agent: agentWithKey(service.baseUrl, made.key, made.agentId, workspaceId) };
}
const count = async (sql: string): Promise<number> => (await service.database.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`))[0]?.n ?? -1;
async function command(...args: string[]): Promise<{ exit: number; said: string }> {
  const lines: string[] = [];
  const exit = await runAccountCommand(args, service.env, (line) => lines.push(line), createLogger('debug', (line) => service.logs.push(line)));
  return { exit, said: lines.join('\n') };
}
async function saveOne(agent: TestAgent, name = 'Canary Character'): Promise<{ characterId: string; referenceId: string }> {
  const defined = await agent.op<{ character: { characterId: string } }>('character_define', { mutationKey: agent.nextKey(), name });
  const { characterId } = defined.result.character;
  const { upload, files } = await agent.sent('side.png', { characters: [{ characterId, role: 'primary_identity' }] });
  const saved = await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), upload, files });
  assert.ok(saved.ok, JSON.stringify(saved));
  return { characterId, referenceId: saved.result.files[0]?.referenceId ?? '' };
}

test('open: the page is told both links, and whoever agreed gets an account, the version and time beside it, and one private workspace', async () => {
  const browser = visitorTo(service, providers);
  const session = await browser.session() as unknown as Record<string, unknown>;
  assert.deepEqual(session.signUp, { termsVersion: VERSION, termsUrl: `${SITE}/terms`, privacyUrl: `${SITE}/privacy` });
  assert.equal(session.supportEmail, 'help@model-me.test');
  assert.equal(session.accountPage, true);
  providers.people.google = googlePerson('first@example.test');
  assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
  const now = await browser.session();
  assert.deepEqual([now.signedIn, now.email, now.workspaces.map((item) => item.name)], [true, 'first@example.test', ['My characters']]);
  const [row] = await service.database.query<Record<string, unknown>>(`SELECT "agreedTo", "agreedAt" > now() - interval '1 minute' AS now FROM model_me_auth."user" WHERE "email" = 'first@example.test'`);
  assert.deepEqual(row, { agreedTo: VERSION, now: true });
  // Signing in again makes nothing, also with the other provider and without having been asked again.
  providers.people.github = gitHubPerson('first@example.test');
  assert.equal(await visitorTo(service, providers).signIn('github'), '/library');
  assert.equal(await count(`model_me_auth."user" WHERE "email" = 'first@example.test'`), 1);
  assert.equal((await browser.session()).workspaces.length, 1);
});

test('open: without the current version no account is made, and an unverified address makes none either', async () => {
  providers.people.google = googlePerson('stranger@example.test');
  for (const more of [{}, { agreedTo: '2020-01-01' }, { closing: true }]) {
    assert.equal(await visitorTo(service, providers).signIn('google', 'approve', more), 'closing' in more ? '/account?error=terms_not_agreed' : '/login?error=terms_not_agreed');
  }
  providers.people.google = googlePerson('stranger@example.test', { email_verified: false });
  assert.equal(await visitorTo(service, providers).signIn('google', 'approve', AGREED), '/login?error=email_not_verified');
  assert.equal(await count(`model_me_auth."user" WHERE "email" = 'stranger@example.test'`), 0);
});

test('two sign-ins of the same new person at the same moment: one account, one workspace, and nobody is left outside for good', async () => {
  for (let round = 0; round < 4; round += 1) {
    const email = `twice-${round}@example.test`;
    providers.people.google = googlePerson(email);
    providers.people.github = gitHubPerson(email);
    const browsers = [visitorTo(service, providers), visitorTo(service, providers)];
    const ways = round % 2 === 0 ? ['google', 'google'] as const : ['google', 'github'] as const;
    const back = await Promise.all(browsers.map(async (browser, index) => providers.decide(await browser.start(ways[index] ?? 'google', undefined, AGREED))));
    const landed = await Promise.all(browsers.map(async (browser, index) => (await browser.comeBack(back[index] ?? '')).to));
    assert.ok(landed.includes('/library'), landed.join());
    for (const place of landed) assert.ok(['/library', '/login?error=unavailable'].includes(place), place);
    assert.equal(await count(`model_me_auth."user" WHERE "email" = '${email}'`), 1);
    assert.equal(await count(`model_me.workspaces w JOIN model_me_auth."user" u ON u."id" = w.owner_user_id WHERE u."email" = '${email}'`), 1);
    // Whoever was second tries once more and is in the same account.
    for (const [index, browser] of browsers.entries()) {
      if (landed[index] !== '/library') assert.equal(await browser.signIn(ways[index] ?? 'google', 'approve', AGREED), '/library');
      assert.equal((await browser.session()).workspaces.length, 1);
    }
  }
});

test('a flood of sign-ins from one address meets the limit there was before', async () => {
  const browser = visitorTo(service, providers);
  const answers: number[] = [];
  for (let n = 0; n < 11; n += 1) answers.push((await browser.request('POST', '/api/auth/sign-in/social', { provider: 'google', ...AGREED })).status);
  assert.deepEqual([answers.slice(0, 10).every((status) => status === 200), answers[10]], [true, 429]);
});

test('by invitation again: the list decides as before, nothing about agreeing is asked or kept, and no workspace is made', async () => {
  const config = loadConfig({ ...service.env, SIGN_UP: 'invitation', ACCOUNT_PAGE: 'off', SIGN_IN_EMAILS: 'invited@example.test' });
  config.http.port = 0;
  const runtime = await startRuntime(config, createLogger('debug', (line) => service.logs.push(line)));
  const there = { baseUrl: `http://127.0.0.1:${runtime.port}` };
  try {
    providers.people.google = googlePerson('invited@example.test');
    const invited = visitorTo(there, providers);
    assert.equal('signUp' in (await invited.session()), false);
    assert.equal(await invited.signIn('google', 'approve', AGREED), '/library');
    assert.deepEqual((await invited.session()).workspaces, []);
    assert.equal(await count(`model_me_auth."user" WHERE "email" = 'invited@example.test' AND "agreedTo" IS NULL AND "agreedAt" IS NULL`), 1);
    providers.people.google = googlePerson('not-invited@example.test');
    assert.equal(await visitorTo(there, providers).signIn('google', 'approve', AGREED), '/login?error=not_invited');
    providers.people.google = googlePerson('first@example.test');
    assert.equal(await visitorTo(there, providers).signIn('google', 'approve', AGREED), '/login?error=not_invited', 'somebody from the open time is not on the list');
  } finally {
    await runtime.stop();
  }
});

test('shut out: the session, an agent that signed in, a key, a file address and a renewal end at the next request, and it can be lifted', async () => {
  const one = await somebody('shut-out');
  const other = await somebody('stays');
  const program = agentProgram(service, SITE);
  await connectAgent(program, one.browser);
  assert.ok(await program.use(async (client) => (await client.listTools()).tools.length) > 0);
  const { referenceId } = await saveOne(one.agent);
  const download = (await one.agent.op<{ files: { url: string }[] }>('download_prepare', { referenceIds: [referenceId] })).result.files[0]?.url ?? '';
  const mine = (await one.browser.request('POST', '/v1/account/export', { workspaceId: one.workspaceId })).body as { parts: { url: string }[] };

  assert.deepEqual(await command('block', 'SHUT-OUT@example.test', 'abuse'), { exit: 0, said: 'Blocked. From now on nothing of this account gets in: no browser, no agent, no key. Nothing was deleted.' });
  assert.equal((await one.browser.session()).signedIn, false);
  assert.equal((await one.browser.request('POST', '/v1/workspaces', { name: 'x' })).status, 401);
  for (const token of [one.key, program.token()]) {
    const refused = await fetch(`${service.baseUrl}/v1/ops/library_search`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
    const body = await refused.json() as { ok: boolean; error: { code: string; message: string; retryable: boolean } };
    assert.deepEqual([refused.status, body.ok, body.error.code, body.error.retryable, refused.headers.get('www-authenticate')], [403, false, 'account_blocked', false, null], 'told, and not sent to sign in');
    assert.match(body.error.message, /nothing was done.*do not try again.*Tell the user/s);
    const mcp = await fetch(`${service.baseUrl}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal((await mcp.json() as { error: { code: string } }).error.code, 'account_blocked');
  }
  assert.equal((await fetch(download)).status, 410);
  assert.equal((await fetch(mine.parts[0]?.url ?? '')).status, 410);
  assert.equal((await one.agent.download(referenceId)).status, 403);
  providers.people.google = googlePerson(one.email);
  assert.equal(await one.browser.signIn('google', 'approve', AGREED), '/login?error=account_blocked');
  const renewal = await fetch(`${service.baseUrl}/api/auth/oauth2/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: program.state.tokens?.refresh_token ?? '', client_id: program.state.info?.client_id ?? '', resource: `${service.baseUrl}/mcp` }) });
  assert.equal(renewal.status, 400);
  assert.equal((await other.agent.op('library_search')).ok, true, 'nobody else notices');

  assert.match((await command('block', one.email, 'fraud')).said, /blocked already/);
  assert.match((await command('blocks')).said, /^\S+Z {2}blocked {2}abuse {2}shut-out@example\.test$/m);
  assert.equal((await command('unblock', one.email)).exit, 0);
  assert.match((await command('unblock', one.email)).said, /not blocked/);
  assert.match((await command('blocks')).said, /^\S+Z {2}lifted \S+Z {2}abuse {2}shut-out@example\.test$/m);
  assert.equal((await one.agent.op('library_search')).ok, true, 'the key works again');
  assert.equal(await one.browser.signIn('google'), '/library');
  assert.doesNotMatch(service.logs.join(''), /shut-out@|SHUT-OUT@/);
});

test('the command refuses what it does not know and says how it is used', async () => {
  for (const args of [[], ['block'], ['block', 'a@example.test'], ['block', 'a@example.test', 'because'], ['unblock'], ['blocks', 'x'], ['delete', 'a@example.test']]) {
    const { exit, said } = await command(...args);
    assert.equal(exit, 1);
    assert.match(said, /account block <email address> <reason>/);
  }
  assert.deepEqual(await command('block', 'nobody-here@example.test', 'other'), { exit: 1, said: 'There is no account with this address here.' });
});

test('somebody who is shut out while their upload runs: the file is refused at its end and nothing of it stays', async () => {
  const one = await somebody('uploading');
  const prepared = await one.agent.op<{ files: { url: string }[] }>('upload_prepare', { fileNames: ['side.png'] });
  const bytes = await readFile(fixture('side.png'));
  const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request(prepared.result.files[0]?.url ?? '', { method: 'PUT', headers: { 'content-length': String(bytes.length) } }, (response) => {
      let body = '';
      response.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, body }); });
    });
    request.on('error', reject);
    request.write(bytes.subarray(0, 40));
    // Only once the service has begun to take it.
    void (async () => {
      while (await count(`model_me.media WHERE workspace_id = '${one.workspaceId}' AND status = 'uploading'`) === 0) await new Promise((next) => setTimeout(next, 20));
      await command('block', one.email, 'security');
      request.end(bytes.subarray(40));
    })().catch(reject);
  });
  assert.equal(answer.status, 410);
  assert.equal(await count(`model_me.media WHERE workspace_id = '${one.workspaceId}'`), 0);
  assert.equal(await count(`model_me.media_cleanup WHERE workspace_id = '${one.workspaceId}'`), 0);
});

test('two people: no route, tool, export, address or error lets one see or touch what is the other’s', async () => {
  const mine = await somebody('mine');
  const other = await somebody('secret-other');
  const theirs = await saveOne(other.agent, 'Secret Character');
  const scene = (await other.agent.op<{ scene: { sceneId: string } }>('scene_define', { mutationKey: other.agent.nextKey(), name: 'Secret Scene' })).result.scene.sceneId;
  const upload = (await other.agent.op<{ upload: string }>('upload_prepare', { fileNames: ['a.png'] })).result.upload;
  const removal = (await other.agent.op<{ approvalUrl?: string }>('library_remove', { mutationKey: other.agent.nextKey(), references: [{ referenceId: theirs.referenceId, expectedVersion: 1 }] })).result;
  const approval = /approval=([0-9a-f]{32})/.exec(JSON.stringify(removal))?.[1] ?? assert.fail(JSON.stringify(removal));
  const before = await service.database.query('SELECT id, version FROM model_me.refs ORDER BY id');
  const guess = (id: string): string => `${id.slice(0, -1)}${id.endsWith('0') ? '1' : '0'}`;

  const seen: string[] = [];
  /** The same answer for an id that is somebody else's and for one that nobody has. */
  const alike = async (ask: (id: string) => Promise<{ status: number; body: unknown }>, id: string): Promise<void> => {
    const [real, made] = [await ask(id), await ask(guess(id))];
    const plain = ({ status, body }: { status: number; body: unknown }, own: string): string => `${status} ${JSON.stringify(body).replace(/"requestId":"[^"]*"/, '').replaceAll(own, 'ID')}`;
    assert.equal(plain(real, id), plain(made, guess(id)));
    assert.ok(real.status >= 400, plain(real, id));
    seen.push(JSON.stringify(real.body));
  };
  const post = (path: string, body: (id: string) => object) => async (id: string) => mine.browser.request('POST', path, body(id));
  const get = (path: string) => async (id: string) => mine.browser.request('GET', `${path}?workspaceId=${id}`);
  const { body: shown } = await mine.browser.request('POST', '/v1/account/closing', {});
  await alike(get('/v1/agents'), other.workspaceId);
  await alike(get('/v1/workspaces/activity'), other.workspaceId);
  await alike(post('/v1/agents', (workspaceId) => ({ workspaceId, name: 'x' })), other.workspaceId);
  await alike(post('/v1/account/export', (workspaceId) => ({ workspaceId })), other.workspaceId);
  await alike(post('/v1/account/closing', (workspaceId) => ({ workspaceId })), other.workspaceId);
  await alike(post('/v1/account/closing/answer', (workspaceId) => ({ workspaceId, seen: shown.seen })), other.workspaceId);
  await alike(post('/v1/agents/revoke', (agentId) => ({ agentId })), other.agent.agentId);
  await alike(post('/v1/account/approval', (id) => ({ approval: id })), approval);
  await alike(post('/v1/account/approval/answer', (id) => ({ approval: id, delete: false })), approval);
  const op = (name: string, input: (id: string) => object) => async (id: string) => {
    const { status, ...body } = await mine.agent.op(name, input(id));
    return { status, body };
  };
  const write = (input: object): object => ({ mutationKey: mine.agent.nextKey(), ...input });
  await alike(op('character_inspect', (characterId) => ({ characterId })), theirs.characterId);
  await alike(op('download_prepare', (referenceId) => ({ referenceIds: [referenceId] })), theirs.referenceId);
  await alike(op('reference_correct', (referenceId) => write({ referenceId, expectedVersion: 1, description: 'mine now' })), theirs.referenceId);
  await alike(op('library_rename', (characterId) => write({ characterId, expectedVersion: 1, name: 'mine now' })), theirs.characterId);
  await alike(op('scene_anchor_set', (sceneId) => write({ sceneId, expectedVersion: 1, referenceId: null })), scene);
  await alike(op('library_remove', (referenceId) => write({ references: [{ referenceId, expectedVersion: 1 }] })), theirs.referenceId);
  await alike(op('reference_save', (id) => write({ upload: id, files: [{ name: 'a.png', origin: 'unknown' }] })), upload);
  await alike(async (id) => {
    const response = await mine.agent.download(id);
    return { status: response.status, body: await response.json() };
  }, theirs.referenceId);
  assert.doesNotMatch(seen.join(), /secret/i);

  const search = await mine.agent.op('library_search', { query: 'Secret' });
  assert.doesNotMatch(JSON.stringify(search), /secret-other|Secret Character|Secret Scene/);
  const exported = (await mine.browser.request('POST', '/v1/account/export', { workspaceId: mine.workspaceId })).body as { fileCount: number; parts: { url: string }[] };
  assert.equal(exported.fileCount, 0);
  assert.doesNotMatch(await (await fetch(exported.parts[0]?.url ?? '')).text(), /Secret/);
  assert.doesNotMatch(JSON.stringify([await mine.browser.session(), shown]), /secret/i);

  // An agent that signed in for one person, sent to the workspace of the other: the token names both, and they must agree.
  const program = agentProgram(service, SITE);
  await assert.rejects(connectAgent(program, mine.browser, { workspaceId: other.workspaceId }), /404/);
  assert.deepEqual(await service.database.query('SELECT id, version FROM model_me.refs ORDER BY id'), before, 'and nothing changed');
  assert.equal((await other.browser.request('POST', '/v1/account/approval', { approval })).status, 200, 'what waits for the other still waits');
});

test('a copy of a workspace for the person themselves: everything in it, each part once, and only while it is theirs', async () => {
  const one = await somebody('copy');
  await saveOne(one.agent, 'Copied Character');
  const ask = async () => (await one.browser.request('POST', '/v1/account/export', { workspaceId: one.workspaceId })).body as { fileCount: number; sizeBytes: number; parts: { url: string; fileName: string }[] };
  const old = await ask();
  const now = await ask();
  assert.deepEqual([now.fileCount, now.parts.length, now.parts[0]?.fileName], [1, 1, 'model-me-library-1-of-1.tar']);
  assert.equal((await fetch(old.parts[0]?.url ?? '')).status, 410, 'new addresses end the old ones');
  const got = await fetch(now.parts[0]?.url ?? '');
  assert.equal(got.status, 200);
  assert.match(got.headers.get('content-disposition') ?? '', /attachment; filename="model-me-library-1-of-1\.tar"/);
  const tar = Buffer.from(await got.arrayBuffer());
  assert.ok(tar.includes('Copied Character') && tar.includes(await readFile(fixture('side.png'))));
  assert.equal((await fetch(now.parts[0]?.url ?? '')).status, 410);
});

test('people who are here already are asked once: nothing waits for it, no workspace appears, and the first answer stands', async () => {
  const old = 'invited@example.test';
  const run = async (more: Record<string, string>, work: (there: { baseUrl: string }) => Promise<void>): Promise<void> => {
    const config = loadConfig({ ...service.env, SIGN_UP: 'invitation', ACCOUNT_PAGE: 'off', SIGN_IN_EMAILS: old, ...more });
    config.http.port = 0;
    const runtime = await startRuntime(config, createLogger('debug', (line) => service.logs.push(line)));
    try { await work({ baseUrl: `http://127.0.0.1:${runtime.port}` }); } finally { await runtime.stop(); }
  };
  const kept = async (): Promise<Record<string, unknown> | undefined> => (await service.database.query<Record<string, unknown>>(`SELECT "agreedTo", "agreedAt", "firstWorkspaceAt" IS NOT NULL AS none_due FROM model_me_auth."user" WHERE "email" = '${old}'`))[0];
  providers.people.google = googlePerson(old);
  // Without the setting nobody is asked, and there is no such route.
  await run({}, async (there) => {
    const browser = visitorTo(there, providers);
    assert.equal(await browser.signIn('google'), '/library');
    assert.equal('askTerms' in ((await boardOf(browser)).body as object), false);
    assert.equal('askTerms' in (await browser.session()), false);
    assert.equal((await browser.request('POST', '/v1/account/agreement', AGREED)).status, 404);
  });
  assert.deepEqual(await kept(), { agreedTo: null, agreedAt: null, none_due: false });
  await run({ ASK_TERMS: 'on' }, async (there) => {
    const browser = visitorTo(there, providers);
    assert.equal((await browser.request('POST', '/v1/account/agreement', AGREED)).status, 401);
    assert.equal('askTerms' in (await browser.session()), false, 'nobody is asked who is not known');
    assert.equal(await browser.signIn('google'), '/library');
    const texts = { termsVersion: VERSION, termsUrl: `${SITE}/terms`, privacyUrl: `${SITE}/privacy` };
    assert.deepEqual((await browser.session() as unknown as Record<string, unknown>).askTerms, texts);
    assert.equal(((await boardOf(browser)).body as { askTerms?: true }).askTerms, true, 'and the library page hears of it with the board');
    const own = (await browser.request('POST', '/v1/workspaces', { name: 'Goes on' })).body as { workspaceId: string };
    assert.ok(own.workspaceId, 'without an answer everything goes on');
    const other = await browser.request('POST', '/v1/account/agreement', { agreedTo: '2020-01-01' });
    assert.deepEqual([other.status, (other.body as { error: { code: string } }).error.code], [409, 'terms_changed']);
    for (const wrong of [{}, { agreedTo: VERSION, more: true }, { agreedTo: 1 }]) assert.equal((await browser.request('POST', '/v1/account/agreement', wrong)).status, 400);
    assert.equal((await kept())?.agreedTo, null);
    const answers = await Promise.all([1, 2].map(() => browser.request('POST', '/v1/account/agreement', AGREED)));
    assert.deepEqual(answers.map(({ status, body }) => [status, body]), [[200, { agreed: true }], [200, { agreed: true }]]);
    assert.equal('askTerms' in (await browser.session()), false);
    assert.equal('askTerms' in ((await boardOf(browser)).body as object), false);
    await service.database.query('DELETE FROM model_me.workspaces WHERE id = $1', [own.workspaceId]);
    assert.equal(await browser.signIn('google'), '/library');
    assert.deepEqual((await browser.session()).workspaces, [], 'agreeing makes no library appear');
  });
  const first = await kept();
  assert.deepEqual([first?.agreedTo, first?.none_due], [VERSION, true]);
  // Newer texts ask nobody again who agreed before (decision 0027).
  await run({ ASK_TERMS: 'on', TERMS_VERSION: '2027-01-01' }, async (there) => {
    const browser = visitorTo(there, providers);
    assert.equal(await browser.signIn('google'), '/library');
    assert.equal('askTerms' in (await browser.session()), false);
    assert.equal((await browser.request('POST', '/v1/account/agreement', { agreedTo: '2027-01-01' })).status, 200);
  });
  assert.deepEqual(await kept(), first);
});
