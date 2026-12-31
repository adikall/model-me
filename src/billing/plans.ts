import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type * as z from 'zod';
import { RateLimited } from '../auth/rate-limit.ts';
import { asOwner } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { OperationError } from '../ops/errors.ts';
import type { planPage, planPlan } from './schemas.ts';
import { noteThreshold } from '../quota/notices.ts';
import { deletionOf, lockPerson, noteAccess, shownOf } from './countdown.ts';
import { statusOf } from './standing.ts';
import { endingsBefore, StripeRefused, taxIsIn } from './stripe.ts';
import type { CheckoutPage, Stripe, StripeSubscription } from './stripe.ts';
import { beforeTheCard, CHECKOUT_MS, trialEndFor, OFFER_MS, PLAN, stands, stillOffered, storageOf } from './terms.ts';
import type { Interval, PlanStatus } from './terms.ts';

/**
 * Plans (decision 0028). Stripe knows what somebody has and pays; this keeps a copy of it, so that an
 * upload is let in or not without asking Stripe. There is one way to that copy: `sync` reads what Stripe
 * says now and writes it down. A message from Stripe, the regular look and a person who comes back only
 * say that it is time. So it does not matter whether a message comes twice, late, out of order or never.
 */

/** Asked again after this long even if nothing was heard. */
const CHECK_EVERY = "interval '24 hours'";
/** While one is being read, or after a reading that failed, nobody else tries for this long. */
const TRY_AGAIN = "interval '2 minutes'";
/** Something is not known yet that is known soon: the next bill, whether a payment worked, or what comes of a page at Stripe. */
const SOON = "interval '5 minutes'";
/** Stripe gives a first payment 23 hours, and then ends the subscription. */
const FIRST_PAYMENT_S = 23 * 3_600;
/** Nobody else begins while one is being made. All requests to Stripe for it end 20 seconds before this is over. */
const BUSY_MS = 120_000;
/** Begins the name of what a deletion holds, which makes no page. */
const DELETION = 'deletion/';
/** After the plan of a closing account was ended, none can be started for this long. */
const CLOSING = "interval '1 hour'";
const CHECK_BATCH = 200;
/** Stripe sends a message again for three days. */
const EVENTS_KEPT = "interval '30 days'";
/** How long a person who comes back from Stripe waits for its answer. */
const REFRESH_MS = 5_000;
/** Clocks that differ by more than this are not to be believed. */
export const CLOCK_MS = 5 * 60_000;

interface Account {
  trial_started_at: Date | null;
  subscription_id: string | null;
  status: PlanStatus | null;
  billed_every: Interval | null;
  trial_ends_at: Date | null;
  ends_at: Date | null;
  next_charge_at: Date | null;
  next_charge_cents: string | null;
  currency: string | null;
  being_charged: boolean;
  retry_at: Date | null;
  checkout_session_id: string | null;
  restored_at: Date | null;
}

/** How much the person this transaction acts for may store. */
export async function limitOf(tx: Tx): Promise<number | null> {
  return storageOf(await statusOf(tx));
}

const at = (seconds: number | null | undefined): Date | null => (seconds === null || seconds === undefined ? null : new Date(seconds * 1_000));
/** One that gives storage before one that only stands in the way of another, and both before one that is over. */
const rank = ({ status }: StripeSubscription): number => (storageOf(status) !== null ? 2 : stands(status) ? 1 : 0);
/** The bill of a period is made when the period begins or after it. One that is older than this before it belongs to the time before. */
const BILL_BEFORE_S = 3_600;
/**
 * Whether money for the time that runs now is still to be taken. When a trial or a paid period ends, Stripe makes the bill
 * and takes the money about an hour later, while the plan is already active. For a moment the bill may not even be made yet.
 */
const isBeingCharged = ({ status, items, latest_invoice: bill }: StripeSubscription): boolean => {
  if (status !== 'active' || !bill) return false;
  const due = (bill.status === 'draft' || bill.status === 'open') && bill.amount_remaining > 0;
  const notMadeYet = items.data.every((item) => bill.created < item.current_period_start - BILL_BEFORE_S);
  return due || notMadeYet;
};
/**
 * When access ended last, in seconds, as Stripe says it now. Only what gave access counts: one with a trial, or one that was paid for.
 * A first payment that failed ended nothing. One that is over without a day may have been the last, so then nobody knows.
 */
