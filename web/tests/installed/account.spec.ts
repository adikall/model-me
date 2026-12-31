/** The person's own page with the real service: a copy that arrives, a workspace that goes, and the account after it. */
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { installation, makeAccount, nameWorkspace, observe, OWNER } from './installation.ts';

for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`${viewport.width} pixels wide: a copy, one workspace deleted, the account closed, and the installation as new`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const here = await installation('on');
    const { refused } = observe(page);
    try {
      const { link } = await here.link();
      await makeAccount(page, link);
      await nameWorkspace(page);
      // Something in it, the way an agent with a key puts it there.
      const post = (path: string, body: object, headers = {}) => page.evaluate(async ([path, body, headers]) => (await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json(), [path, body, headers] as const) as Promise<Record<string, unknown>>;
      const { workspaces } = (await page.evaluate(async () => (await fetch('/v1/account/session')).json())) as { workspaces: { workspaceId: string }[] };
      const { key } = await post('/v1/agents', { workspaceId: workspaces[0]!.workspaceId, name: 'Kitchen table agent' });
      const define = (name: string, mutationKey: string) => fetch(`${here.url}/v1/ops/character_define`, { method: 'POST', headers: { authorization: `Bearer ${String(key)}`, 'content-type': 'application/json' }, body: JSON.stringify({ mutationKey, name }) });
      expect((await define('Ilse', 'account:character:01')).status).toBe(200);
      await post('/v1/workspaces', { name: 'For a client' });

      await page.goto(`${here.url}/start`);
      await page.getByRole('link', { name: 'Account', exact: true }).click();
      await expect(page.locator('[data-email]')).toHaveText(OWNER.email);
      await expect(page.locator('[data-workspaces] > li')).toHaveCount(2);

      const first = page.locator('[data-workspaces] > li').first();
      await first.getByRole('button', { name: /^Get a copy/ }).click();
      const arriving = page.waitForEvent('download');
      await page.getByRole('link', { name: /^Download model-me-library-1-of-1\.tar/ }).click();
      const copy = await (await arriving).path();
      expect((await promisify(execFile)('tar', ['-tf', copy])).stdout).toContain('library');
      expect((await readFile(copy)).includes('Ilse')).toBe(true);
      await expect(page, 'the page stays').toHaveURL(`${here.url}/account`);

      // An agent saves something between the look and the press.
      await first.getByRole('button', { name: /^Delete…/ }).click();
      await expect(page.locator('[data-for]')).toHaveText(OWNER.email);
      await expect(page.locator('[data-going] li')).toHaveText(['IlseCharacter', 'No files', 'Kitchen table agentAgent. It loses access']);
      await define('Late arrival', 'account:character:02');
      await page.getByRole('button', { name: 'Delete for good' }).click();
      await expect(page.locator('[data-banner]')).toContainText('nothing was deleted');
      await expect(page.locator('[data-going] li').nth(1)).toHaveText('Late arrivalCharacter');
      await page.getByRole('button', { name: 'Delete for good' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Workspace deleted');
      expect((await define('Too late', 'account:character:03')).status).toBe(401);

      await page.getByRole('link', { name: 'Back to your account' }).click();
      await expect(page.locator('[data-workspaces] > li')).toHaveCount(1);
      await page.getByRole('button', { name: 'Close account…' }).click();
      await page.getByRole('button', { name: 'Delete for good' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your account is closed');
      await page.goto(`${here.url}/account`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set up Model Me');
      await makeAccount(page, (await here.link()).link);
      expect(refused).toEqual([]);
    } finally {
      await here.stop();
    }
  });
}

test('as it comes: no link to the page, and the page says that it is not available', async ({ page }) => {
  const here = await installation();
  const { refused } = observe(page);
  try {
    await makeAccount(page, (await here.link()).link);
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await expect(page.locator('a[href="/account"]')).toBeHidden();
    await page.goto(`${here.url}/account`);
    await expect(page.getByRole('heading', { name: 'This page isn’t available here.' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Close account…' })).toBeHidden();
    expect(refused).toEqual([]);
  } finally {
    await here.stop();
  }
});
