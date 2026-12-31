import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentWithKey, browserFor, codeOf, createAgent, createLibraryDatabase, createWorkspace, OWNER, signIn, startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';
import { startPostgresProxy } from '../support/postgres-proxy.ts';

/** What a browser sees that is not signed in, once there is an owner. */
const SIGNED_OUT = { signedIn: false, workspaces: [], signInWith: ['password'], firstTime: false };
const WRONG_CODE = { setupCode: 'AAAAA-AAAAA-AAAAA-AAAAA', ...OWNER };
const errorCode = (body: Record<string, unknown>): string => (body.error as { code: string }).code;

async function withService(env: NodeJS.ProcessEnv, work: (service: TestService) => Promise<void>): Promise<void> {
  const service = await startTestService(env);
  try {
    await work(service);
  } finally {
    await service.stop();
  }
}

test('a setup code is 20 characters in four groups, stored only as a hash, single use, and replaced by the next one', async () => {
  await withService({}, async (service) => {
    const first = codeOf(await service.setupCommand());
    assert.match(first, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    const stored = await service.database.query<{ hash: string; minutes: number; consumed: boolean }>(
      "SELECT encode(code_hash, 'hex') AS hash, round(extract(epoch FROM expires_at - created_at) / 60)::int AS minutes, consumed_at IS NOT NULL AS consumed FROM model_me.setup_codes",
    );
    assert.equal(stored.length, 1);
    assert.deepEqual([stored[0]?.minutes, stored[0]?.consumed], [15, false]);
    assert.ok(!JSON.stringify(stored).includes(first.replaceAll('-', '')));

    // A second run withdraws the first code.
    const second = codeOf(await service.setupCommand());
    const browser = browserFor(service.baseUrl);
    assert.equal(errorCode((await browser('POST', '/v1/account/setup', { setupCode: first, ...OWNER })).body), 'invalid_setup_code');
    // Typed in lower case, without hyphens and with spaces: still the same code.
    const typed = ` ${second.replaceAll('-', ' ').toLowerCase()} `;
    const signedIn = await browser('POST', '/v1/account/setup', { setupCode: typed, ...OWNER });
    assert.deepEqual([signedIn.status, signedIn.body], [200, { signedIn: true, workspaces: [], url: '/library' }]);
    // From now on a code is for a new password, once, and an expired one is refused exactly like a wrong one.
    const reset = (setupCode: string) => browserFor(service.baseUrl)('POST', '/v1/account/password', { setupCode, password: OWNER.password });
    assert.equal(errorCode((await reset(second)).body), 'invalid_setup_code', 'used once');
    const third = codeOf(await service.setupCommand());
    await service.database.query("UPDATE model_me.setup_codes SET expires_at = now() - interval '1 second'");
    const expired = await reset(third);
    assert.deepEqual([expired.status, errorCode(expired.body)], [401, 'invalid_setup_code']);

    assert.ok(!service.logs.join('').includes(first) && !service.logs.join('').includes(second), 'codes are never logged');
  });
});

test('there is one owner in however many browsers, and the session cookie is HttpOnly, SameSite=Lax and survives until sign-out', async () => {
  await withService({}, async (service) => {
    const one = await signIn(service);
    const two = await signIn(service);
    assert.deepEqual(await service.database.query('SELECT count(*)::int AS n FROM model_me.owner'), [{ n: 1 }]);
    assert.deepEqual(await service.database.query('SELECT count(*)::int AS n FROM model_me_auth."user"'), [{ n: 1 }]);
    const workspaceId = await createWorkspace(one, 'Studio');
    assert.deepEqual((await two('GET', '/v1/account/session')).body, { signedIn: true, workspaces: [{ workspaceId, name: 'Studio' }], signInWith: ['password'], firstTime: false, email: OWNER.email, agentAddress: `${service.baseUrl}/mcp` }, 'both browsers are the same owner');

    const raw = await fetch(`${service.baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { origin: service.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify(OWNER),
    });
    const cookie = raw.headers.getSetCookie().find((item) => item.includes('session_token')) ?? '';
    assert.match(cookie, /; HttpOnly/i);
    assert.match(cookie, /; SameSite=Lax/i);
    assert.match(cookie, /; Path=\//i);
    assert.doesNotMatch(cookie, /; Domain=/i, 'the cookie belongs to the exact host it was set on');
    assert.doesNotMatch(cookie, /; Secure/i, 'plain http on loopback');
    assert.equal(raw.headers.get('access-control-allow-origin'), null, 'no CORS on account routes');
    assert.equal(raw.headers.get('cache-control'), 'no-store');

    // A tampered cookie is no session.
    const forged = browserFor(service.baseUrl);
    const tampered = await forged('GET', '/v1/account/session', undefined, { cookie: one.cookie().replace(/.$/, (last) => (last === 'A' ? 'B' : 'A')) });
    assert.deepEqual(tampered.body, SIGNED_OUT);

    assert.deepEqual((await one('POST', '/v1/account/sign-out')).body, { signedIn: false });
    assert.deepEqual((await one('GET', '/v1/account/session')).body, SIGNED_OUT);
    assert.equal((await one('POST', '/v1/workspaces', { name: 'x' })).status, 401);
    assert.deepEqual((await one('POST', '/v1/account/sign-out')).body, { signedIn: false }, 'signing out twice is fine');
    assert.equal((await two('GET', '/v1/account/session')).body.signedIn, true, 'another browser’s session is its own');
  });
});

test('every account route but setup, session and sign-out needs the session, and answers in the standard envelope', async () => {
  await withService({}, async (service) => {
    const anonymous = browserFor(service.baseUrl);
    const wsp = 'wsp_00000000000000000000000000';
    for (const [method, path, body] of [
      ['POST', '/v1/workspaces', { name: 'x' }],
      ['POST', '/v1/agents', { workspaceId: wsp, name: 'x' }],
      ['GET', `/v1/agents?workspaceId=${wsp}`, undefined],
      ['POST', '/v1/agents/revoke', { agentId: 'agt_00000000000000000000000000' }],
      ['GET', `/v1/workspaces/activity?workspaceId=${wsp}`, undefined],
    ] as const) {
      const response = await anonymous(method, path, body);
      assert.equal(response.status, 401, path);
      assert.deepEqual(Object.keys(response.body).sort(), ['error', 'ok', 'requestId'], path);
      assert.deepEqual(response.body.error, { code: 'unauthenticated', message: 'Authentication is required for this operation.', retryable: false }, path);
    }
    // An agent key is not a session.
    const browser = await signIn(service);
    const agent = await createAgent(service, browser, await createWorkspace(browser, 'Studio'));
    const withKey = await fetch(`${service.baseUrl}/v1/workspaces`, { method: 'POST', headers: { authorization: `Bearer ${agent.key}`, 'content-type': 'application/json' }, body: '{"name":"x"}' });
    assert.equal(withKey.status, 401);
    // And the session is not an agent key.
    const withCookie = await fetch(`${service.baseUrl}/v1/ops/library_search`, { method: 'POST', headers: { cookie: browser.cookie(), 'content-type': 'application/json' }, body: '{}' });
    assert.equal(withCookie.status, 401);
  });
});

test('workspaces, agents, keys, listing, revocation and activity have the published shapes', async () => {
  await withService({}, async (service) => {
    const browser = await signIn(service);
    const created = await browser('POST', '/v1/workspaces', { name: '  Studio  ' });
    assert.deepEqual(Object.keys(created.body).sort(), ['name', 'workspaceId']);
    assert.equal(created.body.name, 'Studio');
    const workspaceId = created.body.workspaceId as string;
    assert.match(workspaceId, /^wsp_[0-9a-hjkmnp-tv-z]{26}$/);

    const agent = (await browser('POST', '/v1/agents', { workspaceId, name: 'Saver' })).body as { agentId: string; key: string; mcpUrl: string; scopes: string[]; name: string };
    assert.deepEqual(Object.keys(agent).sort(), ['agentId', 'key', 'mcpUrl', 'name', 'scopes']);
    assert.match(agent.agentId, /^agt_[0-9a-hjkmnp-tv-z]{26}$/);
    assert.match(agent.key, /^mmk_[A-Za-z0-9_-]{43}$/);
    assert.equal(agent.mcpUrl, `${service.baseUrl}/mcp`);
    assert.deepEqual(agent.scopes, ['library:read', 'library:write']);
    const reader = (await browser('POST', '/v1/agents', { workspaceId, name: 'Reader', scopes: ['library:read'] })).body as { agentId: string; key: string; scopes: string[] };
    assert.deepEqual(reader.scopes, ['library:read']);

    // The key is stored only as a SHA-256 hash: neither it nor any part of it is in the database.
    const dump = JSON.stringify([
      await service.database.query("SELECT encode(key_hash, 'hex') AS h, workspace_id, agent_id FROM model_me.agent_keys"),
      await service.database.query('SELECT * FROM model_me.agents'),
    ]);
    assert.ok(!dump.includes(agent.key) && !dump.includes(agent.key.slice(4, 24)));
    assert.equal((await service.database.query('SELECT octet_length(key_hash) AS n FROM model_me.agent_keys'))[0]?.n, 32);

    // Listing never returns a key, and lastSeenAt appears once the key has been used.
    const before = (await browser('GET', `/v1/agents?workspaceId=${workspaceId}`)).body as { agents: Record<string, unknown>[] };
    assert.deepEqual(before.agents.map((item) => [item.name, item.lastSeenAt, item.revokedAt]), [['Saver', null, null], ['Reader', null, null]]);
    assert.deepEqual(Object.keys(before.agents[0] ?? {}).sort(), ['agentId', 'connectedBy', 'createdAt', 'lastSeenAt', 'name', 'revokedAt', 'scopes']);
    assert.ok(!JSON.stringify(before).includes('mmk_'));
    const saver = agentWithKey(service.baseUrl, agent.key, agent.agentId, workspaceId);
    assert.equal((await saver.op('library_search')).status, 200);
    const after = (await browser('GET', `/v1/agents?workspaceId=${workspaceId}`)).body as { agents: { name: string; lastSeenAt: string | null }[] };
    assert.match(after.agents[0]?.lastSeenAt ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(after.agents[1]?.lastSeenAt, null);

    // Scopes bind: a read-only key reads, and is forbidden to write or upload.
    const readOnly = agentWithKey(service.baseUrl, reader.key, reader.agentId, workspaceId);
    assert.equal((await readOnly.op('library_search')).status, 200);
    const refusedWrite = await readOnly.op('character_define', { mutationKey: readOnly.nextKey(), name: 'Mina' });
    assert.deepEqual([refusedWrite.status, refusedWrite.error.code], [403, 'forbidden']);
    assert.equal((await readOnly.upload(Buffer.from('x'))).status, 403);

    // Revocation is immediate, repeatable, and leaves the other key alone.
    const revoked = await browser('POST', '/v1/agents/revoke', { agentId: agent.agentId });
    assert.deepEqual(Object.keys(revoked.body).sort(), ['agentId', 'revokedAt']);
    assert.equal((await saver.op('library_search')).status, 401);
    assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: agent.agentId })).body.revokedAt, revoked.body.revokedAt);
    assert.equal((await readOnly.op('library_search')).status, 200);
    assert.deepEqual(await service.database.query('SELECT agent_id FROM model_me.agent_keys'), [{ agent_id: reader.agentId }], 'the revoked key’s hash is gone');
    const listed = (await browser('GET', `/v1/agents?workspaceId=${workspaceId}`)).body as { agents: { name: string; revokedAt: string | null }[] };
    assert.equal(listed.agents[0]?.revokedAt, revoked.body.revokedAt, 'a revoked agent stays in the list');

    assert.deepEqual((await browser('GET', `/v1/workspaces/activity?workspaceId=${workspaceId}`)).body, { characterCount: 0, referenceCount: 0, lastSavedAt: null });

    // Unknown ids and bad input.
    const unknown = 'wsp_00000000000000000000000000';
    assert.equal((await browser('POST', '/v1/agents', { workspaceId: unknown, name: 'x' })).status, 404);
    assert.equal((await browser('GET', `/v1/agents?workspaceId=${unknown}`)).status, 404);
    assert.equal((await browser('GET', `/v1/workspaces/activity?workspaceId=${unknown}`)).status, 404);
    assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: 'agt_00000000000000000000000000' })).status, 404);
    const invalid = await browser('POST', '/v1/workspaces', { name: '', extra: 'secret-value-sentinel' });
    assert.deepEqual([invalid.status, errorCode(invalid.body)], [400, 'invalid_input']);
    assert.ok(!JSON.stringify(invalid.body).includes('secret-value-sentinel'), 'submitted values are never echoed');
    assert.equal((await browser('POST', '/v1/agents', { workspaceId, name: 'x', scopes: ['admin'] })).status, 400);
    assert.equal((await browser('GET', '/v1/agents')).status, 400);
    const wrongMethod = await fetch(`${service.baseUrl}/v1/account/setup`, { headers: { origin: service.baseUrl } });
    assert.deepEqual([wrongMethod.status, wrongMethod.headers.get('allow')], [405, 'POST']);
  });
});

test('browser routes accept only the exact configured origin, scheme and port included, and only JSON', async () => {
  await withService({}, async (service) => {
    const { port } = new URL(service.baseUrl);
    const post = (headers: Record<string, string>, body = JSON.stringify(WRONG_CODE)) =>
      fetch(`${service.baseUrl}/v1/account/setup`, { method: 'POST', headers, body });
    const json = { 'content-type': 'application/json' };
    for (const origin of [
      `https://127.0.0.1:${port}`, // other scheme
      `http://127.0.0.1:${Number(port) + 1}`, // other port
      'http://127.0.0.1', // no port
      `http://127.0.0.1.evil.example:${port}`,
      `http://evil.example`,
      'null',
    ]) {
      const response = await post({ ...json, origin });
      assert.equal(response.status, 403, origin);
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'origin_not_allowed', origin);
    }
    // Both loopback names are this machine's own origin by default.
    assert.equal((await post({ ...json, origin: `http://127.0.0.1:${port}` })).status, 401);
    assert.equal((await post({ ...json, origin: `http://localhost:${port}` })).status, 401);
    // A browser request without Origin must say it is same-origin.
    assert.equal((await post({ ...json, 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await post({ ...json, 'sec-fetch-site': 'same-site' })).status, 403);
    assert.equal((await post({ ...json, 'sec-fetch-site': 'same-origin' })).status, 401);
    // What a cross-site form can send is not JSON, and is refused before anything is read.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      assert.equal((await post({ 'content-type': type, origin: service.baseUrl })).status, 415, type);
    }
    assert.equal((await post({ ...json, origin: service.baseUrl }, '{nope')).status, 400);
    // No preflight is answered, so no other origin can send JSON here.
    const preflight = await fetch(`${service.baseUrl}/v1/account/setup`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    assert.ok(preflight.status >= 400);
  });
});

test('a website on another origin: its origin is the only one accepted, the cookie is Secure, and mcpUrl is the backend address', async () => {
  const site = 'https://www.example.test';
  await withService({ PUBLIC_URL: 'https://api.example.test', BROWSER_ORIGINS: site, TRUSTED_PROXY_HOPS: '1', BROWSER_PROXY_HOPS: '1' }, async (service) => {
    // Forwarded as the website does: the browser's Origin and cookie pass through unchanged.
    const browser = browserFor(service.baseUrl, site);
    const raw = await fetch(`${service.baseUrl}/v1/account/setup`, {
      method: 'POST',
      headers: { origin: site, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.7, 198.51.100.1' },
      body: JSON.stringify({ setupCode: codeOf(await service.setupCommand()), ...OWNER }),
    });
    assert.equal(raw.status, 200);
    const cookie = raw.headers.getSetCookie().find((item) => item.includes('session_token')) ?? '';
    assert.match(cookie, /; Secure/i);
    assert.match(cookie, /; HttpOnly/i);
    assert.match(cookie, /; SameSite=Lax/i);
    assert.doesNotMatch(cookie, /; Domain=/i, 'no Domain: the browser binds it to the website’s host');

    // The backend's own address is not a browser origin here, nor is the site under another scheme or port.
    for (const origin of ['https://api.example.test', 'http://www.example.test', 'https://www.example.test:8443', service.baseUrl]) {
      assert.equal((await browserFor(service.baseUrl, origin)('GET', '/v1/account/session')).status, 403, origin);
    }
    assert.equal((await browser('POST', '/api/auth/sign-in/email', OWNER)).status, 200);
    const workspaceId = await createWorkspace(browser, 'Studio');
    const agent = (await browser('POST', '/v1/agents', { workspaceId, name: 'A' })).body as { mcpUrl: string; key: string };
    assert.equal(agent.mcpUrl, 'https://api.example.test/mcp', 'agents go straight to the backend');
    // Agents do not send an Origin and are not affected by the browser setting.
    assert.equal((await agentWithKey(service.baseUrl, agent.key).op('library_search')).status, 200);
  });
});

const wrongCode = (service: TestService, forwardedFor?: string) =>
  fetch(`${service.baseUrl}/v1/account/setup`, {
    method: 'POST',
    headers: { origin: service.baseUrl, 'content-type': 'application/json', ...(forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor }) },
    body: JSON.stringify(WRONG_CODE),
  });

test('wrong setup codes are rate limited per address, and a live one gets through all the same', async () => {
  await withService({}, async (service) => {
    const code = codeOf(await service.setupCommand());
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await wrongCode(service)).status, 401);
    const limited = await wrongCode(service);
    assert.equal(limited.status, 429);
    assert.equal(((await limited.json()) as { error: { code: string } }).error.code, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) > 0 && Number(limited.headers.get('retry-after')) <= 900);
    // Forwarded headers are not trusted unless configured: a made-up address does not escape the limit.
    assert.equal((await wrongCode(service, '203.0.113.99')).status, 429);
    const correct = await browserFor(service.baseUrl)('POST', '/v1/account/setup', { setupCode: code, ...OWNER });
    assert.equal(correct.status, 200, 'nobody can shut out whoever has the terminal');
    assert.deepEqual(await service.database.query('SELECT consumed_at IS NULL AS live FROM model_me.setup_codes'), [{ live: false }], 'and the code is used up by what it was for');
  });
});

