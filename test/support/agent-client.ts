import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { KeyObject } from 'node:crypto';
import { Client, createPrivateKeyJwtAuth, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client';
import type { TestService } from './library.ts';
import type { Visitor } from './visitor.ts';

/** Requests to the website's address end at the service, as its forwarding does; all others are left alone. */
export function throughSite(service: Pick<TestService, 'baseUrl'>, site: string, address = '198.51.99.7'): (input: string | URL, init?: RequestInit) => Promise<Response> {
  return (input, init) => {
    const url = String(input);
    if (site === service.baseUrl || !url.startsWith(`${site}/`)) return fetch(url, init);
    const headers = new Headers(init?.headers);
    headers.set('x-forwarded-for', `${address}, 203.0.113.9`);
    return fetch(`${service.baseUrl}${url.slice(site.length)}`, { ...init, headers });
  };
}

let programs = 0;

export interface ProgramOptions {
  name?: string | undefined;
  redirectUri?: string;
  /** Identifies itself by the document at this address, instead of registering. */
  documentUrl?: string;
  /** Proves with this key that it is the program its document describes. */
  privateKey?: KeyObject | undefined;
  scope?: string;
  /** Where its person told it to connect. By default the service itself. */
  mcpUrl?: string;
}

/** An agent program: the official MCP client with somewhere to keep what it learns. */
export function agentProgram(service: Pick<TestService, 'baseUrl'>, site: string, options: ProgramOptions = {}) {
  const { name = 'Test agent', redirectUri = 'http://127.0.0.1:43110/callback', documentUrl, privateKey, scope, mcpUrl = `${service.baseUrl}/mcp` } = options;
  // Each has its own address, so that they do not share a limit.
  programs += 1;
  const through = throughSite(service, site, `198.51.${90 + Math.floor(programs / 250)}.${1 + (programs % 250)}`);
  const state: { info?: StoredOAuthClientInformation | undefined; tokens?: StoredOAuthTokens | undefined; verifier: string; asked?: URL | undefined; discovery?: OAuthDiscoveryState } = { verifier: '' };
  const metadata: OAuthClientMetadata = { client_name: name, redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
  const provider: OAuthClientProvider = {
    redirectUrl: redirectUri,
    clientMetadata: { ...metadata, ...(scope === undefined ? {} : { scope }) },
    ...(documentUrl === undefined ? {} : { clientMetadataUrl: documentUrl }),
    ...(documentUrl === undefined || privateKey === undefined ? {} : {
      addClientAuthentication: createPrivateKeyJwtAuth({ issuer: documentUrl, subject: documentUrl, privateKey: privateKey.export({ format: 'jwk' }), alg: 'ES256', audience: service.baseUrl }),
    }),
    state: () => 'state-of-the-agent',
    clientInformation: () => state.info,
    saveClientInformation: (info) => { state.info = info; },
    tokens: () => state.tokens,
    saveTokens: (tokens) => { state.tokens = tokens; },
    redirectToAuthorization: (url) => { state.asked = url; },
    saveCodeVerifier: (verifier) => { state.verifier = verifier; },
    codeVerifier: () => state.verifier,
    saveDiscoveryState: (found) => { state.discovery = found; },
    discoveryState: () => state.discovery,
    invalidateCredentials: (what) => {
      if (what === 'all' || what === 'client') state.info = undefined;
      if (what === 'all' || what === 'tokens') state.tokens = undefined;
    },
  };
  const transport = (): StreamableHTTPClientTransport =>
    new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider, fetch: through });
  return {
    state,
    provider,
    transport,
    /** Tries to connect and returns the address the agent wants the browser to open. */
    ask: async (): Promise<URL> => {
      const before = state.asked;
      const client = new Client({ name: 'test', version: '1' });
      try {
        await client.connect(transport());
      } catch (error) {
        if (state.asked === undefined || state.asked === before) throw error;
        return state.asked;
      } finally {
        await client.close();
      }
      throw new Error('it was let in without asking');
    },
    /** What the agent does with the address its browser came back to. */
    finish: (address: string): Promise<void> => transport().finishAuth(new URL(address).searchParams),
    use: async <T>(work: (client: Client) => Promise<T>): Promise<T> => {
      const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: 'auto' } });
      await client.connect(transport());
      try {
        return await work(client);
      } finally {
        await client.close();
      }
    },
    token: (): string => state.tokens?.access_token ?? '',
  };
}
export type AgentProgram = ReturnType<typeof agentProgram>;

