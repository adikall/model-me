import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { AccountError, accountApi, failureText } from '../../src/lib/account.ts';
import { createFakeAccount, COMMON_PASSWORD, EXPIRED_CODE, FAKE_MCP_URL, GOOD_CODE, OWNER } from '../support/fake-account.ts';

/** A browser-like fetch over the fake: same origin, with a cookie jar the caller cannot read. */
function browser(fake = createFakeAccount()) {
  let cookie = '';
  const sent: { url: string; method: string; body: string }[] = [];
  const fetcher = async (input: string, init: RequestInit = {}) => {
    sent.push({ url: input, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : '' });
    const response = await fake.handle(new Request(`http://site.test${input}`, { method: init.method, headers: { ...(init.headers as Record<string, string>), ...(cookie ? { cookie } : {}) }, body: init.body }));
    const set = response.headers.get('set-cookie');
    if (set) cookie = /Max-Age=0/.test(set) ? '' : set.split(';')[0];
    return response;
  };
  const control = (path: string, body: object = {}) => fake.handle(new Request(`http://fake.test/__fake/${path}`, { method: 'POST', body: JSON.stringify(body) }));
  /** The browser itself opens an address of the site. */
  const visit = (path: string) => fetcher(path);
  return { api: accountApi(fetcher), sent, control, visit };
}
const kindOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof AccountError);
    assert.ok(error.message.length > 10 && !/undefined|\[object/.test(error.message));
    return error.kind;
  }
  return 'no failure';
};

const ACCOUNT = { setupCode: GOOD_CODE, ...OWNER };

let b: ReturnType<typeof browser>;
beforeEach(() => {
  b = browser();
});

test('the whole flow: code, workspace, agent with a one-time key, connection, first file, revoke, sign out', async () => {
  assert.deepEqual(await b.api.session(), { signedIn: false, workspaces: [], signInWith: ['password'], firstTime: true, email: null, agentAddress: null });
  assert.equal(await b.api.setup(ACCOUNT), '/library');
  const workspace = await b.api.createWorkspace('My characters');
  assert.equal(workspace.name, 'My characters');
  assert.deepEqual(await b.api.session(), { signedIn: true, workspaces: [workspace], signInWith: ['password'], firstTime: false, email: OWNER.email, agentAddress: FAKE_MCP_URL });
  const made = await b.api.createAgent(workspace.workspaceId, 'My agent');
  assert.equal(made.mcpUrl, FAKE_MCP_URL);
  assert.match(made.key, /^mmk_/);
  let [agent] = await b.api.agents(workspace.workspaceId);
  assert.deepEqual(Object.keys(agent).sort(), ['agentId', 'connectedBy', 'createdAt', 'lastSeenAt', 'name', 'revokedAt'], 'the list never carries the key');
  assert.equal(agent.lastSeenAt, null);
  assert.deepEqual(await b.api.activity(workspace.workspaceId), { characterCount: 0, referenceCount: 0, lastSavedAt: null });
  await b.control('agent-seen');
  await b.control('save');
  [agent] = await b.api.agents(workspace.workspaceId);
  assert.ok(agent.lastSeenAt);
  assert.equal((await b.api.activity(workspace.workspaceId)).referenceCount, 3);
  assert.equal(await b.api.revoke(agent.agentId), true);
  assert.ok((await b.api.agents(workspace.workspaceId))[0].revokedAt);
  assert.equal(await b.api.signOut(), true);
  assert.equal((await b.api.session()).signedIn, false);
});

test('codes and keys travel in request bodies, never in an address', async () => {
  await b.api.setup(ACCOUNT);
  const workspace = await b.api.createWorkspace('My characters');
  const made = await b.api.createAgent(workspace.workspaceId, 'My agent');
  await b.api.agents(workspace.workspaceId);
  for (const { url } of b.sent) assert.ok(!url.includes(GOOD_CODE) && !url.includes(OWNER.password) && !url.includes('example.test') && !url.includes(made.key), url);
  assert.equal(b.sent[0].url, '/v1/account/setup');
  assert.deepEqual(JSON.parse(b.sent[0].body), ACCOUNT);
  assert.ok(b.sent.every((r) => r.url.startsWith('/v1/')), 'same origin, account routes only');
});

test('a wrong code and an expired code get the one answer the backend gives, which names both', async () => {
  assert.equal(await kindOf(b.api.setup({ ...ACCOUNT, setupCode: 'nope' })), 'bad-code');
  assert.equal(await kindOf(b.api.setup({ ...ACCOUNT, setupCode: EXPIRED_CODE })), 'bad-code');
  assert.match(failureText('bad-code'), /mistyped, expired or already used/);
});

test('the password: signing in, one answer for a wrong address and a wrong password, changing it, and losing it', async () => {
  assert.equal(await kindOf(b.api.setup({ ...ACCOUNT, password: COMMON_PASSWORD })), 'weak-password');
  await b.api.setup(ACCOUNT);
  assert.equal(await kindOf(b.api.setup(ACCOUNT)), 'bad-code', 'a used code is looked at before everything else');
  await b.api.signOut();
  assert.equal(await kindOf(b.api.signIn('someone@example.test', OWNER.password)), 'wrong-password');
  assert.equal(await kindOf(b.api.signIn(OWNER.email, 'not the password at all')), 'wrong-password');
  assert.equal(await b.api.signIn(OWNER.email, OWNER.password), '/library');
  assert.deepEqual((await b.api.methods()).map((m) => m.provider), ['password']);
  assert.equal(await kindOf(b.api.changePassword('not the password at all', 'eight paper boats at noon')), 'wrong-password');
  assert.equal(await b.api.changePassword(OWNER.password, 'eight paper boats at noon'), true);
  assert.equal(await kindOf(b.api.resetPassword(GOOD_CODE, 'nine paper boats at noon')), 'bad-code', 'the code is used up');
  assert.ok(b.sent.every((r) => !/boats|example/.test(r.url)));
});

