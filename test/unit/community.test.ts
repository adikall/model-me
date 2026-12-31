import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config/index.ts';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

async function sources(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => (entry.isDirectory() ? sources(join(dir, entry.name)) : Promise.resolve([join(dir, entry.name)]))),
  );
  return nested.flat();
}

test('the service contains no outbound network client: no telemetry, no URL fetching', async () => {
  // Seven files may open a connection. The container health probe calls this instance's own
  // listening address and nothing else. The file command is a client, not the service: it
  // runs on the agent's machine and calls the one Model Me address its operator configured.
  // The private object store is off unless the operator sets MEDIA_STORE=s3, and then calls
  // only the one storage endpoint they configured. The monitoring outbox posts to Sentry and
  // PostHog, each only when the operator configures it. The last one asks GitHub who is signing in,
  // only with that provider on. Stripe and Resend are asked in the Cloud edition only. Each is checked
  // separately, just below. One more call is the session library's own: it reads the description of an
  // agent that identifies itself by an address.
  const SELF_PROBE = join('src', 'cli', 'healthcheck-command.ts');
  const FILE_COMMAND = join('src', 'cli', 'file-command.ts');
  const OBJECT_STORE = join('src', 'media', 's3-store.ts');
  const OUTBOX = join('src', 'monitoring', 'outbox.ts');
  const GITHUB_USER = join('src', 'auth', 'github-user.ts');
  const STRIPE = join('src', 'billing', 'stripe.ts');
  const MAIL = join('src', 'quota', 'mail.ts');
  const offenders: string[] = [];
  for (const file of await sources('src')) {
    if ([SELF_PROBE, FILE_COMMAND, OBJECT_STORE, OUTBOX, GITHUB_USER, STRIPE, MAIL].includes(file)) continue;
    const text = await readFile(file, 'utf8');
    if (/\bfetch\s*\(|node:https|node:http2|node:dgram|node:dns|node:tls|\bhttps?\.(?:request|get)\s*\(|\bnet\.connect|WebSocket|sendBeacon/.test(text)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);

  const gitHub = await readFile(GITHUB_USER, 'utf8');
  assert.equal(gitHub.match(/\bfetch\s*\(/g)?.length, 1, 'both questions go through one function');
  assert.match(gitHub, /fetch\(`\$\{API\}\$\{path\}`, \{ signal, redirect: 'error'/);
  assert.deepEqual(gitHub.match(/https?:\/\/[^'"`\s]+/g), ['https://api.github.com'], 'the only target');
  for (const file of await sources('src')) {
    if (file !== join('src', 'auth', 'owner-session.ts')) assert.ok(!(await readFile(file, 'utf8')).includes('github-user'), file);
  }

  const probe = await readFile(SELF_PROBE, 'utf8');
  assert.equal(probe.match(/\bhttps?\.(?:request|get)\s*\(/g)?.length, 1, 'exactly one request, the readiness probe');
  assert.match(probe, /host: target\.host, port: target\.port, path: '\/readyz'/);
  assert.match(probe, /target = \{ host: UNSPECIFIED\[settings\.host\] \?\? settings\.host, port: settings\.port,/, 'the only target is the address this instance itself listens on');
  assert.ok(!/https?:\/\/|\bfetch\s*\(|node:https|node:dns|node:net/.test(probe));

  const command = await readFile(FILE_COMMAND, 'utf8');
  assert.equal(command.match(/\bclient\.request\s*\(/g)?.length, 1, 'every request goes through one function');
  assert.match(command, /client\.request\(new URL\(path, settings\.url\)/, 'the only target is the configured Model Me address');
  assert.ok(!/\bfetch\s*\(|node:dns|node:net|node:dgram|WebSocket/.test(command));
  const objectStore = await readFile(OBJECT_STORE, 'utf8');
  assert.equal(objectStore.match(/\btransport\.request\s*\(/g)?.length, 1, 'every storage request goes through one function');
  assert.match(objectStore, /hostname: endpoint\.hostname, port: endpoint\.port === '' \? undefined : Number\(endpoint\.port\)/, 'the only target is the configured storage endpoint');
  assert.ok(!/\bfetch\s*\(|node:dns|node:net|node:dgram|WebSocket/.test(objectStore));
  // No presigned address can be made: the signature only ever travels in a header.
  assert.ok(!/X-Amz-Signature|X-Amz-Credential|X-Amz-Expires|presign\w*\s*\(/.test(objectStore));
  // It is reachable only through the runtime's explicit choice, and local disk is the default. The place of the
  // backups is the same client with settings of its own, and absent unless the operator sets BACKUP_STORE.
  const BACKUP_PLACE = join('src', 'backup', 'place.ts');
  for (const file of await sources('src')) {
    if (file === OBJECT_STORE || file === BACKUP_PLACE || file === join('src', 'runtime.ts')) continue;
    assert.ok(!(await readFile(file, 'utf8')).includes('s3-store'), file);
  }
  assert.equal(loadConfig({ APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1/x', AUTH_SECRET: 'x'.repeat(32) }).media.store.kind, 'local');
  assert.equal(loadConfig({ APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1/x', AUTH_SECRET: 'x'.repeat(32) }).backup, undefined, 'no backups, and so no call for them, by default');
  const outbox = await readFile(OUTBOX, 'utf8');
  assert.equal(outbox.match(/\btransport\.request\s*\(/g)?.length, 1, 'every report goes through one function');
  assert.match(outbox, /transport\.request\(url, /);
  assert.match(outbox, /post\(options\.url, /, 'the only target is the configured address');
  assert.ok(!/https?:\/\/|\bfetch\s*\(|node:dns|node:net|node:dgram|WebSocket/.test(outbox));
  assert.deepEqual(loadConfig({ APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1/x', AUTH_SECRET: 'x'.repeat(32) }).monitoring, {}, 'off by default');
  // Nothing in the service imports the client.
  for (const file of await sources('src')) {
    if (file === FILE_COMMAND || file === join('src', 'cli', 'file.ts')) continue;
    assert.ok(!(await readFile(file, 'utf8')).includes('file-command'), file);
  }
});

/** Every file that is in memory once `file` was loaded, without what is only loaded on demand. */
async function loadedWith(file: string, seen = new Set<string>()): Promise<Set<string>> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const [, path = ''] of (await readFile(file, 'utf8')).matchAll(/^(?:import|export) (?!type )[^;]*?from '(\.[^']+)';/gm)) await loadedWith(join(file, '..', path), seen);
  return seen;
}

test('Community never loads what takes payments or limits storage, and calls neither Stripe nor the mail service', async () => {
  const loaded = [...(await loadedWith(join('src', 'server.ts')))];
  assert.ok(loaded.includes(join('src', 'runtime.ts')) && loaded.includes(join('src', 'media', 'routes.ts')), 'the walk works');
  // The contract lists the routes in every edition: shapes, and nothing that runs.
  assert.deepEqual(loaded.filter((file) => /^src\/(?:billing|quota)\//.test(file)), [join('src', 'billing', 'schemas.ts')]);
  assert.deepEqual([...(await readFile(join('src', 'billing', 'schemas.ts'), 'utf8')).matchAll(/from '([^']+)'/g)].map((match) => match[1]), ['zod']);

  // The one place that loads the rest asks for the edition first.
  const runtime = await readFile(join('src', 'runtime.ts'), 'utf8');
  assert.match(runtime, /const cloud = config\.cloud && \(await import\('\.\/billing\/cloud\.ts'\)\)/);
  // And the operator's command, which is no part of the service and ends a plan only where the settings are those of Cloud (decision 0031).
  const COMMAND = join('src', 'cli', 'account-command.ts');
  assert.ok(!loaded.includes(COMMAND));
  assert.deepEqual([...(await readFile(COMMAND, 'utf8')).matchAll(/\bimport\('([^']*)'\)/g)].map((match) => match[1]), ['../billing/end-now.ts']);
  assert.equal((await readFile(COMMAND, 'utf8')).match(/\bimport\(/g)?.length, 1);
  assert.match(await readFile(join('src', 'billing', 'end-now.ts'), 'utf8'), /const config = loadConfig\(env\);\n\s*if \(!config\.cloud\) return;/);
  for (const file of await sources('src')) {
    if (file !== join('src', 'runtime.ts') && file !== COMMAND) assert.ok(!/\bimport\(/.test(await readFile(file, 'utf8')), file);
  }
  const settings = loadConfig({ APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1/x', AUTH_SECRET: 'x'.repeat(32), STRIPE_SECRET_KEY: 'sk_live_placeholder0000', RESEND_API_KEY: 're_placeholder0000' });
  assert.ok(!('cloud' in settings), 'a key alone switches nothing on');

  // Each asks one address, in one place, and is asked by Cloud alone.
  for (const [file, call] of [['billing/stripe.ts', 'fetch(`${settings.url}${path}'], ['quota/mail.ts', 'fetch(`${settings.url}/emails`']] as const) {
    const text = await readFile(join('src', file), 'utf8');
    assert.equal(text.match(/\bfetch\s*\(/g)?.length, 1, file);
    assert.ok(text.includes(call), file);
    assert.ok(!/https?:\/\/|node:https|node:dns|node:net|WebSocket/.test(text), file);
  }
  assert.deepEqual((await readFile(join('src', 'config', 'cloud.ts'), 'utf8')).match(/https:\/\/[a-z.]+/g), ['https://api.stripe.com', 'https://api.resend.com']);
});

test('two files own the session library: no telemetry, no open sign-up, no mail, its handler asked from one place, and no address or check that a setting could change', async () => {
  const AGENTS = join('src', 'auth', 'agent-sign-in.ts');
  const session = await readFile(join('src', 'auth', 'owner-session.ts'), 'utf8');
  assert.match(session, /telemetry: \{ enabled: false \}/);
  assert.match(session, /emailAndPassword: \{ enabled: signInConfig\.password, disableSignUp: true, /);
  assert.ok(!/sendVerificationEmail|sendResetPassword|sendOnSignUp|autoSignIn|hash: |verify: /.test(session), 'nothing is mailed, and hashing is the library’s own');
  // The addresses of Google and GitHub are the library's own: nothing here names another, and no check is switched off.
  assert.ok(!/https?:\/\/(?!')|authorizationEndpoint|tokenEndpoint|getUserInfo|verifyIdToken|skipStateCookieCheck|disableOriginCheck: true|disableCSRFCheck: true|accessType|redirectURI/.test(session.replace('getUserInfo: gitHubUserInfo', '')), 'who somebody is comes from the library, but for GitHub’s primary address');
  assert.equal(session.match(/auth\.handler\(/g)?.length, 1);
  assert.match(session, /disableOriginCheck: false/);
  assert.match(session, /disableCSRFCheck: false/);
  const settings = loadConfig({ APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1/x', AUTH_SECRET: 'x'.repeat(32) });
  assert.deepEqual(settings.signIn, { providers: {}, emails: [], password: true, signUp: null, askTerms: null, supportEmail: null, accountPage: false }, 'no provider by default, and no account page');
  for (const file of await sources('src')) {
    const text = await readFile(file, 'utf8');
    assert.ok(!/better-auth\/node/.test(text), `${file}: the library’s own HTTP routes are never mounted whole`);
    if (file === join('src', 'auth', 'owner-session.ts') || file === AGENTS) continue;
    assert.ok(!/from '@?better-auth|auth\.handler\b/.test(text), `${file}: two files own the session library`);
    if (![join('src', 'account', 'sign-in-routes.ts'), join('src', 'account', 'agent-sign-in-routes.ts'), join('src', 'account', 'password-routes.ts')].includes(file)) assert.ok(!/sessions\.handle\(/.test(text), `${file}: one place for each way in decides what of it can be reached`);
  }

  // What agents can be given, and the one address the library may call: with its own fetcher and nothing looser.
  const agents = await readFile(AGENTS, 'utf8');
  assert.match(agents, /\.\.\.\(byDocument \? \[cimd\(\{ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' \}\)\] : \[\]\)/);
  assert.match(session, /byDocument: providers\.length > 0/, 'an installation without a provider calls nobody');
  assert.match(agents, /import \{ fetchClientMetadataResource \} from '@better-auth\/cimd\/node'/);
  assert.match(agents, /jwt\(\{ disableSettingJwtHeader: true, jwt: \{ issuer: issuerOf\(resource\) \} \}\)/);
  assert.match(session, /disabledPaths: \['\/token'\]/);
  assert.match(agents, /const SCOPES = \[\.\.\.LIBRARY, 'offline_access'\];/);
  assert.match(agents, /grantTypes: \['authorization_code', 'refresh_token'\]/);
  assert.ok(!/https?:\/\/|skipConsent|trustedClients|requirePKCE: false|client_credentials|\bfetch\s*\(/.test(agents));
});

test('runtime dependencies are exactly the reviewed set, pinned to exact versions', async () => {
  const manifest = JSON.parse(await readFile('package.json', 'utf8')) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    '@better-auth/cimd',
    '@better-auth/mcp',
    '@better-auth/oauth-provider',
    '@modelcontextprotocol/node',
    '@modelcontextprotocol/server',
    'better-auth',
    'express',
    'kysely',
    'pg',
    'sharp',
    'zod',
  ]);
  for (const [name, version] of Object.entries(manifest.dependencies)) assert.match(version, /^\d+\.\d+\.\d+$/, name);
  assert.match(manifest.dependencies['@modelcontextprotocol/server'] ?? '', /^2\./, 'MCP SDK must stay on v2');
});

test('no credentials, admin accounts or bearer shortcuts are committed', async () => {
  const files = [...(await sources('src')), 'compose.yaml', 'Dockerfile', '.github/workflows/ci.yml'];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    assert.ok(!/POSTGRES_PASSWORD\s*[:=]\s*\S|password\s*[:=]\s*['"][^'"]+['"]|Bearer\s+[A-Za-z0-9._-]{8,}|admin@|secrets\./i.test(text), file);
  }
});

test('the Compose health probe goes through the Host allowlist using the configured host, not a loopback name', async () => {
  const compose = await readFile('compose.yaml', 'utf8');
  assert.match(compose, /test: \["CMD", "node", "dist\/cli\/healthcheck\.js"\]/);
  assert.ok(!/fetch\('http:\/\/127\.0\.0\.1/.test(compose), 'a hard-coded loopback probe breaks behind a reverse proxy');
  const probe = await readFile('src/cli/healthcheck-command.ts', 'utf8');
  assert.match(probe, /allowedHosts\[0\]/);
});
