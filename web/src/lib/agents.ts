/**
 * Connecting an agent by signing in: what to do in the agents people use, and the rules of the
 * page that asks. Kept apart from the DOM so they can be tested on their own.
 *
 * The steps were checked against each maker's own documentation on 2026-12-25; the pull request
 * of AGE-156 lists the pages. ADDRESS stands for this installation's address.
 */
import type { AgentRequest } from './account.ts';

export const ADDRESS = 'ADDRESS';
/** What the agent calls this server. */
const SERVER = 'model-me';

export interface Way {
  name: string;
  /** Plain steps. One with `code` shows it below, with a button to copy it. */
  steps: { text: string; code?: string }[];
  /** True when the maker's own servers connect, so an address inside this computer cannot work. */
  hosted?: boolean;
}
export const WAYS: Way[] = [
  {
    name: 'Claude Code',
    steps: [
      { text: 'Run this in a terminal.', code: `claude mcp add --transport http --scope user ${SERVER} ${ADDRESS}` },
      { text: 'Then this one. It opens your browser.', code: `claude mcp login ${SERVER}` },
    ],
  },
  {
    name: 'Codex',
    steps: [
      { text: 'Run this in a terminal.', code: `codex mcp add ${SERVER} --url ${ADDRESS}` },
      { text: 'If your browser didn’t open by itself, run this too.', code: `codex mcp login ${SERVER}` },
    ],
  },
  {
    name: 'Cursor',
    steps: [
      { text: 'Put this in the file .cursor/mcp.json in your home folder. If the file has servers in it already, add only the model-me line to them.', code: `{\n  "mcpServers": {\n    "${SERVER}": { "url": "${ADDRESS}" }\n  }\n}` },
      { text: 'Open Customize in the sidebar, find model-me and sign in.' },
    ],
  },
  {
    name: 'VS Code',
    steps: [
      { text: 'Open the Command Palette, run “MCP: Add Server” and choose HTTP.' },
      { text: 'Paste the address, and name the server model-me.' },
      { text: 'Choose Global. Your browser opens when the server is first used.' },
    ],
  },
  {
    name: 'Claude',
    hosted: true,
    steps: [{ text: 'Open Customize, then Connectors. Press Add, then “Add custom connector”.' }, { text: 'Paste the address and press Continue, then Add.' }, { text: 'Press Connect. Your browser asks you to allow it.' }],
  },
  {
    name: 'ChatGPT',
    hosted: true,
    steps: [
      { text: 'On the web, open Plugins, press the plus and choose “Add custom MCP server”. Your plan or workspace has to allow this.' },
      { text: 'Give it a name, paste the address and choose OAuth.' },
      { text: 'Choose “Create as a plugin”, allow it in your browser, then install the plugin.' },
    ],
  },
];

/** The message for any other agent. It carries nothing secret. */
export function signInMessage(address: string): string {
  return ['Connect to Model Me, my character library. It is a remote MCP server.', `Server address: ${address}`, 'It needs no key. Add the server and start its sign-in: I will press Allow in my browser.', 'Tell me when you are connected.'].join('\n');
}

/** Whether an address can be reached from outside this computer. */
export const isPublic = (address: string): boolean => URL.canParse(address) && new URL(address).protocol === 'https:';

/** Where the answer goes, in words. The name of the agent is its own claim; this is not. */
export function destination({ returnsTo }: Pick<AgentRequest, 'returnsTo'>): string {
  if (returnsTo.kind === 'computer') return 'A program on this computer';
  return returnsTo.kind === 'web' ? (returnsTo.name ?? '') : `The app on this device that opens “${returnsTo.name ?? ''}” links`;
}

/** The signed query a page was opened with, as the backend wants it back: without `error`, which is ours. */
export function requestIn(search: string): string {
  if (!new URLSearchParams(search).has('sig')) return '';
  return search
    .replace(/^\?/, '')
    .split('&')
    .filter((part) => part !== '' && !/^error(?:=|$)/.test(part))
    .join('&');
}

/** Whether the agent wants its person to sign in now, even if they are signed in. */
export function wantsSignIn(request: string): boolean {
  const query = new URLSearchParams(request);
  return query.has('max_age') || /(?:^| )(?:login|select_account)(?: |$)/.test(query.get('prompt') ?? '');
}

const SCRIPTS = /^(?:javascript|data|vbscript|blob|file|about|filesystem|view-source):$/;
/** Where the browser may go with the answer: a page of ours that asks on, or the agent's own address. Never a script. */
export function isAnswerAddress(url: string): boolean {
  if (/^\/(?:login|connect)\?/.test(url)) return true;
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  if (protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  return !SCRIPTS.test(protocol);
}

/** Why the page cannot ask, from the code in its address (contract, account.agentRequestErrors). */
const REASONS = new Map<string, string>([
  ['unknown_agent', 'We couldn’t check which agent this is. Go back to your agent and connect again.'],
  ['invalid_request', 'Your agent’s request wasn’t complete, so nothing was allowed. Go back to your agent and connect again.'],
  ['too_many_tries', 'Too many tries. Wait a minute, then connect again from your agent.'],
  ['unavailable', 'We couldn’t finish that. Wait a moment, then connect again from your agent.'],
]);
export function reasonIn(search: string): string {
  return REASONS.get(new URLSearchParams(search).get('error') ?? '') ?? 'There is nothing to allow here. Start from your agent: it opens this page when it connects.';
}
