import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { agentProgram, connectAgent, openAuthorize, queryOf } from '../support/agent-client.ts';
import { CLIENTS, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { agentWithKey, codeOf, createWorkspace, OWNER, startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';
import { visitorTo } from '../support/visitor.ts';
import type { Visitor } from '../support/visitor.ts';

/** Behind one proxy, so that every browser of a test has an address of its own. */
const PROXY = { TRUSTED_PROXY_HOPS: '1', BROWSER_PROXY_HOPS: '1' };
const SIGN_IN = '/api/auth/sign-in/email';
const CHANGE = '/api/auth/change-password';
const SETUP = '/v1/account/setup';
const RESET = '/v1/account/password';
const NEW_PASSWORD = 'five other plain canary words';
const errorOf = (answer: { status: number; body: Record<string, unknown> }): [number, string] => [answer.status, (answer.body.error as { code: string }).code];

let providers: FakeProviders;
before(async () => { providers = await startFakeProviders(); });
after(() => providers.close());

const browserOf = (service: Pick<TestService, 'baseUrl'>, site = service.baseUrl): Visitor => visitorTo(service, providers, site);
const freshCode = async (service: TestService): Promise<string> => codeOf(await service.setupCommand());
async function withService(work: (service: TestService) => Promise<void>, env: NodeJS.ProcessEnv = {}): Promise<void> {
  const service = await startTestService({ ...PROXY, ...env });
  try {
    await work(service);
  } finally {
    await service.stop();
  }
}
/** The same installation started again with changed settings, on the same address. */
async function restarted(service: TestService, over: NodeJS.ProcessEnv, work: (again: { baseUrl: string }) => Promise<void>): Promise<void> {
  const config = loadConfig({ ...service.env, ...over });
  config.http.port = 0;
  const runtime = await startRuntime(config, createLogger('debug', (line) => service.logs.push(line)));
  try {
    await work({ baseUrl: `http://127.0.0.1:${runtime.port}` });
  } finally {
    await runtime.stop();
  }
}
/** Makes the owner's account and returns the browser it was made in. */
async function owned(service: TestService, over: Record<string, unknown> = {}): Promise<Visitor> {
  const browser = browserOf(service);
  const made = await browser.request('POST', SETUP, { setupCode: await freshCode(service), ...OWNER, ...over });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  return browser;
}
const count = async (service: TestService, table: string): Promise<number> => (await service.database.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]?.n ?? -1;

test('the first time: the command prints a link with the code after the number sign, and the account is made with it', async () => {
  await withService(async (service) => {
    const printed = await service.setupCommand();
    const code = codeOf(printed);
    assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    assert.ok(printed.includes(`${service.baseUrl}/login#code=${code}`), printed);

    const browser = browserOf(service);
    assert.deepEqual((await browser.request('GET', '/v1/account/session')).body, { signedIn: false, workspaces: [], signInWith: ['password'], firstTime: true });
    // The code by itself opens nothing any more.
    assert.deepEqual(errorOf(await browser.request('POST', SETUP, { setupCode: code })), [400, 'invalid_input']);
    const made = await browser.request('POST', SETUP, { setupCode: ` ${code.toLowerCase().replaceAll('-', ' ')} `, email: ' Owner-Canary@Example.test ', password: OWNER.password });
    assert.deepEqual([made.status, made.body], [200, { signedIn: true, workspaces: [], url: '/library' }]);
    const cookie = made.headers.getSetCookie().find((item) => item.includes('session_token')) ?? '';
    for (const rule of [/; HttpOnly/i, /; SameSite=Lax/i, /; Path=\//i]) assert.match(cookie, rule);
    assert.doesNotMatch(cookie, /; Domain=|; Secure/i);
    assert.deepEqual((await browser.request('GET', '/v1/account/session')).body, {
      signedIn: true, workspaces: [], signInWith: ['password'], firstTime: false, email: OWNER.email, agentAddress: `${service.baseUrl}/mcp`,
    });
    assert.equal(await count(service, 'model_me.owner'), 1);
    // Stored: the library's salted hash, and nothing of the password.
    const [account] = await service.database.query<Record<string, unknown>>('SELECT * FROM model_me_auth."account"');
    assert.equal(account?.providerId, 'credential');
    assert.match(account.password as string, /^[0-9a-f]{32}:[0-9a-f]{128}$/);

    // The next time: the address, in any case, and the password. Nothing in the answer but where to go.
    const next = browserOf(service);
    const signedIn = await next.request('POST', SIGN_IN, { email: 'OWNER-canary@example.test', password: OWNER.password });
    assert.deepEqual([signedIn.status, signedIn.body], [200, { url: '/library' }]);
    assert.equal((await next.session()).signedIn, true);
  });
});

test('from a terminal, with a cookie file and without what only a browser sends: the first time, a workspace, signing in again, a changed password', async () => {
  for (const extra of [{}, { 'sec-fetch-site': 'same-origin' }]) {
    await withService(async (service) => {
      let cookie = '';
      const post = async (path: string, body: Record<string, unknown>): Promise<[number, Record<string, unknown>]> => {
        const answer = await fetch(`${service.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra }, body: JSON.stringify(body) });
        const set = answer.headers.getSetCookie().find((item) => item.includes('session_token='));
        if (set) cookie = set.split(';')[0] ?? '';
        return [answer.status, (await answer.json()) as Record<string, unknown>];
      };
      assert.deepEqual(await post(SETUP, { setupCode: await freshCode(service), ...OWNER }), [200, { signedIn: true, workspaces: [], url: '/library' }]);
      assert.equal((await post('/v1/workspaces', { name: 'Terminal' }))[0], 200);
      // The old cookie goes with it, as from curl with a cookie file.
      assert.deepEqual(await post(SIGN_IN, OWNER), [200, { url: '/library' }]);
      assert.deepEqual(await post(CHANGE, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD }), [200, { status: true }]);
    });
  }
});

test('a code that is wrong, used, replaced or late makes no account, and what is refused for another reason does not use it up', async () => {
  await withService(async (service) => {
    const [first, code] = [await freshCode(service), await freshCode(service)];
    const attempt = (setupCode: string, over = {}) => browserOf(service).request('POST', SETUP, { setupCode, ...OWNER, ...over });
    assert.deepEqual(errorOf(await attempt('AAAAA-AAAAA-AAAAA-AAAAA')), [401, 'invalid_setup_code']);
    assert.deepEqual(errorOf(await attempt(first)), [401, 'invalid_setup_code'], 'withdrawn by the next one');
    assert.deepEqual(errorOf(await attempt(code, { password: 'too short' })), [400, 'invalid_input']);
    assert.deepEqual(errorOf(await attempt(code, { email: 'nobody' })), [400, 'invalid_input']);
    assert.deepEqual(errorOf(await attempt(code, { password: 'passwordpassword' })), [400, 'password_refused']);
    await service.database.query("UPDATE model_me.setup_codes SET expires_at = now() - interval '1 second'");
    assert.deepEqual(errorOf(await attempt(code)), [401, 'invalid_setup_code']);
    assert.deepEqual([await count(service, 'model_me_auth."user"'), await count(service, 'model_me.owner')], [0, 0]);
    await service.database.query("UPDATE model_me.setup_codes SET expires_at = now() + interval '1 minute'");
    assert.equal((await attempt(code)).status, 200);
    // Used, and there is an owner now: a second account cannot be made with any code.
    assert.deepEqual(errorOf(await attempt(code)), [401, 'invalid_setup_code']);
    assert.deepEqual(errorOf(await attempt(await freshCode(service), { email: 'second@example.test' })), [409, 'already_set_up']);
    assert.equal(await count(service, 'model_me_auth."user"'), 1);
  });
});

test('people who try at the same moment: one account, whoever had the code', async () => {
  await withService(async (service) => {
    const setupCode = await freshCode(service);
    const answers = await Promise.all(Array.from({ length: 6 }, (_, n) => browserOf(service).request('POST', SETUP, { setupCode, email: `person-${n}@example.test`, password: OWNER.password })));
    // Whoever comes second finds the account made, or the code used up, by when they ask.
    assert.equal(answers.filter((item) => item.status === 200).length, 1);
    for (const answer of answers.filter((item) => item.status !== 200)) assert.ok(['409 already_set_up', '401 invalid_setup_code'].includes(errorOf(answer).join(' ')), errorOf(answer).join(' '));
    assert.deepEqual([await count(service, 'model_me_auth."user"'), await count(service, 'model_me.owner'), await count(service, 'model_me_auth."account"')], [1, 1, 1]);
  });
});

test('a code that is live works at once, whatever was tried before it, for the account and for a new password', async () => {
  for (const path of [SETUP, RESET]) {
    await withService(async (service) => {
      if (path === RESET) await owned(service);
      const body = { password: NEW_PASSWORD, ...(path === SETUP ? { email: OWNER.email } : {}) };
      // Thirty wrong ones from six addresses, five of them from the owner's own.
      const six = Array.from({ length: 6 }, () => browserOf(service));
      const wrong = { ...body, setupCode: 'AAAAA-AAAAA-AAAAA-AAAAA' };
      for (const browser of six) for (let n = 0; n < 5; n += 1) assert.deepEqual(errorOf(await browser.request('POST', path, wrong)), [401, 'invalid_setup_code']);
      const [owner = browserOf(service)] = six;
      for (const browser of [owner, browserOf(service)]) assert.deepEqual(errorOf(await browser.request('POST', path, wrong)), [429, 'rate_limited']);
      const setupCode = await freshCode(service);
      // What is refused for another reason uses nothing up and is no wrong try either.
      for (let n = 0; n < 7; n += 1) assert.deepEqual(errorOf(await owner.request('POST', path, { ...body, setupCode, password: 'passwordpassword' })), [400, 'password_refused']);
      assert.equal((await owner.request('POST', path, { ...body, setupCode })).status, 200, path);
      assert.equal((await owner.request('POST', SIGN_IN, { email: OWNER.email, password: NEW_PASSWORD })).status, 200);
    });
  }
});

const ANY_PASSWORD = [OWNER.email, 'passwordpassword', 'short', 'x'.repeat(2_000), NEW_PASSWORD, undefined, 7];
test('without a live code the answer says nothing about the password or the address', async () => {
  await withService(async (service) => {
    /** Asks with every kind of password and returns the different answers, without their request IDs. */
    const answers = async (path: string, setupCode: unknown): Promise<unknown[]> => {
      const seen = new Set<string>();
      for (const password of ANY_PASSWORD) {
        const { status, body } = await browserOf(service).request('POST', path, { setupCode, password, ...(path === SETUP ? { email: String(password) } : {}) });
        seen.add(JSON.stringify([status, body.error]));
      }
      return [...seen].map((item) => JSON.parse(item) as unknown);
    };
    const invalid = [[401, { code: 'invalid_setup_code', message: 'The setup code is wrong, expired or already used. Run the setup command for a new one.', retryable: false }]];
    assert.deepEqual(await answers(SETUP, 'AAAAA-AAAAA-AAAAA-AAAAA'), invalid);
    await owned(service);
    const late = await freshCode(service);
    await service.database.query("UPDATE model_me.setup_codes SET expires_at = now() - interval '1 second'");
    for (const code of ['AAAAA-AAAAA-AAAAA-AAAAA', late]) assert.deepEqual(await answers(RESET, code), invalid);
    const [none, ...others] = await answers(RESET, undefined) as [number, { code: string; issues: { path: string }[] }][];
    assert.deepEqual([none?.[0], none?.[1].code, none?.[1].issues.map((item) => item.path), others], [400, 'invalid_input', ['setupCode'], []]);
  });
});

/** The same text as programs may send it: composed as most keyboards do, and taken apart. */
const HANGUL = '한국어로된아주긴비밀번호'.repeat(11).slice(0, 128);
test('a password that is accepted also opens: one the library would refuse later is refused at the start, on every route', async () => {
  await withService(async (service) => {
    const long = 'éè'.repeat(64).normalize('NFD');
    const tooLong = HANGUL.normalize('NFD');
    // 16 characters once composed, sent as 8: the library would count 8.
    const tooShort = '\u0958'.repeat(8);
    assert.ok(long.length === 256 && tooLong.length > 256);
    const browser = browserOf(service);
    const setupCode = await freshCode(service);
    const refused = async (path: string, field: string, body: Record<string, unknown>): Promise<void> => {
      for (const [password, message] of [[tooLong, 'At most 128 characters.'], [tooShort, 'At least 15 characters.']]) {
        const answer = await browser.request('POST', path, { ...body, [field]: password });
        assert.deepEqual([errorOf(answer), (answer.body.error as { issues: unknown }).issues], [[400, 'invalid_input'], [{ path: field, message }]], path);
      }
    };
    await refused(SETUP, 'password', { setupCode, email: OWNER.email });
    assert.equal((await browser.request('POST', SETUP, { setupCode, ...OWNER, password: long })).status, 200);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, { email: OWNER.email, password: long })).status, 200);
    await refused(CHANGE, 'newPassword', { currentPassword: long });
    const again = await freshCode(service);
    await refused(RESET, 'password', { setupCode: again });
    // 128 characters are 128 characters. Typed later on a keyboard that takes them apart, they still open.
    assert.equal((await browser.request('POST', RESET, { setupCode: again, password: HANGUL })).status, 200);
    const later = browserOf(service);
    assert.equal((await later.request('POST', SIGN_IN, { email: OWNER.email, password: tooLong })).status, 200);
    assert.equal((await later.request('POST', CHANGE, { currentPassword: tooLong, newPassword: NEW_PASSWORD })).status, 200);
  });
});

test('passwords: 15 to 128 characters of any script, not the address and not a common one', async () => {
  await withService(async (service) => {
    const browser = await owned(service);
    let current = OWNER.password;
    const change = (newPassword: string) => browser.request('POST', CHANGE, { currentPassword: current, newPassword });
    for (const refused of ['fourteen chars', '🌵'.repeat(14), 'x'.repeat(129), 'я'.repeat(129)]) {
      const answer = await change(refused);
      assert.deepEqual([...errorOf(answer), (answer.body.error as { issues: { path: string }[] }).issues.map((item) => item.path)], [400, 'invalid_input', ['newPassword']], refused);
      assert.ok(!JSON.stringify(answer.body).includes(refused));
    }
    for (const refused of ['Owner-Canary@example.test', '123456789123456789', 'QwertyUiop12345', 'aaaaaaaaaaaaaaa', 'ｐａｓｓｗｏｒｄｐａｓｓｗｏｒｄ']) assert.deepEqual(errorOf(await change(refused)), [400, 'password_refused'], refused);
    for (const good of ['lowercase words only', 'пятнадцать букв здесь', '一二三四五六七八九十一二三四五', '🌵🐫'.repeat(64), 'z7'.repeat(64), '               x', ' " \' \\ <b> \u0000 \n $ ']) {
      assert.deepEqual([(await change(good)).status, good], [200, good]);
      current = good;
      assert.equal((await browserOf(service).request('POST', SIGN_IN, { email: OWNER.email, password: good })).status, 200, good);
      assert.deepEqual(errorOf(await browserOf(service).request('POST', SIGN_IN, { email: OWNER.email, password: `${good}.` })), [401, 'wrong_password'], good);
    }
    // The same letters typed on another keyboard, which composes them differently.
    assert.equal((await change('Zoë und Åse mögen Käse'.normalize('NFC'))).status, 200);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, { email: OWNER.email, password: 'Zoë und Åse mögen Käse'.normalize('NFD') })).status, 200);
  });
});

test('an account that is blocked or being closed: said only to somebody who knows the password, before a session or a workspace is made', async () => {
  await withService(async (service) => {
    await owned(service);
    const [{ id } = { id: '' }] = await service.database.query<{ id: string }>('SELECT "id" FROM model_me_auth."user"');
    // As for somebody who signed up by themselves and whose first workspace could not be made yet: a sign-in makes it.
    await service.database.query(`UPDATE model_me_auth."user" SET "agreedTo" = '1', "agreedAt" = now()`);
    await service.database.query('DELETE FROM model_me_auth."session"');
    // Nothing may be written, not even for a moment.
    await service.database.query('CREATE TABLE public.made (what text)');
    await service.database.query(`CREATE FUNCTION public.note() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN INSERT INTO public.made VALUES (TG_TABLE_NAME); RETURN NEW; END $$`);
    for (const table of ['model_me_auth."session"', 'model_me.workspaces']) await service.database.query(`CREATE TRIGGER noted AFTER INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION public.note()`);
    const states = [
      ['account_blocked', 403, `INSERT INTO model_me.account_blocks (user_id, reason) VALUES ($1, 'security')`, 'DELETE FROM model_me.account_blocks WHERE user_id = $1'],
      ['account_closing', 409, `INSERT INTO model_me.closings (id, user_id, needs_steps, needs_log) VALUES ('rmv_00000000000000000000000000', $1, '{}', false)`, 'DELETE FROM model_me.closings WHERE user_id = $1'],
    ] as const;
    for (const [code, status, begin, end] of states) {
      await service.database.query(begin, [id]);
      const browser = browserOf(service);
      assert.deepEqual(errorOf(await browser.request('POST', '/api/auth/sign-in/email', OWNER)), [status, code]);
      assert.equal(browser.cookies.size, 0);
      assert.deepEqual(errorOf(await browser.request('POST', '/api/auth/sign-in/email', { ...OWNER, password: 'not the canary words at all' })), [401, 'wrong_password']);
      assert.deepEqual(await service.database.query('SELECT * FROM public.made'), []);
      await service.database.query(end, [id]);
    }
    assert.equal((await browserOf(service).request('POST', '/api/auth/sign-in/email', OWNER)).status, 200);
    assert.deepEqual((await service.database.query<{ what: string }>('SELECT what FROM public.made ORDER BY 1')).map((row) => row.what), ['session', 'workspaces'], 'and as soon as it is open again, both are made');
  });
});

test('a wrong address and a wrong password get the same answer after about the same time', async () => {
  await withService(async (service) => {
    await owned(service);
    const time = async (body: object): Promise<number> => {
      const started = performance.now();
      const answer = await browserOf(service).request('POST', SIGN_IN, body);
      assert.deepEqual([answer.status, answer.body.error], [401, { code: 'wrong_password', message: 'The email address or the password is wrong.', retryable: false }]);
      assert.deepEqual(answer.headers.getSetCookie(), []);
      return performance.now() - started;
    };
    const median = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
    const [address, password]: [number[], number[]] = [[], []];
    for (let n = 0; n < 11; n += 1) {
      address.push(await time({ email: `nobody-${n}@example.test`, password: OWNER.password }));
      password.push(await time({ email: OWNER.email, password: `wrong ${OWNER.password}` }));
    }
    const [a, b] = [median(address), median(password)];
    assert.ok(a > 15 && b > 15 && a / b < 2 && b / a < 2, `${a} ms and ${b} ms`);
    await time({ email: 'not an address', password: OWNER.password });
  });
});

test('five wrong tries from one address, then it waits, whatever it sends; others do not', async () => {
  await withService(async (service) => {
    await owned(service);
    const stranger = browserOf(service);
    // All at once, so that asking faster than the answers come does not help.
    const all = await Promise.all(Array.from({ length: 12 }, (_, n) => stranger.request('POST', SIGN_IN, { email: OWNER.email, password: `wrong password number ${n}` })));
    assert.deepEqual(all.map((item) => item.status).sort(), [...Array<number>(5).fill(401), ...Array<number>(7).fill(429)]);
    const limited = await stranger.request('POST', SIGN_IN, OWNER, { 'x-forwarded-for': '10.1.2.3' });
    assert.deepEqual(errorOf(limited), [429, 'rate_limited']);
    const wait = Number(limited.headers.get('retry-after'));
    assert.ok(wait > 0 && wait <= 900);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, OWNER)).status, 200);
    // A right one forgets the wrong ones before it.
    const forgetful = browserOf(service);
    for (let round = 0; round < 3; round += 1) {
      for (let n = 0; n < 4; n += 1) assert.equal((await forgetful.request('POST', SIGN_IN, { ...OWNER, password: 'this is a wrong one' })).status, 401);
      assert.equal((await forgetful.request('POST', SIGN_IN, OWNER)).status, 200);
    }
  });
});

test('a stranger with many addresses is stopped at thirty, and cannot lock the owner out', async () => {
  await withService(async (service) => {
    const owner = await owned(service);
    const flood = async (): Promise<number[]> => (await Promise.all(Array.from({ length: 45 }, (_, n) => browserOf(service).request('POST', SIGN_IN, { email: n % 2 === 0 ? OWNER.email : 'nobody@example.test', password: `guess number ${n} of many` })))).map((item) => item.status);
    const first = await flood();
    assert.deepEqual([first.filter((status) => status === 401).length, first.filter((status) => status === 429).length], [30, 15]);
    assert.deepEqual([...new Set(await flood())], [429]);
    // From where they have signed in before, the owner still can.
    await owner.request('POST', '/v1/account/sign-out');
    assert.equal((await owner.request('POST', SIGN_IN, OWNER)).status, 200);
    assert.equal((await owner.session()).signedIn, true);
    // From a new place, a link from the terminal opens the way again.
    const elsewhere = browserOf(service);
    assert.equal((await elsewhere.request('POST', SIGN_IN, OWNER)).status, 429);
    assert.equal((await elsewhere.request('POST', RESET, { setupCode: await freshCode(service), password: NEW_PASSWORD })).status, 200);
    assert.equal((await elsewhere.request('POST', SIGN_IN, { email: OWNER.email, password: NEW_PASSWORD })).status, 200);
  });
});

test('changing the password asks for the current one and ends the other browser sessions, not this one and no agent', async () => {
  await withService(async (service) => {
    const [here, other] = [await owned(service), browserOf(service)];
    assert.equal((await other.request('POST', SIGN_IN, OWNER)).status, 200);
    const workspaceId = (await here.request('POST', '/v1/workspaces', { name: 'Studio' })).body.workspaceId as string;
    const program = agentProgram(service, service.baseUrl);
    await connectAgent(program, here, { workspaceId });
    assert.deepEqual(errorOf(await browserOf(service).request('POST', CHANGE, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD })), [401, 'unauthenticated']);
    assert.deepEqual(errorOf(await here.request('POST', CHANGE, { currentPassword: 'not the current one', newPassword: NEW_PASSWORD })), [401, 'wrong_password']);
    assert.equal((await other.session()).signedIn, true, 'a try that failed ends nothing');
    const before = here.cookie();
    const changed = await here.request('POST', CHANGE, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD });
    assert.deepEqual([changed.status, changed.body], [200, { status: true }]);
    assert.notEqual(here.cookie(), before);
    assert.deepEqual([(await here.session()).signedIn, (await other.session()).signedIn], [true, false]);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, OWNER)).status, 401);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, { email: OWNER.email, password: NEW_PASSWORD })).status, 200);
    await program.use((client) => client.listTools());
    // Somebody at an open browser cannot guess on without end.
    const guesses = await Promise.all(Array.from({ length: 8 }, () => here.request('POST', CHANGE, { currentPassword: 'one more wrong guess', newPassword: OWNER.password })));
    assert.deepEqual(guesses.map((item) => item.status).sort(), [401, 401, 401, 401, 401, 429, 429, 429]);
  });
});

test('a lost password: the same command names the account, its code sets a new one and nothing else, every browser is signed out, agents stay', async () => {
  await withService(async (service) => {
    assert.deepEqual(errorOf(await browserOf(service).request('POST', RESET, { setupCode: await freshCode(service), password: NEW_PASSWORD })), [409, 'not_set_up']);
    const [here, other] = [await owned(service), browserOf(service)];
    await other.request('POST', SIGN_IN, OWNER);
    const workspaceId = (await here.request('POST', '/v1/workspaces', { name: 'Studio' })).body.workspaceId as string;
    const program = agentProgram(service, service.baseUrl);
    await connectAgent(program, here, { workspaceId });
    const agents = (await here.request('GET', `/v1/agents?workspaceId=${workspaceId}`)).body;

    const printed = await service.setupCommand();
    assert.ok(printed.includes(OWNER.email) && printed.includes(`${service.baseUrl}/login#code=${codeOf(printed)}`), printed);
    const anybody = browserOf(service);
    const reset = (setupCode: string, password = NEW_PASSWORD) => anybody.request('POST', RESET, { setupCode, password });
    assert.deepEqual(errorOf(await reset('AAAAA-AAAAA-AAAAA-AAAAA')), [401, 'invalid_setup_code']);
    assert.deepEqual(errorOf(await reset(codeOf(printed), OWNER.email)), [400, 'password_refused']);
    const answer = await reset(codeOf(printed));
    assert.deepEqual([answer.status, answer.body, answer.headers.getSetCookie()], [200, { passwordSet: true }, []], 'it signs nobody in');
    assert.deepEqual(errorOf(await reset(codeOf(printed))), [401, 'invalid_setup_code'], 'once');
    assert.deepEqual([(await here.session()).signedIn, (await other.session()).signedIn, (await anybody.session()).signedIn], [false, false, false]);
    assert.equal((await anybody.request('POST', SIGN_IN, OWNER)).status, 401);
    assert.equal((await anybody.request('POST', SIGN_IN, { email: OWNER.email, password: NEW_PASSWORD })).status, 200);
    const kept = (await anybody.request('GET', `/v1/agents?workspaceId=${workspaceId}`)).body;
    assert.deepEqual((kept.agents as { agentId: string; revokedAt: unknown }[]).map((item) => [item.agentId, item.revokedAt]), (agents.agents as { agentId: string }[]).map((item) => [item.agentId, null]));
    program.state.tokens = { ...program.state.tokens, access_token: 'over', token_type: 'Bearer' };
    await program.use((client) => client.listTools());
  });
});

/** An installation from before this change: the owner came in with a code, under a placeholder address. */
async function ownerFromBefore(service: TestService): Promise<{ workspaceId: string; agentId: string; key: string; cookie: string; referenceId: string }> {
  // Made as an owner is made now, and then taken back to what such an installation has stored.
  const browser = await owned(service);
  const workspaceId = (await browser.request('POST', '/v1/workspaces', { name: 'From before' })).body.workspaceId as string;
  const agent = (await browser.request('POST', '/v1/agents', { workspaceId, name: 'Old agent' })).body as { agentId: string; key: string };
  const withKey = agentWithKey(service.baseUrl, agent.key, agent.agentId, workspaceId);
  const mina = await withKey.op<{ character: { characterId: string } }>('character_define', { mutationKey: withKey.nextKey(), name: 'Mina' });
  const saved = await withKey.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: withKey.nextKey(), ...(await withKey.sent('face.jpg', { characters: [{ characterId: mina.result.character.characterId }] })) });
  assert.equal(saved.status, 200, JSON.stringify(saved));
  await service.database.query('ALTER TABLE model_me_auth."account" DISABLE TRIGGER "account_keep_one"');
  await service.database.query('DELETE FROM model_me_auth."account"');
  await service.database.query('ALTER TABLE model_me_auth."account" ENABLE TRIGGER "account_keep_one"');
  await service.database.query(`UPDATE model_me_auth."user" SET "email" = 'owner@model-me.invalid', "emailVerified" = false, "name" = 'Owner'`);
  return { workspaceId, ...agent, cookie: browser.cookie(), referenceId: saved.result.files[0]?.referenceId ?? '' };
}

test('an owner from before keeps workspaces, agents, keys and files, and their old session opens nothing', async () => {
  await withService(async (service) => {
    const old = await ownerFromBefore(service);
    const asBefore = await browserOf(service).request('GET', '/v1/account/session', undefined, { cookie: old.cookie });
    assert.deepEqual([asBefore.body.signedIn, asBefore.body.firstTime], [false, true]);
    const browser = browserOf(service);
    const made = await browser.request('POST', SETUP, { setupCode: await freshCode(service), email: 'somebody-new@example.test', password: OWNER.password });
    assert.deepEqual(made.body, { signedIn: true, workspaces: [{ workspaceId: old.workspaceId, name: 'From before' }], url: '/library' });
    assert.equal((await browserOf(service).request('GET', '/v1/account/session', undefined, { cookie: old.cookie })).body.signedIn, false, 'also not after there is a password');
    const agent = agentWithKey(service.baseUrl, old.key, old.agentId, old.workspaceId);
    assert.equal((await agent.op<{ references: unknown[] }>('library_search', { query: 'Mina' })).result.references.length, 1);
    assert.equal((await agent.download(old.referenceId)).status, 200);
    assert.deepEqual([await count(service, 'model_me_auth."user"'), await count(service, 'model_me.owner')], [1, 1]);
  });
});

const GOOGLE = { ...CLIENTS.google, SIGN_IN_EMAILS: `${OWNER.email}, friend@example.test` };
const BOTH = { ...GOOGLE, PASSWORD_SIGN_IN: 'on' };
const NO_GOOGLE = { GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' };
/** A browser that comes back from Google as this person. */
async function throughGoogle(at: { baseUrl: string }, site: string, email: string): Promise<[Visitor, string]> {
  providers.state.redirectUris.add(`${site}/api/auth/callback/google`);
  providers.people.google = googlePerson(email);
  const visitor = visitorTo(at, providers, site);
  return [visitor, await visitor.signIn('google')];
}

test('turning Google on and off again: one library, whichever way is on, and the agents that signed in stay', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const owner = await owned(service);
    const workspaceId = (await owner.request('POST', '/v1/workspaces', { name: 'Studio' })).body.workspaceId as string;
    const program = agentProgram(service, site);
    await connectAgent(program, owner, { workspaceId });

    await restarted(service, GOOGLE, async (again) => {
      const locked = browserOf(again, site);
      assert.deepEqual((await locked.session()).signInWith, ['google']);
      for (const path of [SIGN_IN, CHANGE, SETUP, RESET]) assert.deepEqual(errorOf(await locked.request('POST', path, OWNER)), [404, 'not_found'], path);
      const [person, landed] = await throughGoogle(again, site, OWNER.email);
      assert.equal(landed, '/library');
      assert.deepEqual((await person.session()).workspaces, [{ workspaceId, name: 'Studio' }]);
      assert.deepEqual((await person.methods()).map((item) => item.providerId).sort(), ['google', 'password']);
      const google = (await person.methods()).find((item) => item.providerId === 'google')?.id;
      assert.deepEqual(errorOf(await person.request('POST', '/api/auth/unlink-account', { accountId: google })), [409, 'last_sign_in_method'], 'the password is off here');
    });
    // An owner whose address is not on the list: no way in, and nothing is lost by it.
    await restarted(service, { ...GOOGLE, SIGN_IN_EMAILS: 'friend@example.test' }, async (again) => {
      assert.equal((await throughGoogle(again, site, OWNER.email))[1], '/login?error=not_invited');
      const [friend] = await throughGoogle(again, site, 'friend@example.test');
      assert.deepEqual((await friend.session()).workspaces, []);
    });

    assert.equal((await owner.session()).signedIn, true);
    await program.use((client) => client.listTools());
    assert.equal((await browserOf(service).request('POST', SIGN_IN, OWNER)).status, 200);
  });
});

test('both ways on: the owner by password without being on the list, friends by theirs, each their own library', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    assert.deepEqual((await browserOf(service).request('GET', '/v1/account/session')).body, { signedIn: false, workspaces: [], signInWith: ['google', 'password'], firstTime: true });
    const [friend, landed] = await throughGoogle(service, site, 'friend@example.test');
    assert.equal(landed, '/library');
    const owner = await owned(service, { email: 'not-listed@example.test' });
    const workspaceId = (await owner.request('POST', '/v1/workspaces', { name: 'Mine' })).body.workspaceId as string;
    assert.deepEqual((await friend.session()).workspaces, []);
    const program = agentProgram(service, site);
    await connectAgent(program, owner, { workspaceId });
    await program.use((client) => client.listTools());
    // A friend has no password here, and cannot be given one.
    assert.equal((await browserOf(service).request('POST', SIGN_IN, { email: 'friend@example.test', password: OWNER.password })).status, 401);
    assert.deepEqual(errorOf(await friend.request('POST', CHANGE, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD })), [401, 'wrong_password']);
    const [password] = await owner.methods();
    assert.deepEqual(errorOf(await owner.request('POST', '/api/auth/unlink-account', { accountId: password?.id })), [409, 'last_sign_in_method']);
  }, BOTH);
});

