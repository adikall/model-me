import { createHash } from 'node:crypto';

/** An agent program as it introduced itself. Every word of it is its own claim, except `clientId`. */
export interface AgentProgram {
  clientId: string;
  name: string | null;
  redirectUris: string[];
  /** True when `clientId` is a web address and the description was read from there. */
  byDocument: boolean;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const UNNAMED = 'Unnamed agent';
const NAME_LIMIT = 80;

/** A name fit to be shown: one line, nothing invisible or that turns the writing direction, at most 80 characters. */
export function agentName(claimed: string | null): string {
  const name = (claimed ?? '').toWellFormed().replace(/[\s\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return name.slice(0, NAME_LIMIT).replace(/[\uD800-\uDBFF]$/, '').trim() || UNNAMED;
}

/**
 * Where the answer goes: the host of a web address, this computer, or an app by its own
 * scheme. It is what a person can go by, because any program can call itself anything.
 */
export function returnsTo(redirectUri: string): { kind: 'web' | 'computer' | 'app'; name: string | null } {
  const url = new URL(redirectUri);
  if (LOOPBACK.has(url.hostname)) return { kind: 'computer', name: null };
  if (url.protocol === 'https:' || url.protocol === 'http:') return { kind: 'web', name: url.host };
  return { kind: 'app', name: url.protocol.slice(0, -1) };
}

/** Whether a browser may be sent to this address: never one that runs a script or reads this computer. */
export function isReturnAddress(address: string): boolean {
  return URL.canParse(address) && !/^(?:javascript|data|vbscript|blob|file|about|filesystem|view-source):$/i.test(new URL(address).protocol);
}

/**
 * Which program this is, so that connecting it again finds the same row. A program with an
 * address of its own is that address. A registered one gets a new id every time it registers,
 * so it is told by its name and where it takes the answer; a program on somebody's computer
 * listens on another port each time, so ports do not count there.
 */
export function programOf(program: AgentProgram): string {
  if (program.byDocument) return `document:${hash(program.clientId)}`;
  const addresses = program.redirectUris.map((address) => {
    const url = new URL(address);
    if (LOOPBACK.has(url.hostname)) url.port = '';
    return url.href;
  });
  return `registered:${hash(JSON.stringify([agentName(program.name), [...new Set(addresses)].sort()]))}`;
}

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
