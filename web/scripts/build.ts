/**
 * Static build: TypeScript templates in, plain files out. No server code and no runtime
 * dependencies. Everything under dist/assets/ has a content hash in its path, so it can be
 * cached for a year; the HTML pages are the only files that change in place.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build as bundle } from 'esbuild';
import { document, type PageMeta, type Shared } from '../src/site/layout.ts';
import { installedPages, pages, type WebsiteParts } from '../src/site/pages.ts';

const root = join(import.meta.dirname, '..');
const short = (...parts: (string | Buffer)[]) => parts.reduce((h, p) => h.update(p), createHash('sha256')).digest('hex').slice(0, 10);

type Env = Record<string, string | undefined>;

/** Where errors are reported and visits counted. Empty unless configured. */
export interface Monitoring {
  sentry?: { /** The envelope address, with the DSN's public key as Sentry wants it. */ url: string; release: string };
  posthog?: { url: string; key: string };
}

/** What the build of our own website needs besides the pages an installation has: website.ts makes it. */
export interface Website {
  /** The backend's address, or ''. */
  backend: string;
  monitoring: Monitoring;
  /** The full legal texts are on, so the footer leads to the report page. */
  legal: boolean;
  /** The pictures: where each is, what it is called on the site, and what the whole set is known by. */
  pictures: { from: string; file: string; sha256: string }[];
  /** The page bodies, once the folder of the pictures and the address for agents are known. */
  parts(pictures: string, address: string): WebsiteParts;
  /** Files beside the pages: the docs as Markdown, the list for agents, where to report a security problem, and what search engines read. */
  files(address: string): { file: string; text: string | Buffer }[];
  /** What stands in the head of a page that search engines may list, or undefined: then it says noindex. */
  listed(page: PageMeta): string | undefined;
}

/** Our own website's part of the build. The open source copy of this repository is without it, so its name is no import a compiler looks up. */
async function loadWebsite(env: Env, version: string): Promise<Website> {
  const file = join(import.meta.dirname, 'website.ts');
  if (!existsSync(file)) throw new Error('Only the pages of an installation can be built here: npm run build:installed. The Model Me website is not part of this copy.');
  const { website } = (await import(pathToFileURL(file).href)) as { website: (env: Env, version: string) => Website };
  return website(env, version);
}

export interface BuildResult {
  dist: string;
  /** True when a backend address was supplied, so the start page is open. */
  account: boolean;
  monitoring: Monitoring;
  shared: Shared;
}

export interface BuildOptions {
  out?: string;
  env?: Env;
  /**
   * The pages an installation serves itself, at its own address: the library, sign-in, start,
   * connect and approve, and nothing else. No homepage and no pictures of it, no legal pages, and no monitoring whatever is configured.
   */
  installed?: boolean;
}