test('the password can be removed while Google opens the same account, and comes back with a code', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const owner = await owned(service);
    const workspaceId = (await owner.request('POST', '/v1/workspaces', { name: 'Mine' })).body.workspaceId as string;
    const [person] = await throughGoogle(service, site, OWNER.email);
    const methods = await person.methods();
    assert.equal((await person.request('POST', '/api/auth/unlink-account', { accountId: methods.find((item) => item.providerId === 'password')?.id })).status, 200);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, OWNER)).status, 401);
    assert.deepEqual(errorOf(await person.request('POST', '/api/auth/unlink-account', { accountId: methods.find((item) => item.providerId === 'google')?.id })), [409, 'last_sign_in_method']);
    const again = browserOf(service);
    const made = await again.request('POST', SETUP, { setupCode: await freshCode(service), ...OWNER, password: NEW_PASSWORD });
    assert.deepEqual(made.body.workspaces, [{ workspaceId, name: 'Mine' }]);
    assert.equal((await throughGoogle(service, site, OWNER.email))[1], '/library');
  }, BOTH);
});

test('somebody who began with Google and turns it off gets the same library with their address, and is told when it is another one', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const [person] = await throughGoogle(service, site, OWNER.email);
    const workspaceId = (await person.request('POST', '/v1/workspaces', { name: 'Began here' })).body.workspaceId as string;
    const program = agentProgram(service, site);
    await connectAgent(program, person, { workspaceId });
    await restarted(service, NO_GOOGLE, async (again) => {
      assert.equal((await visitorTo(again, providers, site).session()).signedIn, false);
      const printed: string[] = [];
      const { runSetupCodeCommand } = await import('../../src/cli/setup-code-command.ts');
      assert.equal(await runSetupCodeCommand({ ...service.env, ...NO_GOOGLE }, (line) => printed.push(line), createLogger('error', () => undefined)), 0);
      const setupCode = codeOf(printed.join('\n'));
      const browser = browserOf(again, site);
      assert.deepEqual(errorOf(await browser.request('POST', SETUP, { setupCode, ...OWNER, email: 'mistyped@example.test' })), [409, 'other_address_known']);
      const made = await browser.request('POST', SETUP, { setupCode, ...OWNER });
      assert.deepEqual(made.body.workspaces, [{ workspaceId, name: 'Began here' }], 'and the code was not used up by the other address');
      assert.equal((await browser.request('GET', `/v1/agents?workspaceId=${workspaceId}`)).status, 200);
    });
    await program.use((client) => client.listTools());
  }, GOOGLE);
});

