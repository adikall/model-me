import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import { after, before, mock, test } from 'node:test';
import { discoverOAuthServerInfo } from '@modelcontextprotocol/client';
import { symmetricDecrypt } from 'better-auth/crypto';
import pg from 'pg';
import { createOwnerSessions } from '../../src/auth/owner-session.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { agentProgram, connectAgent, openAuthorize, queryOf, shownWorkspace, startProgramHost } from '../support/agent-client.ts';
import type { AgentProgram, ProgramOptions } from '../support/agent-client.ts';
import { CLIENTS, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { agentWithKey, createAgent, createLibraryDatabase, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';
import { startPostgresProxy } from '../support/postgres-proxy.ts';
import { callbackOf, SITE, SITE_ENV, visitorTo } from '../support/visitor.ts';
import type { Visitor } from '../support/visitor.ts';

const INVITED = Array.from({ length: 40 }, (_, n) => `canary-person-${n}@example.test`);
const env = { ...SITE_ENV, ...CLIENTS.google, ...CLIENTS.github, SIGN_IN_EMAILS: INVITED.join(', ') };

let providers: FakeProviders;
let service: TestService;
let host: Awaited<ReturnType<typeof startProgramHost>>;
before(async () => {
  host = await startProgramHost();
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService(env);
});
after(async () => {
  await service.stop();
  await providers.close();
  await host.close();
});

let people = 0;
interface Person extends Visitor { email: string }
/** A person who is invited, signed in, and has these workspaces. */
async function person(...workspaces: string[]): Promise<Person & { workspaceIds: string[] }> {
  const email = INVITED[(people += 1)] ?? assert.fail('invite more people');
  providers.people.google = googlePerson(email);
  const visitor = visitorTo(service, providers);
  assert.equal(await visitor.signIn('google'), '/library');
  const workspaceIds: string[] = [];
  for (const name of workspaces) workspaceIds.push((await visitor.request('POST', '/v1/workspaces', { name })).body.workspaceId as string);
  return Object.assign(visitor, { email, workspaceIds });
}
const program = (options: ProgramOptions = {}): AgentProgram => agentProgram(service, SITE, options);
const agentsOf = async (who: Visitor, workspaceId: string) =>
  (await who.request('GET', `/v1/agents?workspaceId=${workspaceId}`)).body.agents as { agentId: string; name: string; scopes: string[]; connectedBy: string; lastSeenAt: string | null; revokedAt: string | null }[];

for (const way of ['registered', 'document'] as const) {
  test(`${way}: 401, discovery, the page, tokens, a tool call, a refresh, a disconnect`, async () => {
    const mina = await person('Mina films');
    const agent = program({ name: 'Claude Code', ...(way === 'document' ? { documentUrl: host.publish('claude-code', { client_name: 'Claude Code' }) } : {}) });
    const asked = await agent.ask();
    assert.equal(asked.origin + asked.pathname, `${SITE}/api/auth/oauth2/authorize`);
    assert.equal(asked.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(asked.searchParams.get('resource'), `${service.baseUrl}/mcp`);

    const page = await openAuthorize(mina, asked);
    assert.match(page, /^\/connect\?/);
    const shown = await mina.request('POST', '/v1/account/agent-request', { agentRequest: queryOf(page) });
    assert.equal(shown.status, 200, JSON.stringify(shown.body));
    assert.deepEqual(shown.body, {
      name: 'Claude Code',
      identifiedBy: way === 'document' ? 'claude-code.agents.example' : null,
      returnsTo: { kind: 'computer', name: null },
      access: 'read_and_save',
      email: mina.email,
      workspaces: [{ workspaceId: mina.workspaceIds[0], name: 'Mina films' }],
    });
    const said = await mina.request('POST', '/v1/account/agent-request/answer', { agentRequest: queryOf(page), allow: true, workspaceId: mina.workspaceIds[0] });
    assert.equal(said.status, 200, JSON.stringify(said.body));
    assert.match(said.body.url as string, /^http:\/\/127\.0\.0\.1:43110\/callback\?/);
    assert.equal(new URL(said.body.url as string).searchParams.get('state'), 'state-of-the-agent');
    assert.equal(new URL(said.body.url as string).searchParams.get('iss'), service.baseUrl, 'the service names itself');
    await agent.finish(said.body.url as string);

    const made = await agent.use((client) => client.callTool({ name: 'character_define', arguments: { mutationKey: 'connect:00000000001', name: 'Mina' } }));
    assert.notEqual(made.isError, true, JSON.stringify(made.content));
    const [row] = await agentsOf(mina, mina.workspaceIds[0] ?? '');
    assert.deepEqual([row?.name, row?.connectedBy, row?.scopes, typeof row?.lastSeenAt], ['Claude Code', 'sign_in', ['library:read', 'library:write'], 'string']);

    // The access token is gone: the client gets a new one by itself and does not ask anybody.
    const first = agent.state.tokens;
    if (first) agent.state.tokens = { ...first, access_token: `${first.access_token.slice(0, -6)}AAAAAA` };
    const found = await agent.use((client) => client.callTool({ name: 'library_search', arguments: {} }));
    assert.notEqual(found.isError, true, JSON.stringify(found.content));
    assert.notEqual(agent.state.tokens?.refresh_token, first?.refresh_token);

    const ended = await mina.request('POST', '/v1/agents/revoke', { agentId: row?.agentId });
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    const refused = await fetch(`${service.baseUrl}/v1/ops/tags_in_use`, { method: 'POST', headers: { authorization: `Bearer ${agent.token()}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(refused.status, 401);
    assert.match(refused.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    // It has to ask again, and the page is there.
    assert.match(await openAuthorize(mina, await agent.ask()), /^\/connect\?/);
  });
}

type Said = Awaited<ReturnType<Visitor['request']>>;
const codeOf = (answer: Said): [number, string] => [answer.status, (answer.body.error as { code: string }).code];
const op = (token: string, name: string, input: unknown = {}, baseUrl = service.baseUrl): Promise<Response> =>
  fetch(`${baseUrl}/v1/ops/${name}`, { method: 'POST', headers: { ...(token === '' ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' }, body: JSON.stringify(input) });
const challengeOf = (response: Response): string => response.headers.get('www-authenticate') ?? '';
const askPage = (who: Visitor, page: string): Promise<Said> => who.request('POST', '/v1/account/agent-request', { agentRequest: queryOf(page) });
const answerPage = async (who: Visitor, page: string, answer?: Record<string, unknown>): Promise<Said> =>
  who.request('POST', '/v1/account/agent-request/answer', { agentRequest: queryOf(page), ...(answer ?? { allow: true, ...(await shownWorkspace(who, page)) }) });
/** A person with one workspace and an agent that is connected to it. */
async function connected(options: ProgramOptions = {}, answer: Record<string, unknown> = {}) {
  const who = await person('Library');
  const agent = program(options);
  await connectAgent(agent, who, answer);
  const workspaceId = who.workspaceIds[0] ?? '';
  const agentId = (await agentsOf(who, workspaceId))[0]?.agentId ?? '';
  return { who, agent, workspaceId, agentId };
}
const post = (path: string, form: Record<string, string>, baseUrl = service.baseUrl): Promise<Response> =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `198.51.98.${1 + Math.floor(Math.random() * 250)}, 203.0.113.9` }, body: new URLSearchParams(form) });
async function restarted(over: NodeJS.ProcessEnv): Promise<{ baseUrl: string; stop: () => Promise<void> }> {
  const config = loadConfig({ ...service.env, PUBLIC_URL: service.baseUrl, ...over });
  config.http.port = 0;
  const runtime = await startRuntime(config, createLogger('debug', (line) => service.logs.push(line)));
  return { baseUrl: `http://127.0.0.1:${runtime.port}`, stop: runtime.stop };
}

test('every way in without a credential, or with a bad one, is answered with where to sign in', async () => {
  const metadata = `resource_metadata="${service.baseUrl}/.well-known/oauth-protected-resource/mcp"`;
  const mcp = (body: unknown, authorization?: string): Promise<Response> =>
    fetch(`${service.baseUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization === undefined ? {} : { authorization }) }, body: JSON.stringify(body) });
  for (const method of ['initialize', 'tools/list', 'tools/call', 'ping', 'server/discover', 'no/such']) {
    const response = await mcp({ jsonrpc: '2.0', id: 1, method });
    assert.equal(response.status, 401, method);
    assert.match(challengeOf(response), /^Bearer /, method);
    assert.ok(challengeOf(response).includes(metadata), challengeOf(response));
    assert.match(challengeOf(response), /scope="library:read library:write"/);
    assert.doesNotMatch(challengeOf(response), /error=/, 'nothing was presented');
  }
  for (const method of ['GET', 'DELETE']) assert.equal((await fetch(`${service.baseUrl}/mcp`, { method })).status, 401, method);
  for (const bad of ['Bearer nonsense', 'Bearer a.b.c', 'Bearer mmk_nonsense', 'Basic abc']) {
    const response = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, bad);
    assert.equal(response.status, 401, bad);
    assert.match(challengeOf(response), /error="invalid_token"/, bad);
  }
  for (const response of [await op('', 'library_search'), await op('', 'upload_prepare'), await fetch(`${service.baseUrl}/v1/files/references/ref_${'0'.repeat(26)}`)]) {
    assert.equal(response.status, 401);
    assert.ok(challengeOf(response).includes(metadata), response.url);
  }
});

test('discovery: both addresses of the resource, the authorization server, and nothing for making tokens without a person', async () => {
  for (const path of ['', '/mcp']) {
    const found = await fetch(`${service.baseUrl}/.well-known/oauth-protected-resource${path}`);
    assert.equal(found.status, 200);
    const body = (await found.json()) as Record<string, unknown>;
    assert.equal(body.resource, `${service.baseUrl}/mcp`);
    assert.deepEqual(body.authorization_servers, [service.baseUrl]);
  }
  const response = await fetch(`${service.baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control') ?? '', /./);
  const server = (await response.json()) as Record<string, unknown>;
  assert.equal(server.issuer, service.baseUrl);
  assert.deepEqual(
    [server.authorization_endpoint, server.token_endpoint, server.revocation_endpoint, server.jwks_uri],
    ['oauth2/authorize', 'oauth2/token', 'oauth2/revoke', 'jwks'].map((path) => `${SITE}/api/auth/${path}`),
  );
  assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(server.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual([...(server.scopes_supported as string[])].sort(), ['library:read', 'library:write', 'offline_access']);
  assert.equal(server.client_id_metadata_document_supported, true);
  assert.equal(server.registration_endpoint, `${SITE}/api/auth/oauth2/register`);
  assert.equal(server.authorization_response_iss_parameter_supported, true);

  // The library's own way to hand a token to a page, and everything else it could do, is not here.
  const who = await person();
  for (const path of ['/api/auth/token', '/api/auth/oauth2/userinfo', '/api/auth/oauth2/introspect', '/api/auth/oauth2/consent', '/api/auth/oauth2/get-client', '/api/auth/oauth2/end-session', '/.well-known/openid-configuration', '/.well-known/oauth-authorization-server/api/auth', '/api/auth/.well-known/oauth-authorization-server']) {
    assert.equal((await who.request('GET', path)).status, 404, path);
  }
  const session = await who.request('GET', '/v1/account/session');
  assert.equal(session.headers.get('set-auth-jwt'), null);
});

test('an older agent that never reads the metadata of the resource finds the same document at the root of the service', async () => {
  const asked: string[] = [];
  const found = await discoverOAuthServerInfo(`${service.baseUrl}/mcp`, {
    fetchFn: (input, init) => {
      const url = String(input);
      asked.push(url);
      return url.includes('/oauth-protected-resource') ? Promise.resolve(new Response(null, { status: 404 })) : fetch(url, init);
    },
  });
  assert.equal(found.resourceMetadata, undefined);
  assert.equal(asked.at(-1), `${service.baseUrl}/.well-known/oauth-authorization-server`);
  assert.equal(found.authorizationServerMetadata?.issuer, service.baseUrl);
  assert.equal(found.authorizationServerMetadata.token_endpoint, `${SITE}/api/auth/oauth2/token`);
});

test('at an address that is not protected agents keep keys only, and nothing is advertised', async () => {
  const plain = await startTestService({ PUBLIC_URL: 'http://library.example.test', ALLOWED_HOSTS: '127.0.0.1,library.example.test' });
  try {
    const owner = await signIn(plain, 'http://library.example.test');
    const agent = await createAgent(plain, owner, await createWorkspace(owner, 'Plain'));
    assert.equal((await agent.op('library_search')).status, 200);
    const refused = await fetch(`${plain.baseUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(refused.status, 401);
    assert.doesNotMatch(challengeOf(refused), /resource_metadata/);
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/api/auth/oauth2/authorize', '/api/auth/jwks']) {
      assert.equal((await fetch(`${plain.baseUrl}${path}`)).status, 404, path);
    }
    const status = (await (await op('', 'service_status', {}, plain.baseUrl)).json()) as { result: { authentication: string } };
    assert.equal(status.result.authentication, 'agent_key');
  } finally {
    await plain.stop();
  }
});

test('a person who is signed out signs in first and comes back to the page by themselves', async () => {
  const email = INVITED[(people += 1)] ?? assert.fail();
  const who = visitorTo(service, providers);
  const agent = program();
  const login = await openAuthorize(who, await agent.ask());
  assert.match(login, /^\/login\?/);
  assert.deepEqual(codeOf(await askPage(who, login)), [401, 'unauthenticated']);
  assert.deepEqual(codeOf(await answerPage(who, login)), [401, 'unauthenticated']);
  // With a board as well: the agent that waits goes first.
  const button = (query: string) => who.request('POST', '/api/auth/sign-in/social', { provider: 'google', agentRequest: query, library: `wsp_${'0'.repeat(26)}` });
  assert.deepEqual(codeOf(await button(queryOf(login).replace('offline_access', 'openid'))), [410, 'agent_request_expired']);

  // Cancelled at the provider, then somebody who is not invited: the request is still there.
  let at = login;
  for (const [decision, person_, reason] of [['cancel', email, 'cancelled'], ['approve', 'stranger@example.test', 'not_invited']] as const) {
    providers.people.google = googlePerson(person_);
    const started = await button(queryOf(at));
    assert.equal(started.status, 200, JSON.stringify(started.body));
    at = (await who.comeBack(await providers.decide(started.body.url as string, decision))).to;
    assert.match(at, /^\/login\?/);
    const back = new URLSearchParams(queryOf(at));
    assert.equal(back.get('error'), reason);
    back.delete('error');
    at = `/login?${back.toString()}`;
  }
  providers.people.google = googlePerson(email);
  const page = (await who.comeBack(await providers.decide((await button(queryOf(at))).body.url as string))).to;
  assert.match(page, /^\/connect\?/);

  // Without a workspace the first one is made, once, also when the answer is sent twice.
  assert.deepEqual((await askPage(who, page)).body.workspaces, []);
  const both = await Promise.all([1, 2].map(() => answerPage(who, page, { allow: true, firstWorkspace: true })));
  const given = both.find((item) => item.status === 200);
  assert.ok(given, JSON.stringify(both.map((item) => item.body)));
  await agent.finish(given.body.url as string);
  const { workspaces } = await who.session();
  assert.deepEqual(workspaces.map((item) => item.name), ['My characters']);
  assert.equal((await agentsOf(who, workspaces[0]?.workspaceId ?? '')).length, 1);
  assert.equal((await op(agent.token(), 'library_search')).status, 200);
});

test('several workspaces: one has to be chosen, and only an own one', async () => {
  const who = await person('One', 'Two');
  const stranger = await person('Not yours');
  const agent = program();
  const page = await openAuthorize(who, await agent.ask());
  assert.equal(((await askPage(who, page)).body.workspaces as unknown[]).length, 2);
  assert.deepEqual(codeOf(await answerPage(who, page, { allow: true })), [400, 'invalid_input']);
  assert.deepEqual(codeOf(await answerPage(who, page, { allow: true, firstWorkspace: true })), [409, 'workspaces_changed']);
  assert.deepEqual(codeOf(await answerPage(who, page, { allow: true, workspaceId: stranger.workspaceIds[0] })), [404, 'not_found']);
  const said = await answerPage(who, page, { allow: true, workspaceId: who.workspaceIds[1] });
  assert.equal(said.status, 200);
  await agent.finish(said.body.url as string);
  await op(agent.token(), 'character_define', { mutationKey: 'several:00000000001', name: 'In two' });
  assert.deepEqual([(await agentsOf(who, who.workspaceIds[0] ?? '')).length, (await agentsOf(who, who.workspaceIds[1] ?? '')).length], [0, 1]);
  assert.deepEqual(await service.database.query('SELECT workspace_id FROM model_me.characters WHERE name = $1', ['In two']), [{ workspace_id: who.workspaceIds[1] }]);
});

test('the workspace that is used is the one that was shown', async () => {
  const who = await person();
  const agent = program();
  const page = await openAuthorize(who, await agent.ask());
  assert.deepEqual((await askPage(who, page)).body.workspaces, []);
  for (const unclear of [{}, { firstWorkspace: false }, { firstWorkspace: true, workspaceId: `wsp_${'0'.repeat(26)}` }]) {
    assert.deepEqual(codeOf(await answerPage(who, page, { allow: true, ...unclear })), [400, 'invalid_input'], JSON.stringify(unclear));
  }
  assert.deepEqual((await who.session()).workspaces, [], 'nothing was made');

  // Meanwhile, in another tab: the first one is there now, and it is not the one the page spoke of.
  const made = (await who.request('POST', '/v1/workspaces', { name: 'Client portraits' })).body as { workspaceId: string; name: string };
  assert.deepEqual(codeOf(await answerPage(who, page, { allow: true, firstWorkspace: true })), [409, 'workspaces_changed']);
  assert.deepEqual((await who.session()).workspaces, [made]);
  assert.deepEqual(await agentsOf(who, made.workspaceId), []);
  const allowed = 'SELECT 1 FROM model_me_auth."oauthConsent" WHERE "clientId" = $1';
  assert.deepEqual(await service.database.query(allowed, [agent.state.info?.client_id]), [], 'and nothing was allowed');

  // The same request of the agent is asked again, with what is there now.
  assert.deepEqual((await askPage(who, page)).body.workspaces, [made]);
  // One more made elsewhere changes nothing about the one that was shown.
  await who.request('POST', '/v1/workspaces', { name: 'Later' });
  const said = await answerPage(who, page, { allow: true, workspaceId: made.workspaceId });
  assert.equal(said.status, 200, JSON.stringify(said.body));
  await agent.finish(said.body.url as string);
  assert.equal((await op(agent.token(), 'library_search')).status, 200);
  assert.equal((await agentsOf(who, made.workspaceId)).length, 1);
});

test('two agents allowed at the same moment that both want the first workspace: one is made, the other is asked again', async () => {
  const who = await person();
  const pages = [await openAuthorize(who, await program({ name: 'One' }).ask()), await openAuthorize(who, await program({ name: 'Two' }).ask())];
  const said = await Promise.all(pages.map((page) => answerPage(who, page, { allow: true, firstWorkspace: true })));
  assert.deepEqual(said.map((item) => item.status).sort(), [200, 409]);
  const { workspaces } = await who.session();
  assert.deepEqual(workspaces.map((item) => item.name), ['My characters']);
  assert.equal((await agentsOf(who, workspaces[0]?.workspaceId ?? '')).length, 1);
});

test('Cancel tells the agent, and makes nothing', async () => {
  const who = await person();
  const agent = program();
  const said = await answerPage(who, await openAuthorize(who, await agent.ask()), { allow: false });
  assert.equal(said.status, 200, JSON.stringify(said.body));
  const back = new URL(said.body.url as string);
  assert.equal(back.origin + back.pathname, 'http://127.0.0.1:43110/callback');
  assert.deepEqual([back.searchParams.get('error'), back.searchParams.get('code'), back.searchParams.get('state')], ['access_denied', null, 'state-of-the-agent']);
  assert.deepEqual((await who.session()).workspaces, []);
});

test('a page whose query was changed, or is too old, asks nothing and allows nothing', async () => {
  const who = await person('Mine');
  const page = await openAuthorize(who, await program().ask());
  const changes: [string, (query: URLSearchParams) => void][] = [
    ['scope', (query) => { query.set('scope', 'library:read library:write offline_access openid'); }],
    ['return address', (query) => { query.set('redirect_uri', 'https://evil.example/callback'); }],
    ['agent', (query) => { query.set('client_id', 'somebody-else'); }],
    ['resource', (query) => { query.set('resource', 'https://evil.example/mcp'); }],
    ['one more', (query) => { query.append('extra', '1'); }],
    ['no signature', (query) => { query.delete('sig'); }],
    ['later', (query) => { query.set('exp', '9999999999'); }],
  ];
  for (const [label, change] of changes) {
    const query = new URLSearchParams(queryOf(page));
    change(query);
    assert.deepEqual(codeOf(await askPage(who, `?${query.toString()}`)), [410, 'agent_request_expired'], label);
    assert.deepEqual(codeOf(await answerPage(who, `?${query.toString()}`)), [410, 'agent_request_expired'], label);
  }
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * 60_000 });
  try {
    assert.deepEqual(codeOf(await askPage(who, page)), [410, 'agent_request_expired']);
    assert.deepEqual(codeOf(await answerPage(who, page)), [410, 'agent_request_expired']);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(await agentsOf(who, who.workspaceIds[0] ?? ''), []);
  // From another site, or with somebody else's session, there is no answering either.
  assert.deepEqual(codeOf(await who.request('POST', '/v1/account/agent-request/answer', { agentRequest: queryOf(page), allow: true, firstWorkspace: true }, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })), [403, 'origin_not_allowed']);
  assert.equal((await answerPage(who, page)).status, 200, 'untouched it still works');
});

test('an address for asking that is wrong: never back to a stranger, and no way without PKCE', async () => {
  const who = await person('Mine');
  const asked = await program().ask();
  const land = async (change: (query: URLSearchParams) => void): Promise<string> => {
    const url = new URL(asked);
    change(url.searchParams);
    return openAuthorize(who, url);
  };
  assert.equal(await land((query) => { query.set('redirect_uri', 'https://evil.example/callback'); }), '/connect?error=invalid_request');
  assert.equal(await land((query) => { query.set('redirect_uri', 'http://127.0.0.1:43110/callback/more'); }), '/connect?error=invalid_request');
  assert.equal(await land((query) => { query.set('client_id', 'nobody'); }), '/connect?error=unknown_agent');
  const toAgent: [string, (query: URLSearchParams) => void][] = [
    ['no PKCE', (query) => { query.delete('code_challenge'); query.delete('code_challenge_method'); }],
    ['plain PKCE', (query) => { query.set('code_challenge_method', 'plain'); }],
    ['another resource', (query) => { query.set('resource', 'https://evil.example/mcp'); }],
    ['another scope', (query) => { query.set('scope', 'openid admin'); }],
    ['implicit', (query) => { query.set('response_type', 'token'); }],
  ];
  for (const [label, change] of toAgent) {
    const landed = await land(change);
    assert.doesNotMatch(landed, /sig=|code=/, label);
    assert.match(landed, /^http:\/\/127\.0\.0\.1:43110\/callback[?#].*error=|^\/connect\?error=/, `${label}: ${landed}`);
  }
  // A program on this computer listens on any free port.
  assert.match(await land((query) => { query.set('redirect_uri', 'http://127.0.0.1:50999/callback'); }), /^\/connect\?.*sig=/);
  // One that names no resource, or did not ask to stay signed in, still gets a connection that works.
  const bare = await land((query) => { query.delete('resource'); query.set('scope', 'library:write'); });
  assert.deepEqual([new URLSearchParams(queryOf(bare)).get('scope'), new URLSearchParams(queryOf(bare)).get('resource')], ['library:write library:read offline_access', `${service.baseUrl}/mcp`]);
});

/** A code that was allowed, and everything needed to exchange it. */
async function allowedCode(who: Visitor): Promise<{ agent: AgentProgram; form: Record<string, string> }> {
  const agent = program();
  const said = await answerPage(who, await openAuthorize(who, await agent.ask()));
  return { agent, form: { grant_type: 'authorization_code', code: new URL(said.body.url as string).searchParams.get('code') ?? '', redirect_uri: 'http://127.0.0.1:43110/callback', client_id: agent.state.info?.client_id ?? '', code_verifier: agent.state.verifier, resource: `${service.baseUrl}/mcp` } };
}

test('a code works once, for the agent it was given to, for this service, with the right proof', async () => {
  const who = await person('Mine');
  const other = program({ name: 'Another agent' });
  await other.ask();
  const wrong: [string, Record<string, string>][] = [
    ['another agent', { client_id: other.state.info?.client_id ?? '' }],
    ['another resource', { resource: 'https://evil.example/mcp' }],
    ['another proof', { code_verifier: 'x'.repeat(43) }],
    ['another return address', { redirect_uri: 'http://127.0.0.1:43110/other' }],
  ];
  for (const [label, change] of wrong) {
    const { form } = await allowedCode(who);
    const refused = await post('/api/auth/oauth2/token', { ...form, ...change });
    assert.ok(refused.status >= 400 && refused.status < 500, `${label}: ${refused.status}`);
    assert.equal(((await refused.json()) as { access_token?: string }).access_token, undefined, label);
  }
  const { form } = await allowedCode(who);
  const answer = await post('/api/auth/oauth2/token', form);
  assert.equal(answer.status, 200);
  assert.match(answer.headers.get('cache-control') ?? '', /no-store/);
  const tokens = (await answer.json()) as { access_token: string; refresh_token: string; expires_in: number };
  assert.equal(tokens.expires_in, 28_800);
  assert.equal((await op(tokens.access_token, 'library_search')).status, 200);
  assert.equal((await post('/api/auth/oauth2/token', form)).ok, false, 'the second time');
  // Whoever has the code twice may have stolen it: what it gave is taken back as well.
  assert.equal((await post('/api/auth/oauth2/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: form.client_id ?? '' })).ok, false);
});

interface Renewed { access_token: string; refresh_token: string; expires_in: number }
/** Asks for new tokens the way an agent's sessions do that share one file of tokens. */
const renew = (agent: AgentProgram, token: string, baseUrl?: string): Promise<Response> =>
  post('/api/auth/oauth2/token', { grant_type: 'refresh_token', refresh_token: token, client_id: agent.state.info?.client_id ?? '', resource: `${service.baseUrl}/mcp` }, baseUrl);
const refreshTokenOf = (agent: AgentProgram): string => agent.state.tokens?.refresh_token ?? assert.fail('it has no refresh token');
async function renewed(response: Response): Promise<Renewed> {
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Renewed;
}
async function ended(response: Response, label?: string): Promise<void> {
  assert.deepEqual([response.status, ((await response.json()) as { error?: string }).error], [400, 'invalid_grant'], label);
}
async function later<T>(minutes: number, work: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ['Date'], now: Date.now() + minutes * 60_000 });
  try {
    return await work();
  } finally {
    mock.timers.reset();
  }
}

for (const sessions of [2, 20]) {
  test(`${sessions} sessions of one agent renew at the same moment: all get the same new token, and the next renewal works`, async () => {
    const { agent } = await connected();
    const first = refreshTokenOf(agent);
    const answers = await Promise.all((await Promise.all(Array.from({ length: sessions }, () => renew(agent, first)))).map(renewed));
    assert.equal(new Set(answers.map((item) => item.refresh_token)).size, 1);
    assert.equal(new Set(answers.map((item) => item.access_token)).size, 1);
    const second = answers[0] ?? assert.fail();
    assert.notEqual(second.refresh_token, first);
    assert.equal((await op(second.access_token, 'library_search')).status, 200);
    const third = await renewed(await renew(agent, second.refresh_token));
    assert.notEqual(third.refresh_token, second.refresh_token);
    const log = service.logs.join('\n');
    for (const token of [first, second.refresh_token, third.refresh_token]) assert.ok(!log.includes(token), 'nothing of a token is in the log');
  });
}

test('a lost answer to a renewal can be asked for again for 30 minutes; after that the used token ends the connection, and nothing newer', async () => {
  const { who, agent } = await connected({ documentUrl: host.publish('renews') });
  const first = refreshTokenOf(agent);
  const second = await renewed(await renew(agent, first));
  assert.ok(Math.abs(second.expires_in - 28_800) <= 1, 'an access token lasts eight hours');
  for (const minutes of [0, 29]) {
    const again = await later(minutes, async () => renewed(await renew(agent, first)));
    assert.deepEqual([again.refresh_token, again.access_token], [second.refresh_token, second.access_token], `after ${minutes} minutes`);
    assert.ok(Math.abs(again.expires_in - (28_800 - minutes * 60)) <= 5, 'it says how long the token still lasts');
  }
  const stored = await service.database.query<{ row: string }>('SELECT t::text AS row FROM model_me_auth."oauthRefreshToken" t');
  assert.ok(stored.every(({ row }) => ![first, second.refresh_token, second.access_token].some((token) => row.includes(token))), 'nothing readable is kept');

  await later(31, async () => { await ended(await renew(agent, first), 'too late'); });
  await ended(await renew(agent, second.refresh_token), 'the newer one ends with it');

  // The person connects the same program anew. The dead token is worth nothing, and harms nothing.
  agent.state.tokens = undefined;
  await connectAgent(agent, who);
  await later(32, async () => { await ended(await renew(agent, first), 'the dead one'); });
  assert.equal((await op(agent.token(), 'library_search')).status, 200);
  await renewed(await renew(agent, refreshTokenOf(agent)));
});

test('disconnecting ends the current token, the previous one and a repeated renewal at once', async () => {
  const { who, agent, agentId } = await connected();
  const first = refreshTokenOf(agent);
  const second = await renewed(await renew(agent, first));
  assert.equal((await who.request('POST', '/v1/agents/revoke', { agentId })).status, 200);
  for (const token of [agent.token(), second.access_token]) assert.equal((await op(token, 'library_search')).status, 401);
  await ended(await renew(agent, first), 'the previous one, repeated');
  await ended(await renew(agent, second.refresh_token), 'the current one');
});

test('taken off the list, the current token, the previous one and a repeated renewal end at once, before anything was cleaned up', async () => {
  const { who, agent, agentId } = await connected();
  const first = refreshTokenOf(agent);
  const second = await renewed(await renew(agent, first));
  // The clean-up after a start waits for this row, so what is seen here is what the requests themselves decide.
  const holding = new pg.Client({ connectionString: service.database.connectionString });
  await holding.connect();
  await holding.query('BEGIN');
  await holding.query('SELECT 1 FROM model_me.agents WHERE id = $1 FOR UPDATE', [agentId]);
  const without = await restarted({ SIGN_IN_EMAILS: INVITED.filter((email) => email !== who.email).join(', ') });
  try {
    for (const token of [agent.token(), second.access_token]) assert.equal((await op(token, 'library_search', {}, without.baseUrl)).status, 401);
    await ended(await renew(agent, first, without.baseUrl), 'the previous one, repeated');
    await ended(await renew(agent, second.refresh_token, without.baseUrl), 'the current one');
  } finally {
    await holding.query('ROLLBACK');
    await holding.end();
    await without.stop();
  }
});

test('a program with its own key: refused without it and with somebody else\'s, connected with its own', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const [own, other] = [0, 1].map(() => generateKeyPairSync('ec', { namedCurve: 'P-256' }));
  assert.ok(own && other);
  const keys = host.publishKeys('own-key', [{ ...own.publicKey.export({ format: 'jwk' }), kid: 'one', alg: 'ES256', use: 'sig' }]);
  const documentUrl = host.publish('own-key', { client_name: 'Own key', token_endpoint_auth_method: 'private_key_jwt', jwks_uri: keys });
  const who = await person('Library');
  const agent = program({ documentUrl, privateKey: own.privateKey });
  await connectAgent(agent, who);
  assert.ok(host.seen.includes(keys), 'its keys were read where its description says');
  const found = await agent.use((client) => client.callTool({ name: 'library_search', arguments: {} }));
  assert.notEqual(found.isError, true, JSON.stringify(found.content));

  const before = refreshTokenOf(agent);
  for (const [label, privateKey] of [['without a key', undefined], ['with the key of somebody else', other.privateKey]] as const) {
    const stranger = program({ documentUrl, privateKey });
    await assert.rejects(connectAgent(stranger, who), label);
    assert.equal(stranger.state.tokens, undefined, label);
    // Also with a token that is good.
    stranger.state.info = agent.state.info;
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: before, client_id: documentUrl });
    await stranger.provider.addClientAuthentication?.(new Headers(), form, `${SITE}/api/auth/oauth2/token`, undefined);
    const refused = await post('/api/auth/oauth2/token', Object.fromEntries(form));
    assert.ok([400, 401].includes(refused.status), label);
    assert.equal(((await refused.json()) as { error?: string }).error, 'invalid_client', label);
  }

  const { tokens } = agent.state;
  if (tokens) agent.state.tokens = { ...tokens, access_token: 'gone' };
  await agent.use((client) => client.listTools());
  assert.notEqual(refreshTokenOf(agent), before, 'it renewed with its own key');
});

test('the agent stays connected when its person signs out, and for a month after each use', async () => {
  const { who, agent } = await connected();
  assert.equal((await who.request('POST', '/v1/account/sign-out')).status, 200);
  assert.equal((await who.session()).signedIn, false);
  const renewItself = async (): Promise<void> => {
    const { tokens } = agent.state;
    if (tokens) agent.state.tokens = { ...tokens, access_token: 'gone' };
    await agent.use((client) => client.listTools());
  };
  await renewItself();
  const days = async (): Promise<number> => (await service.database.query<{ n: number }>(`SELECT extract(epoch FROM max("expiresAt") - now())::float8 / 86400 AS n FROM model_me_auth."oauthRefreshToken" WHERE "clientId" = $1 AND "revoked" IS NULL`, [agent.state.info?.client_id]))[0]?.n ?? 0;
  assert.ok(Math.abs((await days()) - 30) < 0.1);
  await service.database.query(`UPDATE model_me_auth."oauthRefreshToken" SET "expiresAt" = now() + interval '1 hour' WHERE "clientId" = $1`, [agent.state.info?.client_id]);
  await renewItself();
  assert.ok(Math.abs((await days()) - 30) < 0.1, 'counted from the last use');
});

test('the clean-up goes on past a signing key that is no JSON, and removes it like one that cannot be opened', async () => {
  const pool = new pg.Pool({ connectionString: service.appUrl, max: 1 });
  const { agents } = createOwnerSessions({
    pool, secret: service.env.AUTH_SECRET ?? '', publicUrl: service.baseUrl, browserOrigins: [SITE],
    agentSignIn: { resource: `${service.baseUrl}/mcp`, workspaceOf: () => Promise.resolve(null) },
  });
  const { agent } = await connected();
  const good = await service.database.query<{ id: string }>('SELECT "id" FROM model_me_auth."jwks" ORDER BY "id"');
  assert.ok(good.length > 0);
  for (const [id, data] of [['a-broken', 'not json'], ['b-empty', ''], ['c-other', '"00ff"'], ['d-number', '7']]) {
    await service.database.query(`INSERT INTO model_me_auth."jwks" ("id", "publicKey", "privateKey", "createdAt") VALUES ('${id}', '{}', '${data}', now())`);
  }
  await agents?.tidy();
  await pool.end();
  assert.deepEqual(await service.database.query('SELECT "id" FROM model_me_auth."jwks" ORDER BY "id"'), good);
  assert.equal((await op(agent.token(), 'library_search')).status, 200);
});

test('a token from elsewhere, for elsewhere, too old, or that names another workspace opens nothing', async () => {
  const { who, agent, workspaceId, agentId } = await connected();
  const stranger = await connected();
  const [head = '', body = ''] = agent.token().split('.');
  const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as Record<string, unknown>;
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
  assert.deepEqual([claims.aud, claims.iss, claims.model_me_workspace, claims.model_me_agent].flat(), [`${service.baseUrl}/mcp`, service.baseUrl, workspaceId, agentId]);
  assert.doesNotMatch(JSON.stringify(claims), /@example/, 'no address of a person');
  const [row] = await service.database.query<{ data: string }>('SELECT "privateKey" AS data FROM model_me_auth."jwks"');
  const jwk = JSON.parse(await symmetricDecrypt({ key: service.env.AUTH_SECRET ?? '', data: JSON.parse(row?.data ?? '') as string })) as Record<string, string>;
  const real = createPrivateKey({ key: jwk, format: 'jwk' });
  const forge = (over: Record<string, unknown>, over_: Record<string, unknown> = {}, key: Parameters<typeof sign>[2] = real): string => {
    const text = [{ ...header, ...over_ }, { ...claims, ...over }].map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
    return `${text}.${sign(null, Buffer.from(text), key).toString('base64url')}`;
  };
  assert.equal((await op(forge({}), 'library_search')).status, 200, 'the forgery itself is sound');
  const now = Math.floor(Date.now() / 1000);
  const { generateKeyPairSync } = await import('node:crypto');
  const bad: [string, string][] = [
    ['another audience', forge({ aud: 'https://evil.example/mcp' })],
    ['the website as audience', forge({ aud: `${SITE}/api/auth` })],
    ['another issuer', forge({ iss: 'https://evil.example' })],
    ['the website as issuer', forge({ iss: `${SITE}/api/auth` })],
    ['the website as issuer, without a path', forge({ iss: SITE })],
    ['expired', forge({ iat: now - 7_200, exp: now - 3_600 })],
    ['another workspace', forge({ model_me_workspace: stranger.workspaceId })],
    ['another workspace and its agent', forge({ model_me_workspace: stranger.workspaceId, model_me_agent: stranger.agentId })],
    ['no agent', forge({ model_me_agent: undefined })],
    ['a workspace that is none', forge({ model_me_workspace: "x' OR 1=1" })],
    ['signed by someone else', forge({}, {}, generateKeyPairSync('ed25519').privateKey)],
    ['not signed', `${forge({}, { alg: 'none' }).split('.').slice(0, 2).join('.')}.`],
  ];
  for (const [label, token] of bad) {
    const refused = await op(token, 'library_search');
    assert.equal(refused.status, 401, label);
    assert.match(challengeOf(refused), /error="invalid_token"/, label);
  }
  // A token may say more than the person allowed: the row decides as well.
  await service.database.query("UPDATE model_me.agents SET scopes = ARRAY['library:read'] WHERE id = $1", [agentId]);
  assert.equal((await op(agent.token(), 'character_define', { mutationKey: 'forged:0000000001', name: 'X' })).status, 403);
  // A key made for another agent stays what it was.
  const made = await who.request('POST', '/v1/agents', { workspaceId, name: 'By key' });
  assert.equal((await agentWithKey(service.baseUrl, made.body.key as string).op('library_search')).status, 200);
});

test('reading only: chosen on the page, and saving is answered with insufficient_scope everywhere', async () => {
  const { who, agent, workspaceId } = await connected({}, { access: 'read' });
  assert.deepEqual((await agentsOf(who, workspaceId))[0]?.scopes, ['library:read']);
  assert.equal((await op(agent.token(), 'library_search')).status, 200);
  const authorization = `Bearer ${agent.token()}`;
  const input = { mutationKey: 'reading:00000000001', name: 'X' };
  const answers = [
    await op(agent.token(), 'character_define', input),
    await op(agent.token(), 'upload_prepare', { fileNames: ['x.jpg'] }),
    await fetch(`${service.baseUrl}/mcp`, { method: 'POST', headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'character_define', arguments: input } }) }),
  ];
  for (const response of answers) {
    assert.equal(response.status, 403, response.url);
    assert.match(challengeOf(response), /error="insufficient_scope"/);
    assert.match(challengeOf(response), /scope="library:read library:write"/);
  }
  // Asked only to read, it cannot be given more.
  const reader = program({ name: 'Reader', scope: 'library:read' });
  const page = await openAuthorize(who, await reader.ask().then((url) => { url.searchParams.set('scope', 'library:read'); return url; }));
  assert.equal((await askPage(who, page)).body.access, 'read');
  await reader.finish((await answerPage(who, page, { allow: true, access: 'read_and_save', workspaceId })).body.url as string);
  assert.equal((await op(reader.token(), 'character_define', input)).status, 403);
});

test('one row per agent: the same one is found again, another person or workspace has its own', async () => {
  const who = await person('One', 'Two');
  const [one = '', two = ''] = who.workspaceIds;
  const connect = async (options: ProgramOptions, workspaceId: string): Promise<void> => { await connectAgent(program(options), who, { workspaceId }); };
  await connect({ name: 'Codex', redirectUri: 'http://127.0.0.1:43110/callback' }, one);
  await connect({ name: 'Codex', redirectUri: 'http://127.0.0.1:43999/callback' }, one);
  assert.equal((await agentsOf(who, one)).length, 1, 'registered again, on another port');
  await connect({ name: 'Codex' }, two);
  await connect({ name: 'Cursor' }, one);
  const documentUrl = host.publish('twice', { client_name: 'Twice' });
  await connect({ documentUrl }, one);
  await connect({ documentUrl }, one);
  assert.deepEqual((await agentsOf(who, one)).map((item) => item.name).sort(), ['Codex', 'Cursor', 'Twice']);
  assert.equal((await agentsOf(who, two)).length, 1);
  const { who: neighbour, workspaceId } = await connected({ name: 'Codex' });
  assert.equal((await agentsOf(neighbour, workspaceId)).length, 1);
  assert.equal((await agentsOf(who, one)).length, 3);
});

test('two people: neither agent sees or fetches what the other saved', async () => {
  const a = await connected();
  const b = await connected();
  const agents = [a, b].map(({ agent, workspaceId, agentId }) => agentWithKey(service.baseUrl, agent.token(), agentId, workspaceId));
  const saved: string[] = [];
  for (const agent of agents) {
    const made = await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), ...(await agent.sent('face.jpg')) });
    saved.push(made.result.files[0]?.referenceId ?? '');
  }
  for (const [mine, theirs] of [[0, 1], [1, 0]] as const) {
    const agent = agents[mine] ?? assert.fail();
    const found = await agent.op<{ references: { referenceId: string }[] }>('library_search');
    assert.deepEqual(found.result.references.map((item) => item.referenceId), [saved[mine]]);
    assert.equal((await agent.download(saved[mine] ?? '')).status, 200);
    assert.equal((await agent.download(saved[theirs] ?? '')).status, 404);
  }
  const revoked = await b.who.request('POST', '/v1/agents/revoke', { agentId: a.agentId });
  assert.equal(revoked.status, 404, 'and nobody disconnects the agent of somebody else');
});

test('disconnected in the middle of an upload: the file is not kept', async () => {
  const { who, agent, workspaceId, agentId } = await connected();
  const bytes = await readFile(fixture('face.jpg'));
  const socket = net.connect(Number(new URL(service.baseUrl).port), '127.0.0.1');
  const upload = await agentWithKey(service.baseUrl, agent.token(), agentId, workspaceId).op<{ files: { url: string }[] }>('upload_prepare', { fileNames: ['face.jpg'] });
  const address = new URL(upload.result.files[0]?.url ?? '').pathname;
  const answer = new Promise<string>((resolve) => { let text = ''; socket.on('data', (chunk) => { text += chunk.toString(); }).on('close', () => { resolve(text); }); });
  const { createHash } = await import('node:crypto');
  socket.write(`PUT ${address} HTTP/1.1\r\nhost: 127.0.0.1\r\nconnection: close\r\nx-content-sha256: ${createHash('sha256').update(bytes).digest('hex')}\r\ncontent-length: ${bytes.length}\r\n\r\n`);
  socket.write(bytes.subarray(0, 1_000));
  const receiving = () => service.database.query('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [workspaceId]);
  for (let tries = 0; tries < 200 && (await receiving()).length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await receiving()).length, 1);
  assert.equal((await who.request('POST', '/v1/agents/revoke', { agentId })).status, 200);
  socket.write(bytes.subarray(1_000));
  assert.match(await answer, /^HTTP\/1\.1 410 /);
  assert.deepEqual(await receiving(), []);
  const left = await service.database.query(
    `SELECT (SELECT count(*)::int FROM model_me_auth."oauthRefreshToken" WHERE "referenceId" = $1) + (SELECT count(*)::int FROM model_me_auth."oauthConsent" WHERE "referenceId" = $1) AS n`, [agentId]);
  assert.deepEqual(left, [{ n: 0 }], 'refresh tokens and what was allowed are gone');
  // And its refresh token is worth nothing.
  await assert.rejects(agent.use(() => Promise.resolve()));
});

test('taken off the list of invited people, their agents end, and stay ended when they are invited again', async () => {
  const { who, agent, workspaceId } = await connected();
  const key = (await who.request('POST', '/v1/agents', { workspaceId, name: 'By key' })).body.key as string;
  // The test before this one has written the same line.
  const before = service.logs.length;
  const without = await restarted({ SIGN_IN_EMAILS: INVITED.filter((email) => email !== who.email).join(', ') });
  try {
    assert.equal((await op(agent.token(), 'library_search', {}, without.baseUrl)).status, 401);
    assert.equal((await op(key, 'library_search', {}, without.baseUrl)).status, 200, 'keys stay as decided in 0013');
    for (let tries = 0; tries < 200 && !service.logs.slice(before).some((line) => line.includes('agents.uninvited_disconnected')); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await without.stop();
  }
  assert.equal((await op(agent.token(), 'library_search')).status, 401);
  assert.deepEqual((await agentsOf(who, workspaceId)).filter((item) => item.connectedBy === 'sign_in' && item.revokedAt === null).length, 0);
});

test('registering: only what is needed is taken, no address that can run a script, and not too often', async () => {
  const register = (body: Record<string, unknown>, address = '198.51.97.1') =>
    fetch(`${service.baseUrl}/api/auth/oauth2/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `${address}, 203.0.113.9` }, body: JSON.stringify({ client_name: 'X', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], ...body }) });
  let n = 0;
  const next = (): string => `198.51.97.${(n += 1) + 10}`;
  for (const uri of ['javascript:alert(1)', 'data:text/html,x', 'http://evil.example/callback', 'file:///etc/passwd', 'vbscript:x', 'https://ok.example/cb#fragment', 'blob:https://x/1', 'about:blank']) {
    assert.equal((await register({ redirect_uris: [uri] }, next())).status, 400, uri);
  }
  for (const uri of ['https://agent.example/callback', 'http://localhost:1234/cb', 'cursor://anysphere.cursor-mcp/oauth/callback', 'com.example.app:/callback']) {
    const answer = await register({ redirect_uris: [uri] }, next());
    assert.equal(answer.status, 201, `${uri} ${await answer.clone().text()}`);
  }
  assert.equal((await register({ redirect_uris: ['https://agent.example/callback'], client_name: 'nul \u0000' }, next())).status, 400);
  assert.equal((await post('/api/auth/oauth2/token', { grant_type: 'refresh_token', refresh_token: 'nul\u0000', client_id: 'nul\u0000' })).status, 400);
  const answer = await register({ redirect_uris: ['https://agent.example/callback'], logo_uri: 'https://evil.example/p.png', client_uri: 'https://evil.example', backchannel_logout_uri: 'https://evil.example/out', scope: 'admin openid', skip_consent: true }, next());
  const made = (await answer.json()) as Record<string, unknown>;
  for (const name of ['logo_uri', 'client_uri', 'backchannel_logout_uri', 'skip_consent', 'client_secret']) assert.equal(made[name], undefined, name);
  assert.deepEqual(String(made.scope).split(' ').sort(), ['library:read', 'library:write', 'offline_access']);
  const statuses: number[] = [];
  for (let tries = 0; tries < 12; tries += 1) statuses.push((await register({ redirect_uris: ['https://agent.example/callback'] })).status);
  assert.deepEqual(statuses.slice(-2), [429, 429]);
  assert.equal(statuses[0], 201);
});

test('the clean-up empties the copy of a renewal when it is of no more use, and the used token still ends the connection', async () => {
  const [fresh, old] = [await connected(), await connected()];
  const tokens = await Promise.all([fresh, old].map(async ({ agent }) => ({ first: refreshTokenOf(agent), second: await renewed(await renew(agent, refreshTokenOf(agent))) })));
  const [ofFresh, ofOld] = tokens;
  assert.ok(ofFresh && ofOld);
  const past = `UPDATE model_me_auth."oauthRefreshToken" SET "rotatedAt" = "rotatedAt" - interval '31 minutes', "revoked" = "revoked" - interval '31 minutes', "rotationReplayExpiresAt" = "rotationReplayExpiresAt" - interval '31 minutes' WHERE "referenceId" = $1 AND "rotatedAt" IS NOT NULL`;
  await service.database.query(past, [old.agentId]);
  const rows = (agentId: string) => service.database.query<Record<string, unknown>>('SELECT * FROM model_me_auth."oauthRefreshToken" WHERE "referenceId" = $1 ORDER BY "id"', [agentId]);
  const before = { fresh: await rows(fresh.agentId), old: await rows(old.agentId) };
  assert.equal(before.old.filter((row) => row.rotationReplayResponse !== null).length, 1, 'there was a copy');

  const again = await restarted({});
  for (let tries = 0; tries < 200 && (await rows(old.agentId)).some((row) => row.rotationReplayResponse !== null); tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await again.stop();
  assert.deepEqual(await rows(old.agentId), before.old.map((row) => ({ ...row, rotationReplayResponse: null })), 'the copy is gone, and nothing else of the row');
  assert.deepEqual(await rows(fresh.agentId), before.fresh, 'within the 30 minutes it stays');

  assert.equal((await renewed(await renew(fresh.agent, ofFresh.first))).refresh_token, ofFresh.second.refresh_token);
  await ended(await renew(old.agent, ofOld.first), 'too late');
  await ended(await renew(old.agent, ofOld.second.refresh_token), 'the newer one ends with it');
});

test('registrations nobody used are cleaned up, used ones stay', async () => {
  const { agent } = await connected();
  const idle = program({ name: 'Idle' });
  await idle.ask();
  const ids = [agent, idle].map((item) => item.state.info?.client_id ?? '');
  await service.database.query(`UPDATE model_me_auth."oauthClient" SET "createdAt" = now() - interval '2 days' WHERE "clientId" = ANY($1::text[])`, [ids]);
  const again = await restarted({});
  const left = () => service.database.query<{ id: string }>('SELECT "clientId" AS id FROM model_me_auth."oauthClient" WHERE "clientId" = ANY($1::text[])', [ids]);
  for (let tries = 0; tries < 200 && (await left()).length > 1; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  await again.stop();
  assert.deepEqual(await left(), [{ id: ids[0] }]);
  assert.equal((await op(agent.token(), 'library_search')).status, 200);
});

test('an address as identity: a private one, a redirect and a document that lies are refused', async () => {
  const who = await person('Mine');
  const template = await program({ documentUrl: host.publish('template') }).ask();
  const land = (id: string): Promise<string> => {
    const url = new URL(template);
    url.searchParams.set('client_id', id);
    return openAuthorize(who, url);
  };
  try {
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.1']) {
      host.state.address = address;
      const url = host.publish(`private-${address.replaceAll('.', '-')}`);
      assert.match(await land(url), /^\/connect\?error=/, address);
      assert.ok(!host.seen.includes(url), 'it was not even asked');
    }
    host.state.address = '93.184.216.34';
    host.state.redirect = 'https://elsewhere.agents.example/client.json';
    assert.match(await land(host.publish('redirects')), /^\/connect\?error=/);
    assert.ok(!host.seen.some((url) => url.includes('elsewhere')), 'and it was not followed');
    host.state.redirect = '';
    assert.match(await land(host.publish('liar', { client_id: 'https://other.agents.example/oauth/client.json' })), /^\/connect\?error=/);
    assert.match(await land(host.publish('script', { redirect_uris: ['javascript:alert(1)'] })), /^\/connect\?error=/);
    for (const id of ['https://127.0.0.1/client.json', 'https://localhost/client.json', 'http://plain.agents.example/oauth/client.json', 'https://missing.agents.example/oauth/client.json']) {
      assert.match(await land(id), /^\/connect\?error=/, id);
    }
  } finally {
    host.state.address = '93.184.216.34';
    host.state.redirect = '';
  }
});

test('a script in the name of an agent is text, on the page, in the list and in the answer', async () => {
  const name = '<script>alert(1)</script>\u202e\n Agent';
  const who = await person('Mine');
  const agent = program({ name });
  const page = await openAuthorize(who, await agent.ask());
  const shown = await askPage(who, page);
  assert.equal(shown.body.name, '<script>alert(1)</script> Agent');
  assert.match(shown.headers.get('content-type') ?? '', /^application\/json/);
  await agent.finish((await answerPage(who, page)).body.url as string);
  assert.equal((await agentsOf(who, who.workspaceIds[0] ?? ''))[0]?.name, '<script>alert(1)</script> Agent');
});

test('while the database is out of reach nobody is told to sign in again, also when it was away at the start', async () => {
  const { database, appUrl } = await createLibraryDatabase();
  await database.drop();
  const proxy = await startPostgresProxy(appUrl);
  proxy.cut();
  const away = await startTestService(env, proxy.through);
  try {
    assert.equal((await fetch(`${away.baseUrl}/.well-known/oauth-protected-resource`)).status < 600, true);
    proxy.restore();
    const email = INVITED[0] ?? '';
    providers.people.google = googlePerson(email);
    const who = visitorTo(away, providers);
    assert.equal(await who.signIn('google'), '/library');
    const agent = agentProgram(away, SITE);
    await connectAgent(agent, who);
    assert.equal((await op(agent.token(), 'library_search', {}, away.baseUrl)).status, 200);
    proxy.cut();
    const waiting = await op(agent.token(), 'library_search', {}, away.baseUrl);
    assert.deepEqual([waiting.status, waiting.headers.get('retry-after'), waiting.headers.get('www-authenticate')], [503, '5', null]);
    const refresh = await fetch(`${away.baseUrl}/api/auth/oauth2/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: agent.state.tokens?.refresh_token ?? '', client_id: agent.state.info?.client_id ?? '' }) });
    assert.deepEqual([refresh.status, await refresh.json()], [503, { error: 'temporarily_unavailable' }]);
    assert.equal(await openAuthorize(who, agent.state.asked ?? assert.fail()), '/connect?error=unavailable');
    proxy.restore();
    assert.equal((await op(agent.token(), 'library_search', {}, away.baseUrl)).status, 200);
    // The refresh token was not used up by the try that failed.
    const good = agent.state.tokens;
    if (good) agent.state.tokens = { ...good, access_token: 'gone' };
    await agent.use((client) => client.listTools());
  } finally {
    await away.stop();
    await proxy.close();
  }
});

test('nothing private is in the log', () => {
  const log = service.logs.join('\n');
  assert.ok(service.logs.length > 100);
  assert.deepEqual(providers.outside, [], 'and nothing else was called');
  assert.doesNotMatch(log, /canary-|@example|eyJ|code=|sig=|code_challenge|state-of-the-agent|agents\.example|Claude Code|My characters|evil\.example|mmk_|<script/);
});
