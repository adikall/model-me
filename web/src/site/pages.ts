import type { Provider } from '../lib/account.ts';
import { WAYS } from '../lib/agents.ts';
import { PASSWORD_MAX, PASSWORD_MIN } from '../lib/password.ts';
import { PROVIDER_NAMES } from '../lib/sign-in.ts';
import { EXAMPLE_REQUEST, NAME_LIMIT, SETUP_COMMAND, SUGGESTED_AGENT, SUGGESTED_WORKSPACE } from '../lib/start-flow.ts';
import type { PageMeta } from './layout.ts';
import { boardPath } from '../lib/library/server.ts';
import { library } from './library.ts';
import { copyCodeButton, copyIcon, escape, plus } from './pieces.ts';

const description = 'Give your AI agent a private library of photos, videos, and voice clips for all your characters.';

const copyButton = (what: string, text: string) => `<button class="btn small ghost" type="button" data-copy="${what}">${copyIcon}&nbsp;<span>${text}</span></button>`;
/** Copies what is in the box it stands in. */
const copyCode = `<div class="row">${copyCodeButton}</div>`;
/** What to do in each agent. The script puts the installation's address in. */
const ways = () =>
  WAYS.map(
    ({ name, steps, hosted }) => `<details name="way" data-way="${name}"${hosted ? ' data-hosted' : ''}><summary>${name}${plus}</summary><ol>${steps
      .map(({ text, code }) => `<li>${text}${code ? `<div class="paste"><pre data-code="${escape(code)}"></pre>${copyCode}</div>` : ''}</li>`)
      .join('')}</ol></details>`,
  ).join('\n');

/** In a new tab, because this page keeps waiting for the agent. Only our own website has the help page. */
const STUCK = '<p class="hint"><a href="/docs/help#connecting" target="_blank">What to do when it doesn’t connect<span class="vh"> (opens in a new tab)</span></a></p>';

