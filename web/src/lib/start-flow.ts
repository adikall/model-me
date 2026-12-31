/** The rules of the start and sign-in pages, kept apart from the DOM so they can be tested on their own. */
import type { Activity, Agent, Session } from './account.ts';

export const SUGGESTED_WORKSPACE = 'My characters';
export const SUGGESTED_AGENT = 'My agent';
export const EXAMPLE_REQUEST = 'Save these photos as Mina.';
/** The backend accepts names of 1 to 80 characters after trimming. */
export const NAME_LIMIT = 80;
/** Shown beside the code field: the backend's own way to get a setup code. */
export const SETUP_COMMAND = 'docker compose exec app node dist/cli/setup-code.js';

export type Step = 'workspace' | 'agent' | 'wait';
export const STEPS: Step[] = ['workspace', 'agent', 'wait'];

/** Where someone lands: signed out goes to the sign-in page, signed in with a workspace goes straight to it. */
export function landing(session: Session): 'login' | 'workspace' | 'home' {
  if (!session.signedIn) return 'login';
  return session.workspaces.length ? 'home' : 'workspace';
}

/** done / now / todo for each of the three steps, given the one in progress. */
export function stepStates(current: Step): Record<Step, 'done' | 'now' | 'todo'> {
  const at = STEPS.indexOf(current);
  return Object.fromEntries(STEPS.map((step, i) => [step, i < at ? 'done' : i === at ? 'now' : 'todo'])) as Record<Step, 'done' | 'now' | 'todo'>;
}

/** A name as it will be sent, or the reason it cannot be. */
export function cleanName(raw: string, what: string): { value: string } | { problem: string } {
  const value = raw.trim().replace(/\s+/g, ' ');
  if (!value) return { problem: `Give ${what} a name.` };
  if (value.length > NAME_LIMIT) return { problem: `Keep the name to ${NAME_LIMIT} characters or fewer.` };
  return { value };
}

export type Connection = 'waiting' | 'connected' | 'saved';
/**
 * What is honestly known about a new agent. It is connected once the server has seen it.
 * A file counts as its first save only if the workspace gained a reference after the agent
 * was made, so an older library does not make a new agent look finished. For one that came
 * `back` only the number counts: files may well have been saved since it was made.
 */
export function connection(agent: Agent | undefined, activity: Activity | undefined, referencesBefore: number, back = false): Connection {
  if (!agent || agent.revokedAt || !agent.lastSeenAt) return 'waiting';
  if (!activity) return 'connected';
  const savedSince = !back && activity.lastSavedAt !== null && Date.parse(activity.lastSavedAt) >= Date.parse(agent.createdAt);
  return activity.referenceCount > referencesBefore || (activity.referenceCount > 0 && savedSince) ? 'saved' : 'connected';
}

/**
 * The agent that connected by signing in since this page began to look, if there is one. `known`
 * is the list as it was then. The same program connecting again keeps its place in the list, so
 * one from before counts once it has been seen again.
 */
export function newcomer(agents: Agent[], known: Agent[]): Agent | undefined {
  const live = agents.filter((agent) => agent.connectedBy === 'sign_in' && !agent.revokedAt);
  const before = (agent: Agent) => known.find((k) => k.agentId === agent.agentId);
  return live.findLast((agent) => !before(agent)) ?? live.findLast((agent) => agent.lastSeenAt !== null && agent.lastSeenAt !== before(agent)?.lastSeenAt);
}

/** The short message someone pastes to their agent. The address is shown exactly as the backend gave it. */
export function agentMessage(mcpUrl: string, key: string): string {
  return ['Connect to Model Me, my character library, as an MCP server.', `Server address: ${mcpUrl}`, `Key: ${key}`, 'Send the key as a bearer token in the Authorization header.', 'Keep the key private. Tell me when you are connected.'].join('\n');
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export function activityLine(activity: Activity): string {
  if (!activity.referenceCount && !activity.characterCount) return 'Nothing saved yet.';
  return `${plural(activity.characterCount, 'character', 'characters')}, ${plural(activity.referenceCount, 'reference', 'references')}`;
}

export function ago(iso: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (Number.isNaN(seconds)) return '';
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${plural(Math.floor(seconds / 60), 'minute', 'minutes')} ago`;
  if (seconds < 86400) return `${plural(Math.floor(seconds / 3600), 'hour', 'hours')} ago`;
  return `${plural(Math.floor(seconds / 86400), 'day', 'days')} ago`;
}
export function agentLine(agent: Agent, now: number): string {
  if (agent.revokedAt) return `Disconnected ${ago(agent.revokedAt, now)}.${agent.connectedBy === 'key' ? ' Its key no longer works.' : ''}`;
  if (agent.lastSeenAt) return `Connected. Last seen ${ago(agent.lastSeenAt, now)}.`;
  return 'Not connected yet.';
}

/**
 * Repeats `run` while it is wanted. It never overlaps two runs, and it stops when told to,
 * so nothing is asked of the server while the tab is hidden or once the wait is over.
 */
export function createPoller(run: () => Promise<void>, every: number, timers: { set: (fn: () => void, ms: number) => unknown; clear: (id: unknown) => void } = { set: (fn, ms) => setTimeout(fn, ms), clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>) }) {
  let timer: unknown;
  let active = false;
  let generation = 0;
  const loop = async (mine: number) => {
    await run().catch(() => undefined);
    if (active && mine === generation) timer = timers.set(() => void loop(mine), every);
  };
  return {
    get active() {
      return active;
    },
    start() {
      if (active) return;
      active = true;
      generation += 1;
      void loop(generation);
    },
    stop() {
      active = false;
      generation += 1;
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
  };
}
