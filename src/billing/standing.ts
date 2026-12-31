import type pg from 'pg';
import type { Tx } from '../db/tx.ts';
import { OperationError } from '../ops/errors.ts';
import { stands } from './terms.ts';
import type { PlanStatus } from './terms.ts';

/**
 * What others have to know of somebody's plan: the page that closes their account, and the command that
 * shuts them out. Read from the copy that is kept here (plans.ts), without asking Stripe.
 */

/** Of the person this transaction acts for. After a restore it is not known until Stripe was read again, which takes a minute. */
export async function statusOf(tx: Tx): Promise<PlanStatus | null> {
  const row = (await tx.query<{ status: PlanStatus | null; restored_at: Date | null }>('SELECT status, restored_at FROM model_me.billing_accounts WHERE user_id = model_me.current_owner()')).rows[0];
  if (row?.restored_at) throw new OperationError('service_unavailable');
  return row?.status ?? null;
}

/** What would end with the account, for the person this transaction acts for. */
export async function standingOf(tx: Tx): Promise<'trial' | 'plan' | null> {
  const status = await statusOf(tx);
  if (!stands(status)) return null;
  return status === 'trialing' ? 'trial' : 'plan';
}

interface Row { customer_id: string | null; others: string[] | null; restored_at: Date | null; status: PlanStatus | null; trial_ends_at: Date | null; ends_at: Date | null; page: boolean; attempts: number; done_at: Date | null }

/** For the operator who has just blocked this account: what becomes of the plan (decision 0031). Nothing where there never was one. `cloud`: whether this installation can end it. */
export async function endingOfBlocked(db: Pick<pg.Client, 'query'>, userId: string, cloud: boolean): Promise<string[]> {
  await db.query('BEGIN');
  const row = await (async () => {
    await db.query("SELECT set_config('model_me.owner_id', $1, true)", [userId]);
    return (await db.query<Row>(
      `SELECT c.customer_id, c.others, a.restored_at, a.status, a.trial_ends_at, a.ends_at, a.checkout_session_id IS NOT NULL AS page, e.attempts, e.done_at
         FROM model_me.plan_endings e LEFT JOIN model_me.billing_accounts a ON a.user_id = e.user_id LEFT JOIN model_me.billing_customers c ON c.user_id = e.user_id WHERE e.user_id = $1`,
      [userId],
    )).rows[0];
  })().finally(() => db.query('ROLLBACK'));
  if (!row) return [];
  const { restored_at: restored, status, trial_ends_at: trialEnd, ends_at: end } = row;
  const customers = row.customer_id === null ? [] : [row.customer_id, ...(row.others ?? [])];
  const atStripe = customers.length > 0 ? `customer ${customers.join(', ')} in the Stripe dashboard` : 'look in the Stripe dashboard by address';
  if (row.done_at) return [`Plan: Stripe confirmed on ${row.done_at.toISOString()} that nothing runs any more and no payment page is open. To refund something: ${atStripe}.`];
  const said = ((): string => {
    if (restored) return 'not known, because this database was restored and Stripe was not read again since';
    if (!stands(status)) return row.page ? 'no plan, but a payment page that may still be open' : 'no plan';
    if (status === 'trialing') return `a trial until ${(end ?? trialEnd)?.toISOString() ?? 'a day that is not known'}`;
    return end ? `a plan that was cancelled and would end on ${end.toISOString()}` : 'a plan that runs';
  })();
  if (!cloud) {
    return [
      `Plan: NOT ended. This is not the Cloud edition, so nothing here can end it. What was known last: ${said}.`,
      `It stays written down, and the service reports it every hour. Until it runs with the payment settings again, end it by hand: ${atStripe}.`,
    ];
  }
  return [
    `Plan: NOT ended yet, because Stripe has not confirmed it. It ends there with every payment page that is still open. What Stripe said last: ${said}.`,
    'Then no further bill is made, and nothing is refunded. The running service goes on with it: it looks within about a minute while somebody uses it, and within the hour at the latest, and from then on tries again every few minutes until Stripe confirms it. `account blocks` says when that was, and this command once more tries at once.',
    `A payment that is already being taken cannot be stopped from here. To see or refund it: ${atStripe}.`,
  ];
}
