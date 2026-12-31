import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigError, loadConfig, loadDatabaseConfig, loadListenAddress, loadSetupConfig } from '../../src/config/index.ts';

const SECRET = 'an-auth-secret-of-at-least-32-characters';
/** What the running service needs: the application role's connection and the session secret. */
const base = { APP_DATABASE_URL: 'postgres://model_me_app:pw@127.0.0.1:5432/modelme', AUTH_SECRET: SECRET };
/** What the migrate command needs: the owner's direct connection. */
const owner = { DATABASE_URL: 'postgres://owner:pw@127.0.0.1:5432/modelme' };
const remote = { ...base, HOST: '0.0.0.0', ALLOWED_HOSTS: 'api.example.test', PUBLIC_URL: 'https://api.example.test' };

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  assert.fail('expected ConfigError');
}

test('community is the default edition and needs no vendor or cloud settings', () => {
  const config = loadConfig(base);
  assert.equal(config.edition, 'community');
  assert.equal(config.http.host, '127.0.0.1');
  assert.equal(config.http.port, 8787);
  assert.deepEqual(config.http.allowedHosts, ['localhost', '127.0.0.1', '[::1]']);
  assert.equal(config.database.poolMax, 10);
});

test('database pool size is bounded', () => {
  assert.equal(loadConfig({ ...base, DB_POOL_MAX: '4' }).database.poolMax, 4);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, DB_POOL_MAX: '500' })), ['DB_POOL_MAX']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, DB_POOL_MAX: '0' })), ['DB_POOL_MAX']);
});

test('missing database settings fail closed and name only the settings', () => {
  assert.deepEqual(problemsOf(() => loadConfig({})), ['APP_DATABASE_URL or DB_HOST, DB_NAME, DB_APP_PASSWORD_FILE', 'AUTH_SECRET or AUTH_SECRET_FILE']);
  assert.deepEqual(problemsOf(() => loadDatabaseConfig({})), ['DATABASE_URL or DB_HOST, DB_NAME, DB_USER, DB_PASSWORD_FILE']);
});

const files: Record<string, string> = { '/run/secrets/owner': 'owner-pw\n', '/run/secrets/app': 'app-pw\n', '/run/secrets/auth': `${SECRET}\n` };
const readSecretFile = (path: string): string => files[path] ?? assert.fail(`unexpected path ${path}`);
const parts = { DB_HOST: 'db', DB_NAME: 'modelme', DB_USER: 'modelme', DB_PASSWORD_FILE: '/run/secrets/owner', DB_APP_PASSWORD_FILE: '/run/secrets/app', AUTH_SECRET_FILE: '/run/secrets/auth' };

test('passwords and the session secret can come from secret files instead of the environment', () => {
  const config = loadConfig({ DB_HOST: 'db', DB_NAME: 'modelme', DB_APP_PASSWORD_FILE: '/run/secrets/app', AUTH_SECRET_FILE: '/run/secrets/auth' }, { readSecretFile });
  assert.deepEqual(config.database.connection, { host: 'db', port: 5432, database: 'modelme', user: 'model_me_app', password: 'app-pw' });
  assert.equal(config.auth.secret, SECRET);
});

test('the running service connects as the application role and never as the owner', () => {
  // Given every setting, the service still takes only the application role's connection.
  const config = loadConfig({ ...parts, ...owner }, { readSecretFile });
  assert.deepEqual(config.database.connection, { host: 'db', port: 5432, database: 'modelme', user: 'model_me_app', password: 'app-pw' });
  assert.ok(!JSON.stringify(config).includes('owner-pw'));
  // An address for any other role is refused, so a superuser cannot be wired in by mistake.
  for (const url of ['postgres://postgres:pw@db/modelme', 'postgres://owner:pw@db/modelme', 'postgres://model_me_app@db/modelme', 'mysql://model_me_app:pw@db/modelme']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...base, APP_DATABASE_URL: url })), ['APP_DATABASE_URL'], url);
  }
  // A pooled address with TLS parameters is an ordinary address.
  const pooled = 'postgresql://model_me_app:pw@pooler.example.test:6543/modelme?sslmode=require';
  assert.deepEqual(loadConfig({ ...base, APP_DATABASE_URL: pooled }).database.connection, { connectionString: pooled });
});

test('the migrate command takes the owner connection, and the application role password when it is configured', () => {
  const both = loadDatabaseConfig(parts, { readSecretFile });
  assert.deepEqual(both.connection, { host: 'db', port: 5432, database: 'modelme', user: 'modelme', password: 'owner-pw' });
  assert.equal(both.appRolePassword, 'app-pw');
  assert.equal(loadDatabaseConfig({ ...owner, APP_DATABASE_URL: 'postgres://model_me_app:from%20url@pooler.example.test/modelme' }).appRolePassword, 'from url');
  assert.equal(loadDatabaseConfig(owner).appRolePassword, undefined);
});

