import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { save } from '../support/asking.ts';
import { startFakeStripe } from '../support/fake-stripe.ts';
import type { FakeStripe } from '../support/fake-stripe.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestService } from '../support/library.ts';

/** Community with a database and a disk alone, even where somebody left the settings of Cloud lying about. */
let service: TestService;
let stripe: FakeStripe;
let browser: Browser;
const outside: string[] = [];
const realFetch = globalThis.fetch;
before(async () => {
  stripe = await startFakeStripe();
  service = await startTestService({ ...stripe.env, BILLING_CHECK_SECONDS: '1' });
  globalThis.fetch = (input, init) => {
    const address = input instanceof Request ? input.url : String(input);
    if (!address.startsWith(service.baseUrl)) outside.push(address);
    return realFetch(input, init);
  };
  browser = await signIn(service);
});
after(async () => {
  globalThis.fetch = realFetch;
  await service.stop();
  await stripe.close();
});

test('Community stores without a limit, asks nobody and has no plan', async () => {
  const workspaceId = await createWorkspace(browser, 'Studio');
  const agent = await createAgent(service, browser, workspaceId);
  await save(agent, 'face.jpg');
  // Far more than any plan has.
  await service.database.query('UPDATE model_me.storage_used SET bytes = 9e15::bigint WHERE workspace_id = $1', [workspaceId]);
  await save(agent, 'side.png');

  assert.equal((await browser('GET', '/v1/account/plan')).status, 404);
  assert.equal((await browser('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null })).status, 404);
  assert.equal((await browser('POST', '/v1/account/plan/manage')).status, 404);
  assert.equal(await stripe.tell(service.baseUrl, stripe.message('customer.subscription.created', 'cus_1')), 404);

  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual([stripe.requests, stripe.mails, outside.filter((address) => !address.startsWith(stripe.url))], [[], [], []]);
  for (const table of ['storage_reserved', 'storage_notices', 'billing_accounts', 'billing_customers', 'billing_events', 'file_countdowns', 'countdown_mails']) {
    assert.deepEqual(await service.database.query(`SELECT 1 FROM model_me.${table}`), [], table);
  }
  assert.doesNotMatch(service.logs.join(''), /billing|storage\./);
});

test('with none of the launch settings the service is as it was: the same answers, no route and no work of its own', async () => {
  const session = (await browser('GET', '/v1/account/session')).body;
  assert.deepEqual(Object.keys(session).sort(), ['agentAddress', 'email', 'firstTime', 'signInWith', 'signedIn', 'workspaces']);
  for (const [method, path, body] of [['POST', '/v1/account/agreement', { agreedTo: '1' }], ['POST', '/v1/account/closing', {}], ['GET', '/v1/account/plan', undefined], ['POST', '/v1/billing/stripe-events', {}]] as const) {
    assert.equal((await browser(method, path, body)).status, 404, path);
  }
  for (const table of ['plan_endings', 'file_countdowns', 'countdown_mails', 'account_blocks', 'closings']) assert.deepEqual(await service.database.query(`SELECT 1 FROM model_me.${table}`), [], table);
  assert.deepEqual(await service.database.query('SELECT "agreedTo", "agreedAt" FROM model_me_auth."user" WHERE "agreedAt" IS NOT NULL'), []);
  assert.doesNotMatch(service.logs.join(''), /plan_ending|countdown|billing/);
});
