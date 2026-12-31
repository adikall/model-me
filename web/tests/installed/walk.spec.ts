/**
 * What a new operator does, from the link in the terminal to a picture an agent saved, found and
 * fetched. It runs against an installation of its own and, in the acceptance test, against Compose.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { allow, onThisComputer, type Client } from '../support/agent.ts';
import { installation, makeAccount, nameWorkspace, observe, OWNER, signIn } from './installation.ts';

const PHOTO = join(import.meta.dirname, '../../../test/fixtures/media/side.png');
const call = async <T>(client: Client, name: string, args: object = {}) => {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent: T; content: { text?: string }[] };
  expect(result.isError, `${name}: ${result.content[0]?.text ?? ''}`).not.toBe(true);
  return result.structuredContent;
};
const sha = async (path: string) => createHash('sha256').update(await readFile(path)).digest('hex');

test('one command, one link, one page: an account, a workspace, an agent, and the picture is found again', async ({ page, browser }) => {
  test.setTimeout(60_000);
  const here = await installation();
  const { asked, refused } = observe(page);
  const work = await mkdtemp(join(tmpdir(), 'model-me-walk-'));
  let agent: Awaited<ReturnType<typeof onThisComputer>> | undefined;
  try {
    await page.goto(here.url);
    await expect(page, 'without the link nobody makes an account').toHaveURL(`${here.url}/login`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set up Model Me');
    await expect(page.locator('#new-email')).toBeHidden();

    const { link, code } = await here.link();
    await makeAccount(page, link);
    await nameWorkspace(page);
    await expect(page.locator('[data-address]')).toHaveText(`${here.url}/mcp`);

    agent = await onThisComputer(here.url, { name: 'Kitchen table agent' });
    await page.goto((await agent.program.ask()).href);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Let Kitchen table agent use your library?');
    await expect(page.locator('[data-email]')).toHaveText(OWNER.email);
    await agent.finish(allow(page));

    const saved = await agent.program.use(async (client) => {
      const { character } = await call<{ character: { characterId: string } }>(client, 'character_define', { mutationKey: 'walk:character:0001', name: 'Ilse' });
      const { upload, command } = await call<{ upload: string; command: string }>(client, 'upload_prepare', { fileNames: [basename(PHOTO)] });
      await promisify(execFile)('sh', ['-c', command], { cwd: dirname(PHOTO) });
      const { files } = await call<{ files: [{ referenceId: string }] }>(client, 'reference_save', { mutationKey: 'walk:reference:0001', upload, files: [{ name: basename(PHOTO), origin: 'captured', description: 'By the kitchen window.', characters: [{ characterId: character.characterId }] }] });
      return { referenceId: files[0].referenceId, characterId: character.characterId };
    });
    // A new session of the same agent knows nothing but the name.
    await agent.program.use(async (client) => {
      const found = await call<{ references: { referenceId: string }[] }>(client, 'library_search', { query: 'Ilse kitchen' });
      expect(found.references.map((item) => item.referenceId)).toEqual([saved.referenceId]);
      const { command, files } = await call<{ command: string; files: { fileName: string }[] }>(client, 'download_prepare', { referenceIds: [saved.referenceId] });
      await promisify(execFile)('sh', ['-c', command], { cwd: work });
      expect(await sha(join(work, files[0]!.fileName))).toBe(await sha(PHOTO));
    });

    // It asks to delete a second picture; the person reads its name and presses, and only then it is gone.
    const extra = await agent.program.use(async (client) => {
      const { upload, command } = await call<{ upload: string; command: string }>(client, 'upload_prepare', { fileNames: [basename(PHOTO)] });
      await promisify(execFile)('sh', ['-c', command], { cwd: dirname(PHOTO) });
      const { files } = await call<{ files: [{ referenceId: string; version: number }] }>(client, 'reference_save', { mutationKey: 'walk:reference:0002', upload, files: [{ name: basename(PHOTO), origin: 'captured', description: 'Out of <b>focus</b>.', characters: [{ characterId: saved.characterId }] }] });
      return files[0];
    });
    const remove = () => agent!.program.use((client) => call<{ outcome: string; approvalUrl?: string }>(client, 'library_remove', { mutationKey: 'walk:remove:0001', references: [{ referenceId: extra.referenceId, expectedVersion: extra.version }] }));
    const waiting = await remove();
    expect(waiting).toMatchObject({ outcome: 'needs_approval', approvalUrl: expect.stringMatching(new RegExp(`^${here.url}/approve\\?approval=[0-9a-f]{32}$`)) });
    await page.context().clearCookies();
    await page.goto(waiting.approvalUrl!);
    await expect(page).toHaveURL(/\/login\?approval=/);
    await page.locator('#email').fill(OWNER.email);
    await page.locator('#password').fill(OWNER.password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Delete these for good?');
    await expect(page.locator('[data-agent]')).toHaveText('Kitchen table agent');
    await expect(page.locator('[data-group="files"] bdi')).toHaveText('Out of <b>focus</b>.');
    expect(await remove(), 'opening it changed nothing').toMatchObject({ outcome: 'needs_approval', approvalUrl: waiting.approvalUrl });
    await page.getByRole('button', { name: 'Delete for good' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Deleted for good');
    expect(await remove()).toMatchObject({ outcome: 'removed' });

    await page.goto(`${here.url}/start`);
    await expect(page.locator('[data-agents] li')).toHaveText(/Kitchen table agent.*Connected/);
    await expect(page.locator('[data-ws-counts]')).toHaveText('1 character, 1 reference');
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.locator('[data-banner]')).toHaveText('You’re signed out.');

    // Next time, in another browser: the address and the password, and nothing else.
    const other = await browser.newContext();
    const next = await other.newPage();
    await signIn(next, here.url);
    await expect(next).toHaveURL(`${here.url}/library`);
    await expect(next.locator('[data-canvas], .board').first()).toBeVisible();
    await next.goto(`${here.url}/start`);
    await expect(next.getByRole('heading', { name: 'My characters' })).toBeVisible();
    await other.close();

    expect(refused, 'the browser had nothing to refuse').toEqual([]);
    for (const request of asked) {
      // The agent's own page on this computer is where it sends the browser back to.
      expect(request.startsWith(`${here.url}/`) || /^http:\/\/(localhost|127\.0\.0\.1):\d+\/callback\?/.test(request) || /^http:\/\/localhost:\d+\/favicon\.ico/.test(request), request).toBe(true);
      expect(request).not.toContain(code);
      expect(decodeURIComponent(request)).not.toContain(OWNER.password);
      expect(decodeURIComponent(request)).not.toContain(OWNER.email);
    }
  } finally {
    agent?.close();
    await rm(work, { recursive: true, force: true });
    await here.stop();
  }
});
