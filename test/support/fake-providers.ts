import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Stands in for Google and GitHub on this machine, for the tests only.
 *
 * It behaves as they do where it matters: its own page in between, an exact redirect address,
 * state handed back untouched, a code that works once, a PKCE check, a client secret, an ID
 * token signed with a published key (Google) and the separate list of addresses (GitHub).
 * Each real host is a first path segment here: https://github.com/x is <base>/github.com/x.
 */
export interface GooglePerson { sub: string; email: string; email_verified: boolean; name: string; picture: string }
export interface GitHubPerson { id: number; login: string; name: string; email: string | null; avatar_url: string; emails: { email: string; primary: boolean; verified: boolean; visibility: string | null }[] }

export const CLIENTS = {
  google: { GOOGLE_CLIENT_ID: 'test-google-client', GOOGLE_CLIENT_SECRET: 'test-google-client-secret' },
  github: { GITHUB_CLIENT_ID: 'test-github-client', GITHUB_CLIENT_SECRET: 'test-github-client-secret' },
};
const GOOGLE = { id: CLIENTS.google.GOOGLE_CLIENT_ID, secret: CLIENTS.google.GOOGLE_CLIENT_SECRET };
const GITHUB = { id: CLIENTS.github.GITHUB_CLIENT_ID, secret: CLIENTS.github.GITHUB_CLIENT_SECRET };
const AUTHORIZE = { '/accounts.google.com/o/oauth2/v2/auth': 'google', '/github.com/login/oauth/authorize': 'github' } as const;
export const PROVIDER_HOSTS = ['accounts.google.com', 'oauth2.googleapis.com', 'www.googleapis.com', 'openidconnect.googleapis.com', 'github.com', 'api.github.com'];

export const googlePerson = (email: string, over: Partial<GooglePerson> = {}): GooglePerson => ({
  sub: createHash('sha256').update(email.toLowerCase()).digest('hex').replace(/\D/g, '').padEnd(21, '7').slice(0, 21),
  email, email_verified: true, name: 'Canary Person', picture: 'https://pictures.example.test/canary-google.jpg', ...over,
});
/** As GitHub answers for most people: no public address, the primary one in the separate list, and an unverified one beside it. */
export const gitHubPerson = (email: string, over: Partial<GitHubPerson> = {}): GitHubPerson => ({
  id: Number.parseInt(createHash('sha256').update(email).digest('hex').slice(0, 8), 16),
  login: 'canary-login', name: 'Canary Person', email: null, avatar_url: 'https://pictures.example.test/canary-github.jpg',
  emails: [
    { email: 'unverified@example.test', primary: false, verified: false, visibility: null },
    { email, primary: true, verified: true, visibility: 'private' },
  ],
  ...over,
});

interface Grant { provider: 'google' | 'github'; person: GooglePerson | GitHubPerson; challenge: string; redirectUri: string; scope: string; nonce: string | null }

