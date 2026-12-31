/** The first time, a lost password and a changed one, on the pages an installation serves itself. */
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { allow, onThisComputer, tools } from '../support/agent.ts';
import { installation, makeAccount, nameWorkspace, observe, outside, OWNER, signIn } from './installation.ts';

let here: Awaited<ReturnType<typeof installation>>;
test.beforeEach(async () => {
  here = await installation();
});
test.afterEach(() => here.stop());

const banner = (page: Page) => page.locator('[data-banner]');
const heading = (page: Page) => page.getByRole('heading', { level: 1 });
const BAD_CODE = 'That code didn’t work. It may be mistyped, expired or already used. A code lasts 15 minutes and works once: run the setup command again for a new one.';

test('the code of the link leaves the address bar at once, and is in no history entry, request, page or log', async ({ page }) => {
  const { asked, refused } = observe(page);
  await page.goto(`${here.url}/login`);
  const { link, code } = await here.link();
  await page.goto(link);
  await expect(heading(page)).toHaveText('Create your account');
  await expect(page).toHaveURL(`${here.url}/login`);
  expect(await page.evaluate(() => [location.href, history.length, JSON.stringify(history.state), document.referrer, localStorage.length + sessionStorage.length])).toEqual([`${here.url}/login`, expect.any(Number), 'null', expect.not.stringContaining(code), 0]);
  expect(await page.content()).not.toContain(code);
  await page.goBack();
  expect(page.url()).not.toContain(code);
  await page.goForward();
  await expect(page).toHaveURL(`${here.url}/login`);
  expect(await page.content()).not.toContain(code);
  // The browser forgot the code with the page. The link is still good, because nothing has been made with it.
  await makeAccount(page, link);
  for (const request of asked) expect(request).not.toContain(code);
  const log = await here.log();
  expect(log).toContain('"route":"/v1/account/setup"');
  for (const secret of [code, OWNER.email, OWNER.password, 'boats']) expect(log).not.toContain(secret);
  expect(refused).toEqual([]);
  expect(await outside(), 'the service spoke to nobody').toEqual([]);
});

const MEDIA = join(import.meta.dirname, '../../../test/fixtures/media');
test('opened as localhost the library takes files as well, also into a project that another window has just removed', async ({ page }) => {
  const { refused } = observe(page);
  const local = here.url.replace('127.0.0.1', 'localhost');
  await makeAccount(page, (await here.link()).link.replace('127.0.0.1', 'localhost'));
  await nameWorkspace(page);
  await page.goto(`${local}/library`);
  const files = page.locator('[data-canvas]').getByRole('listitem');
  const drop = async (...names: string[]) => {
    await page.locator('[data-files]').setInputFiles(names.map((name) => join(MEDIA, name)));
    await expect(page.locator('[data-said]')).toHaveText(new RegExp(`^${names.length} files? uploaded\\.`));
  };
  const kept = () => page.evaluate(async () => ((await (await fetch('/v1/workspaces/board')).json()) as { files: { fileName: string }[] }).files.map((file) => file.fileName).sort());
  await drop('face.jpg', 'clip.webm');
  await expect(files).toHaveCount(2);
  expect(await kept()).toEqual(['clip.webm', 'face.jpg']);

  await page.locator('[data-what]').click();
  await page.getByRole('button', { name: 'New project' }).click();
  await page.keyboard.type('Spring');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/project=prj_\w+$/);
  const projectId = new URL(page.url()).searchParams.get('project')!;
  const { workspaceId } = (await (await page.request.get(`${local}/v1/workspaces/board`)).json()) as { workspaceId: string };
  const removed = await page.request.post(`${local}/v1/workspaces/projects/remove`, { headers: { origin: local }, data: { workspaceId, projectId, expectedVersion: 1, expectedFiles: 0 } });
  expect(removed.status()).toBe(200);
  await drop('side.png');
  await expect(files).toHaveCount(3, { timeout: 10_000 });
  await expect(page).toHaveURL(`${local}/library`);
  expect(await kept()).toEqual(['clip.webm', 'face.jpg', 'side.png']);
  expect(refused, 'the browser had nothing to refuse').toEqual([]);
});