const accessEnded = (all: readonly StripeSubscription[], hadTrial: boolean): number | null => {
  if (all.some((item) => stands(item.status) && item.status !== 'incomplete')) return null;
  if (all.some((item) => item.status === 'canceled' && typeof item.ended_at !== 'number')) return null;
  const ends = all.filter((item) => item.status === 'canceled' && (hadTrial || item.latest_invoice?.status === 'paid')).flatMap((item) => item.ended_at ?? []);
  return ends.length === 0 ? null : Math.max(...ends);
};
const hasEnded = (item: StripeSubscription): boolean => item.status === 'canceled' || item.status === 'incomplete_expired';

/**
 * What a deletion goes by: which reading of Stripe it made itself, and that nobody else has the person since. Both are asked for in the database
 * by every transaction that deletes (after-plan.ts).
 */
export interface Certain {
  /** The turn of that reading. Any later one, begun or finished, and any message has a higher one. */
  turn: string;
  /** Its own `busy_id`. */
  lease: string;
  /** What time it is by Stripe's clock, which said so in that reading. */
  time: () => number;
}

export interface Plans {
  /** Reads what Stripe says about one customer and writes it down. Answers its turn, or undefined when a later reading was written down before. */
  sync(customerId: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Notes that something happened to a customer: whether this message is new, and whether the customer is one of ours. */
  heard(eventId: string, customerId: string | undefined): Promise<{ first: boolean; known: boolean }>;
  /** Asks about everybody it is time for. Never rejects. */
  checkDue(signal?: AbortSignal): Promise<void>;
  /** In how many milliseconds Stripe has to be asked next about somebody. Null where nobody is waiting. */
  next(): Promise<number | null>;
  /** Everybody who ever was at Stripe, without those whose plan has to be read again after a restore. */
  people(): Promise<string[]>;
  /** Whom Stripe's id stands for, if anybody. */
  customerOf(userId: string): Promise<string | undefined>;
  /** What the page shows of the plan and of what can be started. */
  show(userId: string): Promise<Pick<z.input<typeof planPage>, 'plan' | 'offer' | 'afterPlan'> & { limitBytes: number | null }>;
  /** Asks Stripe first, for somebody who was there just now, but does not let them wait for long. False when Stripe was not asked, because it was a moment ago, or did not answer. */
  refresh(userId: string): Promise<boolean>;
  start(person: { userId: string; email: string }, every: Interval, trialEndsAt: Date | null): Promise<string>;
  manage(userId: string, cancel: boolean): Promise<string | null>;
  /** Ends whatever runs or could still be started, at once. Safe to run again. With `spares`, a plan that was begun after the ending of that number is left alone. */
  end(userId: string, signal: AbortSignal, spares?: number): Promise<void>;
  /**
   * Reads Stripe while nobody can start a plan here, and then does `work`, with what it has to ask for before it deletes anything. Without doing it,
   * undefined: when a page is open where somebody may be paying, when something was heard meanwhile, or when Stripe's clock is not this one's or was
   * not said. Rejects when Stripe does not answer.
   */
  whileNothingRuns<T>(userId: string, signal: AbortSignal, work: (certain: Certain) => Promise<T>): Promise<T | undefined>;
}

export function createPlans(options: { pool: pg.Pool; logger: Logger; stripe: Stripe; prices: Record<Interval, string>; automaticTax: boolean; site: string; /** Whether files are deleted some time after a plan ended (after-plan.ts). */ deleteAfterPlan?: boolean; /** Stripe was read, or could not be. Something may be due sooner now, a mail or an ending as well. */ afterReading?: () => void; now?: () => number }): Plans {
  const { pool, logger, stripe, prices, automaticTax, deleteAfterPlan = false } = options;
  const now = options.now ?? Date.now;
  const planPage = `${options.site}/plan`;
  const back = `${planPage}?from=stripe`;

  const customerOf = async (userId: string): Promise<string | undefined> =>
    (await pool.query<{ customer_id: string }>('SELECT customer_id FROM model_me.billing_customers WHERE user_id = $1', [userId])).rows[0]?.customer_id;
  const account = (userId: string): Promise<Account | undefined> =>
    asOwner(pool, userId, async (tx) => (await tx.query<Account>('SELECT * FROM model_me.billing_accounts WHERE user_id = model_me.current_owner()')).rows[0]);

  /** After a restore nothing is said and nothing is started before Stripe was read again. */
  const read = <T extends Account | undefined>(row: T): T => {
    if (row?.restored_at) throw new OperationError('service_unavailable');
    return row;
  };
  /**
   * Everybody this person is at Stripe: whoever is written down here, and whoever was made for them and is not, because the
   * process ended in between or a backup from before was restored. Those are written down now, and none is ever forgotten.
   */
  const everyCustomer = async (userId: string, signal?: AbortSignal): Promise<string[]> => {
    const email = (await pool.query<{ email: string }>('SELECT "email" AS email FROM model_me_auth."user" WHERE "id" = $1', [userId])).rows[0]?.email;
    const found = email === undefined ? [] : await stripe.customersOf(userId, email, signal);
    if (found[0] !== undefined) {
      await pool.query('INSERT INTO model_me.billing_customers (customer_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [found[0], userId]);
      await pool.query(
        `UPDATE model_me.billing_customers c SET others = ARRAY(SELECT DISTINCT o FROM unnest(c.others || $2::text[]) o WHERE o <> c.customer_id)
          WHERE user_id = $1 AND NOT (c.others || c.customer_id) @> $2::text[]`,
        [userId, found],
      );
    }
    const row = (await pool.query<{ customer_id: string; others: string[] }>('SELECT customer_id, others FROM model_me.billing_customers WHERE user_id = $1', [userId])).rows[0];
    return row ? [row.customer_id, ...row.others] : [];
  };
  /** After a restore: whether this person is at Stripe at all. If not, there is nothing more to ask, and nothing is unknown. */
  const lookUp = async (userId: string, signal?: AbortSignal): Promise<string | undefined> => {
    const known = await customerOf(userId);
    if (known !== undefined || !(await account(userId))?.restored_at) return known;
    const [customer] = await everyCustomer(userId, signal);
    if (customer === undefined) await asOwner(pool, userId, (tx) => tx.query('UPDATE model_me.billing_accounts SET restored_at = NULL WHERE user_id = model_me.current_owner()'));
    return customer;
  };

  type Subscription = StripeSubscription & { customerId: string };
  /** `gone` are customers who were deleted at Stripe. */
  const everySubscription = async (customers: readonly string[], signal?: AbortSignal): Promise<{ all: Subscription[]; gone: Set<string> }> => {
    const all: Subscription[] = [];
    const gone = new Set<string>();
    for (const customerId of customers) {
      const theirs = await stripe.subscriptions(customerId, signal);
      if (theirs === null) gone.add(customerId);
      else all.push(...theirs.map((item) => ({ ...item, customerId })));
    }
    return { all, gone };
  };
  /** A page that was used names its subscription. As long as that one is not in the list, the list says nothing about what has ended. */
  const isToCome = (page: CheckoutPage, { all, gone }: { all: readonly Subscription[]; gone: ReadonlySet<string> }): boolean =>
    page.status === 'complete' && !gone.has(page.customerId ?? '') && !all.some((item) => item.id === page.subscriptionId);
  /**
   * Closes every page where one of these customers could still enter a card, also one that nobody here knows of. Rejects unless
   * Stripe confirms each. Whoever paid on one at this very moment has a subscription, which has to show among the others before
   * anything goes on. `known` is the page written down here. `still` is asked between finding the pages and closing them.
   */
  const closePages = async (customers: readonly string[], known: string | null, signal?: AbortSignal, still: () => Promise<boolean> = () => Promise.resolve(true)): Promise<void> => {
    const open = new Set<string>();
    for (const customerId of customers) for (const id of await stripe.openCheckouts(customerId, signal)) open.add(id);
    if (!(await still())) return;
    const used: CheckoutPage[] = [];
    for (const id of new Set([...(known === null ? [] : [known]), ...open])) {
      const page = await stripe.closeCheckout(id, signal);
      if (page.status === 'complete') used.push(page);
    }
    if (used.length === 0) return;
    const there = await everySubscription(customers, signal);
    if (used.some((page) => isToCome(page, there))) throw new ClassifiedError('billing_unavailable');
  };

  const readOnce = async (customerId: string, signal?: AbortSignal): Promise<string | undefined> => {
    // Its turn is taken before Stripe is asked. Of two readings the one that began later has the newer answer.
    const mine = (await pool.query<{ user_id: string; turn: string; customer_id: string; others: string[] }>(
      `UPDATE model_me.billing_customers SET turn = turn + 1, asked_at = clock_timestamp(), check_at = clock_timestamp() + ${TRY_AGAIN} WHERE customer_id = $1 OR $1 = ANY (others) RETURNING user_id, turn, customer_id, others`,
      [customerId],
    )).rows[0];
    if (!mine) return undefined;
    // The page at Stripe is read first: if it is over by then, what came of it is among the subscriptions read after it.
    const before = await account(mine.user_id);
    let customers = [mine.customer_id, ...mine.others];
    if (before?.restored_at) {
      customers = await everyCustomer(mine.user_id, signal);
      // Nobody here knows the terms of a page that was opened after the backup, so no card is taken there any more. If somebody
      // else has read Stripe meanwhile, a page that is open now may be a new one of ours.
      await closePages(customers, null, signal, async () => (await account(mine.user_id))?.restored_at != null);
    }
    const opened = before?.checkout_session_id ?? null;
    const page = opened === null ? null : await stripe.checkoutState(opened, signal).catch((error: unknown) => {
      logger.warn('billing.page_unknown', { ...diagnose(error) });
      return 'unknown' as const;
    });
    const found = await everySubscription(customers, signal);
    let { all } = found;
    const toCome = page !== null && page !== 'unknown' && isToCome(page, found);
    if (toCome) logger.warn('billing.plan_not_listed');
    const pageStillCounts = page === 'unknown' || page?.status === 'open' || toCome;
    // While the page is still open, a card was refused there and nothing is being processed. The person may
    // enter another one or start anew, which closes that page and ends this subscription with it.
    if (opened !== null && pageStillCounts && all.some((item) => item.status === 'incomplete') && (await stripe.checkoutState(opened, signal)).status === 'open') all = all.filter((item) => item.status !== 'incomplete');
    const standing = all.filter((item) => stands(item.status)).length;
    if (standing > 1) logger.error('billing.two_plans_for_one_account', { count: standing });
    const current = [...all].sort((a, b) => rank(b) - rank(a) || b.created - a.created)[0];
    const trialStart = all.flatMap((item) => item.trial_start ?? []).sort((a, b) => a - b)[0];

    const periodEnd = current ? Math.max(...current.items.data.map((item) => item.current_period_end)) : null;
    const endsAt = !current ? null : hasEnded(current) ? (current.ended_at ?? null) : (current.cancel_at ?? (current.cancel_at_period_end ? periodEnd : null));
    const every = current?.items.data[0]?.price.recurring?.interval;
    const bill = current?.latest_invoice;
    const failed = current?.status === 'past_due';
    const beingCharged = current !== undefined && isBeingCharged(current);
    // While one charge is being taken, the one after it is not the next.
    const goesOn = current !== undefined && !beingCharged && (current.status === 'trialing' || current.status === 'active') && endsAt === null;
    const trialEnd = current?.trial_end ?? null;
    const retryAt = failed ? (bill?.next_payment_attempt ?? null) : null;
    const open = bill && (retryAt !== null || (beingCharged && (bill.status === 'draft' || bill.status === 'open') && bill.amount_remaining > 0 && taxIsIn(bill))) ? bill : null;

    const accessEndedAt = toCome ? null : at(accessEnded(all, trialStart !== undefined || Boolean(before?.trial_started_at)));

    // Written down before the next bill is asked for, so that nobody who paid waits for that.
    const isWritten = await asOwner(pool, mine.user_id, async (tx) => {
      await lockPerson(tx);
      await tx.query('INSERT INTO model_me.billing_accounts (user_id) VALUES (model_me.current_owner()) ON CONFLICT (user_id) DO NOTHING');
      const restored = (await tx.query('SELECT 1 FROM model_me.billing_accounts WHERE user_id = model_me.current_owner() AND restored_at IS NOT NULL FOR UPDATE')).rowCount === 1;
      const written = await tx.query(
        `UPDATE model_me.billing_accounts
            SET turn = $1, synced_at = now(), restored_at = NULL, trial_started_at = COALESCE(trial_started_at, $2), subscription_id = $3, status = $4, billed_every = $5,
                trial_ends_at = $6, period_ends_at = $7, ends_at = $8, next_charge_at = $9, next_charge_cents = $10, currency = $11, retry_at = $12, being_charged = $13,
                checkout_session_id = CASE WHEN checkout_session_id = $14 THEN NULL ELSE checkout_session_id END, access_ended_at = $15
          WHERE user_id = model_me.current_owner() AND turn < $1`,
        [
          mine.turn, at(trialStart), current?.id ?? null, current?.status ?? null, every === 'month' || every === 'year' ? every : null,
          at(trialEnd), at(periodEnd), at(endsAt), at(retryAt), open?.amount_remaining ?? null, open?.currency ?? null, at(retryAt), beingCharged, pageStillCounts ? null : opened, accessEndedAt,
        ],
      );
      // They may have been told between the backup and the restore. So what is reached now is taken as said.
      if (restored && written.rowCount === 1) {
        const used = (await tx.query<{ bytes: string }>('SELECT coalesce(sum(bytes), 0)::text AS bytes FROM model_me.storage_used')).rows[0]?.bytes ?? 0;
        await noteThreshold(tx, mine.user_id, { usedBytes: Number(used), limitBytes: storageOf(current?.status ?? null) }, 'passed');
      }
      // Somebody who is blocked has no plan, wherever this one came from (decision 0031).
      if (written.rowCount === 1 && stands(current?.status ?? null)) {
        await tx.query(`INSERT INTO model_me.plan_endings AS e (user_id) SELECT b.user_id FROM model_me.account_blocks b WHERE b.user_id = model_me.current_owner() AND b.lifted_at IS NULL
          ON CONFLICT (user_id) DO UPDATE SET asked_at = now(), turn = e.turn + 1, attempts = 0, next_try_at = now(), done_at = NULL, spares = NULL WHERE e.done_at IS NOT NULL`);
      }
      if (deleteAfterPlan && written.rowCount === 1) await noteAccess(tx, mine.user_id, current?.status ?? null, accessEndedAt);
      // The portal opens for the one whose plan counts.
      if (current && current.customerId !== mine.customer_id) {
        await tx.query('UPDATE model_me.billing_customers SET others = array_remove(others, $3) || customer_id, customer_id = $3 WHERE user_id = $1 AND turn = $2 AND customer_id <> $3', [mine.user_id, mine.turn, current.customerId]);
      }
      return written.rowCount === 1;
    });
    // As long as a card can be entered somewhere, the next look is near, whatever this one found.
    let soon = pageStillCounts || beingCharged || current?.status === 'incomplete';
    if (goesOn) {
      try {
        const next = await stripe.nextBill(current, signal);
        if (next !== null) {
          await asOwner(pool, mine.user_id, (tx) => tx.query(
            'UPDATE model_me.billing_accounts SET next_charge_at = $2, next_charge_cents = $3, currency = $4 WHERE user_id = model_me.current_owner() AND turn = $1',
            [mine.turn, at(current.status === 'trialing' ? trialEnd : periodEnd), next.cents, next.currency],
          ));
        }
      } catch (error) {
        logger.warn('billing.next_charge_unknown', { ...diagnose(error) });
        soon = true;
      }
    }
    // The next look: in a day, or shortly after something is due to change, whichever is first. If something was
    // heard meanwhile this is no longer the last turn, and the look that is due then stays due.
    await pool.query(
      `UPDATE model_me.billing_customers SET check_at = LEAST(now() + CASE WHEN $4 THEN ${SOON} ELSE ${CHECK_EVERY} END, (SELECT min(d) + interval '5 minutes' FROM unnest($3::timestamptz[]) d WHERE d > now()))
        WHERE user_id = $1 AND turn = $2`,
      [mine.user_id, mine.turn, [at(trialEnd), at(periodEnd), at(endsAt), at(retryAt), current?.status === 'incomplete' ? at(current.created + FIRST_PAYMENT_S) : null].filter((item) => item !== null), soon],
    );
    return isWritten ? mine.turn : undefined;
  };
  const sync: Plans['sync'] = async (customerId, signal) => {
    try { return await readOnce(customerId, signal); } finally { options.afterReading?.(); }
  };

  /**
   * Lets one page at Stripe be made at a time, and none while the account is being closed, is blocked, or still has a plan that a block ended.
   * Nor while the files of an ended plan are being deleted, unless it is for that. Whoever has not seen yet that they are gone reads the page again first.
   * What is held has a name, `lease`: whoever was held up for longer than it lasts finds another one there, or none, and writes nothing down and gives nothing back.
   */
  const alone = async <T>(userId: string, work: (before: Account, lease: string) => Promise<T>, forDeletion = false): Promise<T> => {
    const lease = `${forDeletion ? DELETION : ''}${randomUUID()}`;
    const before = await asOwner(pool, userId, async (tx) => {
      // A block holds the same line (auth/blocks.ts): it comes before this, or finds what this writes and waits for its end.
      await lockPerson(tx);
      if ((await tx.query('SELECT 1 FROM model_me.account_blocks WHERE user_id = model_me.current_owner() AND lifted_at IS NULL')).rowCount !== 0) throw new OperationError('unauthenticated');
      if ((await tx.query('SELECT 1 FROM model_me.plan_endings WHERE user_id = model_me.current_owner() AND done_at IS NULL')).rowCount !== 0) throw new RateLimited(60);
      const deletion = deleteAfterPlan && !forDeletion ? await deletionOf(tx) : null;
      if (deletion === 'under_way') throw new RateLimited(60);
      if (deletion === 'not_seen') throw new OperationError('offer_changed');
      await tx.query('INSERT INTO model_me.billing_accounts (user_id) VALUES (model_me.current_owner()) ON CONFLICT (user_id) DO NOTHING');
      return (await tx.query<Account>(
        `UPDATE model_me.billing_accounts SET busy_until = clock_timestamp() + $1 * interval '1 millisecond', busy_id = $2
          WHERE user_id = model_me.current_owner() AND (busy_until IS NULL OR busy_until < clock_timestamp()) AND (closing_at IS NULL OR closing_at < now() - ${CLOSING}) RETURNING *`,
        [BUSY_MS, lease],
      )).rows[0];
    });
    if (!before) throw new RateLimited(5);
    try {
      return await work(before, lease);
    } finally {
      await asOwner(pool, userId, (tx) => tx.query('UPDATE model_me.billing_accounts SET busy_until = NULL, busy_id = NULL WHERE user_id = model_me.current_owner() AND busy_id = $1', [lease])).catch(() => undefined);
    }
  };

  /** What Stripe would charge has to be what the page says. Otherwise nobody is sent there. */
  const checkPrice = async (every: Interval, signal: AbortSignal): Promise<void> => {
    const found = await stripe.price(prices[every], signal);
    const right = found.active && found.currency === PLAN.currency && found.unit_amount === PLAN.prices[every] && found.recurring?.interval === every && found.recurring.interval_count === 1
      // The page says that tax is added, so it must not be in the price already.
      && (!automaticTax || found.tax_behavior === 'exclusive');
    if (right) return;
    logger.error('billing.price_differs', { every });
    throw new ClassifiedError('billing_refused');
  };

  return {
    sync,
    customerOf,
    people: async () => (await pool.query<{ user_id: string }>('SELECT user_id FROM model_me.billing_customers c WHERE NOT EXISTS (SELECT 1 FROM model_me.billing_accounts a WHERE a.user_id = c.user_id AND a.restored_at IS NOT NULL) ORDER BY user_id')).rows.map((row) => row.user_id),
    heard: async (eventId, customerId) => {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const first = (await client.query('INSERT INTO model_me.billing_events (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING', [eventId])).rowCount === 1;
        // Written down together: from here on the look happens, whatever becomes of this process.
        const known = first && customerId !== undefined && (await client.query('UPDATE model_me.billing_customers SET check_at = now(), turn = turn + 1 WHERE customer_id = $1 OR $1 = ANY (others)', [customerId])).rowCount === 1;
        await client.query('COMMIT');
        return { first, known };
      } catch (error) {
        await client.query('ROLLBACK').catch(() => { broken = true; });
        throw error;
      } finally {
        client.release(broken);
      }
    },
    checkDue: async (signal) => {
      try {
        const restored = await pool.query<{ user_id: string }>(
          `SELECT user_id FROM model_me.billing_accounts a WHERE restored_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM model_me.billing_customers c WHERE c.user_id = a.user_id) ORDER BY user_id LIMIT ${CHECK_BATCH}`,
        );
        for (const { user_id: userId } of restored.rows) {
          if (signal?.aborted) return;
          try {
            await lookUp(userId, signal);
          } catch (error) {
            if (signal?.aborted) return;
            logger.warn('billing.check_failed', { ...diagnose(error) });
            if (diagnose(error).reason !== 'billing_refused') break;
          }
        }
        const due = await pool.query<{ customer_id: string }>(`SELECT customer_id FROM model_me.billing_customers WHERE check_at <= now() ORDER BY check_at LIMIT ${CHECK_BATCH}`);
        for (const { customer_id: customerId } of due.rows) {
          if (signal?.aborted) return;
          try {
            await sync(customerId, signal);
          } catch (error) {
            if (signal?.aborted) return;
            logger.warn('billing.check_failed', { ...diagnose(error) });
            // If Stripe is not there for one it is not there for the others. They stay due.
            if (diagnose(error).reason !== 'billing_refused') break;
          }
        }
        await pool.query(`DELETE FROM model_me.billing_events WHERE received_at < now() - ${EVENTS_KEPT}`);
      } catch (error) {
        logger.warn('billing.check_failed', { ...diagnose(error) });
      }
    },
    next: async () => (await pool.query<{ ms: number | null }>(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM model_me.billing_accounts a WHERE restored_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM model_me.billing_customers c WHERE c.user_id = a.user_id)) THEN 0
              ELSE (SELECT (extract(epoch FROM min(check_at) - now()) * 1000)::float8 FROM model_me.billing_customers) END AS ms`,
    )).rows[0]?.ms ?? null,
    show: async (userId) => {
      const row = read(await account(userId));
      const status = row?.status ?? null;
      const state = ({ trialing: 'trial', active: 'running', past_due: 'payment_failed', unpaid: 'unpaid', paused: 'paused', incomplete: 'pending', canceled: 'ended' } as const)[status as 'trialing'] as z.input<typeof planPlan>['state'] | undefined;
      const trial = !row?.trial_started_at;
      return {
        limitBytes: storageOf(status),
        plan: !row || state === undefined ? null : {
          state,
          every: row.billed_every,
          trialEndsAt: state === 'trial' ? (row.trial_ends_at?.toISOString() ?? null) : null,
          nextCharge: row.next_charge_at && row.next_charge_cents !== null && row.currency !== null ? { at: row.next_charge_at.toISOString(), cents: Math.max(Number(row.next_charge_cents), 0), currency: row.currency } : null,
          beingCharged: row.being_charged ? { amount: row.next_charge_cents !== null && row.currency !== null ? { cents: Number(row.next_charge_cents), currency: row.currency } : null } : null,
          endsAt: row.ends_at?.toISOString() ?? null,
        },
        offer: stands(status) ? null : {
          trialEndsAt: trial ? trialEndFor(now()).toISOString() : null,
          goodUntil: new Date(now() + OFFER_MS).toISOString(),
          trial: trial ? { days: PLAN.trial.days, storageBytes: PLAN.trial.storageBytes } : null,
          prices: { ...PLAN.prices },
          currency: PLAN.currency,
          taxAdded: automaticTax,
          storageBytes: PLAN.storageBytes,
        },
        ...(deleteAfterPlan ? { afterPlan: await asOwner(pool, userId, shownOf) } : {}),
      };
    },
    refresh: async (userId) => {
      // Not again for a page that is loaded over and over, unless something was heard meanwhile.
      // Taken in one step, so that of two loads at once only one asks.
      const customerId = (await pool.query<{ customer_id: string }>(
        `UPDATE model_me.billing_customers SET asked_at = clock_timestamp(), check_at = clock_timestamp() + ${TRY_AGAIN}
          WHERE user_id = $1 AND (check_at <= now() OR asked_at IS NULL OR asked_at < clock_timestamp() - $2 * interval '1 millisecond') RETURNING customer_id`,
        [userId, REFRESH_MS],
      )).rows[0]?.customer_id;
      try {
        // Of somebody who was never at Stripe there is nothing to ask, except after a restore.
        const signal = AbortSignal.timeout(REFRESH_MS);
        const found = customerId ?? ((await customerOf(userId)) === undefined ? await lookUp(userId, signal) : null);
        if (found === null) return false;
        if (found !== undefined) await sync(found, signal);
        return true;
      } catch (error) {
        logger.warn('billing.refresh_failed', { ...diagnose(error) });
        return false;
      }
    },
    start: ({ userId, email }, every, trialEndsAt) =>
      alone(userId, async (before, lease) => {
        read(before);
        const asShown = (current: Account | undefined): boolean =>
          current?.trial_started_at ? trialEndsAt === null : trialEndsAt !== null && stillOffered(trialEndsAt, now());
        if (!asShown(before)) throw new OperationError('offer_changed');
        // However many pages there are to close: nothing is asked of Stripe any more once somebody else may begin.
        const signal = AbortSignal.timeout(BUSY_MS - 20_000);
        let customers = await everyCustomer(userId, signal);
        if (customers[0] === undefined) {
          const made = await stripe.createCustomer(userId, email, signal);
          await pool.query('INSERT INTO model_me.billing_customers (customer_id, user_id) VALUES ($1, $2)', [made, userId]);
          customers = [made];
        }
        // A page that is still open somewhere could start a second plan, so every one is closed before looking what there is.
        // Also one that is not written down here, because the process that opened it ended before.
        await closePages(customers, before.checkout_session_id, signal);
        await sync(customers[0] ?? '', signal);
        const current = await account(userId);
        if (stands(current?.status ?? null)) throw new OperationError('plan_running');
        // Stripe may know of a trial that was not heard of here.
        if (!asShown(current)) throw new OperationError('offer_changed');
        await checkPrice(every, signal);
        // Whatever was to be ended was, or nobody would come this far. A block from now on waits for this page.
        const endings = Number((await pool.query<{ turn: string }>('SELECT turn FROM model_me.plan_endings WHERE user_id = $1', [userId])).rows[0]?.turn ?? 0);
        const customerId = (await customerOf(userId)) ?? '';
        const session = await stripe.openCheckout({
          customerId,
          userId,
          priceId: prices[every],
          endings,
          trialEnd: trialEndsAt === null ? undefined : trialEndsAt.getTime() / 1_000,
          // Stripe takes no less than 30 minutes, counted by its own clock.
          expiresAt: Math.ceil((now() + CHECKOUT_MS) / 1_000) + 30,
          automaticTax,
          message: beforeTheCard(every, trialEndsAt, planPage, automaticTax),
          successUrl: back,
          cancelUrl: planPage,
        }, signal);
        // Nobody has the address until it is written down here. If this process ends before, the next start closes the page all the same.
        const isMine = await asOwner(pool, userId, async (tx) => {
          const kept = await tx.query('UPDATE model_me.billing_accounts SET checkout_session_id = $1 WHERE user_id = model_me.current_owner() AND busy_id = $2 AND busy_until > clock_timestamp()', [session.id, lease]);
          if (kept.rowCount !== 1) return false;
          // Looked at from now on until it is over, in case no message comes. A look that began before this page was there no longer says when the next one is.
          await tx.query(`UPDATE model_me.billing_customers SET turn = turn + 1, check_at = LEAST(check_at, now() + ${SOON}) WHERE user_id = $1`, [userId]);
          return true;
        });
        if (isMine) return session.url;
        // It took too long, and somebody else may be at it: another start, or a deletion that found no page.
        await stripe.closeCheckout(session.id, AbortSignal.timeout(REFRESH_MS)).catch(() => undefined);
        throw new RateLimited(5);
      }),
    manage: async (userId, cancel) => {
      read(await account(userId));
      const customerId = await customerOf(userId);
      if (customerId === undefined) return null;
      const row = cancel ? await account(userId) : undefined;
      if (row?.subscription_id && stands(row.status) && row.ends_at === null) {
        try {
          return await stripe.openPortal(customerId, back, row.subscription_id);
        } catch (error) {
          // Not every plan can be cancelled that way, such as one that was cancelled a moment ago. The portal itself says what can be done.
          if (!(error instanceof StripeRefused)) throw error;
        }
      }
      return stripe.openPortal(customerId, back);
    },
    whileNothingRuns: (userId, signal, work) =>
      alone(userId, async (before, lease) => {
        read(before);
        const limit = AbortSignal.any([signal, AbortSignal.timeout(BUSY_MS - 20_000)]);
        const customers = await everyCustomer(userId, limit);
        if (customers[0] === undefined) return undefined;
        // Somebody may be paying on it this very moment. What comes of a page that is over is among what is read after it.
        for (const customerId of customers) if ((await stripe.openCheckouts(customerId, limit)).length > 0) return undefined;
        const turn = await sync(customers[0], limit);
        if (turn === undefined) return undefined;
        const [said, since] = [stripe.time(), performance.now()];
        if (said !== undefined && Math.abs(said - now()) <= CLOCK_MS) return work({ turn, lease, time: () => said + performance.now() - since });
        logger.error('billing.clocks_differ');
        return undefined;
      }, true),
    end: async (userId, signal, spares) => {
      const goes = (item: StripeSubscription): boolean => !hasEnded(item) && (spares === undefined || endingsBefore(item) < spares);
      const row = await asOwner(pool, userId, async (tx) => {
        await tx.query('INSERT INTO model_me.billing_accounts (user_id) VALUES (model_me.current_owner()) ON CONFLICT (user_id) DO NOTHING');
        return (await tx.query<{ busy: boolean; checkout_session_id: string | null }>(
          'UPDATE model_me.billing_accounts SET closing_at = now() WHERE user_id = model_me.current_owner() RETURNING COALESCE(busy_until > clock_timestamp(), false) AND NOT COALESCE(starts_with(busy_id, $1), false) AS busy, checkout_session_id',
          [DELETION],
        )).rows[0];
      });
      // A page at Stripe is being made this moment, and its id is not known yet. The closing runs again. A deletion makes none, and stops at the reading below.
      if (row?.busy) throw new RateLimited(5);
      // Of somebody who was never sent to Stripe there is nothing to ask: a page is only made once the customer is written down.
      const customerId = await lookUp(userId, signal);
      if (customerId === undefined) return;
      const customers = await everyCustomer(userId, signal);
      // First every page, so that nothing can begin any more, and only then what there is.
      await closePages(customers, row?.checkout_session_id ?? null, signal);
      for (const item of (await everySubscription(customers, signal)).all) if (goes(item)) await stripe.cancelNow(item.id, signal);
      // Believed only when Stripe says so.
      if ((await everySubscription(customers, signal)).all.some(goes)) throw new ClassifiedError('billing_unavailable');
      await sync(customerId, signal);
    },
  };
}