/** The start page. One calm page; the script shows one part at a time. */
function start(website: boolean, open?: WebsiteParts['open']): string {
  return `<section class="wrap start" data-start>
<div>
<h1>Connect your agent.</h1>
<p class="lead">Give your agent a private library for your characters. It takes a few minutes, and your agent does the rest.</p>
${website ? `<p class="preview">${open?.start ?? 'This is a private preview.'}</p>\n` : ''}</div>
<div class="panel">
<div class="who" data-who hidden><p data-signed-in-as hidden>Signed in as <b data-email></b></p><a class="link" href="/account" data-account-link hidden>Account</a><button class="link" type="button" data-sign-out>Sign out</button></div>
<p class="banner" role="alert" data-banner></p>
<p class="hint" data-view="loading" role="status">Checking whether you’re signed in…</p>
<noscript><p class="banner">This page needs JavaScript to set up your library.</p></noscript>

${
    website
      ? `<div data-view="closed" hidden>
<h2 class="closed-title">Setup isn’t open yet.</h2>
<p class="hint">This site isn’t connected to a Model Me server yet, so there is nothing to sign in to.</p>
<p class="row"><a class="btn ghost" href="/">Back to the homepage</a></p>
</div>

`
      : ''
  }<ol class="steps4" data-view="setup" hidden>
<li data-step="workspace"><span class="n" aria-hidden="true">1</span><div>
<h2 id="step-workspace">Name a workspace</h2>
<p class="sum" data-sum="workspace"></p>
<form class="body" data-form="workspace" novalidate aria-labelledby="step-workspace">
<div class="field"><label for="workspace-name">Workspace name</label><input id="workspace-name" type="text" autocomplete="off" maxlength="${NAME_LIMIT}" value="${SUGGESTED_WORKSPACE}" aria-describedby="workspace-hint workspace-error" required></div>
<p class="hint" id="workspace-hint">A workspace is one private library. Most people start with one and add another for each client.</p>
<p class="error" id="workspace-error" role="alert"></p>
<div class="row"><button class="btn" type="submit">Create workspace</button></div>
</form>
</div></li>

<li data-step="agent"><span class="n" aria-hidden="true">2</span><div>
<h2 id="step-agent">Connect your agent</h2>
<p class="sum" data-sum="agent"></p>
<div class="body">
<p class="hint">You can also <a href="/library">open your library</a> and upload files yourself. A connected agent finds the new ones and labels them when you ask it to.</p>
<div data-connect hidden class="body flush" tabindex="-1" aria-label="Your library’s address">
<p>Give your agent this address. It opens your browser, you press Allow, and it’s connected. There is no key to copy and nothing to install.</p>
<div><p class="label" id="label-address">Address</p><div class="secret"><code data-address aria-labelledby="label-address"></code>${copyButton('address', 'Copy address')}</div></div>
<p class="hint" data-which hidden>When your browser asks, choose the workspace <b data-which-name></b>.</p>
<div class="ways"><p class="label">What to do in your agent</p>
${ways()}
<details name="way" data-way="other"><summary>Any other agent${plus}</summary><p>Paste this message to it.</p><div class="paste"><pre data-sign-in-message></pre><div class="row">${copyButton('sign-in-message', 'Copy message')}</div></div></details>
</div>
<p class="hint" data-local hidden>Claude and ChatGPT connect from their makers’ servers, so they can’t reach an address on this computer.</p>
${website ? `${STUCK}\n` : ''}<p class="hint" role="status" data-copied-address></p>
<div class="row"><button class="btn" type="button" data-connect-done>I’ve added it. Continue</button><button class="link" type="button" data-cancel-agent hidden>Cancel</button></div>
<button class="link start-key" type="button" data-use-key>My agent runs where there is no browser. Use a key</button>
</div>
<form data-form="agent" novalidate aria-labelledby="step-agent" class="body flush">
<div class="field"><label for="agent-name">Agent name</label><input id="agent-name" type="text" autocomplete="off" maxlength="${NAME_LIMIT}" value="${SUGGESTED_AGENT}" aria-describedby="agent-hint agent-error" required></div>
<p class="hint" id="agent-hint">Any name that tells you which agent this is. Each agent gets its own key, so you can cut one off without touching the others.</p>
<p class="error" id="agent-error" role="alert"></p>
<div class="row"><button class="btn" type="submit">Create a key for this agent</button><button class="link" type="button" data-cancel-key hidden>Cancel</button></div>
</form>
<div data-key hidden class="body flush" tabindex="-1" aria-label="Your agent’s server address and key">
<p class="warn">Copy the key now. It won’t be shown again.</p>
<div><p class="label" id="label-url">Server address</p><div class="secret"><code data-mcp-url aria-labelledby="label-url"></code><button class="btn small ghost" type="button" data-copy="url">${copyIcon}&nbsp;<span>Copy address</span></button></div></div>
<div><p class="label" id="label-key">Key</p><div class="secret"><code data-agent-key aria-labelledby="label-key"></code><button class="btn small ghost" type="button" data-copy="key">${copyIcon}&nbsp;<span>Copy key</span></button></div></div>
<div><p class="label" id="label-msg">Or paste this message to your agent</p><div class="paste"><pre data-agent-message aria-labelledby="label-msg"></pre><div class="row"><button class="btn small" type="button" data-copy="message">${copyIcon}&nbsp;<span>Copy message</span></button></div></div></div>
<p class="hint" role="status" data-copied></p>
<div class="row"><button class="btn" type="button" data-key-saved>I’ve copied the key. Continue</button></div>
</div>
</div>
</div></li>

<li data-step="wait"><span class="n" aria-hidden="true">3</span><div>
<h2 id="step-wait">Wait for your agent</h2>
<p class="sum"></p>
<div class="body">
<ul class="states" data-states aria-label="Connection progress">
<li data-state="waiting">Waiting for your agent to connect</li>
<li data-state="connected">Agent connected</li>
<li data-state="saved">First file saved</li>
</ul>
<p class="vh" role="status" aria-live="polite" data-wait-status></p>
<p class="hint" data-wait-hint></p>
<div class="try"><b>Try asking your agent</b>“${EXAMPLE_REQUEST}”</div>
<div class="row"><button class="btn ghost" type="button" data-go-home>Go to your workspace</button></div>
${website ? STUCK : ''}
</div>
</div></li>
</ol>

<div data-view="home" hidden>
<div class="ws-head" data-needs-workspace><div><h2 data-ws-name tabindex="-1"></h2><p class="counts" data-ws-counts></p></div>
<div class="field" data-ws-switch hidden><label for="ws-pick">Workspace</label><select id="ws-pick"></select></div></div>
<h3 class="vh" data-needs-workspace>Agents</h3>
<ul class="agents" data-agents data-needs-workspace></ul>
<p class="empty" data-no-agents hidden>No agents yet.</p>
<div class="row ws-actions"><button class="btn" type="button" data-retry hidden>Try again</button><a class="btn" href="/library" data-library-link data-needs-workspace>Open your library</a><button class="btn ghost" type="button" data-connect-another data-needs-workspace>Connect another agent</button><button class="btn ghost" type="button" data-new-workspace data-needs-workspace>Add a workspace</button></div>
<section class="account" aria-labelledby="methods-title" data-methods-part hidden>
<h3 id="methods-title">Sign-in methods</h3>
<ul class="methods" data-methods aria-labelledby="methods-title"></ul>
<form class="change" data-change method="post" novalidate hidden aria-label="Change your password">
<input type="text" autocomplete="username" data-change-for hidden>
${passwordField('current-password', 'Current password', 'current-password')}
${passwordField('changed-password', 'New password', 'new-password', LONG)}
<p class="hint">Every other browser is signed out. Your agents stay connected.</p>
<div class="row"><button class="btn small" type="submit">Change password</button><button class="btn small ghost" type="button" data-change-cancel>Cancel</button></div>
</form>
<p class="hint" data-methods-hint></p>
<p class="hint" role="status" data-account-status></p>
</section>
</div>
</div>
</section>`;
}