const COMMAND = 'docker compose exec app node dist/cli/setup-code.js';
/** The command stands in its box, with its last word in one piece, and the button copies exactly it. */
async function copiesCommand(page: Page) {
  await expect(page.locator('.paste:visible pre')).toHaveText(COMMAND);
  const lines = await page.locator('.paste:visible pre span').evaluate((el) => el.getClientRects().length);
  expect(lines, 'the path is not broken').toBe(1);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(() => navigator.clipboard.writeText('something else'));
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.locator('[data-copied-command]')).toHaveText('Command copied.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(COMMAND);
}

test('without the link: the page says which command prints one, and takes the code or the whole link', async ({ page }) => {
  await page.goto(`${here.url}/start`);
  await expect(page).toHaveURL(`${here.url}/login`);
  await expect(heading(page)).toHaveText('Set up Model Me');
  const field = page.getByLabel('If the link opens on another machine, paste it here');
  const error = page.locator('#setup-code-error');
  await expect(field).toBeFocused();
  await copiesCommand(page);
  await field.press('Enter');
  await expect(error).toHaveText('Paste the link or the code.');

  const fill = async () => {
    await expect(heading(page)).toHaveText('Create your account');
    if ((await page.locator('#new-email').inputValue()) === '') await page.locator('#new-email').fill(OWNER.email);
    if ((await page.locator('#new-password').inputValue()) === '') await page.locator('#new-password').fill(OWNER.password);
    await page.keyboard.press('Enter');
  };
  // A wrong one, one that was replaced by a newer one, and one that is too old.
  await field.fill('AAAAA-AAAAA-AAAAA-AAAAA');
  await page.keyboard.press('Enter');
  await fill();
  await expect(error).toHaveText(BAD_CODE);
  await expect(field).toBeFocused();
  const replaced = await here.link();
  const late = await here.link();
  await here.late();
  for (const { code } of [replaced, late]) {
    await field.fill(code);
    await page.keyboard.press('Enter');
    await page.locator('#new-email').focus();
    await fill();
    await expect(error).toHaveText(BAD_CODE);
  }
  const { link, code } = await here.link();
  await field.fill(` ${link}\n`);
  await page.keyboard.press('Enter');
  await expect(page.locator('#new-email'), 'what was typed before is still there').toHaveValue(OWNER.email);
  await page.locator('#new-password').focus();
  await fill();
  await expect(page).toHaveURL(`${here.url}/start`);

  // Used once, it opens nothing any more: neither an account nor a new password.
  await page.context().clearCookies();
  await page.goto(`${here.url}/login#code=${code}`);
  await expect(heading(page)).toHaveText('Set a new password');
  await page.locator('#reset-password').fill('somebody else entirely');
  await page.keyboard.press('Enter');
  await expect(error).toHaveText(BAD_CODE);
});

test('a password: long enough, not common, not the address, shown and hidden again, from the keyboard alone', async ({ page }) => {
  await page.goto((await here.link()).link);
  const [email, password] = [page.locator('#new-email'), page.locator('#new-password')];
  await expect(email).toBeFocused();
  expect(await email.getAttribute('autocomplete')).toBe('username');
  expect(await password.getAttribute('autocomplete')).toBe('new-password');
  await page.keyboard.type('not an address');
  await page.keyboard.press('Enter');
  await expect(page.locator('#new-email-error')).toHaveText('Enter an email address, such as you@example.com.');
  await email.fill('longenough@example.test');
  await page.keyboard.press('Tab');
  await expect(password).toBeFocused();
  for (const [typed, problem] of [['fourteen chars', /at least 15 characters/], ['LongEnough@Example.test', /your email address/], ['passwordpassword', /too easy to guess/], ['aaaaaaaaaaaaaaaaaaaa', /too easy to guess/], ['x'.repeat(129), /128 characters or fewer/]] as const) {
    await password.fill(typed);
    await page.keyboard.press('Enter');
    await expect(page.locator('#new-password-error')).toHaveText(problem);
    await expect(password).toBeFocused();
    await expect(password).toHaveAttribute('aria-invalid', 'true');
  }
  const show = page.getByRole('button', { name: 'Show password' });
  await password.fill('пять слов на другом языке 🌵');
  await page.keyboard.press('Tab');
  await expect(show).toBeFocused();
  await page.keyboard.press('Space');
  await expect(password).toHaveAttribute('type', 'text');
  await expect(page.getByRole('button', { name: 'Hide password' })).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${here.url}/start`);
  expect(await page.content()).not.toContain('другом');

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#email')).toBeFocused();
  await page.keyboard.type('LONGENOUGH@example.test');
  await page.keyboard.press('Tab');
  await page.keyboard.insertText('пять слов на другом языке 🌵');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${here.url}/start`);
});

