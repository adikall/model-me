import { GB } from '../quota/storage.ts';

/** The one plan, as the owner set it (decisions 0016 and 0028). What Stripe charges is compared with this before anybody is asked for a card. */
export const PLAN = {
  storageBytes: 50 * GB,
  /** In cents of a US dollar. */
  prices: { month: 2_900, year: 27_600 },
  currency: 'usd',
  trial: { days: 14, storageBytes: 2 * GB },
} as const;

export type Interval = keyof typeof PLAN.prices;
export const INTERVALS = ['month', 'year'] as const satisfies readonly Interval[];

export type PlanStatus = 'incomplete' | 'incomplete_expired' | 'trialing' | 'active' | 'past_due' | 'canceled' | 'unpaid' | 'paused';

/** How much may be stored, or null when nothing new may come in. While Stripe still tries a payment that failed, everything goes on. */
export function storageOf(status: PlanStatus | null): number | null {
  switch (status) {
    case 'trialing': return PLAN.trial.storageBytes;
    case 'active':
    case 'past_due': return PLAN.storageBytes;
    default: return null;
  }
}

/**
 * A plan that runs, that Stripe holds for a bill nobody paid, or whose first payment is still being
 * processed (`incomplete`): a second one beside it could be charged twice.
 */
export const stands = (status: PlanStatus | null): boolean => storageOf(status) !== null || status === 'unpaid' || status === 'paused' || status === 'incomplete';

const DAY_MS = 86_400_000;
/** How long the page at Stripe takes a card. Stripe allows no less. */
export const CHECKOUT_MS = 30 * 60_000;
/** An offer that was shown stays good this long, so that reading it takes nobody's trial time. */
export const OFFER_MS = 30 * 60_000;
const SLACK_MS = 60_000;

/**
 * When a trial that would be started now ends, to the second. Until then cancelling costs nothing.
 * Stripe makes the bill at that moment and takes the money after it, normally about an hour later. It
 * is a little more than 14 days away, by the time an offer and then the page at Stripe stay open:
 * whoever takes all of it still has the 14 days, and the moment that was shown is exactly the one Stripe is given.
 */
export const trialEndFor = (nowMs: number): Date => new Date(Math.floor((nowMs + PLAN.trial.days * DAY_MS + OFFER_MS + CHECKOUT_MS + SLACK_MS) / 1_000) * 1_000);

/** Whether a moment that was shown can still be kept. */
export const stillOffered = (shown: Date, nowMs: number): boolean =>
  shown.getTime() % 1_000 === 0 && shown.getTime() <= trialEndFor(nowMs).getTime() + SLACK_MS && shown.getTime() >= nowMs + PLAN.trial.days * DAY_MS + CHECKOUT_MS;

export const dollars = (cents: number): string => (cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`);

/** Said on Stripe's page, beside the button. In UTC, because the server does not know the reader's clock. Of tax only where Stripe adds it. */
export function beforeTheCard(interval: Interval, trialEndsAt: Date | null, planPage: string, taxAdded: boolean): string {
  const amount = `${dollars(PLAN.prices[interval])}${taxAdded ? ' plus any tax' : ''}`;
  const price = `${amount} every ${interval}`;
  if (trialEndsAt === null) return `${amount} is charged now, then ${price} until you cancel. Cancel at any time at ${planPage}: the plan then runs to the end of the time you paid for.`;
  const day = trialEndsAt.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });
  return `Nothing is charged now. Cancel before ${day} UTC at ${planPage} and you pay nothing. After that your card is charged ${amount}, normally within a few hours, then ${price} until you cancel.`;
}
