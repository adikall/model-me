import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { createSignInRoutes } from '../../src/account/sign-in-routes.ts';
import type { OwnerSessions } from '../../src/auth/owner-session.ts';
import { createLogger } from '../../src/logger.ts';

/** The router alone, with a session library that answers as given. */
async function ask(handle: OwnerSessions['handle'], path: string): Promise<{ status: number; to: string | null; log: string }> {
  const lines: string[] = [];
  const app = express();
  app.use((_req, res, next) => { res.locals.context = { requestId: 'req-00000001', principal: null, operations: new Set() }; next(); });
  const never = (): never => assert.fail('not used');
  const sessions: OwnerSessions = { signInWith: ['google'], hashPassword: never, current: never, tokenOf: never, signOut: never, handle };
  app.use(createSignInRoutes({ sessions, invited: never, logger: createLogger('debug', (line) => lines.push(line)), browserOrigins: ['http://site.test'], maxBodyBytes: 1_024, addressOf: () => '192.0.2.1', providerTimeoutMs: 30, accountPage: false }));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { redirect: 'manual' });
    return { status: response.status, to: response.headers.get('location'), log: lines.join('') };
  } finally {
    server.close();
  }
}
const redirect = (location: string) => (): Promise<Response> => Promise.resolve(new Response(null, { status: 302, headers: { location } }));

test('a provider that never answers does not keep the person waiting', async () => {
  const answer = await ask(() => new Promise(() => undefined), '/api/auth/callback/google?code=canary&state=canary');
  assert.deepEqual([answer.status, answer.to], [302, '/login?error=not_verified']);
  assert.match(answer.log, /"reason":"sign_in_provider_timeout"/);
  assert.doesNotMatch(answer.log, /canary/);
});

const [LIBRARY, PROJECT] = [`library=wsp_${'0'.repeat(26)}`, `project=prj_${'z'.repeat(26)}`];
test('the browser goes on to a board only by an address that is ours from the first letter to the last', async () => {
  for (const board of [LIBRARY, PROJECT, `${LIBRARY}&${PROJECT}`]) {
    assert.equal((await ask(redirect(`/library?${board}`), '/api/auth/callback/google')).to, `/library?${board}`);
    assert.equal((await ask(redirect(`/login?${board}&error=access_denied&error_description=canary`), '/api/auth/callback/google')).to, `/login?${board}&error=cancelled`);
  }
  for (const location of [
    `/library?${LIBRARY}&next=https://evil.example/`, `/library?${LIBRARY}0`, `/library?${LIBRARY}#canary`, `/library?${LIBRARY}%0a`, `/library?${LIBRARY}%09`, `/library?${PROJECT}&${LIBRARY}`, `/library?${PROJECT}/../x`,
    `/library?${PROJECT.replace('prj_', 'wsp_')}`, `/library/?${LIBRARY}`, `/library.evil.example/?${LIBRARY}`, `//library?${LIBRARY}`, `https://evil.example/library?${LIBRARY}`, `/library?${LIBRARY}&`, `/library?`,
  ]) {
    assert.equal((await ask(redirect(location), '/api/auth/callback/google')).to, '/login?error=not_verified', location);
  }
  assert.equal((await ask(redirect(`/login?${PROJECT}0&error=access_denied`), '/api/auth/callback/google')).to, '/login?error=cancelled');
});

test('whatever the library says, the browser goes to one of three pages with one of our codes', async () => {
  for (const [location, expected] of [
    ['/library', '/library'],
    ['/start', '/start'],
    ['/library?file=canary', '/login?error=not_verified'],
    ['/start?error=account_already_linked_to_different_user&error_description=canary', '/start?error=method_in_use'],
    ['/login?error=not_invited&error_description=canary', '/login?error=not_invited'],
    ['https://evil.example/', '/login?error=not_verified'],
    ['https://evil.example/login?error=canary', '/login?error=not_verified'],
    ['//evil.example/start', '/start?error=not_verified'],
    ['/login?error=constructor', '/login?error=not_verified'],
    ['', '/login?error=not_verified'],
  ] as const) {
    assert.equal((await ask(redirect(location), '/api/auth/callback/google')).to, expected, location);
  }
  const failed = await ask(() => Promise.reject(new Error('canary')), '/api/auth/callback/google');
  assert.equal(failed.to, '/login?error=unavailable');
  assert.doesNotMatch(failed.log, /canary/);
});
