import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Activity, Agent, Session } from '../../src/lib/account.ts';
import { activityLine, agentLine, agentMessage, ago, cleanName, connection, createPoller, EXAMPLE_REQUEST, landing, newcomer, stepStates, SUGGESTED_WORKSPACE } from '../../src/lib/start-flow.ts';

const T0 = Date.parse('2026-12-23T10:00:00Z');
const agent = (over: Partial<Agent> = {}): Agent => ({ agentId: 'ag_1', name: 'My agent', createdAt: new Date(T0).toISOString(), lastSeenAt: null, revokedAt: null, connectedBy: 'key', ...over });
const activity = (over: Partial<Activity> = {}): Activity => ({ characterCount: 0, referenceCount: 0, lastSavedAt: null, ...over });
const later = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

const session: Session = { signedIn: true, workspaces: [], signInWith: ['google', 'github'], firstTime: false, email: 'a@example.test', agentAddress: null };
test('landing: signed out goes to the sign-in page, a new account names a workspace, a returning one goes home', () => {
  assert.equal(landing({ ...session, signedIn: false }), 'login');
  assert.equal(landing(session), 'workspace');
  assert.equal(landing({ ...session, workspaces: [{ workspaceId: 'ws_1', name: 'My characters' }] }), 'home');
});

test('step states', () => {
  assert.deepEqual(stepStates('workspace'), { workspace: 'now', agent: 'todo', wait: 'todo' });
  assert.deepEqual(stepStates('agent'), { workspace: 'done', agent: 'now', wait: 'todo' });
});

test('names are trimmed and checked before anything is sent', () => {
  assert.deepEqual(cleanName('  My   characters ', 'the workspace'), { value: 'My characters' });
  assert.ok('problem' in cleanName('   ', 'the workspace'));
  assert.ok('problem' in cleanName('x'.repeat(81), 'the agent'));
  assert.ok('value' in cleanName('x'.repeat(80), 'the agent'));
  assert.equal(SUGGESTED_WORKSPACE, 'My characters');
  assert.equal(EXAMPLE_REQUEST, 'Save these photos as Mina.');
});

test('connection is only what the server has seen', () => {
  assert.equal(connection(undefined, undefined, 0), 'waiting');
  assert.equal(connection(agent(), activity(), 0), 'waiting');
  assert.equal(connection(agent({ lastSeenAt: later(1) }), activity(), 0), 'connected');
  assert.equal(connection(agent({ lastSeenAt: later(1) }), undefined, 0), 'connected');
  assert.equal(connection(agent({ lastSeenAt: later(1) }), activity({ characterCount: 1, referenceCount: 3, lastSavedAt: later(2) }), 0), 'saved');
  assert.equal(connection(agent({ lastSeenAt: later(1), revokedAt: later(2) }), activity({ referenceCount: 3, lastSavedAt: later(2) }), 0), 'waiting');
});

test('an older library does not make a new agent look finished', () => {
  const old = activity({ characterCount: 4, referenceCount: 12, lastSavedAt: later(-600) });
  assert.equal(connection(agent(), old, 12), 'waiting', 'files exist but the agent has not connected');
  assert.equal(connection(agent({ lastSeenAt: later(1) }), old, 12), 'connected');
  assert.equal(connection(agent({ lastSeenAt: later(1) }), { ...old, referenceCount: 13, lastSavedAt: later(3) }, 12), 'saved');
});

test('a newcomer is an agent that signed in since the page began to look, and nobody else', () => {
  const old = agent({ agentId: 'ag_0', connectedBy: 'sign_in' });
  const withKey = agent({ agentId: 'ag_1' });
  const ended = agent({ agentId: 'ag_2', connectedBy: 'sign_in', revokedAt: later(1) });
  const here = agent({ agentId: 'ag_3', connectedBy: 'sign_in' });
  assert.equal(newcomer([old, withKey, ended], [old]), undefined);
  assert.equal(newcomer([old, withKey, ended, here], [old]), here);
});

