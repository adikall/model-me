import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import type { Response } from 'express';

/**
 * The pages an installation shows its own operator: /library, /login, /start, /connect, /approve and
 * /account, at the service's own address. They are built from web/ (`npm run build:installed` there) into the
 * folder next to this code, and the Docker build does that. A backend whose website is somewhere
 * else has none.
 */
export const PAGES_DIR = fileURLToPath(new URL('../../pages/', import.meta.url));

export interface PageFile {
  body: Buffer;
  type: string;
}
/** Every file by the path it is asked for. Nothing else in the file system can be reached. */
export type Pages = ReadonlyMap<string, PageFile>;

const PAGE_NAMES = ['library', 'login', 'start', 'connect', 'approve', 'account'] as const;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

/**
 * As on the website (web/vercel.ts), and here the browser may also load from and talk to nothing but this address. blob: is
 * a file on the person's own computer that the library page shows while it is being sent.
 */
const HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

/** The built pages, or undefined when they have not been built. */
export async function loadPages(dir: string = PAGES_DIR): Promise<Pages | undefined> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = new Map<string, PageFile>();
  for (const entry of entries) {
    const type = TYPES[extname(entry.name)];
    if (!entry.isFile() || type === undefined) continue;
    const path = join(entry.parentPath, entry.name);
    files.set(`/${relative(dir, path).split(sep).join('/')}`, { type, body: await readFile(path) });
  }
  return PAGE_NAMES.every((name) => files.has(`/${name}.html`)) ? files : undefined;
}

export function createPageRoutes(pages: Pages): Router {
  const router = Router();
  const send = (res: Response, file: PageFile, headers: Record<string, string>): void => {
    res.set({ ...HEADERS, ...headers, 'Content-Type': file.type });
    res.end(res.req.method === 'HEAD' ? undefined : file.body);
  };
  router.get('/', (_req, res) => {
    res.set(HEADERS).redirect(302, '/library');
  });
  for (const name of PAGE_NAMES) {
    const file = pages.get(`/${name}.html`);
    if (file) router.get(`/${name}`, (_req, res) => { send(res, file, { 'Cache-Control': 'public, max-age=0, must-revalidate', 'X-Robots-Tag': 'noindex' }); });
  }
  // Each of these has a hash of its content in its path.
  router.get('/assets/{*path}', (req, res, next) => {
    const file = pages.get(req.path);
    if (file) send(res, file, { 'Cache-Control': 'public, max-age=31536000, immutable' });
    else next();
  });
  return router;
}