// The companies' own marks, as they publish them: the G in its four colours, the GitHub mark in black.
const googleG = '<svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
const gitHubMark = '<svg viewBox="0 0 16 16" width="20" height="20" aria-hidden="true"><path fill="#000" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>';
const providerButton = (provider: Provider, mark: string) =>
  `<button class="provider" type="button" data-provider="${provider}" aria-disabled="false" aria-busy="false">${mark}<span>Continue with ${PROVIDER_NAMES[provider]}</span><i aria-hidden="true"></i></button>`;

/** A password field with its button to show what was typed, and its error. */
const passwordField = (id: string, label: string, autocomplete: 'current-password' | 'new-password', hint = '') =>
  `<div class="field"><label for="${id}">${label}</label><div class="reveal"><input id="${id}" type="password" autocomplete="${autocomplete}" autocapitalize="off" autocorrect="off" spellcheck="false" ${autocomplete === 'new-password' ? `minlength="${PASSWORD_MIN}" passwordrules="minlength: ${PASSWORD_MIN}; maxlength: ${PASSWORD_MAX};" ` : ''}aria-describedby="${hint ? `${id}-hint ` : ''}${id}-error" required><button type="button" data-reveal aria-controls="${id}"><span>Show</span><span class="vh"> ${label.toLowerCase()}</span></button></div>${hint ? `<p class="hint" id="${id}-hint">${hint}</p>` : ''}<p class="error" id="${id}-error" role="alert"></p></div>`;
const emailField = (id: string) =>
  `<div class="field"><label for="${id}">Email address</label><input id="${id}" type="email" inputmode="email" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="${id}-error" required><p class="error" id="${id}-error" role="alert"></p></div>`;
const LONG = `At least ${PASSWORD_MIN} characters. A few words in a row work well.`;

/** What only our own website says: that it is a preview, its terms, and the way to its homepage. */
const PREVIEW = `<p class="fine" data-preview>Private preview. Invited addresses only.</p>
<p class="fine" data-preview>By continuing you agree to the <a href="/terms">Terms</a> and the <a href="/privacy">Privacy Policy</a>.</p>`;
const closed = (nothing: string) => `
<div data-view="closed" hidden>
<h2>Setup isn’t open yet.</h2>
<p class="hint">This site isn’t connected to a Model Me server yet, so there is nothing to ${nothing}.</p>
<a class="btn ghost" href="/">Back to the homepage</a>
</div>
`;