test('an owner from before who then used Google with the same address: both libraries become the one of the owner', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const old = await ownerFromBefore(service);
    const program = agentProgram(service, site);
    const [person] = await throughGoogle(service, site, OWNER.email);
    assert.deepEqual((await person.session()).workspaces, []);
    const second = (await person.request('POST', '/v1/workspaces', { name: 'With Google' })).body.workspaceId as string;
    await connectAgent(program, person, { workspaceId: second });
    const owner = browserOf(service);
    const setupCode = await freshCode(service);
    // Nothing goes to or from somebody whose account is being closed, and the code is not used up by asking.
    await service.database.query(`INSERT INTO model_me.closings (id, user_id, needs_steps, needs_log) SELECT 'rmv_00000000000000000000000000', "id", '{}', false FROM model_me_auth."user" WHERE "email" = $1`, [OWNER.email]);
    assert.deepEqual(errorOf(await owner.request('POST', SETUP, { setupCode, ...OWNER })), [409, 'account_closing']);
    await service.database.query('DELETE FROM model_me.closings');
    const made = await owner.request('POST', SETUP, { setupCode, ...OWNER });
    assert.deepEqual((made.body.workspaces as { name: string }[]).map((item) => item.name), ['From before', 'With Google']);
    assert.equal((await agentWithKey(service.baseUrl, old.key).op('library_search')).status, 200);
    await program.use((client) => client.listTools());
    const agents = (await owner.request('GET', `/v1/agents?workspaceId=${second}`)).body.agents as { revokedAt: unknown }[];
    assert.deepEqual(agents.map((item) => item.revokedAt), [null]);
    assert.equal(await count(service, 'model_me_auth."user"'), 1);
    const [same, landed] = await throughGoogle(service, site, OWNER.email);
    assert.equal(landed, '/library');
    assert.equal((await same.session()).workspaces.length, 2);
  }, BOTH);
});