export async function build(options: BuildOptions = {}): Promise<BuildResult> {
  const { installed = false } = options;
  const dist = join(root, options.out ?? (installed ? '../pages' : 'dist'));
  const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  // An installation's pages take no setting: whatever this machine has set is not for them.
  const website = installed ? undefined : await loadWebsite(options.env ?? process.env, version);
  const account = !website || website.backend !== '';
  const monitors = website?.monitoring ?? {};
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(join(dist, 'assets'), { recursive: true });

  // The font goes out with the installation, and its licence with it.
  if (installed) cpSync(join(root, 'assets/fonts/DM-Sans-OFL.txt'), join(dist, 'DM-Sans-OFL.txt'));
  // The supplied logo files. One copy gets a pixel size so a canvas can draw it; the file in assets/brand is never edited.
  const logo = readFileSync(join(root, 'assets/brand/Model-Me-Logo-Black.svg'), 'utf8');
  const mark = readFileSync(join(root, 'assets/brand/Model-Me-Mark-Black.svg'));
  const logoCanvas = logo.replace('<svg ', '<svg width="803" height="107" ');
  const brand = `/assets/brand-${short(logoCanvas, mark)}/`;
  mkdirSync(join(dist, brand), { recursive: true });
  writeFileSync(join(dist, brand, 'logo-canvas.svg'), logoCanvas);
  writeFileSync(join(dist, brand, 'Model-Me-Mark-Black.svg'), mark);

  // The study pictures, byte for byte, in a folder named after their hashes.
  let study = '';
  if (website) {
    study = `/assets/study-${short(...website.pictures.map((picture) => picture.sha256))}/`;
    mkdirSync(join(dist, study), { recursive: true });
    for (const { from, file } of website.pictures) cpSync(from, join(dist, study, file));
  }

  const app = join(dist, 'assets/app');
  // The pricing page waits for its script before it paints. Bundled by itself, that script stays one file: what it shares
  // with another page's would be a second one to wait for.
  const scripts = await Promise.all(
    (installed ? [['start'], ['library']] : [['home', 'start'], ['pricing'], ['docs'], ['plan'], ['library']]).map((names) =>
      bundle({
        entryPoints: names.map((name) => join(root, `src/client/${name}.ts`)),
        outdir: app,
        entryNames: '[name]-[hash]',
        chunkNames: '[name]-[hash]',
        bundle: true,
        splitting: true,
        format: 'esm',
        target: 'es2022',
        minify: true,
        legalComments: 'none',
        logLevel: 'warning',
        metafile: true,
        define: { __STUDY__: JSON.stringify(study), __LOGO__: JSON.stringify(`${brand}logo-canvas.svg`) },
      }),
    ),
  );
  const styles = await bundle({
    entryPoints: { site: join(root, `src/styles/${installed ? 'installed' : 'site'}.css`), library: join(root, 'src/styles/library.css') },
    outdir: app,
    entryNames: '[name]-[hash]',
    assetNames: '[name]-[hash]',
    loader: { '.woff2': 'file' },
    bundle: true,
    minify: true,
    logLevel: 'warning',
    metafile: true,
  });
  const { sentry, posthog } = monitors;
  /** Bundled apart from the pages' own scripts, so those stay byte for byte what they are without monitoring. */
  const monitor = async (name: 'errors' | 'visits', define: Record<string, string>) => {
    const { metafile } = await bundle({ entryPoints: [join(root, `src/client/${name}.ts`)], outdir: app, entryNames: '[name]-[hash]', bundle: true, format: 'esm', target: 'es2022', minify: true, legalComments: 'none', logLevel: 'warning', metafile: true, define });
    return `/assets/app/${basename(Object.keys(metafile.outputs)[0])}`;
  };
  const errors = sentry ? await monitor('errors', { __SENTRY__: JSON.stringify(sentry) }) : '';
  const visits = posthog ? await monitor('visits', { __POSTHOG__: JSON.stringify(posthog) }) : '';
  const loader = async (define: { errors: string; visits: string }) => {
    if (!define.errors && !define.visits) return '';
    const { outputFiles } = await bundle({ entryPoints: [join(root, 'src/client/loader.ts')], write: false, bundle: true, external: ['/assets/*'], format: 'esm', target: 'es2022', minify: true, logLevel: 'warning', define: { __ERRORS__: JSON.stringify(define.errors), __VISITS__: JSON.stringify(define.visits) } });
    // Braces keep its names out of the page's global scope.
    return `<script>{${outputFiles[0].text.trim()}}</script>\n`;
  };
  const loaders = { counted: await loader({ errors, visits }), uncounted: await loader({ errors, visits: '' }) };

  const outputs = [...scripts, styles].flatMap(({ metafile }) => Object.entries(metafile.outputs));
  const built = (pick: (path: string, entry?: string) => boolean) => {
    const hit = outputs.find(([path, info]) => pick(path, info.entryPoint));
    if (!hit) throw new Error('a built file is missing');
    return `/assets/app/${basename(hit[0])}`;
  };
  const shared: Shared = {
    css: built((path, entry) => path.endsWith('.css') && !entry?.endsWith('library.css')),
    libraryCss: built((_, entry) => !!entry?.endsWith('src/styles/library.css')),
    font: built((path) => path.endsWith('.woff2')),
    icon: `${brand}Model-Me-Mark-Black.svg`,
    logo,
    scripts: {
      home: installed ? '' : built((_, entry) => !!entry?.endsWith('src/client/home.ts')),
      start: built((_, entry) => !!entry?.endsWith('src/client/start.ts')),
      pricing: installed ? '' : built((_, entry) => !!entry?.endsWith('src/client/pricing.ts')),
      docs: installed ? '' : built((_, entry) => !!entry?.endsWith('src/client/docs.ts')),
      plan: installed ? '' : built((_, entry) => !!entry?.endsWith('src/client/plan.ts')),
      library: built((_, entry) => !!entry?.endsWith('src/client/library.ts')),
    },
    account,
    loaders,
    report: website?.legal ?? false,
  };

  const write = (file: string, text: string | Buffer) => {
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    writeFileSync(join(dist, file), text);
  };
  // What an agent is given: the backend's own address and /mcp, as the backend makes it from its PUBLIC_URL.
  const address = website?.backend ? `${website.backend}/mcp` : '';
  for (const page of website ? pages({ errors: !!sentry, visits: !!posthog }, website.parts(study, address), address, shared.icon) : installedPages(shared.icon)) write(page.file, document(page, shared, website?.listed(page)));
  for (const { file, text } of website?.files(address) ?? []) write(file, text);
  // Sanity: the entry page exists and is not empty.
  if (readFileSync(join(dist, installed ? 'start.html' : 'index.html'), 'utf8').length < 2000) throw new Error('the first page looks empty');
  return { dist, account, monitoring: monitors, shared };
}

if (import.meta.main) {
  const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : undefined;
  const installed = process.argv.includes('--installed');
  const result = await build({ out, installed });
  const files = readdirSync(result.dist, { recursive: true }).length;
  if (installed) console.log(`Built ${relative(root, result.dist)}/ (${files} entries): the pages an installation serves itself.`);
  else console.log(`Built ${relative(root, result.dist)}/ (${files} entries). Start page: ${result.account ? 'open, forwarding account routes to the backend in MODEL_ME_BACKEND_URL' : 'closed, because MODEL_ME_BACKEND_URL is not set'}. Error reports: ${result.monitoring.sentry ? 'on' : 'off'}. Visit counts: ${result.monitoring.posthog ? 'on' : 'off'}.`);
}
