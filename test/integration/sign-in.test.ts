import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { betterAuth } from 'better-auth';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { runAcceptance } from '../acceptance/flow.ts';
import { CLIENTS, gitHubPerson, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { browserFor, connectAsApp, createLibraryDatabase, OWNER, signIn, startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';
import { startRecorder } from '../support/recorder.ts';
import { callbackOf, SITE, SITE_ENV, visitorTo } from '../support/visitor.ts';
import type { Visitor } from '../support/visitor.ts';

const INVITED = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'].map((name) => `Canary-${name}@Example.test`);
const email = (n: number): string => (INVITED[n] ?? assert.fail()).toLowerCase();
const env = { ...SITE_ENV, ...CLIENTS.google, ...CLIENTS.github, SIGN_IN_EMAILS: INVITED.join(', ') };

let providers: FakeProviders;
let service: TestService;
const visitor = (): Visitor => visitorTo(service, providers);
before(async () => {
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService(env);
});
beforeEach(() => { providers.state.mode = 'up'; });
after(async () => {
  await service.stop();
  await providers.close();
});

const errorOf = (answer: { status: number; body: Record<string, unknown> }): [number, string] => [answer.status, (answer.body.error as { code: string }).code];
const rows = async (): Promise<Record<string, number>> =>
  (await service.database.query<Record<string, number>>('SELECT (SELECT count(*)::int FROM model_me_auth."user") AS users, (SELECT count(*)::int FROM model_me_auth."account") AS accounts, (SELECT count(*)::int FROM model_me_auth."session") AS sessions'))[0] ?? {};
/** The same settings but for `over`, against the same database: a restart with a changed setting. */
async function restarted(over: NodeJS.ProcessEnv): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const config = loadConfig({ ...service.env, ...over });
  config.http.port = 0;
  const runtime = await startRuntime(config, createLogger('debug', (line) => service.logs.push(line)));
  return { baseUrl: `http://127.0.0.1:${runtime.port}`, stop: runtime.stop };
}

for (const provider of ['google', 'github'] as const) {
  test(`${provider}: from the button to a workspace`, async () => {
    const person = email(provider === 'google' ? 0 : 1);
    providers.people.google = googlePerson(person.toUpperCase());
    providers.people.github = gitHubPerson(person);
    const browser = visitor();
    assert.deepEqual(await browser.session(), { signedIn: false, workspaces: [], signInWith: ['google', 'github'], firstTime: false });
    const at = await browser.start(provider);
    const asked = new URL(at).searchParams;
    assert.equal(asked.get('redirect_uri'), callbackOf(provider));
    assert.deepEqual([asked.get('code_challenge_method'), asked.get('access_type'), asked.get('include_granted_scopes')], ['S256', null, null]);
    assert.deepEqual((asked.get('scope') ?? '').split(' ').sort(), provider === 'google' ? ['email', 'openid', 'profile'] : ['read:user', 'user:email']);
    assert.equal(asked.get('prompt'), provider === 'google' ? 'select_account' : null);
    assert.equal(new URL(at).host, provider === 'google' ? 'accounts.google.com' : 'github.com');

    const landed = await browser.comeBack(await providers.decide(at));
    assert.equal(landed.to, '/library');
    const session = landed.headers.getSetCookie().find((item) => item.includes('session_token')) ?? '';
    assert.match(session, /^__Secure-model_me\.session_token=/);
    for (const rule of [/; HttpOnly/i, /; Secure/i, /; SameSite=Lax/i, /; Path=\//i]) assert.match(session, rule);
    assert.doesNotMatch(session, /; Domain=/i);
    assert.deepEqual(await browser.session(), { signedIn: true, workspaces: [], signInWith: ['google', 'github'], firstTime: false, email: person, agentAddress: `${service.baseUrl}/mcp` });
    const made = await browser.request('POST', '/v1/workspaces', { name: 'Studio' });
    assert.equal(made.status, 200);
    assert.equal((await browser.session()).workspaces.length, 1);
    assert.deepEqual((await browser.methods()).map((item) => [Object.keys(item).sort().join(), item.providerId]), [['id,providerId', provider]]);

    // Out, and in again: the same account.
    assert.deepEqual((await browser.request('POST', '/v1/account/sign-out')).body, { signedIn: false });
    assert.equal((await browser.session()).signedIn, false);
    assert.equal(await browser.signIn(provider), '/library');
    assert.equal((await browser.session()).workspaces.length, 1);
  });
}

test('the state cookie is Lax, HttpOnly, Secure and belongs to the exact host', async () => {
  const answer = await visitor().request('POST', '/api/auth/sign-in/social', { provider: 'google' });
  assert.deepEqual(Object.keys(answer.body).sort(), ['redirect', 'url']);
  const cookies = answer.headers.getSetCookie();
  assert.ok(cookies.length > 0);
  for (const cookie of cookies) {
    assert.match(cookie, /^__Secure-model_me\./);
    for (const rule of [/; HttpOnly/i, /; Secure/i, /; SameSite=Lax/i]) assert.match(cookie, rule);
    assert.doesNotMatch(cookie, /; Domain=/i);
  }
});

test('not invited, not verified, no address: a fixed code, and nothing is written', async () => {
  const before = await rows();
  const outsider = visitor();
  providers.people.google = googlePerson('stranger@example.test');
  assert.equal(await outsider.signIn('google'), '/login?error=not_invited');
  providers.people.github = gitHubPerson('stranger@example.test');
  assert.equal(await outsider.signIn('github'), '/login?error=not_invited');
  // The invited address, but the provider does not vouch for it.
  providers.people.google = googlePerson(email(2), { email_verified: false });
  assert.equal(await outsider.signIn('google'), '/login?error=email_not_verified');
  providers.people.github = gitHubPerson(email(2), { emails: [{ email: email(2), primary: true, verified: false, visibility: null }] });
  assert.equal(await outsider.signIn('github'), '/login?error=email_not_verified');
  // An invited address on the public profile is not proof of anything: the primary one counts.
  providers.people.github = gitHubPerson('stranger@example.test', { email: email(2) });
  assert.equal(await outsider.signIn('github'), '/login?error=not_invited');
  providers.people.github = gitHubPerson(email(2), { emails: [] });
  assert.equal(await outsider.signIn('github'), '/login?error=email_not_verified');
  assert.equal((await outsider.session()).signedIn, false);
  assert.deepEqual(await rows(), before);
});

test('an unverified address does not open the account of the person who has it', async () => {
  providers.people.google = googlePerson(email(2));
  assert.equal(await visitor().signIn('google'), '/library');
  const before = await rows();
  providers.people.github = gitHubPerson(email(2), { emails: [{ email: email(2), primary: true, verified: false, visibility: null }] });
  assert.equal(await visitor().signIn('github'), '/login?error=email_not_verified');
  assert.deepEqual(await rows(), before);
});

test('an address that now belongs to another account at the provider does not open the first person’s library', async () => {
  const before = await rows();
  providers.people.google = googlePerson(email(2), { sub: '111111111111111111111' });
  assert.equal(await visitor().signIn('google'), '/login?error=not_verified');
  assert.deepEqual(await rows(), before);
});

test('taken off the list: no access from the next request on, with any connected method, and back again when invited again', async () => {
  const person = visitor();
  providers.people.google = googlePerson(email(3));
  providers.people.github = gitHubPerson('other-address-3@example.test');
  assert.equal(await person.signIn('google'), '/library');
  assert.equal(await person.connect('github'), '/start');
  await person.request('POST', '/v1/workspaces', { name: 'Kept' });
  const without = await restarted({ SIGN_IN_EMAILS: `other-address-3@example.test, ${email(0)}` });
  try {
    const same = visitorTo(without, providers);
    for (const [name, value] of person.cookies) same.cookies.set(name, value);
    assert.deepEqual(await same.session(), { signedIn: false, workspaces: [], signInWith: ['google', 'github'], firstTime: false });
    for (const [method, path] of [['POST', '/v1/workspaces'], ['GET', '/api/auth/list-accounts'], ['POST', '/api/auth/link-social'], ['POST', '/api/auth/unlink-account']] as const) {
      assert.deepEqual(errorOf(await same.request(method, path, { name: 'x' })), [401, 'unauthenticated'], path);
    }
    // The connected method's own address is on the list, but the account's is not.
    const before = await rows();
    assert.equal(await visitorTo(without, providers).signIn('github'), '/login?error=not_invited');
    assert.equal(await visitorTo(without, providers).signIn('google'), '/login?error=not_invited');
    assert.deepEqual(await rows(), before);
  } finally {
    await without.stop();
  }
  assert.deepEqual((await person.session()).workspaces.map((item) => item.name), ['Kept']);
});

test('the same address at both providers is one account, whichever button came first', async () => {
  for (const [n, first, second] of [[4, 'google', 'github'], [5, 'github', 'google']] as const) {
    providers.people.google = googlePerson(email(n));
    providers.people.github = gitHubPerson(email(n));
    const one = visitor();
    assert.equal(await one.signIn(first), '/library');
    const { workspaceId } = (await one.request('POST', '/v1/workspaces', { name: 'Studio' })).body;
    const two = visitor();
    assert.equal(await two.signIn(second), '/library');
    assert.deepEqual((await two.session()).workspaces.map((item) => item.workspaceId), [workspaceId]);
    assert.deepEqual((await two.methods()).map((item) => item.providerId).sort(), ['github', 'google']);
  }
});

test('a method with a different address is connected from the account, and then both buttons open the same library', async () => {
  const owner = visitor();
  providers.people.google = googlePerson(email(6));
  providers.people.github = gitHubPerson('canary-elsewhere@example.test');
  assert.equal(await visitor().signIn('github'), '/login?error=not_invited', 'not before it is connected');
  assert.equal(await owner.signIn('google'), '/library');
  await owner.request('POST', '/v1/workspaces', { name: 'Studio' });
  assert.equal(await owner.connect('github', 'cancel'), '/start?error=cancelled');
  assert.equal(await owner.connect('github'), '/start');
  assert.equal(await owner.connect('google'), '/start', 'connecting the same one again changes nothing');
  const other = visitor();
  assert.equal(await other.signIn('github'), '/library');
  const session = await other.session();
  assert.deepEqual([session.email, session.workspaces.map((item) => item.name)], [email(6), ['Studio']]);
  assert.equal((await service.database.query('SELECT 1 FROM model_me_auth."user" WHERE "email" = $1', ['canary-elsewhere@example.test'])).length, 0);

  // Disconnected, the other address is a stranger again; the last method stays.
  const methods = await owner.methods();
  const idOf = (provider: string): string => methods.find((item) => item.providerId === provider)?.id ?? assert.fail();
  assert.deepEqual((await owner.request('POST', '/api/auth/unlink-account', { accountId: idOf('github') })).body, { status: true });
  assert.equal(await visitor().signIn('github'), '/login?error=not_invited');
  assert.deepEqual(errorOf(await owner.request('POST', '/api/auth/unlink-account', { accountId: idOf('google') })), [409, 'last_sign_in_method']);
  assert.equal((await owner.methods()).length, 1);
});

test('the method that stays is one that is on here: a connected one whose provider is off does not count', async () => {
  const owner = visitor();
  providers.people.google = googlePerson(email(12));
  providers.people.github = gitHubPerson(email(12));
  assert.equal(await owner.signIn('google'), '/library');
  assert.equal(await owner.connect('github'), '/start');
  const only = await restarted({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' });
  try {
    const person = visitorTo(only, providers);
    assert.equal(await person.signIn('github'), '/library');
    const methods = await person.methods();
    const idOf = (provider: string): string => methods.find((item) => item.providerId === provider)?.id ?? assert.fail();
    const disconnect = (provider: string) => person.request('POST', '/api/auth/unlink-account', { accountId: idOf(provider) });
    assert.deepEqual(errorOf(await disconnect('github')), [409, 'last_sign_in_method']);
    assert.equal((await person.methods()).length, 2);
    assert.deepEqual((await disconnect('google')).body, { status: true }, 'the one that is off can go');
    assert.deepEqual(errorOf(await disconnect('github')), [409, 'last_sign_in_method']);
    assert.equal(await visitorTo(only, providers).signIn('github'), '/library');
  } finally {
    await only.stop();
  }
});

test('GitHub: the address is always the primary one, whatever the profile shows', async () => {
  const entry = (address: string, primary: boolean, verified: boolean) => ({ email: address, primary, verified, visibility: primary ? 'private' : 'public' });
  const before = await rows();
  const outsider = visitor();
  // A primary address that is not verified, next to an invited public one that is.
  providers.people.github = gitHubPerson(email(13), { email: email(13), emails: [entry(email(13), false, true), entry('canary-primary@example.test', true, false)] });
  assert.equal(await outsider.signIn('github'), '/login?error=email_not_verified');
  // No primary address, and a list that cannot be read.
  providers.people.github = gitHubPerson(email(13), { email: email(13), emails: [entry(email(13), false, true)] });
  assert.equal(await outsider.signIn('github'), '/login?error=email_not_verified');
  providers.people.github = gitHubPerson(email(13), { email: email(13) });
  try {
    for (const answer of ['refused', 'garbled'] as const) {
      providers.state.emails = answer;
      assert.equal(await outsider.signIn('github'), '/login?error=not_verified', answer);
    }
  } finally {
    providers.state.emails = 'list';
  }
  assert.deepEqual(await rows(), before);

  // The public address is somebody's other one, which is not invited.
  const profile = { email: 'canary-public@example.test', emails: [entry('canary-public@example.test', false, true), entry(email(13), true, true)] };
  providers.people.github = gitHubPerson(email(13), profile);
  const person = visitor();
  assert.equal(await person.signIn('github'), '/library');
  assert.equal((await person.session()).email, email(13));

  // Connected, it is known by its account number, but still only while the list can be read.
  const { id } = providers.people.github;
  providers.people.github = gitHubPerson('canary-moved@example.test', { id });
  const again = visitor();
  assert.equal(await again.signIn('github'), '/library');
  assert.equal((await again.session()).email, email(13));
  providers.state.emails = 'refused';
  try {
    assert.equal(await visitor().signIn('github'), '/login?error=not_verified');
  } finally {
    providers.state.emails = 'list';
  }

  const tokens = providers.issued.filter((token) => token.startsWith('gho_'));
  const stored = JSON.stringify(await Promise.all(['user', 'account', 'session', 'verification'].map((table) => service.database.query(`SELECT * FROM model_me_auth."${table}"`))));
  assert.ok(tokens.length >= 7);
  for (const token of tokens) assert.ok(!stored.includes(token) && !service.logs.join('').includes(token));
});

test('disconnecting works in a session older than a day, and two at once leave one method', async () => {
  const owner = visitor();
  providers.people.google = googlePerson(email(7));
  providers.people.github = gitHubPerson(email(7));
  assert.equal(await owner.signIn('google'), '/library');
  assert.equal(await owner.connect('github'), '/start');
  await service.database.query(`UPDATE model_me_auth."session" SET "createdAt" = now() - interval '3 days' WHERE "userId" = (SELECT "id" FROM model_me_auth."user" WHERE "email" = $1)`, [email(7)]);
  const answers = await Promise.all((await owner.methods()).map((item) => owner.request('POST', '/api/auth/unlink-account', { accountId: item.id })));
  assert.deepEqual(answers.map((item) => item.status).sort(), [200, 409]);
  assert.equal((await owner.methods()).length, 1);
});

test('two people: each sees only their own, and nobody takes over or disconnects the other’s method', async () => {
  const [one, two] = [visitor(), visitor()];
  providers.people.google = googlePerson(email(8));
  providers.people.github = gitHubPerson('canary-of-eight@example.test');
  assert.equal(await one.signIn('google'), '/library');
  assert.equal(await one.connect('github'), '/start');
  const mine = (await one.request('POST', '/v1/workspaces', { name: 'One' })).body.workspaceId as string;
  const agent = (await one.request('POST', '/v1/agents', { workspaceId: mine, name: 'Agent' })).body.agentId;

  providers.people.google = googlePerson(email(9));
  assert.equal(await two.signIn('google'), '/library');
  assert.deepEqual((await two.session()).workspaces, []);
  assert.deepEqual(errorOf(await two.request('GET', `/v1/agents?workspaceId=${mine}`)), [404, 'not_found']);
  assert.deepEqual(errorOf(await two.request('POST', '/v1/agents', { workspaceId: mine, name: 'x' })), [404, 'not_found']);
  assert.deepEqual(errorOf(await two.request('POST', '/v1/agents/revoke', { agentId: agent })), [404, 'not_found']);
  assert.deepEqual(errorOf(await two.request('GET', `/v1/workspaces/activity?workspaceId=${mine}`)), [404, 'not_found']);

  assert.equal(await two.connect('github'), '/start?error=method_in_use');
  providers.people.github = gitHubPerson(email(9));
  assert.equal(await two.connect('github'), '/start');
  for (const method of await one.methods()) assert.deepEqual(errorOf(await two.request('POST', '/api/auth/unlink-account', { accountId: method.id })), [404, 'not_found']);
  assert.equal((await one.methods()).length, 2);
  assert.equal((await one.session()).workspaces.length, 1);
});

test('the database itself keeps a method with one person, and one of each kind per person', async () => {
  const app = await connectAsApp(service.appUrl);
  try {
    const [row] = await service.database.query<{ accountId: string; providerId: string; userId: string }>('SELECT "accountId", "providerId", "userId" FROM model_me_auth."account" LIMIT 1');
    const other = (await service.database.query<{ id: string }>('SELECT "id" FROM model_me_auth."user" WHERE "id" <> $1 LIMIT 1', [row?.userId]))[0];
    const insert = 'INSERT INTO model_me_auth."account" ("id", "accountId", "providerId", "userId", "updatedAt") VALUES ($1, $2, $3, $4, now())';
    await assert.rejects(app.query(insert, ['x1', row?.accountId, row?.providerId, other?.id]), { code: '23505' });
    await assert.rejects(app.query(insert, ['x2', 'another-number', row?.providerId, row?.userId]), { code: '23505' });
  } finally {
    await app.end();
  }
});

test('used, missing, foreign and expired state, another browser, and a code of somebody else: refused', async () => {
  providers.people.google = googlePerson(email(10));
  const person = visitor();
  const back = await providers.decide(await person.start('google'));
  const stateCookies = new Map(person.cookies);
  // Another browser finishes it.
  assert.equal((await visitor().comeBack(back)).to, '/login?error=not_verified');

  const again = visitor();
  const address = await providers.decide(await again.start('google'));
  const cookies = new Map(again.cookies);
  assert.equal((await again.comeBack(address)).to, '/library');
  for (const [name, value] of cookies) again.cookies.set(name, value);
  assert.equal((await again.comeBack(address)).to, '/login?error=not_verified', 'used once');

  const without = new URL(address);
  without.searchParams.delete('state');
  assert.equal((await visitor().comeBack(without.href)).to, '/login?error=not_verified');
  const foreign = visitor();
  const own = new URL(await providers.decide(await foreign.start('google')));
  own.searchParams.set('state', new URL(back).searchParams.get('state') ?? '');
  assert.equal((await foreign.comeBack(own.href)).to, '/login?error=not_verified');
  assert.equal((await visitor().comeBack(callbackOf('google'))).to, '/login?error=not_verified');

  const slow = visitor();
  const late = await providers.decide(await slow.start('google'));
  await service.database.query(`UPDATE model_me_auth."verification" SET "expiresAt" = now() - interval '1 second', "value" = regexp_replace("value", '"expiresAt":[0-9]+', '"expiresAt":1')`);
  assert.equal((await slow.comeBack(late)).to, '/login?error=not_verified');

  // A code issued for another attempt does not pass the PKCE check.
  const thief = visitor();
  const theirs = new URL(await providers.decide(await thief.start('google')));
  const victims = new URL(await providers.decide(await visitor().start('google')));
  theirs.searchParams.set('code', victims.searchParams.get('code') ?? '');
  assert.equal((await thief.comeBack(theirs.href)).to, '/login?error=not_verified');
  assert.equal((await thief.session()).signedIn, false);
  assert.ok(stateCookies.size > 0);
});

test('a callback of the other provider does not finish a sign-in', async () => {
  const person = visitor();
  const back = await providers.decide(await person.start('google'));
  assert.equal((await person.comeBack(back.replace('/callback/google', '/callback/github'))).to, '/login?error=not_verified');
  assert.equal((await person.session()).signedIn, false);
});

test('cancelling, unknown words from a provider, and a provider that is down or silent', async () => {
  const person = visitor();
  assert.equal(await person.signIn('google', 'cancel'), '/login?error=cancelled');
  assert.equal(await person.signIn('github', 'cancel'), '/login?error=cancelled');
  const back = new URL(await providers.decide(await person.start('google'), 'cancel'));
  back.searchParams.set('error', 'canary<script>');
  assert.equal((await person.comeBack(back.href)).to, '/login?error=not_verified');
  for (const provider of ['google', 'github'] as const) {
    const address = await providers.decide(await person.start(provider));
    providers.state.mode = 'down';
    assert.equal((await person.comeBack(address)).to, '/login?error=not_verified', provider);
    providers.state.mode = 'up';
  }
  assert.equal((await person.session()).signedIn, false);
});

test('on the way to a board: signing in ends there, a wrong turn does not lose it, and only two ids can say which', async () => {
  const [library, project] = [`wsp_${'0'.repeat(26)}`, `prj_${'0'.repeat(26)}`];
  const begin = async (body: object) => {
    const person = visitor();
    const answer = await person.request('POST', '/api/auth/sign-in/social', { provider: 'google', ...body });
    return { person, answer, decide: async (decision: 'approve' | 'cancel') => (await person.comeBack(await providers.decide(answer.body.url as string, decision))).to };
  };
  providers.people.google = googlePerson(email(0));
  for (const [body, query] of [[{ library }, `library=${library}`], [{ project }, `project=${project}`], [{ project, library }, `library=${library}&project=${project}`]] as const) {
    assert.equal(await (await begin(body)).decide('approve'), `/library?${query}`);
    assert.equal(await (await begin(body)).decide('cancel'), `/login?${query}&error=cancelled`);
  }
  for (const field of ['library', 'project'] as const) {
    const good = { library, project }[field];
    const other = { library: project, project: library }[field];
    for (const bad of ['https://evil.example/', '//evil.example', `/library?${field}=${good}`, `${good}/`, `${good}\n`, `${good}\r\nLocation: x`, `${good}&error=x`, `${good}0`, good.toUpperCase(), other, '', null, [good]]) {
      assert.deepEqual(errorOf((await begin({ [field]: bad })).answer), [400, 'invalid_input'], JSON.stringify(bad));
    }
  }
});

test('where the browser goes and what is asked for are ours to say: every other field is refused', async () => {
  const person = visitor();
  for (const extra of [
    { callbackURL: 'https://evil.example/' }, { errorCallbackURL: 'https://evil.example/' }, { newUserCallbackURL: '/x' }, { disableRedirect: true }, { scopes: ['repo'] },
    { idToken: { token: 'x' } }, { requestSignUp: true }, { loginHint: 'x' }, { additionalParams: { prompt: 'none' } }, { additionalData: { a: 1 } },
  ]) {
    assert.deepEqual(errorOf(await person.request('POST', '/api/auth/sign-in/social', { provider: 'google', ...extra })), [400, 'invalid_input'], JSON.stringify(extra));
  }
  for (const provider of ['apple', 'password', '', null]) assert.deepEqual(errorOf(await person.request('POST', '/api/auth/sign-in/social', { provider })), [400, 'invalid_input']);
  // A changed redirect address is stopped by the provider, and the code is bound to it.
  const at = new URL(await person.start('google'));
  at.searchParams.set('redirect_uri', 'https://evil.example/api/auth/callback/google');
  await assert.rejects(providers.decide(at.href), /redirect_uri_mismatch/);
});

test('the browser routes keep the exact origin rule, take JSON only and send no CORS header', async () => {
  const person = visitor();
  for (const path of ['/api/auth/sign-in/social', '/api/auth/link-social', '/api/auth/unlink-account']) {
    for (const origin of ['https://evil.example', 'http://www.model-me.test', 'https://model-me.test', 'https://www.model-me.test:8443', 'null']) {
      assert.deepEqual(errorOf(await person.request('POST', path, { provider: 'google' }, { origin })), [403, 'origin_not_allowed'], `${path} ${origin}`);
    }
    assert.deepEqual(errorOf(await person.request('POST', path, {}, { 'content-type': 'text/plain' })), [415, 'unsupported_media_type']);
  }
  assert.deepEqual(errorOf(await person.request('GET', '/api/auth/list-accounts', undefined, { 'sec-fetch-site': 'cross-site' })), [403, 'origin_not_allowed']);
  assert.equal((await person.request('POST', '/api/auth/sign-in/social', { provider: 'google' })).headers.get('access-control-allow-origin'), null);
});

test('of everything the installed library registers, only the listed routes can be reached', async () => {
  const library = betterAuth({ secret: 'x'.repeat(32), baseURL: SITE, logger: { disabled: true }, emailAndPassword: { enabled: true }, socialProviders: { google: { clientId: 'x', clientSecret: 'x' } } });
  const registered = Object.values(library.api).flatMap((endpoint) => {
    const { path, options } = endpoint as { path?: string; options?: { method?: string | string[] } };
    return typeof path === 'string' ? [options?.method ?? 'GET'].flat().map((method) => ({ method, path })) : [];
  });
  assert.ok(registered.length > 25, `${registered.length} routes`);
  for (const known of ['/sign-up/email', '/sign-in/email', '/change-email', '/update-user', '/delete-user', '/get-access-token', '/refresh-token', '/get-session', '/sign-out', '/callback/:id']) assert.ok(registered.some((item) => item.path === known), known);
  const REACHABLE = ['POST /sign-in/social', 'GET /callback/google', 'GET /callback/github', 'POST /link-social', 'GET /list-accounts', 'POST /unlink-account'];
  const person = visitor();
  providers.people.google = googlePerson(email(11));
  assert.equal(await person.signIn('google'), '/library');
  const opened: string[] = [];
  const paths = new Set(registered.flatMap(({ path }) => (path === '/callback/:id' ? ['/callback/google', '/callback/github', '/callback/apple'] : [path.replace(/:[a-z]+/gi, 'x')])));
  for (const path of paths) {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      person.address = `192.0.2.${1 + (opened.length % 250)}`;
      const answer = await person.request(method, `/api/auth${path}`, {});
      if (answer.status !== 404) opened.push(`${method} ${path}`);
      else assert.deepEqual(errorOf(answer), [404, 'not_found'], path);
    }
  }
  assert.deepEqual(opened.sort(), [...REACHABLE].sort());

  // With a password besides, two more, and still no way to make an account with one.
  const both = await restarted({ PASSWORD_SIGN_IN: 'on' });
  try {
    const at = visitorTo(both, providers);
    const more: string[] = [];
    for (const path of paths) {
      for (const method of ['GET', 'POST']) {
        at.address = `192.0.3.${1 + (more.length % 250)}`;
        if ((await at.request(method, `/api/auth${path}`, {})).status !== 404) more.push(`${method} ${path}`);
      }
    }
    assert.deepEqual(more.sort(), [...REACHABLE, 'POST /sign-in/email', 'POST /change-password'].sort());
  } finally {
    await both.stop();
  }
  for (const path of ['/api/auth', '/api/auth/', '/api/auth//sign-in/social', '/api/auth/../auth/get-session', '/api/auth/%73ign-up/email']) assert.equal((await person.request('GET', path)).status, 404, path);
  assert.equal((await person.session()).signedIn, true);
});

test('where a provider is on, nothing about a password is there and the command gives no code; a provider that is off has no route', async () => {
  for (const path of ['/v1/account/setup', '/v1/account/password']) assert.deepEqual(errorOf(await visitor().request('POST', path, { setupCode: 'AAAAA-AAAAA-AAAAA-AAAAA', ...OWNER })), [404, 'not_found'], path);
  await assert.rejects(service.setupCommand());
  const only = await restarted({ GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' });
  try {
    const person = visitorTo(only, providers);
    assert.deepEqual((await person.session()).signInWith, ['google']);
    assert.deepEqual(errorOf(await person.request('POST', '/api/auth/sign-in/social', { provider: 'github' })), [404, 'not_found']);
    assert.equal((await person.request('GET', '/api/auth/callback/github?code=x&state=x')).status, 404);
  } finally {
    await only.stop();
  }
});

test('without a provider nothing of it is there, and a session begun with one opens nothing', async () => {
  const person = visitor();
  providers.people.google = googlePerson(email(0));
  assert.equal(await person.signIn('google'), '/library');
  const none = await restarted({ GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '', GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' });
  try {
    const same = visitorTo(none, providers);
    for (const [name, value] of person.cookies) same.cookies.set(name, value);
    assert.deepEqual(await same.session(), { signedIn: false, workspaces: [], signInWith: ['password'], firstTime: true });
    for (const [method, path] of [['GET', '/api/auth/list-accounts'], ['POST', '/api/auth/unlink-account']] as const) assert.equal((await same.request(method, path, { accountId: 'x' })).status, 401, path);
    for (const [method, path] of [['POST', '/api/auth/sign-in/social'], ['GET', '/api/auth/callback/google'], ['POST', '/api/auth/link-social']] as const) {
      assert.equal((await same.request(method, path, { provider: 'google' })).status, 404, path);
    }
  } finally {
    await none.stop();
  }
});

test('the owner’s session opens nothing where only a provider is on', async () => {
  const community = await startTestService();
  try {
    const owner = await signIn(community);
    const config = loadConfig({ ...community.env, ...CLIENTS.google, SIGN_IN_EMAILS: email(0) });
    config.http.port = 0;
    const runtime = await startRuntime(config, createLogger('error', () => undefined));
    const session = await browserFor(community.baseUrl)('GET', '/v1/account/session', undefined, { cookie: owner.cookie() });
    assert.equal(session.body.signedIn, true);
    const after = await fetch(`http://127.0.0.1:${runtime.port}/v1/account/session`, { headers: { cookie: owner.cookie() } });
    assert.deepEqual(await after.json(), { signedIn: false, workspaces: [], signInWith: ['google'], firstTime: false });
    await runtime.stop();
  } finally {
    await community.stop();
  }
});

test('too many tries are counted per client address, whatever address headers the client sends itself', async () => {
  const person = visitor();
  const forged = (n: number): Record<string, string> => ({ 'x-forwarded-for': `10.0.0.${n}`, 'x-real-ip': `10.0.1.${n}`, 'x-model-me-client-address': `10.0.2.${n}`, 'cf-connecting-ip': `10.0.3.${n}`, forwarded: `for=10.0.4.${n}` });
  const statuses: number[] = [];
  let limited: Awaited<ReturnType<Visitor['request']>> | undefined;
  for (let n = 1; n <= 12; n += 1) {
    const answer = await person.request('POST', '/api/auth/sign-in/social', { provider: 'google' }, forged(n));
    statuses.push(answer.status);
    if (answer.status === 429) limited = answer;
  }
  assert.deepEqual(statuses, [...Array<number>(10).fill(200), 429, 429]);
  assert.ok(limited);
  assert.deepEqual(errorOf(limited), [429, 'rate_limited']);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await visitor().request('POST', '/api/auth/sign-in/social', { provider: 'google' })).status, 200, 'another address is not affected');

  const caller = visitor();
  let last = '';
  for (let n = 1; n <= 31; n += 1) last = (await caller.comeBack(`${callbackOf('google')}?state=x&code=x`)).to;
  assert.equal(last, '/login?error=too_many_tries');
});

test('the database out of reach: the person comes back with a code, and the page hears that it can be tried again', async () => {
  const broken = await restarted({});
  const person = visitorTo(broken, providers);
  const address = await providers.decide(await person.start('google'));
  await service.database.query('ALTER TABLE model_me_auth."verification" RENAME TO "verification_away"');
  try {
    assert.equal((await person.comeBack(address)).to, '/login?error=unavailable');
  } finally {
    await service.database.query('ALTER TABLE model_me_auth."verification_away" RENAME TO "verification"');
    await broken.stop();
  }
});

test('stored: no provider token, no picture, no trace of where a session came from', async () => {
  const accounts = await service.database.query('SELECT * FROM model_me_auth."account"');
  assert.ok(accounts.length > 10);
  for (const row of accounts) for (const name of ['accessToken', 'refreshToken', 'idToken', 'accessTokenExpiresAt', 'refreshTokenExpiresAt', 'password']) assert.equal(row[name], null, name);
  for (const row of await service.database.query('SELECT * FROM model_me_auth."user"')) assert.deepEqual([row.image, row.emailVerified], [null, true]);
  for (const row of await service.database.query('SELECT * FROM model_me_auth."session"')) assert.deepEqual([row.ipAddress, row.userAgent], [null, null]);
  const dump = JSON.stringify(await Promise.all(['user', 'account', 'session', 'verification'].map((table) => service.database.query(`SELECT * FROM model_me_auth."${table}"`))));
  assert.ok(providers.issued.length > 20);
  for (const token of providers.issued) assert.ok(!dump.includes(token));
  assert.ok(!dump.includes('pictures.example.test'));
});

test('nothing private is in the log, and no request left for anywhere but the two providers', () => {
  const log = service.logs.join('');
  assert.match(log, /"route":"\/api\/auth\/callback\/google"/);
  assert.match(log, /"event":"account.sign_in_refused"/);
  assert.doesNotMatch(log, /canary|example\.test|stranger|code=|state=|session_token|Studio|ya29|gho_|198\.51|test-google-client|test-github-client/i);
  for (const token of providers.issued) assert.ok(!log.includes(token));
  for (const asked of providers.authorizations) assert.ok(!log.includes(asked.get('state') ?? '-'));
  assert.deepEqual(providers.outside, []);
});

test('the acceptance walk-through runs with a signed-in cookie, and the sign-in is counted once, with nothing about the person', async () => {
  const recorder = await startRecorder();
  const plain = await startTestService({ ...recorder.env, ...CLIENTS.google, SIGN_IN_EMAILS: email(0) });
  try {
    providers.state.redirectUris.add(`${plain.baseUrl}/api/auth/callback/google`);
    providers.people.google = googlePerson(email(0));
    const owner = visitorTo(plain, providers, plain.baseUrl);
    assert.equal(await owner.signIn('google'), '/library');
    assert.equal(await owner.connect('google'), '/start', 'connecting is not another sign-in');
    providers.people.google = googlePerson('stranger@example.test');
    assert.equal(await visitorTo(plain, providers, plain.baseUrl).signIn('google'), '/login?error=not_invited');
    const lines: string[] = [];
    await runAcceptance({ baseUrl: plain.baseUrl, sessionCookie: owner.cookie(), log: (line) => lines.push(line) });
    assert.ok(![...owner.cookies.values()].some((value) => lines.join('').includes(value)));
    assert.equal((await owner.session()).signedIn, false, 'signed out at the end');
  } finally {
    await plain.stop();
    await recorder.close();
  }
  assert.equal(recorder.events().filter((item) => item.event === 'owner_signed_in').length, 1);
  for (const { body } of recorder.requests) assert.doesNotMatch(body, /canary|example\.test|google|github|sign_in_refused|session_token/i);
});

test('the schema has what the installed library expects', async () => {
  const { database } = await createLibraryDatabase();
  try {
    const columns = await database.query<{ t: string; c: string }>("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = 'model_me_auth'");
    const { getAuthTables } = await import('better-auth/db');
    for (const [table, { fields }] of Object.entries(getAuthTables({}))) {
      for (const field of ['id', ...Object.keys(fields)]) assert.ok(columns.some((item) => item.t === table && item.c === field), `${table}.${field}`);
    }
  } finally {
    await database.drop();
  }
});
