import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accountApi, AccountError, type Going, type Session } from '../../src/lib/account.ts';
import { holds, isFileAddress, planGoes, sizeText, whatGoes } from '../../src/lib/closing.ts';
import { sentenceFor } from '../../src/lib/sign-in.ts';

const empty: Going = { workspaceId: 'wsp_1', name: 'Studio', characters: [], characterCount: 0, scenes: [], sceneCount: 0, projects: [], projectCount: 0, fileCount: 0, sizeBytes: 0, agents: [] };
const answering = (body: unknown, status = 200) => accountApi(async () => Response.json(body, { status }));
const kindOf = (work: Promise<unknown>) => work.then(() => 'fine', (error: unknown) => (error instanceof AccountError ? error.kind : 'other'));

test('sizes are decimal and never say 1000 of a unit', () => {
  assert.deepEqual([0, 1, 999, 1000, 1499, 999_499, 999_500, 1_500_000, 12_345_678, 2_147_483_648, 5e15].map(sizeText), ['0 bytes', '1 byte', '999 bytes', '1 KB', '1.5 KB', '999 KB', '1 MB', '1.5 MB', '12 MB', '2.1 GB', '5,000 TB']);
});

test('a workspace in one line, and everything of it by name with what is not shown counted', () => {
  assert.equal(holds(empty), 'Empty');
  assert.equal(holds({ ...empty, characterCount: 1 }), '1 character · no files');
  assert.equal(holds({ characterCount: 2, sceneCount: 1, projectCount: 3, fileCount: 1200, sizeBytes: 3_000_000_000 }), '2 characters · 1 shoot · 3 projects · 1,200 files, 3 GB');
  assert.deepEqual(whatGoes(empty), [{ text: 'No files' }]);
  assert.deepEqual(whatGoes({ ...empty, characters: ['Mina'], characterCount: 3, scenes: ['Pier'], sceneCount: 1, projects: ['Autumn'], projectCount: 2, fileCount: 1, sizeBytes: 10, agents: ['Claude'] }), [
    { name: 'Mina', text: 'Character' },
    { text: 'and 2 more characters' },
    { name: 'Pier', text: 'Shoot' },
    { name: 'Autumn', text: 'Project' },
    { text: 'and 1 more project' },
    { text: '1 file, 10 bytes' },
    { name: 'Claude', text: 'Agent. It loses access' },
  ]);
});

test('an answer with something missing is no answer, and a copy is only ever one of the service’s own file addresses', async () => {
  const whole = { email: 'a@example.test', seen: 'x', signedInRecently: true, workspaces: [empty] };
  assert.deepEqual(await answering(whole).closing(), whole);
  for (const broken of [{ ...whole, seen: '' }, { ...whole, signedInRecently: undefined }, { ...whole, workspaces: [{ ...empty, agents: undefined }] }, { ...whole, workspaces: [{ ...empty, projects: undefined }] }, { ...whole, workspaces: [{ ...empty, characterCount: '1' }] }]) assert.equal(await kindOf(answering(broken).closing()), 'unreachable');
  const part = { fileName: 'a.tar', fileCount: 1, sizeBytes: 1, url: 'https://service.test/v1/files/once/abc' };
  assert.equal(await kindOf(answering({ fileCount: 1, sizeBytes: 1, parts: [part] }).copyOf('w')), 'fine');
  for (const url of ['javascript:alert(1)//v1/files/once/', 'https://service.test/other', 'https://a:b@service.test/v1/files/once/x', '/v1/files/once/x']) {
    assert.equal(isFileAddress(url), false, url);
    assert.equal(await kindOf(answering({ fileCount: 1, sizeBytes: 1, parts: [{ ...part, url }] }).copyOf('w')), 'unreachable');
  }
});

test('a trial or a plan that ends with the account is said, and nothing at all where there is none', async () => {
  assert.deepEqual(planGoes(undefined), []);
  assert.match(planGoes('trial').join('. '), /access ends at once.*trial ends with it.*isn’t charged/);
  assert.doesNotMatch(planGoes('trial').join('. '), /refund/);
  assert.match(planGoes('plan').join('. '), /access ends at once.*plan ends with it.*Nothing is refunded.*unless the law requires it/);
  const whole = { email: 'a@example.test', seen: 'x', signedInRecently: true, workspaces: [empty] };
  assert.equal('plan' in (await answering(whole).closing()), false);
  assert.equal((await answering({ ...whole, plan: 'trial' }).closing()).plan, 'trial');
  // Something this page has no words for must not be left out in silence.
  assert.equal(await kindOf(answering({ ...whole, plan: 'team' }).closing()), 'unreachable');
  const session = { signedIn: true, workspaces: [], signInWith: ['google'], firstTime: false };
  const read = (more: object): Promise<Session> => answering({ ...session, ...more }).session();
  assert.deepEqual([(await read({ planPage: true })).planPage, (await read({ planPage: 'yes' })).planPage, (await read({})).planPage], [true, undefined, undefined]);
});

test('each refusal has a sentence of its own', async () => {
  const refusal = (code: string, status: number) => kindOf(answering({ ok: false, error: { code, message: 'x', retryable: false } }, status).close('seen'));
  assert.deepEqual(await Promise.all([refusal('closing_changed', 409), refusal('sign_in_again', 403), refusal('account_blocked', 403), refusal('account_closing', 409), refusal('not_found', 404)]), ['moved', 'again', 'blocked', 'closing', 'gone']);
  for (const code of ['terms_not_agreed', 'account_blocked', 'account_closing']) assert.doesNotMatch(sentenceFor(code), /Something went wrong/);
});

test('the account page is there only where the service says so: one that says nothing, or something else, has none', async () => {
  const session = { signedIn: true, workspaces: [], signInWith: ['google'], firstTime: false };
  const read = async (more: object) => {
    const answer: Session = await answering({ ...session, ...more }).session();
    return answer.accountPage;
  };
  assert.deepEqual([await read({}), await read({ accountPage: false }), await read({ accountPage: 'on' }), await read({ accountPage: true })], [undefined, undefined, undefined, true]);
});

test('somebody can agree only to what has a version and two links', async () => {
  const signUp = { termsVersion: '1', termsUrl: 'https://model-me.test/terms', privacyUrl: 'https://model-me.test/privacy' };
  const session = { signedIn: false, workspaces: [], signInWith: ['google'], firstTime: false };
  const read = async (given: object): Promise<Session> => answering({ ...session, signUp: given }).session();
  assert.deepEqual((await read(signUp)).signUp, signUp);
  for (const broken of [{ ...signUp, termsVersion: '' }, { ...signUp, termsUrl: 'javascript:alert(1)' }, { ...signUp, privacyUrl: undefined }]) assert.equal('signUp' in (await read(broken)), false);
});