test('the setup command needs only the runtime database settings, and knows where the sign-in page is', () => {
  const plain = loadSetupConfig({ APP_DATABASE_URL: base.APP_DATABASE_URL });
  assert.deepEqual([plain.database.connection, plain.site, plain.password], [{ connectionString: base.APP_DATABASE_URL }, 'http://127.0.0.1:8787', true]);
  const site = (env: NodeJS.ProcessEnv) => loadSetupConfig({ APP_DATABASE_URL: base.APP_DATABASE_URL, ...env }).site;
  assert.equal(site({ PORT: '9000' }), 'http://127.0.0.1:9000');
  assert.equal(site({ PUBLIC_URL: 'https://library.example.test' }), 'https://library.example.test');
  assert.equal(site({ PUBLIC_URL: 'https://api.example.test', BROWSER_ORIGINS: 'https://www.example.test' }), 'https://www.example.test');
  assert.deepEqual(problemsOf(() => loadSetupConfig(owner)), ['APP_DATABASE_URL or DB_HOST, DB_NAME, DB_APP_PASSWORD_FILE']);
});

test('the health probe needs only the listen settings: no database address and no secret', () => {
  assert.deepEqual(loadListenAddress({}), { host: '127.0.0.1', port: 8787, allowedHosts: ['localhost', '127.0.0.1', '[::1]'] });
  assert.deepEqual(loadListenAddress({ HOST: '0.0.0.0', PORT: '9000', ALLOWED_HOSTS: 'api.example.test' }), { host: '0.0.0.0', port: 9000, allowedHosts: ['api.example.test'] });
  assert.deepEqual(problemsOf(() => loadListenAddress({ HOST: '0.0.0.0' })), ['ALLOWED_HOSTS']);
});

test('an unreadable or empty secret file is reported by setting name only', () => {
  const unreadable = { readSecretFile: (): string => { throw new Error('ENOENT /run/secrets/pw'); } };
  assert.deepEqual(problemsOf(() => loadDatabaseConfig({ DB_HOST: 'db', DB_NAME: 'modelme', DB_USER: 'modelme', DB_PASSWORD_FILE: '/run/secrets/pw' }, unreadable)), ['DB_PASSWORD_FILE']);
  assert.deepEqual(problemsOf(() => loadConfig({ DB_HOST: 'db', DB_NAME: 'modelme', DB_APP_PASSWORD_FILE: '/x', AUTH_SECRET_FILE: '/y' }, unreadable)), ['AUTH_SECRET_FILE', 'DB_APP_PASSWORD_FILE']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, AUTH_SECRET: undefined, AUTH_SECRET_FILE: '/y' }, { readSecretFile: () => '\n' })), ['AUTH_SECRET_FILE']);
});

test('the session secret is required and must be long', () => {
  assert.deepEqual(problemsOf(() => loadConfig({ APP_DATABASE_URL: base.APP_DATABASE_URL })), ['AUTH_SECRET or AUTH_SECRET_FILE']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, AUTH_SECRET: 'short' })), ['AUTH_SECRET']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, AUTH_SECRET: undefined, AUTH_SECRET_FILE: '/y' }, { readSecretFile: () => 'short' })), ['AUTH_SECRET_FILE']);
});

test('on loopback the public address and the browser origins are derived; elsewhere the operator must name them', () => {
  const local = loadConfig({ ...base, PORT: '9001' });
  assert.equal(local.http.publicUrl, 'http://127.0.0.1:9001');
  assert.deepEqual(local.http.browserOrigins, ['http://127.0.0.1:9001', 'http://localhost:9001']);
  assert.deepEqual(local.http.ownOrigins, local.http.browserOrigins);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, HOST: '0.0.0.0', ALLOWED_HOSTS: 'api.example.test' })), ['PUBLIC_URL']);
  // In a container the bind is 0.0.0.0 while the published address is loopback: both names still work, and only those.
  const published = loadConfig({ ...base, HOST: '0.0.0.0', ALLOWED_HOSTS: 'localhost,127.0.0.1', PUBLIC_URL: 'http://127.0.0.1:9002', BROWSER_ORIGINS: '' });
  assert.deepEqual(published.http.browserOrigins, ['http://127.0.0.1:9002', 'http://localhost:9002']);
  assert.deepEqual(published.http.allowedOrigins, ['localhost', '127.0.0.1'], 'the default browser origins add nothing to the service-wide Origin check');
  const hosted = loadConfig(remote);
  assert.equal(hosted.http.publicUrl, 'https://api.example.test');
  assert.deepEqual(hosted.http.browserOrigins, ['https://api.example.test'], 'by default the browser is on the service’s own address');
  for (const bad of ['api.example.test', 'ftp://api.example.test', 'https://api.example.test/path', 'https://user:pw@api.example.test', 'https://api.example.test?x=1']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...remote, PUBLIC_URL: bad })), ['PUBLIC_URL'], bad);
  }
});

