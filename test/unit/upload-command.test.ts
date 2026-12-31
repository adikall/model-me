import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { uploadCommand } from '../../src/library/upload-command.ts';

const line = (name: string, windows = false): string => uploadCommand([{ name, url: 'https://models.example.test/x' }], windows);
/** What curl is told to print, as sh hands it over. */
const toldToPrint = (command: string): string =>
  execFileSync('sh', ['-c', `curl() { while [ "$1" != -w ]; do shift; done; printf %s "$2"; }\n${command}`], { encoding: 'utf8' });

test('what a line prints stands in one pair of single quotes, so nobody retypes a piece that looks like a mistake', () => {
  assert.equal(line('IMG_2041.jpg'), "curl --fail-with-body -sS -g -T ./'IMG_2041.jpg' -w ': %{http_code} IMG_2041.jpg\\n' \"https://models.example.test/x\"");
  assert.equal(line('100% "me".jpg', true), "curl.exe --fail-with-body -sS -g -T ./'100% \"me\".jpg' -w ': %{http_code} 100%% \"me\".jpg\\n' \"https://models.example.test/x\"");
});

test('a name with any kind of single quote keeps the colon in front, which PowerShell needs before quotes in the middle of a word', () => {
  assert.ok(line("Mina's.jpg").includes(` -w :' %{http_code} Mina'"'"'s.jpg\\n' `), line("Mina's.jpg"));
  for (const quote of ['‘', '’', '‚', '‛']) assert.ok(line(`a${quote}b.jpg`).includes(` -w :' %{http_code} a'"${quote}"'b.jpg\\n' `), quote);
});

test('both ways print the same: a colon, a space, the status and the name', () => {
  for (const name of ['IMG_2041.jpg', "it's.jpg", "'", '’x', '100% %{http_code}.jpg', '$(touch x) `y`.jpg', ' both ends ']) {
    assert.equal(toldToPrint(line(name)), `: %{http_code} ${name.replaceAll('%', '%%')}\\n`, name);
  }
});