test('an owner from before with a second library at Google: another address is refused, and the right one opens both, with the same code', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const old = await ownerFromBefore(service);
    const [person] = await throughGoogle(service, site, OWNER.email);
    await person.request('POST', '/v1/workspaces', { name: 'With Google' });
    const stored = () => service.database.query('SELECT "id", "email" FROM model_me_auth."user" ORDER BY "id"');
    const before = await stored();
    await restarted(service, NO_GOOGLE, async (again) => {
      const setupCode = await freshCode(service);
      const browser = browserOf(again, site);
      assert.deepEqual(errorOf(await browser.request('POST', SETUP, { setupCode, ...OWNER, email: 'owner2@example.test' })), [409, 'other_address_known']);
      assert.deepEqual([await stored(), await count(service, 'model_me_auth."account"')], [before, 1], 'nothing was written');
      const made = await browser.request('POST', SETUP, { setupCode, ...OWNER });
      assert.deepEqual((made.body.workspaces as { name: string }[]).map((item) => item.name), ['From before', 'With Google']);
      assert.equal((await agentWithKey(again.baseUrl, old.key).op('library_search')).status, 200);
    });
    const [same, landed] = await throughGoogle(service, site, OWNER.email);
    assert.deepEqual([landed, (await same.session()).workspaces.length], ['/library', 2]);
  }, BOTH);
});