/** Opens an address of the agent in a person's browser. Returns where the browser lands. */
export const openAuthorize = async (person: Visitor, address: URL): Promise<string> => (await person.open(`${address.pathname}${address.search}`)).to;

export const queryOf = (page: string): string => page.slice(page.indexOf('?') + 1);

/** Which workspace the page shows, as it says it when the person presses Allow. */
export async function shownWorkspace(person: Visitor, page: string): Promise<{ workspaceId: string } | { firstWorkspace: true }> {
  const { body } = await person.request('POST', '/v1/account/agent-request', { agentRequest: queryOf(page) });
  const [first] = (body.workspaces ?? []) as { workspaceId: string }[];
  return first ? { workspaceId: first.workspaceId } : { firstWorkspace: true };
}

/** The whole way of a person who is signed in: the agent asks, the person allows it, the agent has its tokens. */
export async function connectAgent(program: AgentProgram, person: Visitor, answer: Record<string, unknown> = {}): Promise<void> {
  const page = await openAuthorize(person, await program.ask());
  if (!page.startsWith('/connect?')) throw new Error(`landed on ${page.split('?')[0] ?? ''}`);
  const said = await person.request('POST', '/v1/account/agent-request/answer', { agentRequest: queryOf(page), allow: true, ...('workspaceId' in answer ? {} : await shownWorkspace(person, page)), ...answer });
  if (said.status !== 200) throw new Error(`the answer was refused: ${said.status} ${JSON.stringify(said.body)}`);
  await program.finish(said.body.url as string);
}

/**
 * TEST ONLY. Web addresses of agent programs under `.agents.example`, which is a public name
 * for the library's own fetcher. The name lookup and the connection end at a server in this
 * process; the checks in between are the real ones.
 */
export async function startProgramHost() {
  const documents = new Map<string, unknown>();
  const seen: string[] = [];
  const state = { address: '93.184.216.34', redirect: '' };
  const server = http.createServer((req, res) => {
    const url = `https://${req.headers.host ?? ''}${req.url ?? ''}`;
    seen.push(url);
    if (state.redirect !== '') { res.writeHead(302, { location: state.redirect }).end(); return; }
    const found = documents.get(url);
    if (found === undefined) res.writeHead(404).end();
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(found));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const real = { lookup: dns.lookup, request: https.request };
  const ours = (host: unknown): boolean => typeof host === 'string' && host.endsWith('.agents.example');
  Object.assign(dns, { lookup: (host: string, options: never) => (ours(host) ? Promise.resolve([{ address: state.address, family: 4 }]) : real.lookup(host, options)) });
  Object.assign(https, {
    request: (url: URL, options: http.RequestOptions, done: never) =>
      ours(url.hostname)
        ? http.request({ host: '127.0.0.1', port, path: `${url.pathname}${url.search}`, method: options.method, headers: options.headers, signal: options.signal, agent: false }, done)
        : real.request(url, options, done),
  });
  syncBuiltinESMExports();
  return {
    state,
    seen,
    /** Publishes a program's description and returns its address. */
    publish: (host: string, more: Record<string, unknown> = {}): string => {
      const url = `https://${host}.agents.example/oauth/client.json`;
      documents.set(url, { client_id: url, client_name: host, redirect_uris: ['http://127.0.0.1:43110/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...more });
      return url;
    },
    /** Publishes the public keys of a program at the same host and returns their address. */
    publishKeys: (host: string, keys: unknown[]): string => {
      const url = `https://${host}.agents.example/oauth/jwks.json`;
      documents.set(url, { keys });
      return url;
    },
    close: async () => {
      Object.assign(dns, { lookup: real.lookup });
      Object.assign(https, { request: real.request });
      syncBuiltinESMExports();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}