test('how long to wait is said in minutes, and a refused address is about the address', async () => {
  const answer = (status: number, error: object, headers = {}) => accountApi(async () => Response.json({ ok: false, error }, { status, headers }));
  await assert.rejects(answer(429, { code: 'rate_limited', message: 'Slow down.' }, { 'retry-after': '840' }).signIn('a', 'b'), /Wait 14 minutes, then try again/);
  await assert.rejects(answer(429, { code: 'rate_limited', message: 'Slow down.' }).signIn('a', 'b'), /Wait a minute, then try again/);
  assert.equal(await kindOf(answer(400, { code: 'invalid_input', message: 'No.', issues: [{ path: 'email', message: 'No.' }] }).setup(ACCOUNT)), 'bad-email');
  assert.equal(await kindOf(answer(409, { code: 'other_address_known', message: 'No.' }).setup(ACCOUNT)), 'other-address');
  assert.equal(await kindOf(answer(409, { code: 'already_set_up', message: 'No.' }).setup(ACCOUNT)), 'set-up');
});

test('a lost session is reported as signed out, wherever it happens', async () => {
  await b.api.setup(ACCOUNT);
  const workspace = await b.api.createWorkspace('My characters');
  await b.control('expire-sessions');
  assert.equal(await kindOf(b.api.agents(workspace.workspaceId)), 'signed-out');
  assert.equal(await kindOf(b.api.createAgent(workspace.workspaceId, 'My agent')), 'signed-out');
  assert.equal(await kindOf(b.api.createWorkspace('Another')), 'signed-out');
  assert.deepEqual(await b.api.session(), { signedIn: false, workspaces: [], signInWith: ['password'], firstTime: false, email: null, agentAddress: null });
});

test('a server that is down, absent or talking nonsense is unreachable', async () => {
  await b.control('down');
  assert.equal(await kindOf(b.api.session()), 'unreachable');
  assert.equal(await kindOf(b.api.setup(ACCOUNT)), 'unreachable');
  const broken = (response: () => Promise<Response>) => accountApi(response);
  assert.equal(await kindOf(broken(() => Promise.reject(new TypeError('network'))).session()), 'unreachable');
  assert.equal(await kindOf(broken(async () => new Response('<html>Not found</html>', { status: 404 })).session()), 'unreachable');
  assert.equal(await kindOf(broken(async () => new Response('<html>ok</html>', { status: 200 })).session()), 'unreachable');
  assert.equal(await kindOf(broken(async () => Response.json({ signedIn: 'yes' })).session()), 'unreachable');
  assert.equal(await kindOf(broken(async () => Response.json({ agentId: 'a', name: 'n', mcpUrl: 'u' })).createAgent('w', 'n')), 'unreachable');
});

test('signing in with a provider, the account’s address, connecting, and disconnecting all but the last', async () => {
  await b.control('providers', { on: ['google', 'github'] });
  assert.deepEqual((await b.api.session()).signInWith, ['google', 'github']);
  assert.equal(await kindOf(b.api.methods()), 'signed-out');
  assert.equal(new URL(await b.api.startSignIn('google')).host, 'accounts.google.com');
  await b.visit('/api/auth/callback/google?as=mina@example.test');
  assert.equal((await b.api.session()).email, 'mina@example.test');
  const [first] = await b.api.methods();
  assert.equal(first.provider, 'google');
  assert.equal(await kindOf(b.api.disconnect(first.id)), 'rejected');
  assert.equal(new URL(await b.api.startConnect('github')).host, 'github.com');
  await b.visit('/api/auth/callback/github');
  assert.deepEqual((await b.api.methods()).map((m) => m.provider), ['google', 'github']);
  assert.equal(await b.api.disconnect(first.id), true);
  assert.deepEqual((await b.api.methods()).map((m) => m.provider), ['github']);
});

test('other refusals keep the server’s own safe message, and too many tries says wait', async () => {
  await b.api.setup(ACCOUNT);
  assert.equal(await kindOf(b.api.createAgent('wsp_missing', 'My agent')), 'rejected');
  const limited = accountApi(async () => Response.json({ ok: false, error: { code: 'rate_limited', message: 'Slow down.', retryable: true } }, { status: 429 }));
  assert.equal(await kindOf(limited.setup(ACCOUNT)), 'busy');
});

test('the backend’s { ok, result } envelope is accepted as well as the plain shape', async () => {
  const wrapped = accountApi(async () => Response.json({ ok: true, result: { signedIn: true, workspaces: [{ workspaceId: 'ws_1', name: 'A' }] }, requestId: 'r' }));
  assert.deepEqual(await wrapped.session(), { signedIn: true, workspaces: [{ workspaceId: 'ws_1', name: 'A' }], signInWith: [], firstTime: false, email: null, agentAddress: null }, 'nothing is made up for a backend that does not say how to sign in');
});
