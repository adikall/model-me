export interface PageMeta {
  /** Output file in dist, e.g. "start.html". Served without the extension. */
  file: string;
  title: string;
  description: string;
  body: string;
  /** Which built script this page loads, if any. */
  script?: 'home' | 'start' | 'pricing' | 'docs' | 'plan' | 'library';
  /** Where the same page is as Markdown, if it is. */
  markdown?: string;
  /** The first view depends on the script, so the browser waits for it before it paints. Only for a very small one. */
  waits?: boolean;
  /** One of the public pages whose visits may be counted. Never the start page, which shows codes and keys. */
  counted?: boolean;
  /** The homepage's footer also has the button that pauses the motion. */
  home?: boolean;
  /** Leaves out header and footer: only the logo stands above the page's own content. */
  bare?: boolean;
  /**
   * The library: the whole window is its own, with its own styles. `fetches` is what the page needs besides its script; the
   * browser asks for both as soon as it has read the head.
   */
  fetches?: string;
}

/** Files and facts the build hands to every page. All addresses are absolute and carry a content hash. */
export interface Shared {
  css: string;
  font: string;
  icon: string;
  /** The supplied logo file's text. */
  logo: string;
  scripts: { home: string; start: string; pricing: string; docs: string; plan: string; library: string };
  /** The library page's own styles, in place of the site's. */
  libraryCss: string;
  /** True when the build was given a backend address. */
  account: boolean;
  /** The script that loads monitoring later, for counted pages and for the others. Empty when not configured. */
  loaders: { counted: string; uncounted: string };
  /** There is a page that says how to report something, so the footer leads to it. */
  report: boolean;
}

/** The supplied logo, inlined as on the approved page. The file itself is never edited. */
export const inlineLogo = (svg: string) => svg.replace(/<\?xml.*?\?>/, '').replace('<svg ', '<svg role="img" aria-label="Model Me" ').trim();

/**
 * The top bar. It is not the approved page's: the owner asked for a new one on 2026-12-25. Its three rules and its looks
 * are in ../styles/bar.css, and what follows the reader is in ../client/bar.ts.
 */
function header(logo: string, page: PageMeta['script']): string {
  const home = page === 'home';
  const at = home ? '' : '/';
  // The section a link marks is named apart from its address: the homepage marks Pricing, which leads to a page of its own.
  const links = [
    { section: 'how', href: `${at}#how`, text: 'How it works' },
    { section: 'who', href: `${at}#who`, text: 'What you can build' },
    { section: 'pricing', href: '/pricing', text: 'Pricing' },
    { section: 'questions', href: `${at}#questions`, text: 'Questions' },
  ];
  // On its own page, Pricing is the current link from the first frame to the last.
  const link = ({ section, href }: (typeof links)[number]) => `<a href="${href}" data-section="${section}"${section === page ? ' aria-current="page"' : ''}`;
  const row = links.map((one) => `${link(one)}>${one.text}</a>`).join('');
  const lines = links.map((one, i) => `${link(one)} style="--i:${i}"><span>${one.text}</span></a>`).join('');
  // Only someone who is signed in stays on the start page: no Sign in there and no start button.
  const signedIn = page === 'start';
  // The homepage and the pricing page open beside a black button of their own, so the bar's begins as an outline.
  const enter = signedIn ? '' : `<a class="signin" href="/start">Sign in</a><a class="btn" href="/start"${home || page === 'pricing' ? ' data-beside' : ''}>Start for $0</a>`;
  const last = signedIn ? '' : `<p class="signin"><a href="/start" style="--i:${links.length}"><span>Sign in</span></a></p>`;
  return `<header><div class="wrap"><a href="${home ? '#top' : '/'}" aria-label="Model Me, home">${logo}</a><nav aria-label="Main">${row}</nav>${enter}<button type="button" popovertarget="menu"><span>Menu</span><span>Close</span></button></div>
<nav id="menu" popover aria-label="Main">${lines}${last}</nav></header>`;
}

function footer(logo: string, home: boolean, report: boolean): string {
  const at = home ? '' : '/';
  const pause = home ? '<button type="button" data-pause class="fine"></button>' : '';
  return `<footer><div class="wrap">${logo}<a href="${at}#how">How it works</a><a href="/pricing">Pricing</a><a href="${at}#questions">Questions</a><a href="/docs">Docs</a><a href="/security">Security</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a>${report ? '<a href="/report">Report</a>' : ''}${pause}</div></footer>`;
}

/** `listed` is what a page that search engines may list has in place of `noindex`. Only our own website's build has any. */
export function document({ title, description, body, script, waits = false, counted = false, home = false, bare = false, markdown, fetches }: PageMeta, shared: Shared, listed?: string): string {
  const logo = inlineLogo(shared.logo);
  return `<!doctype html>
<html lang="en" data-account="${shared.account ? 'open' : 'closed'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${listed ?? '<meta name="robots" content="noindex">'}
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="icon" href="${shared.icon}" type="image/svg+xml">
${markdown ? `<link rel="alternate" href="${markdown}" type="text/markdown">\n` : ''}<link rel="preload" href="${shared.font}" as="font" type="font/woff2" crossorigin>
${fetches ? `<link rel="preload" href="${fetches}" as="fetch" crossorigin>\n` : ''}<link rel="stylesheet" href="${fetches ? shared.libraryCss : shared.css}">
${counted ? shared.loaders.counted : shared.loaders.uncounted}${script ? `<script type="module"${waits ? ' blocking="render"' : ''} src="${shared.scripts[script]}"></script>\n` : ''}</head>
<body>
${fetches ? body : `${bare ? `<a class="lone-logo" href="/" aria-label="Model Me, home">${logo}</a>` : header(logo, script)}
<main id="top">

${body}
</main>
${bare ? '' : `${footer(logo, home, shared.report)}\n`}`}</body>
</html>
`;
}