test('an address nobody has, while others are here: only if every one of them still gets in', async () => {
  for (const [emails, status] of [[`${OWNER.email}, friend@example.test`, 200], [OWNER.email, 409]] as const) {
    await withService(async (service) => {
      const site = service.baseUrl;
      const old = await ownerFromBefore(service);
      const [friend] = await throughGoogle(service, site, 'friend@example.test');
      await friend.request('POST', '/v1/workspaces', { name: 'Of the friend' });
      await restarted(service, { SIGN_IN_EMAILS: emails }, async (again) => {
        const browser = browserOf(again, site);
        const made = await browser.request('POST', SETUP, { setupCode: await freshCode(service), ...OWNER, email: 'new@example.test' });
        assert.equal(made.status, status);
        if (status === 409) assert.deepEqual(errorOf(made), [409, 'other_address_known']);
        else {
          assert.deepEqual(made.body.workspaces, [{ workspaceId: old.workspaceId, name: 'From before' }]);
          assert.deepEqual((await (await throughGoogle(again, site, 'friend@example.test'))[0].session()).workspaces.map((item) => (item as { name: string }).name), ['Of the friend']);
        }
      });
    }, BOTH);
  }
});

test('an invitation is not a way in: with only GitHub on, a library that opens through Google is not left behind, and the right address opens both with the same code', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    await ownerFromBefore(service);
    const [person] = await throughGoogle(service, site, OWNER.email);
    await person.request('POST', '/v1/workspaces', { name: 'With Google' });
    const stored = () => service.database.query('SELECT u."id", u."email", a."providerId" FROM model_me_auth."user" u LEFT JOIN model_me_auth."account" a ON a."userId" = u."id" ORDER BY u."id"');
    const before = await stored();
    await restarted(service, { ...NO_GOOGLE, ...CLIENTS.github }, async (again) => {
      const setupCode = await freshCode(service);
      const browser = browserOf(again, site);
      assert.deepEqual((await browser.session()).signInWith, ['github', 'password']);
      assert.deepEqual(errorOf(await browser.request('POST', SETUP, { setupCode, ...OWNER, email: 'new@example.test' })), [409, 'other_address_known']);
      assert.deepEqual(await stored(), before, 'nothing was written');
      const made = await browser.request('POST', SETUP, { setupCode, ...OWNER });
      assert.deepEqual((made.body.workspaces as { name: string }[]).map((item) => item.name), ['From before', 'With Google']);
    });
  }, BOTH);
});

