import http from 'node:http';
import type { TestService } from './library.ts';
import type { FakeProviders } from './fake-providers.ts';

/** The website's address, as the browser and the providers know it. Requests are forwarded to the service. */
export const SITE = 'https://www.model-me.test';
export const SITE_ENV = { BROWSER_ORIGINS: SITE, TRUSTED_PROXY_HOPS: '1', BROWSER_PROXY_HOPS: '1' };
export const callbackOf = (provider: string): string => `${SITE}/api/auth/callback/${provider}`;

interface Answer { status: number; body: Record<string, unknown>; headers: Headers }
let visitors = 0;

/** One browser with its own cookies and its own address, behind the website's forwarding. */
export function visitorTo(service: Pick<TestService, 'baseUrl'>, providers: FakeProviders, site = SITE) {
  const cookies = new Map<string, string>();
  visitors += 1;
  const keep = (set: string[]): void => {
    for (const item of set) {
      const [pair = ''] = item.split(';');
      const name = pair.slice(0, pair.indexOf('='));
      if (/max-age=0/i.test(item)) cookies.delete(name);
      else cookies.set(name, pair.slice(name.length + 1));
    }
  };
  const visitor = {
    /** What the proxies in front of the service add; what this browser sent itself comes before it. */
    address: `198.51.${100 + Math.floor(visitors / 250)}.${1 + (visitors % 250)}`,
    cookies,
    cookie: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    request: async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
      const { 'x-forwarded-for': sent, ...rest } = headers;
      const response = await fetch(`${service.baseUrl}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          ...(cookies.size > 0 ? { cookie: visitor.cookie() } : {}),
          'x-forwarded-for': `${sent === undefined ? '' : `${sent}, `}${visitor.address}, 203.0.113.9`,
          ...(method === 'POST' ? { origin: site, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' } : {}),
          ...rest,
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
      });
      keep(response.headers.getSetCookie());
      const text = await response.text();
      return { status: response.status, body: (response.headers.get('content-type') ?? '').includes('json') ? (JSON.parse(text) as Record<string, unknown>) : {}, headers: response.headers };
    },
    /** Follows a link to the site. `fetch` would say that a script is asking, which the session library treats differently. */
    open: (path: string): Promise<{ to: string; headers: Headers }> =>
      new Promise((resolve, reject) => {
        http.get(`${service.baseUrl}${path}`, {
          headers: { ...(cookies.size > 0 ? { cookie: visitor.cookie() } : {}), 'x-forwarded-for': `${visitor.address}, 203.0.113.9`, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
        }, (response) => {
          response.resume();
          keep(response.headers['set-cookie'] ?? []);
          const headers = new Headers();
          for (let at = 0; at < response.rawHeaders.length; at += 2) headers.append(response.rawHeaders[at] ?? '', response.rawHeaders[at + 1] ?? '');
          resolve({ to: response.headers.location ?? `status ${response.statusCode ?? 0}`, headers });
        }).on('error', reject);
      }),
    /** Presses a button of the site and returns the provider's address. */
    start: async (provider: 'google' | 'github', path = '/api/auth/sign-in/social', more: object = {}): Promise<string> => {
      const answer = await visitor.request('POST', path, { provider, ...more });
      if (answer.status !== 200) throw new Error(`starting answered ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body.url as string;
    },
    /** Follows the provider back to the site. Returns where the site sends the browser, and the answer. */
    comeBack: (address: string): Promise<{ to: string; headers: Headers }> => {
      if (!address.startsWith(site)) throw new Error(`sent to ${address}`);
      return visitor.open(address.slice(site.length));
    },
    /** From button to landing page. */
    signIn: async (provider: 'google' | 'github', decision: 'approve' | 'cancel' = 'approve', more: object = {}): Promise<string> =>
      (await visitor.comeBack(await providers.decide(await visitor.start(provider, undefined, more), decision))).to,
    connect: async (provider: 'google' | 'github', decision: 'approve' | 'cancel' = 'approve'): Promise<string> =>
      (await visitor.comeBack(await providers.decide(await visitor.start(provider, '/api/auth/link-social'), decision))).to,
    session: async () => (await visitor.request('GET', '/v1/account/session')).body as { signedIn: boolean; email?: string | null; signInWith: string[]; workspaces: { workspaceId: string; name: string }[] },
    methods: async () => (await visitor.request('GET', '/api/auth/list-accounts')).body as unknown as { id: string; providerId: string }[],
  };
  return visitor;
}
export type Visitor = ReturnType<typeof visitorTo>;