test('a website on another origin is named exactly, with scheme and port, and nothing is trusted from a proxy unless configured', () => {
  const config = loadConfig({ ...remote, BROWSER_ORIGINS: 'https://www.example.test, http://localhost:3000' });
  assert.deepEqual(config.http.browserOrigins, ['https://www.example.test', 'http://localhost:3000']);
  assert.deepEqual(config.http.ownOrigins, [config.http.publicUrl], 'a website is no name of the service');
  assert.deepEqual(config.http.allowedOrigins, ['api.example.test', 'www.example.test', 'localhost'], 'the website’s hostnames pass the service-wide Origin check');
  for (const bad of ['www.example.test', '*', 'https://*.example.test', 'https://www.example.test/app', '']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...remote, BROWSER_ORIGINS: bad === '' ? ' , ' : bad })), ['BROWSER_ORIGINS'], bad);
  }
  assert.deepEqual([config.http.trustedProxyHops, config.http.browserProxyHops], [0, 0], 'forwarded headers are ignored by default');
  const proxied = loadConfig({ ...remote, TRUSTED_PROXY_HOPS: '1', BROWSER_PROXY_HOPS: '1' });
  assert.deepEqual([proxied.http.trustedProxyHops, proxied.http.browserProxyHops], [1, 1]);
  assert.deepEqual(problemsOf(() => loadConfig({ ...remote, TRUSTED_PROXY_HOPS: '-1' })), ['TRUSTED_PROXY_HOPS']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...remote, TRUSTED_PROXY_HOPS: 'true' })), ['TRUSTED_PROXY_HOPS']);
});

test('the platform’s port is accepted, and the upload limit is a bounded setting that defaults to 2 GB (provisional)', () => {
  assert.equal(loadConfig({ ...remote, PORT: '34567' }).http.port, 34567);
  const media = loadConfig(base).media;
  assert.deepEqual([media.maxUploadBytes, media.abandonAfterMs], [2 * 1024 ** 3, 86_400_000]);
  assert.equal(loadConfig({ ...base, MAX_UPLOAD_BYTES: '1048576' }).media.maxUploadBytes, 1_048_576);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, MAX_UPLOAD_BYTES: '12' })), ['MAX_UPLOAD_BYTES']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, UPLOAD_ABANDON_AFTER_SECONDS: '1' })), ['UPLOAD_ABANDON_AFTER_SECONDS']);
});

test('files stay on local disk unless a private object store is chosen, and an incomplete choice refuses to start, naming the settings', () => {
  assert.deepEqual(loadConfig(base).media.store, { kind: 'local' });
  assert.deepEqual(loadConfig({ ...base, MEDIA_STORE: 'local' }).media.store, { kind: 'local' });
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, MEDIA_STORE: 'r2' })), ['MEDIA_STORE']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, MEDIA_STORE: 's3' })), [
    'S3_ACCESS_KEY_ID or S3_ACCESS_KEY_ID_FILE',
    'S3_BUCKET',
    'S3_ENDPOINT',
    'S3_SECRET_ACCESS_KEY or S3_SECRET_ACCESS_KEY_FILE',
  ]);
  const s3 = { ...base, MEDIA_STORE: 's3', S3_ENDPOINT: 'https://account.r2.example.test', S3_BUCKET: 'private-files', S3_ACCESS_KEY_ID: 'id-sentinel', S3_SECRET_ACCESS_KEY: 'secret-sentinel' };
  assert.deepEqual(loadConfig(s3).media.store, { kind: 's3', endpoint: 'https://account.r2.example.test', bucket: 'private-files', region: 'auto', accessKeyId: 'id-sentinel', secretAccessKey: 'secret-sentinel' });
  assert.equal((loadConfig({ ...s3, S3_REGION: 'us-east-1' }).media.store as { region?: string }).region, 'us-east-1');
  // Storage credentials never cross a network in the clear: plain HTTP only to this machine.
  assert.deepEqual(problemsOf(() => loadConfig({ ...s3, S3_ENDPOINT: 'http://account.r2.example.test' })), ['S3_ENDPOINT']);
  assert.equal(loadConfig({ ...s3, S3_ENDPOINT: 'http://127.0.0.1:9000' }).media.store.kind, 's3');
  for (const bad of ['account.r2.example.test', 'https://account.r2.example.test/bucket', 'https://user:pw@account.r2.example.test', 'ftp://x.example.test']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...s3, S3_ENDPOINT: bad })), ['S3_ENDPOINT'], bad);
  }
  // A refusal names settings and never repeats a value.
  try {
    loadConfig({ ...s3, S3_ENDPOINT: 'http://secret-host-sentinel.example.test', S3_BUCKET: '' });
    assert.fail('must refuse');
  } catch (error) {
    assert.doesNotMatch(String(error instanceof Error ? error.message : error), /sentinel/);
  }
});

