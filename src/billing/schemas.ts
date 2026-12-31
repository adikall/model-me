import * as z from 'zod';

/**
 * What the plan page asks. These routes are there in the Cloud edition only; everywhere else they
 * are 404. Only shapes are here, because the contract lists them in every edition.
 */
const timestamp = z.string().describe('ISO 8601, UTC. Show it in the reader’s own time.');
const interval = z.enum(['month', 'year']);
const cents = z.number().int().min(0).describe('In cents.');

export const planPlan = z.strictObject({
  state: z
    .enum(['pending', 'trial', 'running', 'payment_failed', 'unpaid', 'paused', 'ended'])
    .describe('pending: the first payment is still being processed; uploads wait for it, and Stripe ends it within 23 hours if it does not work. payment_failed: a charge did not work and Stripe tries again; everything goes on. unpaid: Stripe stopped trying; uploads pause until the bill is paid in the portal. paused: Stripe charges nothing and uploads pause. ended: nothing more is charged.'),
  every: interval.nullable(),
  trialEndsAt: timestamp.nullable().describe('In a trial only: until this moment cancelling costs nothing.'),
  nextCharge: z.strictObject({ at: timestamp, cents, currency: z.string() }).nullable().describe('The next bill as Stripe works it out now. In a trial at is its end, and the card is charged after that, normally within a few hours. After a failed payment, the next try. Null when nothing more is charged, while the amount or date is not known, or while a charge is being taken. With tax where Stripe adds it.'),
  beingCharged: z.strictObject({ amount: z.strictObject({ cents, currency: z.string() }).nullable() }).nullable().describe('A bill that was made and is not paid yet, above all in the hour after a trial ends. Say that it is being taken, and nothing of the bill after it. amount is null while it is not known.'),
  endsAt: timestamp.nullable().describe('When a cancelled plan stops, or stopped. Until then everything goes on.'),
});

const offer = z.strictObject({
  trialEndsAt: timestamp.nullable().describe('For a trial, the moment it ends. Until then cancelling costs nothing; after that the card is charged, normally within a few hours. Send it back as it is: that is the moment Stripe is given. Null when the trial was used: then the charge is made at once.'),
  goodUntil: timestamp.describe('Load the page again after this.'),
  trial: z.strictObject({ days: z.number().int(), storageBytes: z.number().int() }).nullable(),
  prices: z.strictObject({ month: cents, year: cents }),
  currency: z.string(),
  taxAdded: z.boolean().describe('Whether Stripe adds tax to these prices where it applies. If so, say it before the card, and that Stripe shows the total before anything is confirmed. If not, say nothing about tax.'),
  storageBytes: z.number().int(),
});

export const planPage = z.strictObject({
  email: z.string().describe('As whom the person is signed in.'),
  storage: z.strictObject({
    usedBytes: z.number().int().min(0).describe('All workspaces of the account together, files not saved yet included.'),
    limitBytes: z.number().int().nullable().describe('Null while no plan is running.'),
    reached: z.union([z.literal(80), z.literal(95), z.literal(100)]).nullable().describe('The highest of these percentages that is reached.'),
  }),
  uploads: z.enum(['open', 'storage_full', 'no_plan']),
  plan: planPlan.nullable().describe('Null while there never was one.'),
  offer: offer.nullable().describe('What can be started now. Null while a plan is there.'),
  afterPlan: z.strictObject({
    keepDays: z.number().int().describe('So many days after a trial or plan ended, with nothing after it, the files are deleted.'),
    files: z.strictObject({
      state: z.enum(['kept', 'being_deleted', 'deleted']),
      at: timestamp.describe('kept: nothing is deleted before this moment, and it can move to a later one. being_deleted: since when. deleted: when all of it was gone.'),
    }).nullable().describe('Null while a trial or plan runs, where there never was one, and while there is nothing to delete.'),
  }).optional().describe('Only where the service deletes files some time after a trial or plan has ended. Without it nothing is deleted then.'),
  fresh: z.boolean().describe('Whether Stripe was read for this answer. Only asked for with refresh, and not again within five seconds of the last reading. If it is false after coming back from Stripe, ask once more after those five seconds, and do not say before that there is no plan or that it has ended.'),
});

export const BILLING_ROUTES = {
  plan: {
    method: 'GET',
    path: '/v1/account/plan',
    session: 'required',
    summary: 'The plan, the next charge and the storage of the signed-in person. Only in the Cloud edition, like the two routes below; elsewhere all three are not_found.',
    request: z.strictObject({ refresh: z.literal('true').optional().describe('After coming back from Stripe: ask there first. If Stripe does not answer in a few seconds, what is known is shown.') }),
    response: planPage,
  },
  startPlan: {
    method: 'POST',
    path: '/v1/account/plan/start',
    session: 'required',
    summary: 'Open the page at Stripe where the card is entered. Send the browser to url; it is good for 30 minutes. plan_running when there is a plan or a first payment is being processed, offer_changed when what was shown cannot be kept.',
    request: z.strictObject({ every: interval, trialEndsAt: z.iso.datetime().nullable().describe('As shown, from offer.') }),
    response: z.strictObject({ url: z.string() }),
  },
  managePlan: {
    method: 'POST',
    path: '/v1/account/plan/manage',
    session: 'required',
    summary: 'Open the customer portal at Stripe: another card, another interval, bills, cancelling. With cancel it opens where the plan is cancelled. not_found while the person never had anything at Stripe.',
    request: z.strictObject({ cancel: z.boolean().optional() }),
    response: z.strictObject({ url: z.string() }),
  },
} as const;
