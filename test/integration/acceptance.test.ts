import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { runAcceptance } from '../acceptance/flow.ts';
import { startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';

let service: TestService;
/** Every address this process opened a connection to, from the moment the service started. */
const destinations = new Set<string>();
// eslint-disable-next-line @typescript-eslint/unbound-method -- kept only to be called with its socket and to be put back
const connect = net.Socket.prototype.connect;

before(async () => {
  // The service runs in this process, so this sees every connection it makes: the session
  // library, the database driver, anything. Loopback is the database and the test's own calls.
  net.Socket.prototype.connect = function patched(this: net.Socket, ...args: unknown[]) {
    const [first] = args;
    const options: unknown = Array.isArray(first) ? first[0] : first;
    const named = typeof options === 'object' && options !== null ? (options as { host?: string; path?: string }) : undefined;
    destinations.add(named ? (named.host ?? named.path ?? 'localhost') : typeof args[1] === 'string' ? args[1] : 'localhost');
    return (connect as (...inner: unknown[]) => net.Socket).apply(this, args);
  };
  service = await startTestService();
});
after(async () => {
  await service.stop();
  net.Socket.prototype.connect = connect;
});

test('the first usable private library: owner setup, two agents, real files, isolation and revocation', async () => {
  const lines: string[] = [];
  try {
    await runAcceptance({ baseUrl: service.baseUrl, setupCommand: service.setupCommand, log: (line) => lines.push(line) });
  } finally {
    if (process.env.ACCEPTANCE_TRANSCRIPT) process.stdout.write(`${lines.join('\n')}\n`);
  }
});

test('during all of that the service called nothing but its own database: no telemetry, no vendor, no outbound request', () => {
  assert.ok(destinations.size > 0, 'connections were observed');
  assert.deepEqual([...destinations].filter((host) => !['127.0.0.1', 'localhost', '::1'].includes(host)), []);
});

test('and its log holds none of what the owner and the agents supplied: no code, key, address, password, name, description, tag or file name', () => {
  const log = service.logs.join('');
  for (const event of ['"route":"/v1/account/setup"', '"route":"/api/auth/sign-in/email"', '"route":"/v1/agents"', '"operation":"reference_save"', '"route":"/v1/files/once/:address"', '"operation":"library_search"']) {
    assert.ok(log.includes(event), `the log does record that ${event} happened`);
  }
  assert.doesNotMatch(log, /mmk_|[0-9A-Z]{5}(-[0-9A-Z]{5}){3}|session_token|cookie/i, 'no key, setup code or session');
  assert.doesNotMatch(log, /acceptance@|example\.test|lanterns|the password/i, 'no email address and no password, the right one or a wrong one');
  assert.doesNotMatch(log, /mina|studio|wilhelm|saver|finder|outsider|rooftop|cream|dusk|portrait|profile|english|french|shoulder/i, 'no name, description or tag');
  assert.doesNotMatch(log, /face\.jpg|side\.png|clip\.mp4|voice\.wav|still\.webp|mh_[A-Za-z0-9_-]{24}|\/tmp\/|blobs/, 'no file name, handle or path');
});