test('two tabs make the account at the same moment: one does, the other is told and can sign in', async ({ page, context }) => {
  const { link } = await here.link();
  const other = await context.newPage();
  for (const tab of [page, other]) {
    await tab.goto(link);
    await tab.locator('#new-email').fill(OWNER.email);
    await tab.locator('#new-password').fill(OWNER.password);
  }
  await Promise.all([page, other].map((tab) => tab.getByRole('button', { name: 'Create account' }).click()));
  await expect.poll(async () => [page.url(), other.url()].filter((url) => url.endsWith('/start')).length).toBeGreaterThan(0);
  const session = await page.evaluate(async () => (await (await fetch('/v1/account/session')).json()) as { signedIn: boolean });
  expect(session.signedIn).toBe(true);
  await context.clearCookies();
  await signIn(page, here.url);
  await expect(page).toHaveURL(`${here.url}/start`);
});

test('somebody else was quicker with the same link: the page says that there is an account', async ({ page, browser }) => {
  const { link } = await here.link();
  const other = await (await browser.newContext()).newPage();
  await other.goto(link);
  await expect(other.locator('#new-email')).toBeFocused();
  await makeAccount(page, link);
  await other.locator('#new-email').fill('second@example.test');
  await other.locator('#new-password').fill(OWNER.password);
  await other.keyboard.press('Enter');
  await expect(banner(other)).toHaveText('There is an account here already. Sign in with it.');
  await expect(heading(other)).toHaveText('Sign in to Model Me');
  await other.context().close();
});

test('after many wrong codes the page asks for a new one, and that works at once', async ({ page }) => {
  await page.goto(`${here.url}/login`);
  const tryCode = async (code: string) => {
    await page.locator('#setup-code').fill(code);
    await page.keyboard.press('Enter');
    await expect(heading(page)).toHaveText('Create your account');
    await page.locator('#new-email').fill(OWNER.email);
    await page.locator('#new-password').fill(OWNER.password);
    await page.keyboard.press('Enter');
  };
  for (let n = 0; n < 7; n += 1) {
    await tryCode('AAAAA-AAAAA-AAAAA-AAAAA');
    await expect(page.locator('#setup-code-error')).toHaveText(BAD_CODE);
  }
  await tryCode((await here.link()).code);
  await expect(page).toHaveURL(`${here.url}/start`);
});