test('with Google still on beside GitHub an address nobody has is taken, and the other person still gets in through Google', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const old = await ownerFromBefore(service);
    const [person] = await throughGoogle(service, site, OWNER.email);
    await person.request('POST', '/v1/workspaces', { name: 'With Google' });
    await restarted(service, CLIENTS.github, async (again) => {
      const browser = browserOf(again, site);
      assert.deepEqual((await browser.session()).signInWith, ['google', 'github', 'password']);
      const made = await browser.request('POST', SETUP, { setupCode: await freshCode(service), ...OWNER, email: 'new@example.test' });
      assert.deepEqual([made.status, made.body.workspaces], [200, [{ workspaceId: old.workspaceId, name: 'From before' }]]);
      const [same, landed] = await throughGoogle(again, site, OWNER.email);
      assert.deepEqual([landed, (await same.session()).workspaces.map((item) => (item as { name: string }).name)], ['/library', ['With Google']]);
    });
  }, BOTH);
});

test('the address that stands for none cannot be chosen: it is not valid, and the code still works for another', async () => {
  await withService(async (service) => {
    await ownerFromBefore(service);
    const setupCode = await freshCode(service);
    for (const email of ['owner@model-me.invalid', ' Owner@Model-Me.INVALID ']) {
      const refused = await browserOf(service).request('POST', SETUP, { setupCode, ...OWNER, email });
      assert.deepEqual(errorOf(refused), [400, 'invalid_input']);
      assert.deepEqual((refused.body.error as { issues: { path: string }[] }).issues.map((issue) => issue.path), ['email']);
    }
    assert.equal(await count(service, 'model_me_auth."account"'), 0);
    assert.equal((await browserOf(service).request('POST', SETUP, { setupCode, ...OWNER })).status, 200);
  });
});

