import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { gitHubUser } from '../../src/auth/github-user.ts';

const real = globalThis.fetch;
afterEach(() => { globalThis.fetch = real; });
const profile = { id: 7, login: 'canary', name: null, email: 'public@example.test' };
const list = [{ email: 'public@example.test', primary: false, verified: true }, { email: 'primary@example.test', primary: true, verified: true }];

/** Plays GitHub. A path without an answer never gets one, until the request is given up. */
function play(answers: Record<string, () => Response>) {
  const asked: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push({ url, init });
    const answer = answers[new URL(url).pathname];
    if (answer) return Promise.resolve(answer());
    return new Promise((_resolve, reject) => { init.signal?.addEventListener('abort', () => { reject(new Error('canary-token')); }); });
  };
  return asked;
}

test('asks GitHub for the user and the list, and takes the primary address with GitHub’s own flag', async () => {
  const asked = play({ '/user': () => Response.json(profile), '/user/emails': () => Response.json(list) });
  assert.deepEqual(await gitHubUser('canary-token'), { id: 7, name: 'canary', email: 'primary@example.test', emailVerified: true });
  assert.deepEqual(asked.map(({ url }) => new URL(url).origin), ['https://api.github.com', 'https://api.github.com']);
  for (const { url, init } of asked) {
    assert.ok(!url.includes('canary'));
    assert.equal(init.redirect, 'error', 'the token is not carried to another address');
  }
});

test('no primary address is no address; an answer that cannot be read or does not come is nobody', async () => {
  play({ '/user': () => Response.json(profile), '/user/emails': () => Response.json(list.slice(0, 1)) });
  assert.deepEqual(await gitHubUser('canary-token'), { id: 7, name: 'canary', email: undefined, emailVerified: false });
  for (const answers of [
    { '/user': () => Response.json(profile) },
    { '/user/emails': () => Response.json(list) },
    { '/user': () => Response.json(profile), '/user/emails': () => new Response('<html>') },
    { '/user': () => Response.json(profile), '/user/emails': () => Response.json(list, { status: 500 }) },
    { '/user': () => Response.json({ login: 'canary' }), '/user/emails': () => Response.json(list) },
  ] as Record<string, () => Response>[]) {
    play(answers);
    const began = Date.now();
    assert.equal(await gitHubUser('canary-token', 50), null, Object.keys(answers).join());
    assert.ok(Date.now() - began < 2_000);
  }
});
