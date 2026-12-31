/**
 * The library page. The canvas fills the window and is drawn by ../client/board; everything here floats on it. The script
 * fills in what is open. What has to stand before the first picture stands in this markup already.
 */
import { NAME_LIMIT } from '../lib/start-flow.ts';
import { copyIcon } from './pieces.ts';

const icon = (path: string, size = 18) => `<svg viewBox="0 0 24 24" aria-hidden="true" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${path}</svg>`;
const CROSS = icon('<path d="M6 6l12 12M18 6 6 18"/>');
const DOWN = icon('<path d="m6 9 6 6 6-6"/>', 16);
const UP = icon('<path d="M12 16V5m-5 5 5-5 5 5M5 19h14"/>');

/** `mark` is the address of our mark. `website` is false for the pages an installation serves itself. `report`: there is a page that says how to report something. */
export const library = (mark: string, website: boolean, report = false): string => `<main class="library" data-library>
<h1 class="vh" data-title>Your library</h1>
<div class="canvas" data-canvas></div>

<div class="float at-name">
<button type="button" class="what" popovertarget="places" data-what><img src="${mark}" alt="Model Me" width="31" height="18"><span data-name>All files</span>${DOWN}</button>
<div id="places" class="list" popover aria-label="What to open">
<div data-places></div>
<button type="button" class="line" data-new-project>New project</button>
<form data-project-form hidden novalidate><label class="vh" for="project-name">Name of the project</label><input id="project-name" type="text" maxlength="${NAME_LIMIT}" autocomplete="off" placeholder="Name"><button type="submit">Save</button><p class="wrong" role="alert"></p></form>
<div data-libraries></div>
</div>
</div>

<div class="float at-tools">
<label class="search"><span class="vh">Search</span>${icon('<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>')}<input type="search" data-find placeholder="Search" autocomplete="off" spellcheck="false" enterkeyhint="search"></label>
<button type="button" class="black" data-upload>${UP}<span>Upload</span></button>
<button type="button" class="square" popovertarget="more" aria-label="Menu">${icon('<path d="M5 12h.01M12 12h.01M19 12h.01"/>', 22)}</button>
<div id="more" class="list" popover aria-label="Menu"><a class="line" href="/start" data-to-agents>Agents and account</a><a class="line" href="/account" data-to-account hidden>Account</a><a class="line" data-to-plan hidden></a>${website ? '<a class="line" href="/docs">Docs</a>' : ''}${report ? '<a class="line" href="/report">Report</a>' : ''}<button type="button" class="line" data-sign-out>Sign out</button></div>
</div>
<input type="file" data-files multiple hidden>

<p class="notice" role="status" data-notice hidden></p>
<div class="empty" data-empty hidden></div>

<p class="vh" role="status" data-heard></p>
<div class="foot">
<div class="said" role="status" data-said hidden><span></span><button type="button" data-undo>Undo</button></div>
<ul class="sending" data-sending aria-label="Files that were not uploaded" hidden></ul>
<p class="uploading" data-uploading hidden></p>
<div class="float at-sort" data-sorts role="group" aria-label="Sort by" hidden><span>Sort by</span></div>
<div class="float at-picked" data-picked role="group" aria-label="Chosen files" hidden>
<b data-count></b>
<button type="button" data-copy-names>${copyIcon}<span>Copy names</span></button>
<button type="button" data-to-project>Add to project</button>
<button type="button" data-to-area>Move to</button>
<button type="button" class="red" data-delete>Delete</button>
<button type="button" class="square" aria-label="Choose nothing" data-unpick>${CROSS}</button>
</div>
</div>
<div class="float at-zoom" role="group" aria-label="Zoom"><button type="button" class="square" aria-label="Zoom out" data-zoom="out">${icon('<path d="M5 12h14"/>')}</button><button type="button" class="square" aria-label="Zoom in" data-zoom="in">${icon('<path d="M12 5v14M5 12h14"/>')}</button><button type="button" data-zoom="fit">Fit</button></div>

<p class="oldest quiet" data-oldest></p>

<div id="choices" class="list" popover data-choices></div>
<section class="close-up" data-close-up role="dialog" aria-modal="true" hidden><div class="picture" data-picture></div><button type="button" class="square cross" aria-label="Close" data-close>${CROSS}</button><div class="facts" data-facts></div></section>
<dialog class="ask" data-ask aria-labelledby="ask-title"><h2 id="ask-title"></h2><div data-ask-more></div><div class="answers"><button type="button" class="line-button" data-keep>Keep</button><button type="button" class="red-button" data-yes>Delete for good</button></div></dialog>
<noscript><p class="notice">This page needs JavaScript to show your library.</p></noscript>
</main>`;
