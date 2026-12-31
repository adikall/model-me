import { backupFolder } from './backups.ts';
import type { Backups } from './backups.ts';
import { CLIENTS, googlePerson, startFakeProviders } from './fake-providers.ts';
import type { FakeProviders } from './fake-providers.ts';
import { startFakeS3 } from './fake-s3.ts';
import type { FakeS3 } from './fake-s3.ts';
import { startFakeStripe } from './fake-stripe.ts';
import type { FakeStripe } from './fake-stripe.ts';
import { agentWithKey, startTestService } from './library.ts';
import type { TestAgent, TestService } from './library.ts';
import { callbackOf, SITE_ENV, visitorTo } from './visitor.ts';
import type { Visitor } from './visitor.ts';

/** The Cloud edition with everything it calls standing in on this machine. */
export interface PlanAnswer {
  email: string;
  storage: { usedBytes: number; limitBytes: number | null; reached: number | null };
  uploads: 'open' | 'storage_full' | 'no_plan';
  plan: { state: string; every: string | null; trialEndsAt: string | null; nextCharge: { at: string; cents: number; currency: string } | null; beingCharged: { amount: { cents: number; currency: string } | null } | null; endsAt: string | null } | null;
  offer: { trialEndsAt: string | null; goodUntil: string; trial: { days: number; storageBytes: number } | null; prices: { month: number; year: number }; taxAdded: boolean } | null;
  fresh: boolean;
}
export interface Person {
  email: string;
  userId: string;
  browser: Visitor;
  /** One agent in each of two workspaces. */
  agents: [TestAgent, TestAgent];
  plan: (refresh?: boolean) => Promise<PlanAnswer>;
  /** Asks for the page where the card is entered, as the plan page does. */
  start: (every?: 'month' | 'year') => Promise<{ status: number; body: Record<string, unknown> }>;
  /** The whole way to a trial that runs. Returns its id at Stripe. */
  trial: (every?: 'month' | 'year') => Promise<string>;
  customer: () => Promise<string>;
}
export interface Cloud { service: TestService; stripe: FakeStripe; s3: FakeS3; providers: FakeProviders; person: () => Promise<Person>; /** Only where accounts can be closed: this edition does not start without them then. */ backups?: Backups; stop: () => Promise<void> }

const PEOPLE = Array.from({ length: 60 }, (_, n) => `person-${n}@example.test`);
/** Long enough that nothing is looked at by itself during a test, unless the test asks for it. */
const NEVER = '3600';

export async function startCloud(extraEnv: NodeJS.ProcessEnv = {}): Promise<Cloud> {
  const [providers, stripe, s3] = [await startFakeProviders(), await startFakeStripe(), await startFakeS3()];
  providers.state.redirectUris = new Set([callbackOf('google')]);
  const backups = extraEnv.ACCOUNT_PAGE === 'on' ? await backupFolder() : undefined;
  const service = await startTestService({
    ...SITE_ENV, ...CLIENTS.google, SIGN_IN_EMAILS: PEOPLE.join(','), MODEL_ME_EDITION: 'cloud', BILLING_CHECK_SECONDS: NEVER,
    MEDIA_STORE: 's3', S3_ENDPOINT: s3.endpoint, S3_BUCKET: 'private-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret', ...stripe.env, ...backups?.env, ...extraEnv,
  });
  let next = 0;
  const person = async (): Promise<Person> => {
    const email = PEOPLE[next++] ?? '';
    providers.people.google = googlePerson(email);
    const browser = visitorTo(service, providers);
    if ((await browser.signIn('google')) !== '/library') throw new Error('sign-in failed');
    const agents: TestAgent[] = [];
    for (const name of ['One', 'Two']) {
      const { workspaceId } = (await browser.request('POST', '/v1/workspaces', { name })).body as { workspaceId: string };
      const { agentId, key } = (await browser.request('POST', '/v1/agents', { workspaceId, name })).body as { agentId: string; key: string };
      agents.push(agentWithKey(service.baseUrl, key, agentId, workspaceId));
    }
    const userId = (await service.database.query<{ id: string }>('SELECT "id" AS id FROM model_me_auth."user" WHERE "email" = $1', [email]))[0]?.id ?? '';
    const plan: Person['plan'] = async (refresh = false) => (await browser.request('GET', `/v1/account/plan${refresh ? '?refresh=true' : ''}`)).body as unknown as PlanAnswer;
    const start: Person['start'] = async (every = 'month') => browser.request('POST', '/v1/account/plan/start', { every, trialEndsAt: (await plan()).offer?.trialEndsAt ?? null });
    const customer = async (): Promise<string> => (await service.database.query<{ customer_id: string }>('SELECT customer_id FROM model_me.billing_customers WHERE user_id = $1', [userId]))[0]?.customer_id ?? '';
    return {
      email, userId, browser, agents: agents as [TestAgent, TestAgent], plan, start, customer,
      trial: async (every = 'month') => {
        const answer = await start(every);
        if (answer.status !== 200) throw new Error(JSON.stringify(answer.body));
        const { id } = stripe.pay(answer.body.url as string);
        // The visit counts from the last time Stripe was asked, a moment ago.
        await service.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [userId]);
        const { plan: made } = await plan(true);
        if (made?.state !== 'trial' && made?.state !== 'running') throw new Error(`no plan: ${JSON.stringify(made)}`);
        return id;
      },
    };
  };
  return {
    service, stripe, s3, providers, person, ...(backups ? { backups } : {}),
    stop: async () => {
      await service.stop();
      await Promise.all([s3.close(), stripe.close()]);
      await providers.close();
      await backups?.close();
    },
  };
}

/** Waits for something that happens a moment after an answer. */
export async function soon<T>(look: () => Promise<T> | T, good: (value: T) => boolean = Boolean, ms = 5_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await look();
    if (good(value)) return value;
    if (Date.now() > until) throw new Error(`still ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
export const errorCode = (answer: { body: Record<string, unknown> }): string | undefined => (answer.body.error as { code?: string } | undefined)?.code;