export async function startFakeProviders(listenOn = 0) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const codes = new Map<string, Grant>();
  const tokens = new Map<string, Grant>();
  /** `another`, `third` and `fourth` are more people who can answer on Google's page, each on a button of their own. */
  const people: { google: GooglePerson; github: GitHubPerson; another?: GooglePerson; third?: GooglePerson; fourth?: GooglePerson } = { google: googlePerson('nobody@example.test'), github: gitHubPerson('nobody@example.test') };
  const state = { mode: 'up' as 'up' | 'down' | 'stall', redirectUris: new Set<string>(), /** What GitHub answers for the list of addresses instead of it. */ emails: 'list' as 'list' | 'refused' | 'garbled' };
  const authorizations: URLSearchParams[] = [];
  /** Every token handed out, to prove that none is kept. */
  const issued: string[] = [];

  const idToken = (person: GooglePerson, nonce: string | null): string => {
    const part = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const now = Math.floor(Date.now() / 1_000);
    const body = `${part({ alg: 'RS256', kid: 'test-key', typ: 'JWT' })}.${part({ iss: 'https://accounts.google.com', aud: GOOGLE.id, azp: GOOGLE.id, iat: now, exp: now + 3_600, ...person, ...(nonce === null ? {} : { nonce }) })}`;
    return `${body}.${createSign('RSA-SHA256').update(body).sign(privateKey, 'base64url')}`;
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://provider.test');
      const text = Buffer.concat(chunks).toString('utf8');
      const json = (status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
      const refuse = (why: string): void => { res.writeHead(400, { 'content-type': 'text/plain' }).end(`provider error: ${why}`); };
      if (state.mode === 'stall') return;
      if (state.mode === 'down') { json(503, { message: 'canary provider text' }); return; }

      // The page a person sees at the provider.
      const at = AUTHORIZE[url.pathname as keyof typeof AUTHORIZE] as 'google' | 'github' | undefined;
      if (at !== undefined && req.method === 'GET') {
        const asked = url.searchParams;
        authorizations.push(asked);
        const redirect = asked.get('redirect_uri') ?? '';
        if (asked.get('client_id') !== (at === 'google' ? GOOGLE : GITHUB).id) { refuse('client_id'); return; }
        if (!state.redirectUris.has(redirect)) { refuse('redirect_uri_mismatch'); return; }
        if (asked.get('response_type') !== 'code' || !asked.get('state') || asked.get('code_challenge_method') !== 'S256' || !asked.get('code_challenge')) { refuse('request'); return; }
        const hidden = [...asked].map(([name, value]) => `<input type="hidden" name="${name}" value="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">`).join('');
        const action = `/${url.pathname.split('/')[1] ?? ''}/decide/${at}`;
        res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Test provider</title><h1>Test ${at} page</h1><form method="post" action="${action}">${hidden}<button name="decision" value="approve">Approve</button> <button name="decision" value="cancel">Cancel</button>${at === 'google' && people.another ? ' <button name="decision" value="another">Another person</button>' : ''}${at === 'google' && people.third ? ' <button name="decision" value="third">Third person</button>' : ''}${at === 'google' && people.fourth ? ' <button name="decision" value="fourth">Fourth person</button>' : ''}</form>`);
        return;
      }
      const decided = /\/decide\/(google|github)$/.exec(url.pathname)?.[1] as 'google' | 'github' | undefined;
      if (decided !== undefined) {
        const form = new URLSearchParams(text);
        const back = new URL(form.get('redirect_uri') ?? '');
        if (!state.redirectUris.has(back.href)) { refuse('redirect_uri_mismatch'); return; }
        back.searchParams.set('state', form.get('state') ?? '');
        const another = form.get('decision') === 'another' ? people.another : form.get('decision') === 'third' ? people.third : form.get('decision') === 'fourth' ? people.fourth : undefined;
        if (form.get('decision') === 'approve' || another) {
          const code = randomBytes(16).toString('hex');
          codes.set(code, { provider: decided, person: another ?? people[decided], challenge: form.get('code_challenge') ?? '', redirectUri: form.get('redirect_uri') ?? '', scope: form.get('scope') ?? '', nonce: form.get('nonce') });
          back.searchParams.set('code', code);
        } else {
          back.searchParams.set('error', 'access_denied');
          back.searchParams.set('error_description', 'canary provider text');
        }
        res.writeHead(302, { location: back.href }).end();
        return;
      }

      // What the service itself calls.
      const tokenAt = { '/oauth2.googleapis.com/token': 'google', '/github.com/login/oauth/access_token': 'github' }[url.pathname];
      if (tokenAt !== undefined && req.method === 'POST') {
        const form = (req.headers['content-type'] ?? '').includes('json') ? new URLSearchParams(JSON.parse(text) as Record<string, string>) : new URLSearchParams(text);
        const grant = codes.get(form.get('code') ?? '');
        codes.delete(form.get('code') ?? '');
        const client = tokenAt === 'google' ? GOOGLE : GITHUB;
        const verified = grant?.challenge === createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (!grant || grant.provider !== tokenAt || !verified || form.get('client_id') !== client.id || form.get('client_secret') !== client.secret || form.get('redirect_uri') !== grant.redirectUri) {
          json(tokenAt === 'google' ? 400 : 200, { error: tokenAt === 'google' ? 'invalid_grant' : 'bad_verification_code', error_description: 'canary provider text' });
          return;
        }
        const access = `${tokenAt === 'google' ? 'ya29.' : 'gho_'}${randomBytes(20).toString('hex')}`;
        tokens.set(access, grant);
        issued.push(access);
        if (tokenAt === 'github') { json(200, { access_token: access, token_type: 'bearer', scope: grant.scope.split(' ').join(',') }); return; }
        const id = idToken(grant.person as GooglePerson, grant.nonce);
        const refresh = `1//${randomBytes(20).toString('hex')}`;
        issued.push(id, refresh);
        // A refresh token although none was asked for: it must not be kept either.
        json(200, { access_token: access, expires_in: 3_599, refresh_token: refresh, scope: grant.scope, token_type: 'Bearer', id_token: id });
        return;
      }
      if (url.pathname === '/www.googleapis.com/oauth2/v3/certs') { json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' }] }); return; }
      const grant = tokens.get((req.headers.authorization ?? '').replace(/^(?:Bearer|token) /i, ''));
      if (grant?.provider === 'github') {
        const { emails, ...user } = grant.person as GitHubPerson;
        if (url.pathname === '/api.github.com/user') { json(200, user); return; }
        if (url.pathname === '/api.github.com/user/emails') {
          if (state.emails === 'refused') json(403, { message: 'canary provider text' });
          else json(200, state.emails === 'garbled' ? { message: 'canary provider text' } : emails);
          return;
        }
      }
      json(404, { message: 'Not Found' });
    });
  });
  // `localhost` for a browser is another site than 127.0.0.1, where the tests put Model Me.
  await new Promise<void>((resolve) => server.listen(listenOn, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://localhost:${port}`;

  // The service calls the real addresses, which no setting can change. Here they end at the stand-in,
  // and a call to anywhere else that is not this machine fails the test that made it.
  const realFetch = globalThis.fetch;
  const outside: string[] = [];
  const here = (address: string): string => {
    const url = new URL(address);
    return PROVIDER_HOSTS.includes(url.hostname) ? `http://127.0.0.1:${port}/${url.hostname}${url.pathname}${url.search}` : address;
  };
  globalThis.fetch = (input, init) => {
    const address = input instanceof Request ? input.url : String(input);
    const target = here(address);
    if (!['127.0.0.1', 'localhost'].includes(new URL(target).hostname)) {
      outside.push(new URL(target).hostname);
      return Promise.reject(new Error('no test may leave this machine'));
    }
    return realFetch(target === address ? input : target, init);
  };

  return {
    base, people, state, authorizations, issued, outside, here,
    /** What a person does at the provider: opens the page and presses a button. Returns the address they are sent back to. */
    decide: async (authorizeUrl: string, decision: 'approve' | 'cancel' = 'approve'): Promise<string> => {
      const page = await realFetch(here(authorizeUrl));
      const html = await page.text();
      if (page.status !== 200) throw new Error(html);
      const form = new URLSearchParams([...html.matchAll(/type="hidden" name="([^"]*)" value="([^"]*)"/g)].map(([, name = '', value = '']): [string, string] => [name, value.replace(/&quot;/g, '"').replace(/&amp;/g, '&')]));
      form.set('decision', decision);
      const action = /action="([^"]*)"/.exec(html)?.[1] ?? '';
      const answer = await realFetch(`http://127.0.0.1:${port}${action}`, { method: 'POST', body: form, redirect: 'manual' });
      return answer.headers.get('location') ?? '';
    },
    close: async () => {
      globalThis.fetch = realFetch;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}
export type FakeProviders = Awaited<ReturnType<typeof startFakeProviders>>;
