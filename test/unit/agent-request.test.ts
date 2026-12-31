import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentName, isReturnAddress, programOf, returnsTo } from '../../src/auth/agent-request.ts';

test('a name is one short line of visible text, and never empty', () => {
  assert.equal(agentName('Claude Code'), 'Claude Code');
  assert.equal(agentName('  a\n\tb\u0000c \u202egpj.\u200b  '), 'a b c gpj.');
  assert.equal(agentName('<b>x</b>'), '<b>x</b>', 'what it contains is for the page to show as text');
  assert.equal(agentName('x'.repeat(500)).length, 80);
  assert.equal(agentName(`${'x'.repeat(79)}😀`), 'x'.repeat(79), 'no half characters');
  for (const nothing of [null, '', ' \n ', '\u200b']) assert.equal(agentName(nothing), 'Unnamed agent');
});

test('where the answer goes is told from the address alone', () => {
  assert.deepEqual(returnsTo('https://claude.ai/api/mcp/auth_callback'), { kind: 'web', name: 'claude.ai' });
  assert.deepEqual(returnsTo('https://localhost.evil.example:8443/cb'), { kind: 'web', name: 'localhost.evil.example:8443' });
  assert.deepEqual(returnsTo('https://claude.ai@evil.example/cb'), { kind: 'web', name: 'evil.example' });
  for (const here of ['http://127.0.0.1:43110/cb', 'http://localhost/cb', 'http://[::1]:9/cb']) assert.deepEqual(returnsTo(here), { kind: 'computer', name: null });
  assert.deepEqual(returnsTo('cursor://anysphere.cursor-mcp/oauth/callback'), { kind: 'app', name: 'cursor' });
  // A name in another script is shown as what it is.
  assert.equal(returnsTo('https://сlaude.ai/cb').name, 'xn--laude-0ye.ai');
});

test('no address that runs a script or opens a file is one to send a browser to', () => {
  for (const good of ['https://claude.ai/cb', 'http://127.0.0.1:1/cb', 'com.example.app:/cb']) assert.ok(isReturnAddress(good), good);
  for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'vbscript:x', 'blob:https://x/1', 'file:///etc/passwd', 'about:blank', 'view-source:https://x', '/connect', '']) assert.ok(!isReturnAddress(bad), bad);
});

test('the same program is told again, another one is not', () => {
  const registered = (name: string, ...redirectUris: string[]) => programOf({ clientId: Math.random().toString(), name, redirectUris, byDocument: false });
  const codex = registered('Codex', 'http://127.0.0.1:1000/cb');
  assert.equal(registered('Codex', 'http://127.0.0.1:2000/cb'), codex);
  assert.notEqual(registered('Codex', 'http://127.0.0.1:1000/other'), codex);
  assert.notEqual(registered('Codex', 'https://evil.example/cb'), codex);
  assert.notEqual(registered('Cursor', 'http://127.0.0.1:1000/cb'), codex);
  assert.notEqual(registered('Web', 'https://a.example:1/cb'), registered('Web', 'https://a.example:2/cb'), 'on the web a port is another place');
  const document = (clientId: string, name: string) => programOf({ clientId, name, redirectUris: [], byDocument: true });
  assert.equal(document('https://a.example/c.json', 'A'), document('https://a.example/c.json', 'renamed'));
  assert.notEqual(document('https://a.example/c.json', 'A'), document('https://b.example/c.json', 'A'));
  assert.match(codex, /^registered:[0-9a-f]{64}$/);
});
