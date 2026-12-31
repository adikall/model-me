import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanCode, codeInHash, PASSWORD_MAX, PASSWORD_MAX_UNITS, PASSWORD_MIN, passwordProblem } from '../../src/lib/password.ts';

test('the limits are the ones the backend has', async () => {
  const backend = (await import(new URL('../../../src/auth/password-policy.ts', import.meta.url).href)) as { PASSWORD_MIN: number; PASSWORD_MAX: number; PASSWORD_MAX_UNITS: number; isLongEnough(text: string): boolean; isShortEnough(text: string): boolean };
  assert.deepEqual([PASSWORD_MIN, PASSWORD_MAX, PASSWORD_MAX_UNITS], [backend.PASSWORD_MIN, backend.PASSWORD_MAX, backend.PASSWORD_MAX_UNITS]);
  // Composed and taken apart, at the edges: the page says what the backend would.
  const hangul = '한국어로된아주긴비밀번호'.repeat(11);
  for (const text of [hangul.slice(0, 128), hangul.slice(0, 128).normalize('NFD'), 'éè'.repeat(64).normalize('NFD'), '\u0958'.repeat(8), '\u0958'.repeat(15), '🌵🐫'.repeat(64), 'x'.repeat(14), 'xy'.repeat(65)]) {
    assert.equal(passwordProblem(text) === '', backend.isLongEnough(text) && backend.isShortEnough(text), text);
  }
});

test('a new password is long, not the address, and otherwise anything', () => {
  assert.match(passwordProblem(''), /Choose/);
  assert.match(passwordProblem('fourteen chars'), /at least 15/);
  assert.equal(passwordProblem('fifteen letters'), '');
  assert.equal(passwordProblem('🌵🐫'.repeat(64)), '', '128 characters, though a program counts twice as many');
  assert.match(passwordProblem('x'.repeat(129)), /128/);
  assert.equal(passwordProblem('пятнадцать букв здесь'), '');
  assert.equal(passwordProblem('한국어로 된 아주 긴 비밀번호입니다'), '');
  assert.match(passwordProblem('Mina.Longname@Example.test', ' mina.longname@example.test '), /email address/);
  for (const text of ['short', 'x'.repeat(129)]) assert.ok(!passwordProblem(text).includes(text));
});

test('a code comes from the link, from a pasted link, or by itself', () => {
  assert.equal(codeInHash('#code=ABCDE-FGHJK-MNPQR-STVWX'), 'ABCDE-FGHJK-MNPQR-STVWX');
  for (const other of ['', '#', '#code=', '#code=<script>', '#other=ABCDE', `#code=${'A'.repeat(65)}`]) assert.equal(codeInHash(other), undefined, other);
  assert.deepEqual(cleanCode('  MM-1 '), { value: 'MM-1' });
  assert.deepEqual(cleanCode('http://127.0.0.1:8787/login#code=ABCDE-FGHJK\n'), { value: 'ABCDE-FGHJK' });
  assert.ok('problem' in cleanCode(' '));
  assert.ok('problem' in cleanCode('http://127.0.0.1:8787/login'));
});
