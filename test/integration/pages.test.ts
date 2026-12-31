import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { loadPages } from '../../src/http/pages.ts';
import { startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';

/** Stands in for the built pages: these tests run without the packages of web/. */
let folder: string;
let service: TestService;
before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'model-me-pages-'));
  await mkdir(join(folder, 'assets', 'app'), { recursive: true });
  for (const name of ['library', 'login', 'start', 'connect', 'approve', 'account']) await writeFile(join(folder, `${name}.html`), `<title>${name} canary</title>`);
  await writeFile(join(folder, 'assets', 'app', 'start-ABC.js'), 'export {}');
  await writeFile(join(folder, 'notes.txt'), 'not for a browser');
  service = await startTestService({}, undefined, () => loadPages(folder));
});
after(async () => {
  await service.stop();
  await rm(folder, { recursive: true, force: true });
});
const get = (path: string, at = service, init: RequestInit = {}) => fetch(`${at.baseUrl}${path}`, { redirect: 'manual', ...init });

test('the five pages, at the address of the service, with the headers of the website and a policy for this address only', async () => {
  for (const name of ['library', 'login', 'start', 'connect', 'approve', 'account']) {
    const response = await get(`/${name}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(`${name} canary`));
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(response.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
    assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    const policy = response.headers.get('content-security-policy') ?? '';
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /frame-ancestors 'none'/);
    assert.doesNotMatch(policy, /unsafe|https?:|\*|data:/);
    // blob: is a file on the person's own computer, shown while it is on its way.
    for (const source of policy.split('; ')) assert.match(source, /^(?:[a-z-]+ '(none|self)'|(?:img|media)-src 'self' blob:)$/);
  }
  const home = await get('/');
  assert.deepEqual([home.status, home.headers.get('location')], [302, '/library']);
  const head = await get('/login', service, { method: 'HEAD' });
  assert.deepEqual([head.status, await head.text()], [200, '']);
});

test('their files may be kept for a year, and nothing else in the folder or outside it is served', async () => {
  const script = await get('/assets/app/start-ABC.js');
  assert.deepEqual([script.status, script.headers.get('content-type'), script.headers.get('cache-control')], [200, 'text/javascript; charset=utf-8', 'public, max-age=31536000, immutable']);
  for (const path of ['/notes.txt', '/login.html', '/assets/', '/assets/app', '/assets/none.js', '/pricing', '/privacy']) assert.equal((await get(path)).status, 404, path);
  // fetch tidies such a path up before it sends it; this one goes out as it is.
  for (const path of ['/assets/../notes.txt', '/assets/%2e%2e/notes.txt', '/assets/..%2fnotes.txt', '/assets/../../package.json']) {
    const status = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: new URL(service.baseUrl).port, path }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    assert.equal(status, 404, path);
  }
  assert.equal((await get('/login', service, { method: 'POST' })).status, 404);
  assert.equal((await get('/login', service, { headers: { origin: 'https://evil.example' } })).status, 403);
});

test('the log has the page and never what was behind it', async () => {
  await get('/login?client_id=canary-query&sig=canary-signature');
  const log = service.logs.join('');
  assert.match(log, /"route":"\/login"/);
  assert.match(log, /"route":"\/assets\/\{\*path\}"/);
  assert.doesNotMatch(log, /canary|ABC|pages\.not_built/);
});

test('a backend whose website is somewhere else shows none of them, and does not even look for them', async () => {
  let looked = false;
  const hosted = await startTestService({ BROWSER_ORIGINS: 'https://www.example.test' }, undefined, () => {
    looked = true;
    return loadPages(folder);
  });
  try {
    for (const path of ['/', '/library', '/login', '/start', '/connect', '/approve', '/account', '/assets/app/start-ABC.js']) {
      const response = await get(path, hosted);
      assert.equal(response.status, 404, path);
      assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'not_found');
    }
    assert.equal(looked, false);
  } finally {
    await hosted.stop();
  }
});

test('an installation whose pages were never built works without them, and says so in its log', async () => {
  const bare = await startTestService({}, undefined, () => loadPages(join(folder, 'nowhere')));
  try {
    assert.equal((await get('/login', bare)).status, 404);
    assert.equal((await get('/v1/account/session', bare)).status, 200);
    assert.match(bare.logs.join(''), /"event":"pages\.not_built"/);
  } finally {
    await bare.stop();
  }
});