test('an agent that was there before counts when it has been seen again since, unless it is disconnected', () => {
  const [unseen, seen, withKey] = [agent({ agentId: 'ag_0', connectedBy: 'sign_in' }), agent({ agentId: 'ag_1', connectedBy: 'sign_in', lastSeenAt: later(1) }), agent({ agentId: 'ag_2', lastSeenAt: later(1) })];
  const known = [unseen, seen, withKey];
  assert.equal(newcomer(known, known), undefined);
  const again = { ...seen, lastSeenAt: later(5) };
  assert.equal(newcomer([unseen, again, withKey], known), again);
  const first = { ...unseen, lastSeenAt: later(5) };
  assert.equal(newcomer([first, seen, withKey], known), first, 'allowed earlier, and here for the first time now');
  assert.equal(newcomer([unseen, { ...again, revokedAt: later(6) }, withKey], known), undefined, 'disconnected');
  assert.equal(newcomer([unseen, seen, { ...withKey, lastSeenAt: later(5) }], known), undefined, 'one with a key does not sign in');
  const fresh = agent({ agentId: 'ag_3', connectedBy: 'sign_in' });
  assert.equal(newcomer([again, fresh], known), fresh, 'a new one comes first');
});

test('files from before do not make an agent that came back look finished', () => {
  const back = agent({ lastSeenAt: later(9) });
  const files = activity({ referenceCount: 3, lastSavedAt: later(2) });
  assert.equal(connection(back, files, 3, true), 'connected');
  assert.equal(connection(back, { ...files, referenceCount: 4, lastSavedAt: later(9) }, 3, true), 'saved');
});

test('the message for the agent carries the address exactly as given, and the key', () => {
  const text = agentMessage('https://library.example/mcp?x=1', 'mmk_abc');
  assert.ok(text.includes('Server address: https://library.example/mcp?x=1\n'));
  assert.ok(text.includes('Key: mmk_abc\n'));
  assert.ok(!/cast|subject/i.test(text));
});

test('plain lines for the workspace view', () => {
  assert.equal(activityLine(activity()), 'Nothing saved yet.');
  assert.equal(activityLine(activity({ characterCount: 1, referenceCount: 3 })), '1 character, 3 references');
  assert.equal(activityLine(activity({ characterCount: 2, referenceCount: 1 })), '2 characters, 1 reference');
  assert.equal(ago(later(0), T0 + 20_000), 'just now');
  assert.equal(ago(later(0), T0 + 5 * 60_000), '5 minutes ago');
  assert.equal(ago(later(0), T0 + 3 * 3600_000), '3 hours ago');
  assert.equal(agentLine(agent(), T0), 'Not connected yet.');
  assert.match(agentLine(agent({ lastSeenAt: later(0) }), T0 + 60_000), /^Connected\. Last seen 1 minute ago\.$/);
  assert.match(agentLine(agent({ lastSeenAt: later(0), revokedAt: later(1) }), T0 + 60_000), /^Disconnected .* Its key no longer works\.$/);
  assert.match(agentLine(agent({ connectedBy: 'sign_in', revokedAt: later(1) }), T0 + 60_000), /^Disconnected just now\.$/);
});

test('the poller repeats without overlapping and stops when told', async () => {
  const pending: (() => void)[] = [];
  let runs = 0;
  let release!: () => void;
  const poller = createPoller(
    () => {
      runs += 1;
      return new Promise<void>((resolve) => (release = resolve));
    },
    2500,
    { set: (fn) => pending.push(fn), clear: () => pending.splice(0) },
  );
  poller.start();
  poller.start();
  assert.equal(runs, 1, 'starting twice runs once');
  assert.equal(pending.length, 0, 'nothing is scheduled while a run is in flight');
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.length, 1);
  pending.shift()!();
  assert.equal(runs, 2);
  poller.stop();
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(pending.length, 0, 'a run that ends after stop schedules nothing');
  assert.equal(poller.active, false);
});