/** The sign-in page. The script shows the parts that fit this installation. */
function login(website: boolean): string {
  return `<section class="login" data-login>
<h1>Sign in to Model Me</h1>
<p class="hint" data-for-agent hidden>An agent asked to use your library. Sign in first, then you decide.</p>
<p class="banner" role="alert" data-banner></p>
<p class="hint" role="status" data-done></p>
<p class="hint" data-view="loading" role="status">One moment…</p>
<noscript><p class="banner">This page needs JavaScript to sign you in.</p></noscript>

<div data-view="providers" hidden>
${providerButton('google', googleG)}
${providerButton('github', gitHubMark)}
<button class="link" type="button" data-set-up hidden>Set up an email address and password</button>
<p class="vh" role="status" data-status></p>
${website ? PREVIEW : ''}
<p class="fine" data-agree hidden></p>
</div>

<div data-view="blocked" hidden>
<p>Nobody can sign in to it, and its agents can’t use it. What is in it is still there.</p>
<p>To ask why, or for a copy of your data, write to <span data-support>whoever runs this Model Me</span> from the address you sign in with.</p>
<button class="btn ghost" type="button" data-not-blocked>Use another account</button>
</div>

<form data-view="password" method="post" novalidate hidden>
${emailField('email')}
${passwordField('password', 'Password', 'current-password')}
<button class="btn" type="submit">Sign in</button>
<button class="link" type="button" data-forgot>Forgot your password?</button>
</form>

<form data-view="code" method="post" novalidate hidden>
<p class="hint">Run this on the machine that runs Model Me, then open the link it prints.</p>
<div class="paste"><pre>${SETUP_COMMAND.replace(/\S+$/, '<span>$&</span>')}</pre>${copyCode}</div>
<p class="hint" role="status" data-copied-command></p>
<div class="field"><label for="setup-code">If the link opens on another machine, paste it here</label><input id="setup-code" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-describedby="code-hint setup-code-error" required></div>
<p class="hint" id="code-hint">The link or only its code. It works once and lasts 15 minutes.</p>
<p class="error" id="setup-code-error" role="alert"></p>
<button class="btn" type="submit">Continue</button>
<button class="link" type="button" data-back hidden>Back to signing in</button>
</form>

<form data-view="account" method="post" novalidate hidden>
${emailField('new-email')}
${passwordField('new-password', 'Password', 'new-password', LONG)}
<button class="btn" type="submit">Create account</button>
</form>

<form data-view="reset" method="post" novalidate hidden>
${passwordField('reset-password', 'New password', 'new-password', LONG)}
<p class="hint">This signs you out in every browser. Your agents stay connected.</p>
<button class="btn" type="submit">Set new password</button>
</form>

<div data-view="retry" hidden><button class="btn" type="button" data-retry>Try again</button></div>
${website ? closed('sign in to') : ''}</section>`;
}

/** The page an agent opens in the browser. The script fills in who asks and for what. */
function connect(website: boolean): string {
  return `<section class="login connect" data-connect-page>
<h1 tabindex="-1">Connect an agent</h1>
<p class="banner" role="alert" data-banner></p>
<p class="hint" data-view="loading" role="status">One moment…</p>
<noscript><p class="banner">This page needs JavaScript to connect your agent.</p></noscript>

<div data-view="ask" hidden>
<dl>
<div><dt>Your answer goes to</dt><dd data-to></dd></div>
<div data-identified><dt>Identified by</dt><dd data-identified-by></dd></div>
<div data-one-workspace><dt>Workspace</dt><dd><span data-workspace></span><span class="hint" data-first-workspace hidden>Your first one. It is made when you press Allow.</span></dd></div>
</dl>
<div class="field" data-several-workspaces hidden><label for="connect-workspace">Workspace</label><select id="connect-workspace" aria-describedby="connect-workspace-error"></select><p class="error" id="connect-workspace-error" role="alert"></p></div>
<fieldset data-access><legend>What it may do in this workspace</legend>
<label><input type="radio" name="access" id="access-save" checked><span>Find and read characters and files, save new ones and change them. It has to ask you before anything is deleted</span></label>
<label><input type="radio" name="access" id="access-read"><span>Only find and read them</span></label>
</fieldset>
<p data-read-only hidden>It may find and read characters and files in this workspace, and change nothing.</p>
<p class="hint">It can’t see your other workspaces or manage your account. You can disconnect it at any time.</p>
<p class="caution">An agent can call itself anything. Allow it only if you just asked it to connect.</p>
<div class="answers"><button class="btn ghost" type="button" data-cancel>Cancel</button><button class="btn" type="button" data-allow>Allow</button></div>
<p class="fine as">Signed in as <b data-email></b><button class="link" type="button" data-other-account>Use another account</button></p>
</div>

<div data-view="end" hidden><p class="hint" data-end role="status"></p><a class="btn ghost" data-home href="/library">Go to your library</a></div>
<div data-view="retry" hidden><button class="btn" type="button" data-retry>Try again</button></div>
${website ? closed('connect to') : ''}</section>`;
}

