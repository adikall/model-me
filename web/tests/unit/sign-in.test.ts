import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { codeIn, isProviderPage, pageWith, sentenceFor } from '../../src/lib/sign-in.ts';

test('every code the backend can send has its own sentence, and any other gets one general one', () => {
  const contract = JSON.parse(readFileSync(join(import.meta.dirname, '../../../contract/model-me.contract.json'), 'utf8')) as { account: { signInErrors: Record<string, string> } };
  const codes = Object.keys(contract.account.signInErrors);
  assert.equal(codes.length, 10);
  const general = sentenceFor('failed');
  const sentences = [...codes, 'session_ended', 'uploads_missing', 'signed_out'].map((code) => sentenceFor(codeIn(`?error=${code}`)));
  assert.equal(new Set(sentences).size, codes.length + 3);
  for (const sentence of sentences) {
    assert.notEqual(sentence, general);
    assert.match(sentence, /^[A-Z].*\.$/);
  }
  for (const other of ['x', '', '<b>canary</b>', 'constructor', '__proto__', 'toString', 'NOT_INVITED']) assert.equal(sentenceFor(codeIn(`?error=${encodeURIComponent(other)}`)), general, other);
  assert.equal(sentenceFor(codeIn('')), '');
  assert.equal(sentenceFor(codeIn('?utm_source=x')), '');
});

test('a code is carried to the other page as a fixed word, never as it came', () => {
  assert.equal(pageWith('/login'), '/login');
  assert.equal(pageWith('/start', codeIn('?error=method_in_use')), '/start?error=method_in_use');
  assert.equal(pageWith('/start', codeIn('?error=canary%26x%3D1')), '/start?error=failed');
});

test('the browser is sent only to the provider’s own page', () => {
  assert.ok(isProviderPage('google', 'https://accounts.google.com/o/oauth2/v2/auth?x=1'));
  assert.ok(isProviderPage('github', 'https://github.com/login/oauth/authorize'));
  for (const bad of ['http://github.com/login', 'https://github.com.evil.example/', 'https://evil.example/?github.com', 'https://github.com@evil.example/', 'https://a:b@github.com/', 'https://accounts.google.com/', 'javascript:alert(1)', '/start', '']) assert.ok(!isProviderPage('github', bad), bad);
});