test('an owner with an address of their own keeps it: after the password was removed only that one is taken, with the same code', async () => {
  await withService(async (service) => {
    const site = service.baseUrl;
    const owner = await owned(service);
    const workspaceId = (await owner.request('POST', '/v1/workspaces', { name: 'Mine' })).body.workspaceId as string;
    const [person] = await throughGoogle(service, site, OWNER.email);
    const [friend] = await throughGoogle(service, site, 'friend@example.test');
    await friend.request('POST', '/v1/workspaces', { name: 'Of the friend' });
    const password = (await person.methods()).find((item) => item.providerId === 'password')?.id;
    assert.equal((await person.request('POST', '/api/auth/unlink-account', { accountId: password })).status, 200);
    const setupCode = await freshCode(service);
    const browser = browserOf(service);
    // An address nobody has, and the one of somebody else who is here.
    for (const email of ['owner2@example.test', 'friend@example.test']) assert.deepEqual(errorOf(await browser.request('POST', SETUP, { setupCode, ...OWNER, email })), [409, 'other_address_known'], email);
    assert.equal((await throughGoogle(service, site, OWNER.email))[1], '/library', 'Google still opens it');
    const made = await browser.request('POST', SETUP, { setupCode, ...OWNER, password: NEW_PASSWORD });
    assert.deepEqual(made.body.workspaces, [{ workspaceId, name: 'Mine' }]);
    assert.deepEqual((await (await throughGoogle(service, site, OWNER.email))[0].session()).workspaces, [{ workspaceId, name: 'Mine' }]);
    assert.equal((await browserOf(service).request('POST', SIGN_IN, { email: OWNER.email, password: NEW_PASSWORD })).status, 200);
    assert.equal(((await (await throughGoogle(service, site, 'friend@example.test'))[0].session()).workspaces).length, 1);
  }, BOTH);
});