/** The page an agent's link opens when it asks to delete something. The script fills in what, and by whom. */
function approve(website: boolean): string {
  const group = (name: string, title: string) => `<div data-group="${name}"><h2>${title}<span data-count></span></h2><ul></ul></div>`;
  return `<section class="login connect approve" data-approve-page>
<h1 tabindex="-1">Delete these for good?</h1>
<p class="banner" role="alert" data-banner></p>
<p class="hint" data-view="loading" role="status">One moment…</p>
<noscript><p class="banner">This page needs JavaScript to show what your agent wants to delete.</p></noscript>

<div data-view="ask" hidden>
<dl>
<div><dt>Asked by</dt><dd data-agent></dd></div>
<div><dt>Workspace</dt><dd data-workspace></dd></div>
</dl>
${group('characters', 'Characters')}
${group('scenes', 'Shoots')}
${group('changes', 'What else changes')}
${group('files', 'Files')}
<div class="decide"><p class="caution">There is no undo.</p>
<div class="answers"><button class="btn ghost" type="button" data-keep>Keep everything</button><button class="btn danger" type="button" data-delete>Delete for good</button></div></div>
<p class="fine as">Signed in as <b data-email></b><button class="link" type="button" data-other-account>Use another account</button></p>
</div>

<div data-view="end" hidden><p class="hint" data-end role="status"></p><a class="btn ghost" href="/library">Go to your library</a><p class="fine as" data-elsewhere hidden><button class="link" type="button" data-other-account>Use another account</button></p></div>
<div data-view="retry" hidden><button class="btn" type="button" data-retry>Try again</button></div>
${website ? closed('decide') : ''}</section>`;
}

/** The person's own page: what there is, a copy of it, and the end of it. The script fills in everything that has a name. */
function account(website: boolean, backups = false): string {
  return `<section class="login connect approve mine" data-account-page>
<h1 tabindex="-1">Your account</h1>
<p class="banner" role="alert" data-banner></p>
<p class="hint" data-view="loading" role="status">One moment…</p>
<noscript><p class="banner">This page needs JavaScript to show your account.</p></noscript>

<div data-view="account" hidden>
<dl>
<div><dt>Signed in as</dt><dd data-email></dd></div>
<div><dt>Sign-in methods</dt><dd data-methods></dd></div>
</dl>
<p class="hint">You change these, and connect or disconnect agents, under <a href="/start">Agents and sign-in</a>. Your files are <a href="/library">in your library</a>.</p>
<div data-plan hidden><h2>Plan</h2><p><a class="link" data-plan-link></a></p></div>
<div data-workspaces-part><h2>Workspaces</h2><ul data-workspaces></ul></div>
<div class="closing"><h2>Close your account</h2>
<p>Deletes every workspace with all its files, disconnects your agents and removes your address. First you see what goes: workspaces, characters, shoots, projects and agents by name, up to 200 characters, shoots and projects each for a workspace, and files as a number and a size.</p>
<div><button class="btn small ghost" type="button" data-close-account>Close account…</button></div></div>
</div>

<div data-view="ask" hidden>
<dl><div><dt>Account</dt><dd data-for></dd></div></dl>
<div data-going></div>
<div data-account-goes><h2>Your account</h2><ul><li>Your address, your sign-in methods and what you agreed to</li><li>You’re signed out in every browser</li></ul></div>
<div data-plan-goes hidden><h2 data-plan-goes-title></h2><ul data-plan-goes-lines></ul></div>
<div data-copies-first><p>If you want to keep any of this, get a copy first. A copy can’t be put back into Model Me.</p><ul data-copies></ul></div>
<div data-again hidden><h2>Sign in again to close it</h2><p class="hint">Closing an account needs a sign-in from the last ten minutes. You come back to this page, and nothing is deleted by signing in.</p>
${providerButton('google', googleG).replace('Continue with', 'Sign in with')}
${providerButton('github', gitHubMark).replace('Continue with', 'Sign in with')}
<form data-again-password method="post" novalidate hidden><input type="text" autocomplete="username" data-again-for hidden>${passwordField('again-password', 'Password', 'current-password')}<button class="btn" type="submit">Sign in again</button></form></div>
<div class="decide"><p class="caution">This is permanent. There is no undo.</p>
<div class="answers"><button class="btn ghost" type="button" data-keep>Keep everything</button><button class="btn danger" type="button" data-delete>Delete for good</button></div></div>
</div>

<div data-view="off" hidden>
<h2>This page isn’t available here.</h2>
<p>Deleting a workspace and closing an account aren’t switched on in this Model Me. If you want either, write to <span data-support>whoever runs it</span>.</p>
<a class="btn ghost" href="/library">Go to your library</a>
</div>

<div data-view="end" hidden><p class="hint" data-end role="status"></p>${backups ? '<p class="hint">What was deleted leaves our backups as they are replaced by newer ones.</p>' : ''}<a class="btn ghost" data-back href="/account">Back to your account</a></div>
<div data-view="retry" hidden><button class="btn" type="button" data-retry>Try again</button></div>
${website ? closed('manage an account on') : ''}</section>`;
}

