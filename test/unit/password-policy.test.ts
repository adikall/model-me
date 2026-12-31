import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMMON_PASSWORDS } from '../../src/auth/common-passwords.ts';
import { composed, isGuessable, isLongEnough, isShortEnough, PASSWORD_MAX_UNITS, PASSWORD_MIN } from '../../src/auth/password-policy.ts';

/** What a word says when somebody types Russian without changing the keyboard. */
const LATIN = "`qwertyuiop[]asdfghjkl;'zxcvbnm,.";
const RUSSIAN = 'ёйцукенгшщзхъфывапролджэячсмитьбю';
const inRussian = (text: string): string => Array.from(text, (letter) => RUSSIAN[LATIN.indexOf(letter)] ?? letter).join('');

/** Parts of obscene words in several languages. Encoded, so that they do not stand in the repository here either. */
const OBSCENE = Buffer.from(
  'ZnVjayBzaGl0IHNleCBwb3JuIGphY2thc3MgYW5hbCBiaXRjaCBkaWNrIGNvY2sgY3VudCB3aG9yZSBzbHV0IGZhZ2cgbmlnZyBzY3JvdCBhbWF0ZXVyIG5hdWdodHkgaG90dHkgdG9o' +
  'b3R0IGdldHBoIHRwaGF0IGhhcmRjb3JlIHZpYWdyYSBnYW5qYSBtZXRoYW1waCB0cmVwZXMgcGlkYXIgaHV5IGJseWEgc3VrYSB6aG9wIGdhbmRvbiBwdXRhIHB1dG8gbWVyZGEgY2Fy' +
  'YWxoIHBvcnJhIHNjaGVpcyBmaWNrIGFyc2NoIGt1cndhIHB1c3N5IGJvb2IgZXJvdGljIGVyb2NkcmFoIGRpZ2l0YWxwbGF5ZyDRhdGD0Lkg0L/QuNC30LQg0LXQsdCw0L0g0LXQsdCw' +
  '0YIg0LHQu9GP0LQg0YHRg9C60LAg0LbQvtC/INCz0LDQvdC00L7QvSDQv9C+0LTQvtC90L7QuiDQv9C40LTQsNGAINC90LDRgNC60L4=',
  'base64',
).toString().split(' ');
/** Parts of first names and of names of well-known people that were in the source list. */
const NAMES =
  'sasha nastya natal andre anton maxim masha marina vlad serge kirill dima dasha tanya michael jennifer robert patricia daniel cristian ronaldo antonio jackson philip kevin justin jenny helen katya katerina kristin lukas thompson ashley richard anthony ' +
  'настя наташ виктори кристин серге дмитри елена вадим влад николай галин ларис русла макси тимур ганеев тарант годунов менделе';
/** Rows on a keyboard or a number pad, which are no date and no telephone number. */
const ROWS = ['01234567890123456789', '09876543210987654321', '789456123', '123321', '987412369', '4815162342', '123456321'];

test('the list of common passwords: nothing obscene, no names, accounts, dates or numbers of people, in either alphabet', () => {
  assert.ok(COMMON_PASSWORDS.size > 250);
  for (const entry of COMMON_PASSWORDS) {
    for (const text of [entry, inRussian(entry)]) {
      for (const part of [...OBSCENE, ...NAMES.split(' ')]) assert.ok(!text.includes(part), `an entry with something that does not belong here: number ${[...COMMON_PASSWORDS].indexOf(entry) + 1}`);
    }
    assert.ok(entry === 'changed_due_to_fraud' || !/[-._@]/.test(entry), `${entry} looks like an account`);
    if (/[a-z]/.test(entry)) for (const digits of entry.match(/\d{5,}/g) ?? []) assert.ok(ROWS.some((row) => row.includes(digits)), `${entry} has a number that may be somebody's`);
  }
});

test('every entry of the list does something: long enough to be accepted otherwise, and found however it is written', () => {
  for (const entry of COMMON_PASSWORDS) {
    assert.ok(isLongEnough(entry) && isShortEnough(entry), entry);
    assert.ok(new Set(entry).size > 1, `${entry} is refused without the list`);
    assert.ok(isGuessable(entry.toUpperCase(), 'mina@example.test'), entry);
  }
  assert.ok(isGuessable('a'.repeat(20), 'mina@example.test'));
  assert.ok(isGuessable('Mina.Longname@Example.test', 'mina.longname@example.test'));
  assert.ok(!isGuessable('seven paper boats at noon', 'mina@example.test'));
});

test('what is accepted is never outside what the session library takes, however a keyboard sends it', () => {
  const texts = ['한국어로된아주긴비밀번호'.repeat(11).slice(0, 128), 'éè'.repeat(64), '\u0958'.repeat(8), '\u0958'.repeat(15), '🌵🐫'.repeat(64), '\u{1d160}'.repeat(43), 'ｐａｐｅｒ ｂｏａｔｓ ａｔ ｎｏｏｎ'];
  for (const text of texts.flatMap((item) => [item, item.normalize('NFC'), item.normalize('NFD')])) {
    if (!isLongEnough(text) || !isShortEnough(text)) continue;
    for (const sent of [text, composed(text), composed(text.normalize('NFD'))]) assert.ok(sent.length >= PASSWORD_MIN && sent.length <= PASSWORD_MAX_UNITS, `${sent.length} units`);
  }
  const [hangul = ''] = texts;
  assert.deepEqual([isShortEnough(hangul), isShortEnough(hangul.normalize('NFD')), isLongEnough('\u0958'.repeat(8))], [true, false, false]);
});
