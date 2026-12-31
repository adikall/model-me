/** One installation for a test, and the terminal beside it. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expect, type Page } from '@playwright/test';
import { CONTROL } from '../../playwright.installed.config.ts';

/** Made up here, or by whoever goes on with the same installation afterwards. */
export const OWNER = { email: process.env.MODEL_ME_OWNER_EMAIL ?? 'mina@example.test', password: process.env.MODEL_ME_OWNER_PASSWORD ?? 'seven paper boats at noon' };

const control = async <T>(path: string, of = '', accountPage = 'off'): Promise<T> => {
  const response = await fetch(`${CONTROL}${path}?of=${encodeURIComponent(of)}&account-page=${accountPage}`);
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as T;
};
export interface Installation {
  url: string;
  /** Runs the setup command and returns what it printed. */
  command(): Promise<string>;
  /** Runs it and returns the link and the code in it. */
  link(): Promise<{ link: string; code: string }>;
}
const linkIn = (printed: string) => {
  const link = /^ *(http\S+\/login#code=(\S+))$/m.exec(printed);
  if (!link) throw new Error('the command printed no link');
  return { link: link[1]!, code: link[2]! };
};
/** As it comes, or with the account page switched on. */
export async function installation(accountPage: 'off' | 'on' = 'off'): Promise<Installation & { late(): Promise<void>; log(): Promise<string>; stop(): Promise<void> }> {
  const { MODEL_ME_INSTALLATION_URL: at, MODEL_ME_SETUP_COMMAND: command = '' } = process.env;
  if (at !== undefined) {
    const run = async () => (await promisify(execFile)('sh', ['-c', command])).stdout;
    const nothing = async () => undefined;
    return { url: at, command: run, link: async () => linkIn(await run()), late: nothing, log: async () => '', stop: nothing };
  }
  const url = await control<string>('/new', '', accountPage);
  const run = () => control<string>('/command', url);
  return { url, command: run, link: async () => linkIn(await run()), late: () => control('/late', url), log: () => control('/log', url), stop: () => control('/stop', url) };
}
export const outside = () => control<string[]>('/outside');

/** Everything this page and its scripts ask for, and everything the browser refused. */
export function observe(page: Page) {
  const asked: string[] = [];
  const refused: string[] = [];
  page.on('request', (request) => asked.push(`${request.url()} ${request.headers().referer ?? ''}`));
  page.on('console', (message) => {
    if (/content security policy|refused to/i.test(message.text())) refused.push(message.text());
  });
  page.on('pageerror', (error) => refused.push(error.message));
  return { asked, refused };
}

/** The first page, filled in. Ends signed in. */
export async function makeAccount(page: Page, link: string) {
  await page.goto(link);
  await page.locator('#new-email').fill(OWNER.email);
  await page.locator('#new-password').fill(OWNER.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/start$/);
}
export async function signIn(page: Page, url: string, password = OWNER.password) {
  await page.goto(`${url}/login`);
  await page.locator('#email').fill(OWNER.email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}
export async function nameWorkspace(page: Page) {
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.locator('[data-connect]')).toBeFocused();
}