const doc = (title: string, lead: string, body: string) => `<article class="wrap doc"><h1>${title}</h1><p class="lead">${lead}</p>${body}</article>`;

const NO_ANALYTICS = '<li>It has no analytics, no advertising and no tracking of any kind.</li>';
const VISITS =
  '<li>It has no advertising, and it does not follow you to other sites.</li>' +
  '<li>It counts visits with PostHog, on the homepage, this page and the terms page only. It counts which of the three pages was opened, the name of the site you came from, the campaign words in the link (utm_source, utm_medium and utm_campaign), and whether a start button was used.</li>' +
  '<li>To count a visitor only once a day, PostHog turns this site’s name, your browser’s name and version, and your internet address into a code that changes every day. The code is kept with the visit. The browser details and the address are not.</li>';
const ERRORS =
  '<li>When something on this site breaks, on any page, it tells Sentry. The report says what kind of error it was, where in this site’s own code it happened, on which page, when, and in which version of the site.</li>' +
  '<li>Your browser sends that report itself, so Sentry can see your internet address and your browser’s name and version as it arrives. The report tells Sentry not to add the address, but Sentry still looks up a rough place, such as your city, and your network’s name from it and adds those to the report.</li>';
const NEVER = '<li>Never sent to either: what you type, your email address, your agents’ keys, names, files, the words of an error message, or a full web address.</li>';

/**
 * What the Model Me server sends, in the words of decision 0012. The build cannot see that server's settings, but the one this
 * site belongs to reports to both, so it is said wherever the site has a server.
 */
export const SERVER = `<h2>Our server</h2>
<ul><li>The server counts with PostHog how it is used. For each call an agent makes: when it was, which tool it was, whether it worked or which kind of error it got, whether it was a repeat or found nothing, how long it took, and by which of the two ways it came, MCP or plain HTTP.</li><li>For each file: whether it is a picture, a video or sound, whether the transfer worked, and for an upload its rough size. For a download also whether the same or another agent had saved it, and roughly how long ago.</li><li>It also counts signing in, making a workspace, connecting or disconnecting an agent, and, at most once a minute for each agent, that an agent reached the limit on calls. Workspaces and agents are in all this only as codes that nobody else can trace back.</li><li>When something breaks, the server tells Sentry what kind of fault it was, where in our code, in which tool, when, and in which version, with a random number for the request.</li><li>Never sent to either: names, descriptions, labels, search words, file names, files, your email address, keys, internet addresses, or the words of an error message.</li></ul>
`;

/** What the website does, for exactly the services this build was given. */
export function website({ errors, visits }: Monitored): string {
  const never = errors && visits ? NEVER : errors ? NEVER.replace('to either', 'to Sentry') : visits ? NEVER.replace('to either', 'to PostHog') : '';
  return `${visits ? VISITS : NO_ANALYTICS}${errors ? ERRORS : ''}${never}`;
}