test('an agent that asks before there is an owner: the page that makes the account, then the page that asks, then it works', async () => {
  await withService(async (service) => {
    const program = agentProgram(service, service.baseUrl, { name: 'First agent' });
    const owner = browserOf(service);
    const page = await openAuthorize(owner, await program.ask());
    assert.match(page, /^\/login\?/);
    const made = await owner.request('POST', SETUP, { setupCode: await freshCode(service), ...OWNER, agentRequest: queryOf(page) });
    assert.match(made.body.url as string, /^\/connect\?/);
    const agentRequest = queryOf(made.body.url as string);
    const asked = await owner.request('POST', '/v1/account/agent-request', { agentRequest });
    assert.deepEqual([asked.body.name, asked.body.email, asked.body.workspaces, asked.body.identifiedBy], ['First agent', OWNER.email, [], null]);
    const said = await owner.request('POST', '/v1/account/agent-request/answer', { agentRequest, allow: true, firstWorkspace: true });
    await program.finish(said.body.url as string);
    await program.use((client) => client.listTools());

    // Signed out, the next one leads through the sign-in, and back.
    const second = agentProgram(service, service.baseUrl, { name: 'Second agent' });
    const later = browserOf(service);
    const login = await openAuthorize(later, await second.ask());
    assert.match(login, /^\/login\?/);
    const changed = await later.request('POST', SIGN_IN, { ...OWNER, agentRequest: queryOf(login).replace('offline_access', 'openid') });
    assert.deepEqual(errorOf(changed), [410, 'agent_request_expired']);
    const signedIn = await later.request('POST', SIGN_IN, { ...OWNER, agentRequest: queryOf(login) });
    assert.match(signedIn.body.url as string, /^\/connect\?/);
  });
});

test('agents here register and are not looked up anywhere: identity documents are offered only where a provider is on', async () => {
  const metadata = async (service: TestService) => (await (await fetch(`${service.baseUrl}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
  await withService(async (service) => {
    const found = await metadata(service);
    assert.equal(found.issuer, service.baseUrl);
    assert.equal(typeof found.registration_endpoint, 'string');
    assert.ok(!found.client_id_metadata_document_supported, JSON.stringify(found));
    const url = new URL(`${service.baseUrl}/api/auth/oauth2/authorize`);
    for (const [name, value] of Object.entries({ client_id: 'https://desk.agents.example/oauth/client.json', redirect_uri: 'http://127.0.0.1:43110/callback', response_type: 'code', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', scope: 'library:read', state: 'x' })) url.searchParams.set(name, value);
    assert.equal(await openAuthorize(browserOf(service), url), '/connect?error=unknown_agent');
  });
  await withService(async (service) => { assert.equal((await metadata(service)).client_id_metadata_document_supported, true); }, BOTH);
});

test('at an address that is not protected agents use keys', async () => {
  await withService(async (service) => {
    const owner = visitorTo(service, providers, 'http://library.example.test');
    assert.equal((await owner.request('POST', SETUP, { setupCode: await freshCode(service), ...OWNER })).status, 200);
    assert.equal((await owner.request('GET', '/v1/account/session')).body.agentAddress, null);
    assert.equal((await fetch(`${service.baseUrl}/.well-known/oauth-authorization-server`)).status, 404);
    const workspaceId = await createWorkspace(Object.assign((method: 'GET' | 'POST', path: string, body?: unknown) => owner.request(method, path, body), { cookie: owner.cookie }), 'A');
    assert.match(workspaceId, /^wsp_/);
  }, { PUBLIC_URL: 'http://library.example.test', ALLOWED_HOSTS: '127.0.0.1,library.example.test', BROWSER_ORIGINS: '' });
});

test('nothing private is in the log of all this: no password, code, address or hash', async () => {
  await withService(async (service) => {
    const setupCode = await freshCode(service);
    const browser = browserOf(service);
    await browser.request('POST', SETUP, { setupCode, ...OWNER, password: 'short canary' });
    await browser.request('POST', SETUP, { setupCode, ...OWNER });
    await browser.request('POST', SIGN_IN, { ...OWNER, password: 'a wrong canary password' });
    await browser.request('POST', CHANGE, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD });
    await browser.request('POST', RESET, { setupCode: await freshCode(service), password: OWNER.password });
    await service.database.query('ALTER TABLE model_me_auth."account" RENAME TO "account_away"');
    assert.deepEqual(errorOf(await browser.request('POST', SIGN_IN, OWNER)), [500, 'internal']);
    await service.database.query('ALTER TABLE model_me_auth."account_away" RENAME TO "account"');
    const log = service.logs.join('');
    for (const route of [SETUP, SIGN_IN, CHANGE, RESET]) assert.ok(log.includes(`"route":"${route}"`), route);
    assert.doesNotMatch(log, /canary|example\.test|[0-9A-Z]{5}(-[0-9A-Z]{5}){3}|[0-9a-f]{32}:|session_token|198\.51/i);
  });
});


