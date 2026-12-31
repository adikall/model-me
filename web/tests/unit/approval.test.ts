import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountApi, AccountError } from '../../src/lib/account.ts';
import { approvalIn, fileLine, whatElse } from '../../src/lib/approval.ts';

const nothing = { characters: [], scenes: [], filesThatLoseThem: null, scenesWithoutAnchor: [], charactersWithoutTrustedFile: [] };

test('only an id is taken from an address, never a place to go', () => {
  const id = '0f'.repeat(16);
  assert.equal(approvalIn(`?approval=${id}`), id);
  for (const search of ['', '?approval=', '?approval=https://example.test', `?approval=${id}0`, `?approval=${id.toUpperCase()}`, `?approval=%0a${id}`]) assert.equal(approvalIn(search), '', search);
});

test('a file always has a line to know it by', () => {
  assert.deepEqual(fileLine({ description: 'Front view', fileName: 'a.png', mediaType: 'image' }), ['Front view', 'Picture · a.png']);
  assert.deepEqual(fileLine({ description: '', fileName: 'a.mp4', mediaType: 'video' }), ['a.mp4', 'Video']);
  assert.deepEqual(fileLine({ description: '', fileName: null, mediaType: 'audio' }), ['No description', 'Sound']);
});

test('what else changes is said only when something does', () => {
  assert.deepEqual(whatElse(nothing), []);
  assert.deepEqual(whatElse({ ...nothing, characters: ['Mina'], filesThatLoseThem: 0 }), []);
  assert.deepEqual(whatElse({ ...nothing, characters: ['Mina'], filesThatLoseThem: 1 }), [{ text: '1 file stays in your library, without this character.' }]);
  assert.deepEqual(whatElse({ ...nothing, scenes: ['A', 'B'], filesThatLoseThem: 4 }), [{ text: '4 files stay in your library, without these shoots.' }]);
  assert.deepEqual(whatElse({ ...nothing, scenesWithoutAnchor: ['Pier'], charactersWithoutTrustedFile: ['Jo'] }), [
    { name: 'Pier', text: 'loses the picture this shoot follows.' },
    { name: 'Jo', text: 'loses the last file that shows agents who this is.' },
  ]);
});

test('an incomplete answer is refused, and each refusal has its own words', async () => {
  const answering = (status: number, body: unknown) => accountApi(() => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));
  const whole = { ...nothing, agent: 'Codex', workspace: 'W', email: 'a@example.test', files: [], seen: 'x' };
  assert.deepEqual(await answering(200, whole).approval('i'), whole);
  for (const key of Object.keys(whole)) await assert.rejects(answering(200, { ...whole, [key]: undefined }).approval('i'), AccountError, key);
  assert.equal(await answering(200, { deleted: true }).approval('i'), 'deleted');
  for (const [status, code, kind] of [[410, 'approval_ended', 'ended'], [409, 'approval_changed', 'outdated'], [503, 'removal_not_logged', 'unfinished']] as const) {
    await assert.rejects(answering(status, { ok: false, error: { code, message: 'x', retryable: false } }).answerApproval('i', { delete: true, seen: 'x' }), (error: AccountError) => error.kind === kind);
  }
});