test('binding beyond loopback requires an explicit host allowlist', () => {
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, HOST: '0.0.0.0' })), ['ALLOWED_HOSTS', 'PUBLIC_URL']);
  const config = loadConfig({ ...base, HOST: '0.0.0.0', ALLOWED_HOSTS: 'localhost, 127.0.0.1', PUBLIC_URL: 'http://localhost:8787' });
  assert.deepEqual(config.http.allowedHosts, ['localhost', '127.0.0.1']);
  assert.deepEqual(config.http.allowedOrigins, ['localhost', '127.0.0.1']);
});

test('configuration errors never contain setting values', () => {
  const sentinel = 'sup3r-s3cret-sentinel';
  try {
    loadConfig({
      APP_DATABASE_URL: `postgres://wrong-role:${sentinel}@db/x`,
      AUTH_SECRET: sentinel,
      PUBLIC_URL: `https://${sentinel}/path`,
      BROWSER_ORIGINS: sentinel,
      PORT: `not-a-port-${sentinel}`,
      MODEL_ME_EDITION: sentinel,
    });
    assert.fail('expected ConfigError');
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    assert.deepEqual(error.problems, ['APP_DATABASE_URL', 'AUTH_SECRET', 'BROWSER_ORIGINS', 'MODEL_ME_EDITION', 'PORT', 'PUBLIC_URL']);
    assert.ok(!error.message.includes(sentinel));
    assert.ok(!JSON.stringify(error).includes(sentinel));
  }
});

const S3 = { MEDIA_STORE: 's3', S3_ENDPOINT: 'https://storage.example.test', S3_BUCKET: 'private-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' };
const PAID = {
  STRIPE_SECRET_KEY: 'sk_test_placeholder0000', STRIPE_WEBHOOK_SECRET: 'whsec_placeholder00000000', STRIPE_PRICE_MONTHLY: 'price_month1', STRIPE_PRICE_YEARLY: 'price_year01',
  RESEND_API_KEY: 're_placeholder0000', MAIL_FROM: 'Model Me <hello@example.test>',
};
const cloudEnv = { ...base, ...S3, ...PAID, GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret', SIGN_IN_EMAILS: 'one@example.test', MODEL_ME_EDITION: 'cloud' };

test('cloud edition refuses to start and names everything that is missing', () => {
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, MODEL_ME_EDITION: 'cloud' })), [
    'GOOGLE_CLIENT_ID or GITHUB_CLIENT_ID', 'MAIL_FROM', 'MEDIA_STORE', 'RESEND_API_KEY or RESEND_API_KEY_FILE', 'STRIPE_PRICE_MONTHLY', 'STRIPE_PRICE_YEARLY',
    'STRIPE_SECRET_KEY or STRIPE_SECRET_KEY_FILE', 'STRIPE_WEBHOOK_SECRET or STRIPE_WEBHOOK_SECRET_FILE',
  ]);
  for (const name of Object.keys(PAID)) {
    const problems = problemsOf(() => loadConfig({ ...cloudEnv, [name]: undefined }));
    assert.deepEqual(problems.map((item) => item.split(' ')[0]), [name]);
  }
});

test('cloud edition starts with all of its settings, against Stripe and Resend themselves', () => {
  const { edition, cloud } = loadConfig(cloudEnv);
  assert.equal(edition, 'cloud');
  assert.deepEqual([cloud?.stripe.url, cloud?.mail.url, cloud?.stripe.live, cloud?.checkEveryMs], ['https://api.stripe.com', 'https://api.resend.com', false, 60_000]);
  assert.deepEqual(cloud?.stripe.prices, { month: 'price_month1', year: 'price_year01' });
});

test('a key that takes real money is refused until the owner’s approval is written down in a setting of its own', () => {
  for (const key of ['sk_live_placeholder0000', 'rk_live_placeholder0000']) {
    const live = { ...cloudEnv, STRIPE_SECRET_KEY: key };
    assert.deepEqual(problemsOf(() => loadConfig(live)), ['STRIPE_LIVE_PAYMENTS']);
    for (const value of ['on', 'true', '1', 'yes']) assert.deepEqual(problemsOf(() => loadConfig({ ...live, STRIPE_LIVE_PAYMENTS: value })), ['STRIPE_LIVE_PAYMENTS'], value);
    assert.equal(loadConfig({ ...live, STRIPE_LIVE_PAYMENTS: 'approved-by-owner' }).cloud?.stripe.live, true);
  }
});