/** Which services the build was given. */
export interface Monitored {
  errors: boolean;
  visits: boolean;
}

const LIBRARY = { file: 'library.html', title: 'Your library · Model Me', description: 'Everything you and your agents saved, on one board.', script: 'library', fetches: boardPath() } as const;

/**
 * What an installation serves itself (README, Community): the six pages somebody needs to use
 * it, from the same source as the website, without anything that is only true for the website.
 */
export function installedPages(mark: string): PageMeta[] {
  return [
    { ...LIBRARY, body: library(mark, false) },
    { file: 'start.html', title: 'Start · Model Me', description: 'Name a workspace and connect your agent.', body: start(false), script: 'start', bare: true },
    { file: 'login.html', title: 'Sign in to Model Me', description: 'Sign in to Model Me.', body: login(false), script: 'start', bare: true },
    { file: 'connect.html', title: 'Connect an agent · Model Me', description: 'Choose whether an agent may use your library.', body: connect(false), script: 'start', bare: true },
    { file: 'approve.html', title: 'Delete for good? · Model Me', description: 'Decide what an agent may delete.', body: approve(false), script: 'start', bare: true },
    { file: 'account.html', title: 'Your account · Model Me', description: 'Your workspaces, a copy of them, and closing your account.', body: account(false), script: 'start', bare: true },
  ];
}

/**
 * What only our own website is made of. It is handed in by scripts/website.ts and never imported here, because the
 * open source copy of this repository has this file and not those (docs/wiki/decisions/0030-open-source-release.md).
 */
export interface WebsiteParts {
  /** The words for the day anybody may sign up. Without them the pages speak of the private preview. */
  open?: { start: string; startDescription: string; loginDescription: string; pricingDescription: string } | undefined;
  /** Backups of our own run on the server, so the page that closes an account says that they go later. */
  backups: boolean;
  home: string;
  pricing: string;
  /** The plan of an account on our own service. Nothing leads to it where there are no plans. */
  plan: string;
  docs: PageMeta[];
  /** The full terms, privacy policy and report page, in place of the two short ones below. Empty until a build setting asks for them. */
  legal: PageMeta[];
}