test('a long password that a keyboard took apart is refused on the page, with the sentence for one that is too long', async ({ page }) => {
  const long = '한국어로된아주긴비밀번호'.repeat(11).slice(0, 128);
  await page.goto((await here.link()).link);
  await page.locator('#new-email').fill(OWNER.email);
  await page.locator('#new-password').fill(long.normalize('NFD'));
  await page.keyboard.press('Enter');
  await expect(page.locator('#new-password-error')).toHaveText('Use 128 characters or fewer.');
  await page.locator('#new-password').fill(long);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${here.url}/start`);
});

test('an agent before there is an owner: the code pasted in the same tab leads back to the page that asks', async ({ page }) => {
  const agent = await onThisComputer(here.url, { name: 'Early agent' });
  try {
    await page.goto((await agent.program.ask()).href);
    await expect(heading(page)).toHaveText('Set up Model Me');
    await expect(page.getByText('An agent asked to use your library. Create your account first, then you decide.')).toBeVisible();
    await page.locator('#setup-code').fill((await here.link()).code);
    await page.keyboard.press('Enter');
    await page.locator('#new-email').fill(OWNER.email);
    await page.locator('#new-password').fill(OWNER.password);
    await page.keyboard.press('Enter');
    await expect(heading(page)).toHaveText('Let Early agent use your library?');
    await expect(page.getByText('Your first one.')).toBeVisible();
    await agent.finish(allow(page));
    expect(await tools(agent.program)).toContain('library_search');
  } finally {
    agent.close();
  }
});

test('and with the link in a tab of its own, that tab goes on to the page that asks, and nothing is stored', async ({ page, context }) => {
  const agent = await onThisComputer(here.url, { name: 'Early agent' });
  try {
    await page.goto((await agent.program.ask()).href);
    await expect(heading(page)).toHaveText('Set up Model Me');
    const linked = await context.newPage();
    await linked.goto((await here.link()).link);
    await expect(linked.getByText('An agent asked to use your library.')).toBeVisible();
    await linked.locator('#new-email').fill(OWNER.email);
    await linked.locator('#new-password').fill(OWNER.password);
    await linked.keyboard.press('Enter');
    await expect(heading(linked)).toHaveText('Let Early agent use your library?');
    expect(await linked.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    await agent.finish(allow(linked));
    expect(await tools(agent.program)).toContain('library_search');
    // The first tab does not ask a second time.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page).toHaveURL(`${here.url}/library`);
  } finally {
    agent.close();
  }
});

test('a lost password: the same command, one page, every browser signed out, and the agents stay', async ({ page, browser }) => {
  await makeAccount(page, (await here.link()).link);
  await nameWorkspace(page);
  const agent = await onThisComputer(here.url, { name: 'Steady agent' });
  try {
    await page.goto((await agent.program.ask()).href);
    await agent.finish(allow(page));

    const other = await (await browser.newContext()).newPage();
    await other.goto(`${here.url}/login`);
    // The sign-in page has nothing but what signing in needs, and one link.
    await expect(other.getByRole('button')).toHaveText(['Show password', 'Sign in', 'Forgot your password?']);
    await expect(other.locator('main')).not.toContainText(/docker|terminal|link/i, { useInnerText: true });
    await other.getByRole('button', { name: 'Forgot your password?' }).click();
    await expect(heading(other)).toHaveText('Set a new password');
    await expect(other.locator('#setup-code')).toBeFocused();
    await copiesCommand(other);
    await other.getByRole('button', { name: 'Back to signing in' }).click();
    await expect(heading(other)).toHaveText('Sign in to Model Me');
    await expect(other.locator('#email')).toBeFocused();
    // The code pasted there leads to the new password as the link does.
    await other.getByRole('button', { name: 'Forgot your password?' }).click();
    await other.locator('#setup-code').fill((await here.link()).code);
    await other.keyboard.press('Enter');
    await expect(other.locator('#reset-password')).toBeFocused();
    expect(await here.command()).toContain(`set a new password for ${OWNER.email}`);
    await other.goto((await here.link()).link);
    await expect(heading(other)).toHaveText('Set a new password');
    await expect(other).toHaveURL(`${here.url}/login`);
    await expect(other.locator('#reset-password')).toBeFocused();
    await other.keyboard.type('nine paper boats at dusk');
    await other.keyboard.press('Enter');
    await expect(other.locator('[data-done]')).toHaveText('Your new password is set. Sign in with it.');
    await expect(heading(other)).toHaveText('Sign in to Model Me');

    await page.goto(`${here.url}/start`);
    await expect(page, 'the browser that was signed in is not any more').toHaveURL(`${here.url}/login`);
    await signIn(page, here.url);
    await expect(page.locator('#password-error')).toHaveText('That email address or password isn’t right.');
    await signIn(page, here.url, 'nine paper boats at dusk');
    await expect(page).toHaveURL(`${here.url}/library`);
    await page.goto(`${here.url}/start`);
    await expect(page.locator('[data-agents] li')).toHaveText(/Steady agent.*Disconnect$/);
    expect(await tools(agent.program)).toContain('library_search');
    await other.context().close();
  } finally {
    agent.close();
  }
});

test('changing the password on the start page asks for the current one and signs the other browsers out', async ({ page, browser }) => {
  await makeAccount(page, (await here.link()).link);
  await nameWorkspace(page);
  await page.reload();
  const other = await (await browser.newContext()).newPage();
  await signIn(other, here.url);
  await expect(other).toHaveURL(`${here.url}/library`);

  const method = page.locator('[data-method="password"]');
  await expect(page.locator('.methods li')).toHaveCount(1);
  await expect(method).toContainText('Your only way in');
  await expect(method.getByRole('button')).toHaveText(['Change password']);
  await method.getByRole('button').click();
  await expect(page.locator('#current-password')).toBeFocused();
  await page.keyboard.type('not my password at all');
  await page.locator('#changed-password').fill('nine paper boats at dusk');
  await page.keyboard.press('Enter');
  await expect(page.locator('#current-password-error')).toHaveText('That isn’t your current password.');
  await page.locator('#current-password').fill(OWNER.password);
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-account-status]')).toHaveText('Your password is changed. Every other browser is signed out.');
  await expect(page.locator('[data-change]')).toBeHidden();
  await expect(method.getByRole('button')).toBeFocused();
  await page.reload();
  await expect(page.locator('[data-email]')).toHaveText(OWNER.email);
  await other.reload();
  await expect(other).toHaveURL(`${here.url}/login`);
  await other.context().close();
});

test('too many wrong tries: the page says how long to wait', async ({ page }) => {
  await makeAccount(page, (await here.link()).link);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.locator('#email').fill(OWNER.email);
  await page.locator('#password').fill('not my password at all');
  for (let tries = 0; tries < 30 && !(await banner(page).textContent())!.startsWith('Too many'); tries += 1) {
    await page.locator('#password').focus();
    const answered = page.waitForResponse('**/api/auth/sign-in/email');
    await page.keyboard.press('Enter');
    await (await answered).finished();
    await expect(page.locator('form[data-view="password"] button[type=submit]')).toBeEnabled();
  }
  await expect(banner(page)).toHaveText(/^Too many tries\. Wait (a minute|\d+ minutes), then try again\.$/);
});

for (const size of [{ name: 'phone', width: 390, height: 844 }, { name: 'small phone', width: 320, height: 568 }, { name: 'desktop', width: 1440, height: 900 }]) {
  test(`every part fits a ${size.name}, with a name for everything and room for a finger`, async ({ page }) => {
    await page.setViewportSize(size);
    const fits = async (what: string) => {
      const wrong = await page.evaluate(() => {
        const seen = [...document.querySelectorAll<HTMLElement>('main *')].filter((el) => el.offsetParent !== null && !el.closest('.vh'));
        const cut = seen.filter((el) => el.getBoundingClientRect().right > innerWidth + 0.5 || el.getBoundingClientRect().left < -0.5).map((el) => `cut: ${el.outerHTML.slice(0, 80)}`);
        const small = seen.filter((el) => el.matches('button, input, select') && el.getBoundingClientRect().height < 44).map((el) => `small: ${el.outerHTML.slice(0, 80)} ${el.getBoundingClientRect().height}`);
        const nameless = seen.filter((el) => el.matches('input') && !(el as HTMLInputElement).labels?.length).map((el) => `no label: ${el.id}`);
        return [...cut, ...small, ...nameless, ...(document.documentElement.scrollWidth > document.documentElement.clientWidth ? ['scrolls sideways'] : [])];
      });
      expect(wrong, what).toEqual([]);
      expect(await page.locator('h1:visible').count(), what).toBe(1);
      await page.screenshot({ path: test.info().outputPath(`${what}.png`) });
    };
    await page.goto(`${here.url}/login`);
    await expect(page.locator('#setup-code')).toBeFocused();
    await fits('setup');
    await page.goto((await here.link()).link);
    await expect(page.locator('#new-email')).toBeFocused();
    await page.keyboard.press('Enter');
    await fits('account');
    await page.locator('#new-email').fill(OWNER.email);
    await page.locator('#new-password').fill(OWNER.password);
    await page.keyboard.press('Enter');
    await expect(page.locator('#workspace-name')).toBeFocused();
    await fits('workspace');
    await nameWorkspace(page);
    await fits('agent');
    await page.reload();
    await page.getByRole('button', { name: 'Change password' }).click();
    await fits('change');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.locator('#email')).toBeFocused();
    await page.locator('#password').fill('wrong');
    await page.locator('#email').fill(OWNER.email);
    await page.keyboard.press('Enter');
    await expect(page.locator('#password-error')).not.toHaveText('');
    await fits('sign-in');
    await page.getByRole('button', { name: 'Forgot your password?' }).click();
    await expect(page.locator('.paste:visible pre span')).toHaveText('dist/cli/setup-code.js');
    expect(await page.locator('.paste:visible pre span').evaluate((el) => el.getClientRects().length)).toBe(1);
    await fits('forgotten');
    await page.goto((await here.link()).link);
    await expect(page.locator('#reset-password')).toBeFocused();
    await fits('reset');
  });
}

test('what a screen reader hears on the first page', async ({ page }) => {
  await page.goto((await here.link()).link);
  await expect(page.locator('main')).toMatchAriaSnapshot(`
    - main:
      - heading "Create your account" [level=1]
      - text: Email address
      - textbox "Email address" [required]
      - text: Password
      - textbox "Password" [required]
      - button "Show password"
      - paragraph: At least 15 characters. A few words in a row work well.
      - button "Create account"
  `);
  await expect(page).toHaveTitle('Create your account');
  expect(await page.locator('html').getAttribute('lang')).toBe('en');
});