test('tax is added by Stripe only where the setting says exactly so', () => {
  assert.equal(loadConfig(cloudEnv).cloud?.stripe.automaticTax, false);
  assert.deepEqual(['on', 'off'].map((value) => loadConfig({ ...cloudEnv, STRIPE_AUTOMATIC_TAX: value }).cloud?.stripe.automaticTax), [true, false]);
  for (const value of ['true', '1', 'ON', 'yes']) assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, STRIPE_AUTOMATIC_TAX: value })), ['STRIPE_AUTOMATIC_TAX'], value);
});

test('nothing but this computer can stand in for Stripe or Resend, and no value is repeated in a refusal', () => {
  for (const name of ['STRIPE_API_URL', 'RESEND_API_URL']) {
    for (const value of ['https://stripe.example.test', 'http://10.0.0.5', 'https://127.0.0.1', 'http://127.0.0.1:1/path', 'http://user:x@127.0.0.1:1', 'nonsense']) {
      assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, [name]: value })), [name], value);
    }
    assert.ok(loadConfig({ ...cloudEnv, [name]: 'http://127.0.0.1:4242' }).cloud);
  }
  for (const [name, value] of Object.entries({ STRIPE_SECRET_KEY: 'pk_test_placeholder0000', STRIPE_WEBHOOK_SECRET: 'canary', STRIPE_PRICE_MONTHLY: 'prod_canary', RESEND_API_KEY: 'canary', MAIL_FROM: 'a@example.test\r\nBcc: b@example.test', BILLING_CHECK_SECONDS: '0' })) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, [name]: value })), [name]);
  }
});

test('deleting files after a plan is off unless it is said, and needs the page where people take their copy', () => {
  for (const said of [{}, { DELETE_AFTER_PLAN: '' }, { DELETE_AFTER_PLAN: 'off' }]) assert.equal(loadConfig({ ...cloudEnv, ...said }).cloud?.deleteAfterPlan, false);
  const backups = { ACCOUNT_PAGE: 'on', BACKUP_STORE: 'folder', BACKUP_FOLDER: '/var/backups/model-me', BACKUP_KEY: Buffer.alloc(32, 7).toString('base64') };
  assert.equal(loadConfig({ ...cloudEnv, ...backups, DELETE_AFTER_PLAN: 'on' }).cloud?.deleteAfterPlan, true);
  assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, DELETE_AFTER_PLAN: 'on' })), ['ACCOUNT_PAGE (DELETE_AFTER_PLAN=on needs it)']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, ...backups, DELETE_AFTER_PLAN: 'yes' })), ['DELETE_AFTER_PLAN'], 'a typing mistake deletes nothing');
  assert.ok(!('cloud' in loadConfig({ ...base, DELETE_AFTER_PLAN: 'on' })), 'Community has no plans');
});

test('community ignores cloud settings entirely', () => {
  const config = loadConfig({ ...base, STRIPE_SECRET_KEY: 'sk_live_not even a key', STRIPE_PRICE_MONTHLY: '?', MAIL_FROM: '?' });
  assert.equal(config.edition, 'community');
  assert.ok(!('cloud' in config));
});

test('database settings load on their own, so the migrate command needs no HTTP settings', () => {
  const env = { ...owner, HOST: '0.0.0.0', DB_POOL_MAX: '3' };
  const database = loadDatabaseConfig(env);
  assert.deepEqual(database.connection, { connectionString: owner.DATABASE_URL });
  assert.equal(database.poolMax, 3);
  assert.deepEqual(problemsOf(() => loadDatabaseConfig({ DB_POOL_MAX: 'x' })), [
    'DATABASE_URL or DB_HOST, DB_NAME, DB_USER, DB_PASSWORD_FILE',
    'DB_POOL_MAX',
  ]);
});

test('time limits are bounded settings: connect, statement and migration statement', () => {
  const defaults = loadDatabaseConfig(owner);
  assert.deepEqual(
    { connect: defaults.connectionTimeoutMs, statement: defaults.statementTimeoutMs, migration: defaults.migrationStatementTimeoutMs },
    { connect: 5_000, statement: 15_000, migration: 300_000 },
  );
  assert.equal(loadDatabaseConfig({ ...owner, MIGRATION_STATEMENT_TIMEOUT_MS: '60000' }).migrationStatementTimeoutMs, 60_000);
  assert.deepEqual(problemsOf(() => loadDatabaseConfig({ ...owner, MIGRATION_STATEMENT_TIMEOUT_MS: '0' })), ['MIGRATION_STATEMENT_TIMEOUT_MS']);
  assert.deepEqual(problemsOf(() => loadDatabaseConfig({ ...owner, DB_STATEMENT_TIMEOUT_MS: 'never' })), ['DB_STATEMENT_TIMEOUT_MS']);
});