/** `address` is what an agent is given, or '' when the build has no backend. `mark` is where our mark is. */
export function pages(monitored: Monitored, parts: WebsiteParts, address: string, mark = ''): PageMeta[] {
  const all: PageMeta[] = [
    { file: 'index.html', title: 'Model Me: character memory for agents', description, body: parts.home, script: 'home', counted: true, home: true },
    { file: 'pricing.html', title: 'Pricing · Model Me', description: parts.open?.pricingDescription ?? 'One planned price for all your characters: $276 billed once a year, or $29 billed every month. Today it’s a free private preview, by invitation.', body: parts.pricing, script: 'pricing', waits: true },
    { file: 'start.html', title: 'Start · Model Me', description: parts.open?.startDescription ?? 'Set up Model Me: name a workspace and connect your agent. Private preview.', body: start(true, parts.open), script: 'start' },
    { ...LIBRARY, body: library(mark, true, parts.legal.some(({ file }) => file === 'report.html')) },
    { file: 'login.html', title: 'Sign in to Model Me', description: parts.open?.loginDescription ?? 'Sign in to Model Me. Private preview, invited addresses only.', body: login(true), script: 'start', bare: true },
    { file: 'connect.html', title: 'Connect an agent · Model Me', description: 'Choose whether an agent may use your library.', body: connect(true), script: 'start', bare: true },
    { file: 'approve.html', title: 'Delete for good? · Model Me', description: 'Decide what an agent may delete.', body: approve(true), script: 'start', bare: true },
    { file: 'account.html', title: 'Your account · Model Me', description: 'Your workspaces, a copy of them, and closing your account.', body: account(true, parts.backups), script: 'start', bare: true },
    { file: 'plan.html', title: 'Plan and storage · Model Me', description: 'Your plan, your next charge and your storage.', body: parts.plan, script: 'plan', bare: true },
    {
      file: 'privacy.html',
      counted: true,
      title: 'Privacy · Model Me',
      description: 'What this preview of Model Me does with your information.',
      body: doc(
        'Privacy',
        'This is a private preview. The full privacy policy is not published yet. This page says plainly what this site does today.',
        `<h2>This website</h2>
<ul>${website(monitored)}<li>It loads nothing from other companies’ servers: no fonts, scripts or pictures.</li><li>The homepage sets no cookies and stores nothing in your browser.</li></ul>
${address ? SERVER : ''}<h2>Signing in</h2>
<ul><li>When you sign in with Google or GitHub, we receive your name, your email address and your account number there, and keep those to know who you are.</li><li>We get no password, and no access to your mail, files or code. They also send access tokens and a link to your picture. We do not keep either.</li><li>Signing in sets one cookie that keeps you signed in. While you are at Google or GitHub, a second one for a few minutes makes sure it is you who comes back. Scripts on this site cannot read them.</li></ul>
<h2>Your agents</h2>
<ul><li>Your agents’ keys are never put in a web address, saved in your browser or sent to anyone but the Model Me server.</li><li>An agent’s key is shown once. After that this site cannot show it again.</li><li>When an agent connects by signing in, we keep the name and the addresses it gives for itself, which workspace you let it use, what you allowed, and when it was last here. To check who it is, our server may read the page the agent names.</li><li>That agent gets a pass that lasts eight hours and one that renews it. We keep the one that renews it as a code it cannot be read back from. After a renewal we keep an encrypted copy of the answer for less than two hours, so that an agent that asks twice gets the same one. Disconnecting the agent ends both, and removes your permission.</li><li>To move a file, an agent can get a web address that works for one file, once, within ten minutes. To take out your whole library, it gets such an address for each part of it. We keep these addresses only as such codes too.</li></ul>
<h2>Your library</h2>
<ul><li>Each workspace is private and separate from every other.</li><li>Your photos, videos and voice clips are never used to train AI.</li><li>You can look at your files on this website while you are signed in. They come from our server through Vercel, which runs the website, and we tell it to keep none of them. What you upload goes straight to our server.</li><li>Your browser keeps small copies of the pictures you looked at. After a day it checks with us before it shows one again, and signing out clears them.</li><li>You can delete files on your library page. An agent cannot delete anything by itself. It gives you a link to a page of ours that shows what would go, and only your press there deletes it. Until you decide, for about a day, we keep which files, characters and shoots it asked about, but not their names.</li><li>When your agent sends a file to another service, that service’s own rules apply.</li></ul>
<h2>The pictures on this site</h2>
<p>The people, places and clips shown on the homepage and the pricing page are Higgsfield material, used with permission. The character names are made up.</p>`,
      ),
    },
    {
      file: 'terms.html',
      counted: true,
      title: 'Terms · Model Me',
      description: 'The terms that apply to this preview of Model Me.',
      body: doc(
        'Terms',
        'This is a private preview. The full terms of service are not published yet. This page says plainly what applies today.',
        `<h2>The preview</h2>
<ul><li>The preview is by invitation. You sign in with Google or GitHub, with the address you were invited with.</li><li>It is free. There is no card form on this site, and this version takes no payment.</li><li>The prices on the homepage and the pricing page describe the planned paid plan. Nothing on this site starts a trial that turns into a charge.</li><li>A preview can change or pause. Keep your own copies of files that matter to you.</li></ul>
<h2>Your part</h2>
<ul><li>Only save photos, videos and voices you have permission to use.</li><li>Allow only agents you asked to connect yourself.</li><li>Keep your agents’ keys private. Disconnect an agent if someone else may have seen its key.</li></ul>
<h2>What Model Me does not do</h2>
<p>Model Me stores and finds your files. It does not generate pictures, video or voice, and it does not recognise faces. Your agent and the tools it uses do the making.</p>`,
      ),
    },
    ...parts.docs,
    {
      file: '404.html',
      title: 'Page not found · Model Me',
      description: 'This page does not exist.',
      body: doc('Page not found', 'There is nothing at this address.', '<p class="row" style="margin-top:28px"><a class="btn" href="/">Back to the homepage</a></p>'),
    },
  ];
  const replaced = new Set(parts.legal.map((page) => page.file));
  return [...all.filter((page) => !replaced.has(page.file)), ...parts.legal];
}
