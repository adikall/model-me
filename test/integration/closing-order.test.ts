import assert from 'node:assert/strict';
import { chmod, readdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { createClosings } from '../../src/account/close.ts';
import type { ClosingOptions } from '../../src/account/close.ts';
import { disconnectUninvited } from '../../src/auth/agents.ts';
import { createLogger } from '../../src/logger.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import { ERROR_CATALOG } from '../../src/ops/errors.ts';
import { buildRegistry } from '../../src/ops/index.ts';
import { agentProgram, connectAgent, openAuthorize, queryOf } from '../support/agent-client.ts';
import { approvalIn, define, ok, save, shoot } from '../support/asking.ts';
import type { Waiting } from '../support/asking.ts';
import { AGREED, errorIn, idOf, inOrder, mentions, OPEN_ENV, personOf, press, shownTo, somebodyAt, writesOf } from '../support/closing.ts';
import type { Entry, Somebody } from '../support/closing.ts';
import { googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { fixture, startTestService } from '../support/library.ts';
import type { TestService } from '../support/library.ts';
import { callbackOf, SITE, visitorTo } from '../support/visitor.ts';

/** Deleting a workspace or an account while something else happens in it, in both orders, and by two processes. */
let providers: FakeProviders;
let cloud: TestService;
const entries: Entry[] = [];
before(async () => {
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  cloud = await startTestService(OPEN_ENV, undefined, undefined, undefined, { removalLog: { record: (entry) => { entries.push(entry); return Promise.resolve(); } } });
});
after(async () => {
  await cloud.stop();
  await providers.close();
});
const somebody = (): Promise<Somebody> => somebodyAt(cloud, providers);
const count = async (sql: string): Promise<number> => (await cloud.database.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`))[0]?.n ?? -1;

/** Another process beside the service, with connections of its own and the same settings. */
async function beside<T>(options: Partial<ClosingOptions>, work: (closings: ReturnType<typeof createClosings>, pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new pg.Pool({ connectionString: cloud.appUrl, max: 4 });
  try {
    return await work(createClosings({ pool, logger: createLogger('debug', (line) => cloud.logs.push(line)), store: createLocalMediaStore(cloud.mediaRoot), removalLog: { record: () => Promise.resolve() }, ...options }), pool);
  } finally {
    await pool.end();
  }
}

// ── What waits behind the press ─────────────────────────────────────────────────────────────
type Answer = [status: number, code: string | undefined];
/** One way to change something in a workspace. `prepare` makes what it needs and returns the call itself. */
interface Way {
  prepare: (one: Somebody) => Promise<() => Promise<Answer>>;
  /** The answer when the workspace was deleted first. An agent's own call says that nothing was saved. */
  refused?: Answer;
  /** Whether the press, coming second, finds something else than was shown. */
  changes: boolean;
}
const agentCall = (one: Somebody, name: string, input: object) => async (): Promise<Answer> => {
  const { status, error } = await one.agent.op(name, input) as { status: number; error?: { code: string } };
  return [status, error?.code];
};
const pageCall = (one: Somebody, path: string, body: object) => async (): Promise<Answer> => {
  const answer = await one.browser.request('POST', path, body);
  return [answer.status, errorIn(answer)];
};
const withKey = (one: Somebody, input: object): object => ({ mutationKey: one.agent.nextKey(), ...input });
const askToRemove = async (one: Somebody): Promise<string> => {
  const file = await save(one.agent, 'side.png');
  const { approvalUrl } = await ok<Waiting>(one.agent, 'library_remove', withKey(one, { references: [{ referenceId: file.referenceId, expectedVersion: file.version }] }));
  return approvalIn(approvalUrl);
};

const OPERATIONS: Record<string, Way> = {
  character_define: { changes: true, prepare: (one) => Promise.resolve(agentCall(one, 'character_define', withKey(one, { name: 'Late' }))) },
  scene_define: { changes: true, prepare: (one) => Promise.resolve(agentCall(one, 'scene_define', withKey(one, { name: 'Late' }))) },
  reference_save: { changes: true, prepare: async (one) => agentCall(one, 'reference_save', withKey(one, await one.agent.sent('side.png'))) },
  reference_correct: { changes: true, prepare: async (one) => {
    const file = await save(one.agent, 'side.png');
    return agentCall(one, 'reference_correct', withKey(one, { files: [{ referenceId: file.referenceId, expectedVersion: file.version, description: 'Corrected.' }] }));
  } },
  scene_anchor_set: { changes: true, prepare: async (one) => {
    const scene = await shoot(one.agent, 'Roof');
    const file = await save(one.agent, 'side.png', { sceneId: scene.sceneId });
    return agentCall(one, 'scene_anchor_set', withKey(one, { sceneId: scene.sceneId, referenceId: file.referenceId, expectedVersion: scene.version }));
  } },
  project_update: { changes: true, prepare: async (one) => {
    const file = await save(one.agent, 'side.png');
    return agentCall(one, 'project_update', withKey(one, { name: 'Late', create: true, add: [file.referenceId] }));
  } },
  library_rename: { changes: true, prepare: async (one) => {
    const mina = await define(one.agent, 'Mina');
    return agentCall(one, 'library_rename', withKey(one, { target: { kind: 'character', characterId: mina.characterId }, name: 'Nora', expectedVersion: mina.version }));
  } },
  library_remove: { changes: false, prepare: async (one) => {
    const file = await save(one.agent, 'side.png');
    return agentCall(one, 'library_remove', withKey(one, { references: [{ referenceId: file.referenceId, expectedVersion: file.version }] }));
  } },
  upload_prepare: { changes: false, prepare: (one) => Promise.resolve(agentCall(one, 'upload_prepare', { fileNames: ['side.png'] })) },
  download_prepare: { changes: false, prepare: async (one) => agentCall(one, 'download_prepare', { referenceIds: [(await save(one.agent, 'side.png')).referenceId] }) },
  library_export: { changes: false, prepare: (one) => Promise.resolve(agentCall(one, 'library_export', {})) },
};
const PAGES: Record<string, Way> = {
  'making an agent': { changes: true, refused: [404, 'not_found'], prepare: (one) => Promise.resolve(pageCall(one, '/v1/agents', { workspaceId: one.workspaceId, name: 'Late' })) },
  'disconnecting an agent': { changes: true, refused: [404, 'not_found'], prepare: (one) => Promise.resolve(pageCall(one, '/v1/agents/revoke', { agentId: one.agent.agentId })) },
  'connecting an agent': { changes: true, refused: [409, 'workspaces_changed'], prepare: async (one) => {
    const page = await openAuthorize(one.browser, await agentProgram(cloud, SITE).ask());
    return pageCall(one, '/v1/account/agent-request/answer', { agentRequest: queryOf(page), allow: true, workspaceId: one.workspaceId });
  } },
  'approving a deletion': { changes: true, refused: [410, 'approval_ended'], prepare: async (one) => {
    const approval = await askToRemove(one);
    const { seen } = (await one.browser.request('POST', '/v1/account/approval', { approval })).body;
    return pageCall(one, '/v1/account/approval/answer', { approval, delete: true, seen });
  } },
  'a copy for the person': { changes: false, refused: [404, 'not_found'], prepare: async (one) => {
    await save(one.agent, 'side.png');
    return pageCall(one, '/v1/account/export', { workspaceId: one.workspaceId });
  } },
  'keeping everything': { changes: false, refused: [410, 'approval_ended'], prepare: async (one) => pageCall(one, '/v1/account/approval/answer', { approval: await askToRemove(one), delete: false }) },
};

test('every operation that writes has its place in the two tests below', () => {
  const registry = buildRegistry({ version: 'test', edition: 'community', readiness: () => Promise.reject(new Error('not asked')) });
  const reads = ['service_status', 'library_search', 'tags_in_use', 'character_inspect', 'reference_retrieve'];
  assert.deepEqual(registry.list().map((operation) => operation.name).filter((name) => !reads.includes(name)).sort(), Object.keys(OPERATIONS).sort());
});

for (const [name, { prepare, refused = [410, 'workspace_deleted'], changes }] of Object.entries({ ...OPERATIONS, ...PAGES })) {
  test(`${name}, behind the press that deletes the workspace: refused, and nothing of it is left`, async () => {
    const one = await somebody();
    const call = await prepare(one);
    const { seen } = await shownTo(one.browser, one.workspaceId);
    const records = (await cloud.database.query<{ id: string }>('SELECT id FROM model_me.refs WHERE workspace_id = $1', [one.workspaceId])).map((row) => row.id);
    entries.length = 0;
    const [pressed, answer] = await inOrder(cloud.database, writesOf(one.workspaceId), () => press(one.browser, seen, one.workspaceId), call);
    assert.deepEqual(answer, refused);
    assert.deepEqual([pressed.status, pressed.body], [200, { finished: true }]);
    assert.deepEqual(await mentions(cloud.database, [one.workspaceId]), []);
    assert.deepEqual([entries.map((entry) => entry.workspaceId), records.every((id) => entries[0]?.recordIds.includes(id))], [[one.workspaceId, one.workspaceId], true], 'the removal log has everything that was there');
  });

  test(`${name}, before that press: it counts, and the press ${changes ? 'deletes nothing, because something changed' : 'deletes it with everything else'}`, async () => {
    const one = await somebody();
    const call = await prepare(one);
    const { seen } = await shownTo(one.browser, one.workspaceId);
    const [answer, pressed] = await inOrder(cloud.database, writesOf(one.workspaceId), call, () => press(one.browser, seen, one.workspaceId));
    assert.deepEqual(answer, [200, undefined]);
    assert.deepEqual([pressed.status, errorIn(pressed)], changes ? [409, 'closing_changed'] : [200, undefined]);
    assert.equal(await count(`model_me.workspaces WHERE id = '${one.workspaceId}'`), changes ? 1 : 0);
  });
}

test('the answer to an agent says that nothing was saved, and what to do now', () => {
  const { httpStatus, retryable, message } = ERROR_CATALOG.workspace_deleted;
  assert.deepEqual([httpStatus, retryable], [410, false]);
  assert.match(message, /saved and changed nothing.*do not try again.*Tell the user/);
});

test('disconnecting the agents of somebody who is not invited any more: both orders', async () => {
  for (const pressFirst of [true, false]) {
    const one = await somebody();
    await connectAgent(agentProgram(cloud, SITE), one.browser);
    const { seen } = await shownTo(one.browser, one.workspaceId);
    await beside({}, async (_closings, pool) => {
      const disconnect = () => disconnectUninvited(pool, (email) => email !== one.email);
      const pressing = () => press(one.browser, seen, one.workspaceId);
      if (pressFirst) {
        const [pressed, ended] = await inOrder(cloud.database, writesOf(one.workspaceId), pressing, disconnect);
        assert.deepEqual([pressed.body, ended], [{ finished: true }, 0]);
      } else {
        const [ended, pressed] = await inOrder(cloud.database, writesOf(one.workspaceId), disconnect, pressing);
        assert.deepEqual([ended, errorIn(pressed)], [1, 'closing_changed']);
      }
    });
  }
});

test('a file that arrives: refused behind the press, and deleted with the rest before it', async () => {
  const bytes = await readFile(fixture('side.png'));
  /** Sends all but the end, and returns how to send that. */
  const begin = async (one: Somebody): Promise<() => Promise<number>> => {
    const url = (await ok<{ files: { url: string }[] }>(one.agent, 'upload_prepare', { fileNames: ['side.png'] })).files[0]?.url ?? '';
    let request: http.ClientRequest | undefined;
    const answered = new Promise<number>((resolve, reject) => {
      request = http.request(url, { method: 'PUT', headers: { 'content-length': String(bytes.length) } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
      request.on('error', reject);
    });
    request?.write(bytes.subarray(0, 40));
    while (await count(`model_me.media WHERE workspace_id = '${one.workspaceId}'`) === 0) await new Promise((next) => setTimeout(next, 10));
    return () => { request?.end(bytes.subarray(40)); return answered; };
  };
  for (const pressFirst of [true, false]) {
    const one = await somebody();
    const finish = await begin(one);
    const { seen } = await shownTo(one.browser, one.workspaceId);
    const pressing = () => press(one.browser, seen, one.workspaceId);
    if (pressFirst) assert.equal((await inOrder(cloud.database, writesOf(one.workspaceId), pressing, finish))[1], 410);
    else assert.deepEqual((await inOrder(cloud.database, writesOf(one.workspaceId), finish, pressing)).map((item) => (typeof item === 'number' ? item : item.body)), [201, { finished: true }]);
    await beside({}, (closings) => closings.sweep());
    assert.deepEqual(await mentions(cloud.database, [one.workspaceId]), []);
    assert.deepEqual((await readdir(cloud.mediaRoot, { recursive: true })).filter((name) => name.includes(one.workspaceId) && name.includes('mh_')), []);
  }

  // One that had not begun yet: its address is over, and nothing is written down for it.
  const one = await somebody();
  const url = (await ok<{ files: { url: string }[] }>(one.agent, 'upload_prepare', { fileNames: ['side.png'] })).files[0]?.url ?? '';
  const { seen } = await shownTo(one.browser, one.workspaceId);
  const [pressed, sent] = await inOrder(cloud.database, writesOf(one.workspaceId), () => press(one.browser, seen, one.workspaceId), () => fetch(url, { method: 'PUT', body: bytes }));
  assert.deepEqual([pressed.body, sent.status], [{ finished: true }, 410]);
  assert.deepEqual(await mentions(cloud.database, [one.workspaceId]), []);
});

// ── Nothing new in an account that is being closed ──────────────────────────────────────────
const deleteOnly = async (one: Somebody): Promise<void> => { assert.deepEqual((await press(one.browser, (await shownTo(one.browser, one.workspaceId)).seen, one.workspaceId)).body, { finished: true }); };
/** The three ways a workspace is made. Each returns what the person was told. */
const MAKING: Record<string, { prepare: (one: Somebody) => Promise<() => Promise<string>>; made: string; refused: string }> = {
  'the route': {
    made: '200', refused: 'account_closing',
    prepare: (one) => Promise.resolve(async () => { const answer = await one.browser.request('POST', '/v1/workspaces', { name: 'Late' }); return errorIn(answer) ?? String(answer.status); }),
  },
  'the first connection of an agent': {
    made: '200', refused: 'account_closing',
    prepare: async (one) => {
      await deleteOnly(one);
      const page = await openAuthorize(one.browser, await agentProgram(cloud, SITE).ask());
      return async () => { const answer = await one.browser.request('POST', '/v1/account/agent-request/answer', { agentRequest: queryOf(page), allow: true, firstWorkspace: true }); return errorIn(answer) ?? String(answer.status); };
    },
  },
  'the first sign-in': {
    made: '/library', refused: '/library',
    prepare: async (one) => {
      await deleteOnly(one);
      // As when it could not be made the first time.
      await cloud.database.query('UPDATE model_me_auth."user" SET "firstWorkspaceAt" = NULL WHERE "email" = $1', [one.email]);
      return () => { providers.people.google = googlePerson(one.email); return visitorTo(cloud, providers).signIn('google', 'approve', AGREED); };
    },
  },
};
for (const [name, { prepare, made, refused }] of Object.entries(MAKING)) {
  test(`a workspace made by ${name} while the account is being closed: none behind the press, and one before it stops the press`, async () => {
    const one = await somebody();
    const userId = await idOf(cloud, one.email);
    const make = await prepare(one);
    const shown = await shownTo(one.browser);
    entries.length = 0;
    const [pressed, told] = await inOrder(cloud.database, personOf(userId), () => press(one.browser, shown.seen), make);
    assert.deepEqual([pressed.body, told], [{ finished: true }, refused]);
    assert.deepEqual(entries.map((entry) => entry.workspaceId), [userId, ...shown.workspaces.flatMap((item) => [item.workspaceId, item.workspaceId]), userId], 'only what the press wrote down was deleted');
    assert.deepEqual(await mentions(cloud.database, [userId, one.email]), []);

    const other = await somebody();
    const makeFirst = await prepare(other);
    const { seen, workspaces } = await shownTo(other.browser);
    const [answer, late] = await inOrder(cloud.database, personOf(await idOf(cloud, other.email)), makeFirst, () => press(other.browser, seen));
    assert.deepEqual([answer, errorIn(late)], [made, 'closing_changed']);
    assert.equal((await other.browser.session()).workspaces.length, workspaces.length + 1);
  });
}

// ── What was shown is for one person and one thing ──────────────────────────────────────────
test('what was shown for a workspace does not close the account, and what one person was shown is nothing for another', async () => {
  const one = await somebody();
  const other = await somebody();
  const forWorkspace = (await shownTo(one.browser, one.workspaceId)).seen;
  const forAccount = (await shownTo(one.browser)).seen;
  assert.notEqual(forWorkspace, forAccount);
  assert.deepEqual([errorIn(await press(one.browser, forWorkspace)), errorIn(await press(one.browser, forAccount, one.workspaceId))], ['closing_changed', 'closing_changed']);
  assert.equal((await one.browser.session()).workspaces.length, 1);

  await deleteOnly(one);
  await deleteOnly(other);
  const [empty, others] = [(await shownTo(one.browser)).seen, (await shownTo(other.browser)).seen];
  assert.notEqual(empty, others, 'two empty accounts');
  assert.equal(errorIn(await press(one.browser, others)), 'closing_changed');
  assert.equal((await one.browser.session()).signedIn, true);
  assert.deepEqual((await press(one.browser, empty)).body, { finished: true });
});

// ── Files that cannot be deleted ────────────────────────────────────────────────────────────
test('a stored file that cannot be deleted: not finished, still written down, and done by itself later', async () => {
  const one = await somebody();
  const userId = await idOf(cloud, one.email);
  await save(one.agent, 'side.png');
  await save(one.agent, 'face.jpg');
  const folder = join(cloud.mediaRoot, 'blobs', one.workspaceId);
  const { seen } = await shownTo(one.browser);
  await chmod(folder, 0o500);
  const written = () => cloud.database.query<{ whole: boolean; busy: boolean }>('SELECT workspace_id IS NULL AS whole, working_until IS NOT NULL AS busy FROM model_me.closings WHERE user_id = $1 ORDER BY 1', [userId]);
  try {
    assert.deepEqual((await press(one.browser, seen)).body, { finished: false });
    assert.deepEqual(await written(), [{ whole: false, busy: false }, { whole: true, busy: false }]);
    assert.equal((await one.browser.session()).signedIn, false, 'and out of reach all the same');
    await beside({}, (closings) => closings.sweep());
    assert.equal((await written()).length, 2, 'and stays so while the storage refuses');
    assert.equal((await readdir(folder, { recursive: true })).filter((name) => name.includes('mh_') && !name.includes('.')).length, 2);
  } finally {
    await chmod(folder, 0o700);
  }
  await beside({}, (closings) => closings.sweep());
  assert.deepEqual(await mentions(cloud.database, [userId, one.email, one.workspaceId]), []);
  assert.deepEqual((await readdir(cloud.mediaRoot, { recursive: true })).filter((name) => name.includes(one.workspaceId) && name.includes('mh_')), []);
  assert.match(cloud.logs.join(''), /"event":"files.removal_incomplete","count":2/);
});

test('one file of many fails: the others go all the same, and the lease is renewed from file to file', async () => {
  const one = await somebody();
  const userId = await idOf(cloud, one.email);
  for (let n = 0; n < 3; n += 1) await save(one.agent, 'side.png');
  const asked: string[] = [];
  const until: number[] = [];
  let broken: string | undefined;
  const remove = async (_workspace: string, mediaId: string): Promise<void> => {
    until.push((await cloud.database.query<{ until: Date }>('SELECT working_until AS until FROM model_me.closings WHERE workspace_id = $1', [one.workspaceId]))[0]?.until.getTime() ?? 0);
    asked.push(mediaId);
    await new Promise((next) => setTimeout(next, 5));
    broken ??= mediaId;
    if (mediaId === broken) throw new Error('canary-secret of a disk');
  };
  await beside({ store: { remove }, renewEveryMs: 0 }, async (closings) => {
    assert.equal(await closings.begin(userId, (await closings.show(userId, one.workspaceId))?.seen ?? '', one.workspaceId), 'begun');
    assert.equal(await closings.finish(userId, one.workspaceId), false);
    assert.equal(new Set(asked).size, 3);
    assert.ok(until.every((time, index) => index === 0 || time > (until[index - 1] ?? 0)), `renewed each time: ${until.join()}`);
    const left = asked[0];
    asked.length = 0;
    broken = '';
    assert.equal(await closings.finish(userId, one.workspaceId), true);
    assert.deepEqual(asked, [left], 'only the one that was left');
  });
  assert.doesNotMatch(cloud.logs.join(''), /canary-secret/);
});

test('a lease that ran out and belongs to somebody else by now is neither renewed nor given back', async () => {
  const one = await somebody();
  const userId = await idOf(cloud, one.email);
  await save(one.agent, 'side.png');
  await save(one.agent, 'face.jpg');
  let calls = 0;
  const remove = async (): Promise<void> => {
    calls += 1;
    await cloud.database.query("UPDATE model_me.closings SET working_until = now() + interval '4 minutes' WHERE workspace_id = $1", [one.workspaceId]);
  };
  await beside({ store: { remove }, renewEveryMs: 0 }, async (closings) => {
    await closings.begin(userId, (await closings.show(userId, one.workspaceId))?.seen ?? '', one.workspaceId);
    assert.equal(await closings.finish(userId, one.workspaceId), false);
  });
  assert.equal(calls, 1);
  assert.equal(await count(`model_me.closings WHERE workspace_id = '${one.workspaceId}' AND working_until > now()`), 1);
  await cloud.database.query('UPDATE model_me.closings SET working_until = NULL WHERE workspace_id = $1', [one.workspaceId]);
  await beside({}, (closings) => closings.sweep());
  assert.deepEqual(await mentions(cloud.database, [one.workspaceId]), []);
});

// ── Two processes ───────────────────────────────────────────────────────────────────────────
test('two processes: one that holds a workspace keeps it, the other does the rest, and the account goes last', async () => {
  const one = await somebody();
  const userId = await idOf(cloud, one.email);
  const [second, third] = [
    (await one.browser.request('POST', '/v1/workspaces', { name: 'Second' })).body.workspaceId as string,
    (await one.browser.request('POST', '/v1/workspaces', { name: 'Third' })).body.workspaceId as string,
  ];
  await save(one.agent, 'side.png');
  let letGo = (): void => undefined;
  const held = new Promise<void>((resolve) => { letGo = resolve; });
  let arrived = (): void => undefined;
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const seen: { slow: string[]; quick: string[] } = { slow: [], quick: [] };
  const steps: string[] = [];
  const step = (who: string) => ({ name: 'subscription', run: () => { steps.push(who); return Promise.resolve(); } });
  const slow: Partial<ClosingOptions> = { steps: [step('slow')], removalLog: { record: async (entry) => { seen.slow.push(entry.workspaceId); arrived(); await held; } } };
  const quick: Partial<ClosingOptions> = { steps: [step('quick')], removalLog: { record: (entry) => { seen.quick.push(entry.workspaceId); return Promise.resolve(); } } };
  await beside(slow, (a) => beside(quick, async (b) => {
    const begin = async (workspaceId?: string) => { assert.equal(await b.begin(userId, (await b.show(userId, workspaceId))?.seen ?? '', workspaceId), 'begun'); };
    await begin(one.workspaceId);
    const working = a.finish(userId, one.workspaceId);
    await reached;

    // Another workspace of theirs, deleted on its own, is finished although the first is not.
    await begin(second);
    assert.equal(await b.finish(userId, second), true);
    await begin();
    assert.equal(await b.finish(userId), false);
    assert.deepEqual([seen, steps], [{ slow: [one.workspaceId], quick: [second, second, userId, third, third] }, ['quick']], 'nobody touched what the other one holds');
    assert.deepEqual(
      await cloud.database.query('SELECT workspace_id AS id, working_until IS NOT NULL AS busy, ready_at IS NOT NULL AS ready FROM model_me.closings WHERE user_id = $1 ORDER BY workspace_id NULLS LAST', [userId]),
      [{ id: one.workspaceId, busy: true, ready: false }, { id: null, busy: false, ready: true }],
    );
    await b.sweep();
    assert.equal((await cloud.database.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = $1', [userId])).length, 1, 'the last step waits');

    letGo();
    assert.equal(await working, true);
    // Whoever finishes the last workspace looks whether the account is waiting for it.
    assert.deepEqual([seen.quick.length, steps], [5, ['quick']], 'nothing is done twice');
  }));
  assert.deepEqual(await mentions(cloud.database, [userId, one.email, one.workspaceId, second, third]), []);
});

test('the account is closed right after a worker looked, and before it begins: it deletes only what was pressed by itself, and the steps come before the rest', async () => {
  for (const alone of [true, false]) {
    const one = await somebody();
    const userId = await idOf(cloud, one.email);
    const second = (await one.browser.request('POST', '/v1/workspaces', { name: 'Second' })).body.workspaceId as string;
    await save(one.agent, 'side.png');
    const logged: string[] = [];
    const steps: string[][] = [];
    let ends = false;
    const others: Partial<ClosingOptions> = {
      steps: [{ name: 'subscription', run: async () => {
        steps.push((await cloud.database.query<{ id: string }>('SELECT id FROM model_me.workspaces WHERE owner_user_id = $1', [userId])).map((row) => row.id));
        if (!ends) throw new Error('the provider does not answer');
      } }],
      removalLog: { record: (entry) => { logged.push(entry.workspaceId); return Promise.resolve(); } },
    };
    await beside(others, async (closings, pool) => {
      const begin = async (workspaceId?: string) => { assert.equal(await closings.begin(userId, (await closings.show(userId, workspaceId))?.seen ?? '', workspaceId), 'begun'); };
      if (alone) await begin(second);
      // The worker's first look at what is written down has its answer, and only then the press happens.
      const query = pool.query.bind(pool) as (sql: string, params?: unknown[]) => Promise<pg.QueryResult>;
      let looked = false;
      const between = new Proxy(pool, {
        get: (target, name) => {
          if (name === 'query') return async (sql: string, params?: unknown[]) => {
            const answer = await query(sql, params);
            if (!looked && /^SELECT .* FROM model_me\.closings/.test(sql)) {
              looked = true;
              await begin();
            }
            return answer;
          };
          const value: unknown = Reflect.get(target, name);
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
      const worker = createClosings({ pool: between, logger: createLogger('error', () => undefined), store: createLocalMediaStore(cloud.mediaRoot), ...others });
      assert.equal(await worker.finish(userId), false);
      assert.equal(looked, true);
      const left = alone ? [one.workspaceId] : [one.workspaceId, second];
      assert.deepEqual(steps.map((ids) => ids.sort()), [left.sort()], 'the step was asked while everything of the account was there');
      assert.deepEqual(logged, alone ? [second, second] : []);
      assert.equal(await count(`model_me.refs WHERE workspace_id = '${one.workspaceId}'`), 1);
      ends = true;
      assert.equal(await worker.finish(userId), true);
      assert.deepEqual([logged.length, logged.indexOf(userId), logged.lastIndexOf(userId)], [6, alone ? 2 : 0, 5], 'the person, then what went with them, and the person once more');
    });
    assert.deepEqual(await mentions(cloud.database, [userId, one.email, one.workspaceId, second]), []);
  }
});

test('two processes on the same account: the second leaves it to the first', async () => {
  const one = await somebody();
  const userId = await idOf(cloud, one.email);
  let letGo = (): void => undefined;
  const held = new Promise<void>((resolve) => { letGo = resolve; });
  let arrived = (): void => undefined;
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const asked: string[] = [];
  await beside({ steps: [{ name: 'subscription', run: async () => { asked.push('first'); arrived(); await held; } }] }, (a) =>
    beside({ steps: [{ name: 'subscription', run: () => { asked.push('second'); return Promise.resolve(); } }] }, async (b) => {
      await a.begin(userId, (await a.show(userId))?.seen ?? '');
      const working = a.finish(userId);
      await reached;
      assert.equal(await b.finish(userId), false);
      letGo();
      assert.equal(await working, true);
    }));
  assert.deepEqual(asked, ['first']);
  assert.deepEqual(await mentions(cloud.database, [userId, one.email]), []);
});

test('stopping waits for a look that is under way, so that no question is left without a connection and reported long after', async () => {
  const lines: string[] = [];
  const pool = new pg.Pool({ connectionString: cloud.appUrl, max: 4, connectionTimeoutMillis: 300 });
  // One connection is idle: the next question gets it a moment later, unless the pool ends first.
  await pool.query('SELECT 1');
  const closings = createClosings({ pool, logger: createLogger('debug', (line) => lines.push(line)), store: createLocalMediaStore(cloud.mediaRoot) });
  const look = closings.sweep();
  await closings.stop();
  await pool.end();
  await look;
  assert.deepEqual(lines, []);
});