test('an empty ALLOWED_ORIGINS means the allowed hosts; a set one replaces them', () => {
  const hosts = { ...base, HOST: '0.0.0.0', ALLOWED_HOSTS: 'models.example.test,alt.example.test', PUBLIC_URL: 'https://models.example.test' };
  assert.deepEqual(loadConfig({ ...hosts, ALLOWED_ORIGINS: '' }).http.allowedOrigins, ['models.example.test', 'alt.example.test']);
  assert.deepEqual(loadConfig({ ...hosts, ALLOWED_ORIGINS: 'app.example.test' }).http.allowedOrigins, ['app.example.test']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...hosts, ALLOWED_ORIGINS: '*' })), ['ALLOWED_ORIGINS'], 'a wildcard origin is not a valid setting');
  assert.deepEqual(problemsOf(() => loadConfig({ ...hosts, ALLOWED_ORIGINS: 'https://app.example.test' })), ['ALLOWED_ORIGINS']);
});

test('a TLS database address is accepted as given, for the runtime and for migrations', async () => {
  const { default: pg } = await import('pg');
  const hosted = {
    ...base,
    APP_DATABASE_URL: 'postgres://model_me_app:pw@pooler.db.example.test/app?sslmode=require',
    DATABASE_URL: 'postgres://owner:pw@direct.db.example.test/app?sslmode=require',
  };
  const runtime = loadConfig(hosted).database.connection;
  assert.deepEqual(runtime, { connectionString: hosted.APP_DATABASE_URL });
  // The driver reads the mode from the address; nothing here strips or overrides it.
  assert.ok(new pg.Client(runtime).ssl, 'TLS is on for the pooled runtime connection');
  assert.ok(!new pg.Client({ connectionString: base.APP_DATABASE_URL }).ssl, 'and stays off when the address does not ask for it');
});

test('storage settings without MEDIA_STORE stop the service, instead of files quietly landing on local disk', () => {
  for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_ACCESS_KEY_ID_FILE', 'S3_SECRET_ACCESS_KEY', 'S3_SECRET_ACCESS_KEY_FILE']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...base, [name]: 'x' })), ['MEDIA_STORE'], name);
    assert.equal(loadConfig({ ...base, MEDIA_STORE: 'local', [name]: 'x' }).media.store.kind, 'local', 'chosen on purpose');
    assert.equal(loadConfig({ ...base, [name]: '' }).media.store.kind, 'local', 'empty is unset');
  }
});

test('the application address may not carry a parameter that replaces the user, password, host, port or database', () => {
  for (const parameter of ['user=postgres', 'password=x', 'host=10.0.0.9', 'port=6000', 'database=other', 'sslmode=require&%75ser=postgres']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...base, APP_DATABASE_URL: `${base.APP_DATABASE_URL}?${parameter}` })), ['APP_DATABASE_URL'], parameter);
  }
  loadConfig({ ...base, APP_DATABASE_URL: `${base.APP_DATABASE_URL}?sslmode=require&channel_binding=require` });
});

const google = { GOOGLE_CLIENT_ID: 'google-id', GOOGLE_CLIENT_SECRET: 'google-secret-value' };
const github = { GITHUB_CLIENT_ID: 'github-id', GITHUB_CLIENT_SECRET: 'github-secret-value' };

test('no sign-in provider is on by default, and a list of addresses alone turns none on', () => {
  assert.deepEqual(loadConfig(base).signIn, { providers: {}, emails: [], password: true, signUp: null, askTerms: null, supportEmail: null, accountPage: false });
  assert.deepEqual(loadConfig({ ...base, SIGN_IN_EMAILS: 'a@example.test' }).signIn.providers, {});
});

test('a provider is on when both of its settings are there, and the invited addresses are compared without regard to case', () => {
  const both = loadConfig({ ...base, ...google, ...github, SIGN_IN_EMAILS: ' Mina@Example.test , second@example.test,' });
  assert.deepEqual(both.signIn, {
    providers: { google: { clientId: 'google-id', clientSecret: 'google-secret-value' }, github: { clientId: 'github-id', clientSecret: 'github-secret-value' } },
    emails: ['mina@example.test', 'second@example.test'],
    password: false,
    signUp: null,
    askTerms: null,
    supportEmail: null,
    accountPage: false,
  });
  const one = loadConfig({ ...base, GITHUB_CLIENT_ID: 'github-id', GITHUB_CLIENT_SECRET_FILE: '/run/secrets/github', SIGN_IN_EMAILS: 'a@example.test' }, { readSecretFile: () => 'from-a-file\n' });
  assert.deepEqual(one.signIn.providers, { github: { clientId: 'github-id', clientSecret: 'from-a-file' } });
});