test('behind configured proxies the limit follows the real client address, which a client cannot forge', async () => {
  await withService({ TRUSTED_PROXY_HOPS: '1', BROWSER_PROXY_HOPS: '1' }, async (service) => {
    // Two trusted hops on the browser path: the client is the entry two from the end.
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await wrongCode(service, '203.0.113.7, 198.51.100.1')).status, 401);
    assert.equal((await wrongCode(service, '203.0.113.7, 198.51.100.1')).status, 429);
    assert.equal((await wrongCode(service, '203.0.113.8, 198.51.100.1')).status, 401, 'another client is not affected');
    // The limited client prepends an address of its own choosing: the trusted entries still name it.
    assert.equal((await wrongCode(service, '192.0.2.200, 203.0.113.7, 198.51.100.1')).status, 429);
  });
});

test('failed agent keys are rate limited per address: 30 in a minute, then every key attempt from there waits', async () => {
  await withService({}, async (service) => {
    const browser = await signIn(service);
    const agent = await createAgent(service, browser, await createWorkspace(browser, 'Studio'));
    const attempt = (key: string) => fetch(`${service.baseUrl}/v1/ops/library_search`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{}' });
    const wrong = `mmk_${'A'.repeat(43)}`;
    for (let index = 0; index < 30; index += 1) assert.equal((await attempt(index % 2 === 0 ? wrong : 'mmk_short')).status, 401);
    const limited = await attempt(wrong);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0 && Number(limited.headers.get('retry-after')) <= 60);
    assert.equal((await attempt(agent.key)).status, 429, 'the address waits, whichever key it presents');
    // Requests that present no key at all are not key attempts.
    assert.equal((await fetch(`${service.baseUrl}/v1/ops/service_status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 200);
    // The same limit guards the file routes and MCP, because they share the authenticator.
    assert.equal((await fetch(`${service.baseUrl}/v1/files/references/ref_00000000000000000000000000`, { headers: { authorization: `Bearer ${wrong}` } })).status, 429);
    const log = service.logs.join('');
    assert.ok(!log.includes(agent.key) && !log.includes(wrong), 'keys are never logged');
  });
});

test('sign-out never reports signed out while the session still works: a failed sign-out is retryable and keeps the cookie', async () => {
  await withService({}, async (service) => {
    const owner = await signIn(service);
    const signOut = () =>
      fetch(`${service.baseUrl}/v1/account/sign-out`, { method: 'POST', headers: { origin: service.baseUrl, 'content-type': 'application/json', cookie: owner.cookie() }, body: '{}' });
    const stillWorks = async () => (await owner('GET', '/v1/account/session')).body.signedIn;
    const logged = service.logs.length;

    // The database refuses to end the session (here: the delete is not permitted; an outage does the same).
    await service.database.query('REVOKE DELETE ON model_me_auth."session" FROM model_me_app');
    const failed = await signOut();
    assert.equal(failed.status, 503);
    const failedBody = (await failed.json()) as { error: { code: string; retryable: boolean } };
    assert.deepEqual([failedBody.error.code, failedBody.error.retryable], ['service_unavailable', true]);
    assert.deepEqual(failed.headers.getSetCookie(), [], 'the cookie is kept, so a retry can finish the job');
    assert.equal(await stillWorks(), true, 'and it was right not to claim otherwise: the session is still valid');

    // The same when the session cannot even be read.
    await service.database.query('REVOKE SELECT ON model_me_auth."session" FROM model_me_app');
    const unreadable = await signOut();
    assert.equal(unreadable.status, 503);
    assert.deepEqual(unreadable.headers.getSetCookie(), []);
    assert.match(service.logs.slice(logged).join(''), /"event":"account.sign_out_failed"/);
    assert.doesNotMatch(service.logs.slice(logged).join(''), /permission denied|session_token|model_me_auth/, 'no driver text and no cookie in the log');

    // Once the database is back, the retry signs out for real.
    await service.database.query('GRANT SELECT, DELETE ON model_me_auth."session" TO model_me_app');
    const retried = await signOut();
    assert.equal(retried.status, 200);
    assert.deepEqual(await retried.json(), { signedIn: false });
    assert.ok(retried.headers.getSetCookie().some((item) => /session_token=;/.test(item) && /Max-Age=0/i.test(item)), 'now the cookie is cleared');
    assert.equal(await stillWorks(), false, 'the old cookie is no session any more');
    assert.deepEqual(await service.database.query('SELECT 1 FROM model_me_auth."session"'), []);

    // Signing out twice, or with no session at all, still succeeds.
    assert.deepEqual([(await signOut()).status, (await owner('POST', '/v1/account/sign-out')).body], [200, { signedIn: false }]);
    const nobody = await fetch(`${service.baseUrl}/v1/account/sign-out`, { method: 'POST', headers: { origin: service.baseUrl, 'content-type': 'application/json' }, body: '{}' });
    assert.deepEqual([nobody.status, await nobody.json()], [200, { signedIn: false }]);
  });
});

test('while the database is out of reach every account route is a retryable failure with a safe log line, and works again afterwards', async () => {
  const { database, appUrl } = await createLibraryDatabase();
  await database.drop();
  const proxy = await startPostgresProxy(appUrl);
  const service = await startTestService({}, proxy.through);
  try {
    const browser = await signIn(service);
    const workspaceId = await createWorkspace(browser, 'A');
    const agent = await createAgent(service, browser, workspaceId);
    proxy.cut();
    const requests: [string, 'GET' | 'POST', string, unknown?][] = [
      ['session', 'GET', '/v1/account/session'],
      ['setup', 'POST', '/v1/account/setup', WRONG_CODE],
      ['new password', 'POST', '/v1/account/password', { setupCode: WRONG_CODE.setupCode, password: OWNER.password }],
      ['sign in', 'POST', '/api/auth/sign-in/email', OWNER],
      ['change password', 'POST', '/api/auth/change-password', { currentPassword: OWNER.password, newPassword: 'five other plain canary words' }],
      ['methods', 'GET', '/api/auth/list-accounts'],
      ['create workspace', 'POST', '/v1/workspaces', { name: 'B' }],
      ['create agent', 'POST', '/v1/agents', { workspaceId, name: 'x' }],
      ['list agents', 'GET', `/v1/agents?workspaceId=${workspaceId}`],
      ['revoke agent', 'POST', '/v1/agents/revoke', { agentId: agent.agentId }],
      ['activity', 'GET', `/v1/workspaces/activity?workspaceId=${workspaceId}`],
      ['sign out', 'POST', '/v1/account/sign-out', {}],
    ];
    for (const [name, method, path, body] of requests) {
      const logged = service.logs.length;
      const answer = await browser(method, path, body);
      assert.deepEqual([answer.status, errorCode(answer.body), answer.headers.get('retry-after')], [503, 'service_unavailable', '5'], name);
      assert.match(service.logs.slice(logged).join(''), /"reason":"(?:connection_terminated|ECONNRESET|ECONNREFUSED)"/, name);
    }
    proxy.restore();
    assert.equal((await browser('GET', '/v1/account/session')).body.signedIn, true);
  } finally {
    await service.stop();
    await proxy.close();
  }
});

test('setup commands that overlap leave exactly one live code', async () => {
  await withService({}, async (service) => {
    for (let round = 0; round < 3; round += 1) {
      const codes = (await Promise.all(Array.from({ length: 6 }, () => service.setupCommand()))).map(codeOf);
      assert.deepEqual(await service.database.query('SELECT count(*)::int AS n FROM model_me.setup_codes'), [{ n: 1 }]);
      assert.equal(new Set(codes).size, 6);
    }
  });
});

test('an agent may read only, or read and write, but not write without reading', async () => {
  await withService({}, async (service) => {
    const browser = await signIn(service);
    const workspaceId = await createWorkspace(browser, 'A');
    const refused = await browser('POST', '/v1/agents', { workspaceId, name: 'x', scopes: ['library:write'] });
    assert.deepEqual([refused.status, errorCode(refused.body), (refused.body.error as { issues: { path: string }[] }).issues.map((issue) => issue.path)], [400, 'invalid_input', ['scopes']]);
    assert.deepEqual((await browser('GET', `/v1/agents?workspaceId=${workspaceId}`)).body, { agents: [] });
    for (const scopes of [['library:read'], ['library:write', 'library:read']]) assert.equal((await browser('POST', '/v1/agents', { workspaceId, name: 'x', scopes })).status, 200);
  });
});
