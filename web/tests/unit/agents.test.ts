import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ADDRESS, destination, isAnswerAddress, isPublic, reasonIn, requestIn, signInMessage, wantsSignIn, WAYS } from '../../src/lib/agents.ts';

const readContract = () => readFileSync(new URL('../../../contract/model-me.contract.json', import.meta.url), 'utf8');

test('every way to connect an agent carries the address, and the message carries no secret', () => {
  assert.deepEqual(WAYS.map((way) => way.name), ['Claude Code', 'Codex', 'Cursor', 'VS Code', 'Claude', 'ChatGPT']);
  for (const { name, steps } of WAYS) assert.ok(steps.some(({ text, code }) => code?.includes(ADDRESS) || /paste the address/i.test(text)), name);
  JSON.parse(WAYS.find((way) => way.name === 'Cursor')!.steps[0].code!);
  const text = signInMessage('https://library.example/mcp?x=1');
  assert.ok(text.includes('Server address: https://library.example/mcp?x=1\n'));
  assert.doesNotMatch(text, /bearer|mmk_/i);
  assert.ok(isPublic('https://library.example/mcp') && !isPublic('http://localhost:8787/mcp') && !isPublic(''));
});

test('where the answer goes, in words that do not come from the agent’s name', () => {
  assert.equal(destination({ returnsTo: { kind: 'computer', name: null } }), 'A program on this computer');
  assert.equal(destination({ returnsTo: { kind: 'web', name: 'agent.example' } }), 'agent.example');
  assert.match(destination({ returnsTo: { kind: 'app', name: 'cursor' } }), /“cursor”/);
});

test('the signed query goes back as it came, without our own error, and only if it is signed', () => {
  assert.equal(requestIn('?client_id=a%2Fb&state=x%20y+z&sig=s'), 'client_id=a%2Fb&state=x%20y+z&sig=s');
  assert.equal(requestIn('?error=cancelled&client_id=a&error_uri=kept&sig=s&error=x'), 'client_id=a&error_uri=kept&sig=s');
  for (const none of ['', '?', '?error=cancelled', '?client_id=a']) assert.equal(requestIn(none), '', none);
});

test('an agent can ask its person to sign in once more', () => {
  for (const yes of ['prompt=login&sig=s', 'prompt=select_account', 'prompt=consent+login', 'max_age=0']) assert.equal(wantsSignIn(yes), true, yes);
  for (const no of ['', 'sig=s', 'prompt=consent', 'state=login']) assert.equal(wantsSignIn(no), false, no);
});

test('the browser takes the answer only to an agent’s address or a page that asks on, never to a script', () => {
  for (const good of ['https://agent.example/cb?code=1', 'http://localhost:33418/?code=1', 'http://127.0.0.1:9/cb', 'http://[::1]:9/cb', 'cursor://anysphere.cursor-mcp/oauth/callback?code=1', '/login?sig=s', '/connect?sig=s'])
    assert.equal(isAnswerAddress(good), true, good);
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'java\nscript:alert(1)', 'data:text/html,x', 'vbscript:x', 'blob:https://a/b', 'file:///etc/passwd', 'http://agent.example/cb', '//evil.example', '/start', '/login', 'x', ''])
    assert.equal(isAnswerAddress(bad), false, bad);
});

test('each reason the page cannot ask has its sentence, and any other points to the agent', () => {
  const { account } = JSON.parse(readContract()) as { account: { agentRequestErrors: Record<string, string> } };
  const general = reasonIn('');
  for (const code of Object.keys(account.agentRequestErrors)) assert.notEqual(reasonIn(`?error=${code}`), general, code);
  for (const other of ['?error=made-up', '?error=constructor', '?error=<b>x']) assert.equal(reasonIn(other), general);
});