test('sign-up is by invitation unless the operator opens it, and open needs a provider, both texts with their version, and somebody to write to', () => {
  const open = { ...base, ...google, SIGN_UP: 'open', ACCOUNT_PAGE: 'on', TERMS_VERSION: '2026-12-29', TERMS_URL: 'https://example.test/terms', PRIVACY_URL: 'https://example.test/privacy', SUPPORT_EMAIL: 'help@example.test' };
  assert.deepEqual(loadConfig(open).signIn.signUp, { termsVersion: '2026-12-29', termsUrl: 'https://example.test/terms', privacyUrl: 'https://example.test/privacy' }, 'and needs no list');
  assert.equal(loadConfig({ ...base, ...google, SIGN_IN_EMAILS: 'a@example.test', SIGN_UP: 'invitation' }).signIn.signUp, null);
  assert.equal(loadConfig({ ...base, SUPPORT_EMAIL: 'help@example.test' }).signIn.supportEmail, 'help@example.test');
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...google, SIGN_UP: 'open' })), ['ACCOUNT_PAGE', 'PRIVACY_URL', 'SUPPORT_EMAIL', 'TERMS_URL', 'TERMS_VERSION']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...open, GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' })), ['SIGN_UP'], 'nobody could sign up');
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...google, SIGN_UP: 'yes' })), ['SIGN_IN_EMAILS', 'SIGN_UP'], 'a typing mistake opens nothing');
  for (const [name, value] of [['TERMS_URL', '/terms'], ['TERMS_URL', 'http://example.test/terms'], ['PRIVACY_URL', 'javascript:alert(1)'], ['TERMS_VERSION', 'two words'], ['SUPPORT_EMAIL', 'nobody']] as const) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...open, [name]: value })), [name], value);
  }
});

test('the account page is off unless the operator switches it on, and sign-up opens only together with it', () => {
  const of = (env: NodeJS.ProcessEnv): boolean => loadConfig({ ...base, ...env }).signIn.accountPage;
  assert.deepEqual([of({}), of({ ACCOUNT_PAGE: '' }), of({ ACCOUNT_PAGE: 'off' }), of({ ACCOUNT_PAGE: 'on' })], [false, false, false, true]);
  for (const value of ['true', 'ON', '1', 'no']) assert.deepEqual(problemsOf(() => loadConfig({ ...base, ACCOUNT_PAGE: value })), ['ACCOUNT_PAGE'], value);
  const open = { ...base, ...google, SIGN_UP: 'open', TERMS_VERSION: '2026-12-29', TERMS_URL: 'https://example.test/terms', PRIVACY_URL: 'https://example.test/privacy', SUPPORT_EMAIL: 'help@example.test' };
  for (const said of [{}, { ACCOUNT_PAGE: '' }, { ACCOUNT_PAGE: 'off' }]) assert.deepEqual(problemsOf(() => loadConfig({ ...open, ...said })), ['ACCOUNT_PAGE'], 'a stranger could make an account and not close it');
  assert.equal(loadConfig({ ...open, ACCOUNT_PAGE: 'on' }).signIn.accountPage, true);
  assert.equal(loadSetupConfig({ ...open }).password, false, 'the commands in the terminal, blocking among them, do not ask for it');
});

test('people who are here already are asked to agree only when that is said, by invitation as well, and only with both texts', () => {
  const texts = { TERMS_VERSION: '2026-12-29', TERMS_URL: 'https://example.test/terms', PRIVACY_URL: 'https://example.test/privacy' };
  const invited = { ...base, ...google, SIGN_IN_EMAILS: 'a@example.test' };
  for (const said of [{}, { ...texts }, { ...texts, ASK_TERMS: 'off' }]) assert.deepEqual([loadConfig({ ...invited, ...said }).signIn.askTerms, loadConfig({ ...invited, ...said }).signIn.signUp], [null, null]);
  const { askTerms, signUp } = loadConfig({ ...invited, ...texts, ASK_TERMS: 'on' }).signIn;
  assert.deepEqual([askTerms, signUp], [{ termsVersion: '2026-12-29', termsUrl: 'https://example.test/terms', privacyUrl: 'https://example.test/privacy' }, null], 'asking opens nothing');
  assert.deepEqual(problemsOf(() => loadConfig({ ...invited, ASK_TERMS: 'on' })), ['PRIVACY_URL', 'TERMS_URL', 'TERMS_VERSION']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...invited, ...texts, ASK_TERMS: 'yes' })), ['ASK_TERMS']);
});

