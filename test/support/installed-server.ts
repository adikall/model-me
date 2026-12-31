import http from 'node:http';
import net from 'node:net';
import { loadPages } from '../../src/http/pages.ts';
import { startTestService } from './library.ts';
import type { TestService } from './library.ts';

/**
 * Real installations with their own pages, for the website's browser test of them
 * (web/tests/installed): each has a database of its own and nothing in it. It needs
 * TEST_DATABASE_URL, a throwaway server, and the built pages, and is no part of the service.
 *
 * The test plays the terminal and looks over the shoulder of the service through this server's few routes.
 */
const installations = new Map<string, TestService>();
/** Every address outside this machine this process tried to reach: the services run in it. */
const outside = new Set<string>();
// eslint-disable-next-line @typescript-eslint/unbound-method -- kept only to be called with its socket
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function patched(this: net.Socket, ...args: unknown[]) {
  const first: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' && first !== null ? (first as { host?: string }).host : typeof args[1] === 'string' ? args[1] : undefined;
  if (host !== undefined && !['127.0.0.1', 'localhost', '::1'].includes(host)) outside.add(host);
  return (connect as (...inner: unknown[]) => net.Socket).apply(this, args);
};

const actions: Record<string, (service: TestService) => unknown> = {
  '/command': (service) => service.setupCommand(),
  '/late': (service) => service.database.query("UPDATE model_me.setup_codes SET expires_at = now() - interval '1 second'"),
  '/log': (service) => service.logs.join(''),
};
async function answer(path: string, url: string, accountPage: string): Promise<unknown> {
  if (path === '/outside') return [...outside];
  if (path === '/new') {
    const service = await startTestService({ ACCOUNT_PAGE: accountPage }, undefined, () => loadPages());
    if (service.logs.join('').includes('pages.not_built')) throw new Error('build the pages first: npm run build:installed in web/');
    installations.set(service.baseUrl, service);
    return service.baseUrl;
  }
  const service = installations.get(url);
  if (path === '/stop') {
    installations.delete(url);
    return service?.stop();
  }
  if (!service || !actions[path]) throw new Error('no such installation or action');
  return actions[path](service);
}

http.createServer((request, response) => {
  const at = new URL(request.url ?? '/', 'http://x');
  if (at.pathname === '/') return response.end('ready');
  answer(at.pathname, at.searchParams.get('of') ?? '', at.searchParams.get('account-page') ?? '').then(
    (value) => response.end(JSON.stringify(value ?? null)),
    (error: unknown) => response.writeHead(500).end(String(error)),
  );
}).listen(Number(process.env.PORT), '127.0.0.1');