test('in the managed service nobody closes an account that a backup could bring back: the page needs a removal log there, and says so', () => {
  const problem = 'BACKUP_STORE (in the Cloud edition ACCOUNT_PAGE=on needs backups with their removal log)';
  const backups = { BACKUP_STORE: 'folder', BACKUP_FOLDER: '/var/backups/model-me', BACKUP_KEY: Buffer.alloc(32, 7).toString('base64') };
  assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, ACCOUNT_PAGE: 'on' })), [problem]);
  const open = { SIGN_UP: 'open', TERMS_VERSION: '2026-12-29', TERMS_URL: 'https://example.test/terms', PRIVACY_URL: 'https://example.test/privacy', SUPPORT_EMAIL: 'help@example.test' };
  assert.deepEqual(problemsOf(() => loadConfig({ ...cloudEnv, ...open, ACCOUNT_PAGE: 'on' })), [problem], 'and so does open sign-up, which needs the page');
  const { signIn, backup, cloud } = loadConfig({ ...cloudEnv, ...backups, ACCOUNT_PAGE: 'on' });
  assert.deepEqual([signIn.accountPage, backup?.place.kind, cloud !== undefined], [true, 'folder', true]);
  assert.equal(loadConfig(cloudEnv).backup, undefined, 'without the page the managed service starts without them');
  // On one's own server it is one's own decision.
  assert.deepEqual([loadConfig({ ...base, ACCOUNT_PAGE: 'on' }).signIn.accountPage, loadConfig({ ...base, ...google, ...open, ACCOUNT_PAGE: 'on' }).backup], [true, undefined]);
});

test('email and password: on without a provider, off beside one unless the operator says so, and never off alone', () => {
  const beside = { ...base, ...google, SIGN_IN_EMAILS: 'a@example.test' };
  const of = (env: NodeJS.ProcessEnv): boolean => loadConfig(env).signIn.password;
  assert.deepEqual([of(base), of({ ...base, PASSWORD_SIGN_IN: 'on' }), of({ ...base, PASSWORD_SIGN_IN: '' })], [true, true, true]);
  assert.deepEqual([of(beside), of({ ...beside, PASSWORD_SIGN_IN: 'off' }), of({ ...beside, PASSWORD_SIGN_IN: 'on' })], [false, false, true]);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, PASSWORD_SIGN_IN: 'off' })), ['PASSWORD_SIGN_IN'], 'nobody could sign in');
  for (const value of ['true', 'ON', '1', 'no']) assert.deepEqual(problemsOf(() => loadConfig({ ...beside, PASSWORD_SIGN_IN: value })), ['PASSWORD_SIGN_IN'], value);
  assert.equal(loadSetupConfig(beside).password, false);
});

test('half a provider, or a provider without invited addresses, refuses to start and names the setting, never its value', () => {
  const emails = { SIGN_IN_EMAILS: 'a@example.test' };
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...emails, GOOGLE_CLIENT_ID: 'google-id' })), ['GOOGLE_CLIENT_SECRET or GOOGLE_CLIENT_SECRET_FILE']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...emails, GOOGLE_CLIENT_SECRET: 'google-secret-value' })), ['GOOGLE_CLIENT_ID']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...emails, GITHUB_CLIENT_ID: 'github-id' })), ['GITHUB_CLIENT_SECRET or GITHUB_CLIENT_SECRET_FILE']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...emails, GITHUB_CLIENT_SECRET_FILE: '/run/secrets/github' }, { readSecretFile: () => 'x' })), ['GITHUB_CLIENT_ID']);
  assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...emails, GITHUB_CLIENT_ID: 'github-id', GITHUB_CLIENT_SECRET_FILE: '/missing' }, { readSecretFile: () => { throw new Error('ENOENT'); } })), ['GITHUB_CLIENT_SECRET_FILE']);
  for (const list of [undefined, '', ' , ', 'not-an-address', 'a@example.test, *@example.test', '*', '@example.test']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...base, ...google, ...(list === undefined ? {} : { SIGN_IN_EMAILS: list }) })), ['SIGN_IN_EMAILS'], String(list));
  }
  try {
    loadConfig({ ...base, ...google, SIGN_IN_EMAILS: 'private-address' });
  } catch (error) {
    assert.ok(!JSON.stringify([error, String(error)]).match(/private-address|google-secret-value|google-id/));
  }
});

test('the limit on calls has a default, takes a number in its range and refuses anything else by name', () => {
  assert.equal(loadConfig(base).http.agentCallsPerMinute, 1_000);
  assert.equal(loadConfig({ ...base, AGENT_CALLS_PER_MINUTE: '5000' }).http.agentCallsPerMinute, 5_000);
  for (const value of ['0', '9', '1000001', 'many', '-1', '1.5']) {
    assert.deepEqual(problemsOf(() => loadConfig({ ...base, AGENT_CALLS_PER_MINUTE: value })), ['AGENT_CALLS_PER_MINUTE'], value);
  }
});
