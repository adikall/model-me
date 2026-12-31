import type pg from 'pg';
import { WAS_CLOUD } from '../account/closing.ts';

/**
 * Shutting one account out, and letting it in again (decision 0027). The list of invited addresses
 * does not decide that any more once sign-up is open. Only the operator's command calls this
 * (cli/account-command.ts); there is no route and no page for it.
 *
 * A block is a row, and every place that asks whether somebody is admitted reads it (admission.ts).
 * So it counts from the next request on, for the person, for every agent they connected and for every
 * key. Browser sessions are ended besides. Agents and keys are kept, and work again when it is lifted.
 */
export const BLOCK_REASONS = {
  abuse: 'reported or found to harm somebody',
  illegal_content: 'content that is against the law',
  fraud: 'a payment or an identity that is not theirs',
  security: 'the account seems to be in somebody else’s hands',
  legal_order: 'a court or an authority ordered it',
  other: 'anything else',
} as const;
export type BlockReason = keyof typeof BLOCK_REASONS;
export const isBlockReason = (value: string): value is BlockReason => Object.hasOwn(BLOCK_REASONS, value);

type Db = Pick<pg.Client, 'query'>;

export const accountOf = async (db: Db, email: string): Promise<string | undefined> =>
  (await db.query<{ id: string }>('SELECT "id" FROM model_me_auth."user" WHERE lower("email") = $1', [email.trim().toLowerCase()])).rows[0]?.id;

/** Whether there may be something at Stripe that has to end. After a restore nobody knows of whom, unless this installation never was the Cloud edition. */
const MAY_HAVE_A_PLAN = `(EXISTS (SELECT 1 FROM model_me.billing_customers WHERE user_id = $1)
  OR EXISTS (SELECT 1 FROM model_me.billing_accounts WHERE user_id = $1 AND (restored_at IS NULL OR ${WAS_CLOUD})))`;

/**
 * One transaction, so that there is no moment with the block and without the end of the sessions, or
 * without the note that the plan has to end at Stripe (decision 0031). That is done afterwards by the
 * service (account/plan-endings.ts): nothing here waits for Stripe.
 */
export async function blockAccount(db: Db, email: string, reason: BlockReason): Promise<'blocked' | 'blocked_before' | 'no_account'> {
  const userId = await accountOf(db, email);
  if (userId === undefined) return 'no_account';
  await db.query('BEGIN');
  try {
    // A plan that is being started holds the same line (billing/plans.ts): either it is seen here, or it sees the block.
    if ((await db.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = $1 FOR UPDATE', [userId])).rowCount !== 1) {
      await db.query('ROLLBACK');
      return 'no_account';
    }
    await db.query("SELECT set_config('model_me.owner_id', $1, true)", [userId]);
    await db.query('DELETE FROM model_me_auth."session" WHERE "userId" = $1', [userId]);
    const made = await db.query('INSERT INTO model_me.account_blocks (user_id, reason) VALUES ($1, $2) ON CONFLICT (user_id) WHERE lifted_at IS NULL DO NOTHING', [userId, reason]);
    // A second command does not begin again what the first one asked for.
    const anew = made.rowCount === 1 ? 'UPDATE SET asked_at = now(), turn = e.turn + 1, attempts = 0, next_try_at = now(), done_at = NULL, spares = NULL' : 'NOTHING';
    await db.query(`INSERT INTO model_me.plan_endings AS e (user_id) SELECT $1 WHERE ${MAY_HAVE_A_PLAN} ON CONFLICT (user_id) DO ${anew}`, [userId]);
    // What a blocked account holds waits for the operator (decision 0032). A deletion that is under way ends after the piece it is at.
    await db.query('DELETE FROM model_me.file_countdowns WHERE user_id = $1', [userId]);
    await db.query('COMMIT');
    return made.rowCount === 1 ? 'blocked' : 'blocked_before';
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

export async function unblockAccount(db: Db, email: string): Promise<'unblocked' | 'not_blocked' | 'no_account'> {
  const userId = await accountOf(db, email);
  if (userId === undefined) return 'no_account';
  return (await db.query('UPDATE model_me.account_blocks SET lifted_at = now() WHERE user_id = $1 AND lifted_at IS NULL', [userId])).rowCount === 1 ? 'unblocked' : 'not_blocked';
}

export interface BlockRecord {
  email: string;
  reason: string;
  blockedAt: Date;
  liftedAt: Date | null;
  /** What becomes of the plan, for the last block of a person who may have had one. */
  plan: { askedAt: Date; attempts: number; doneAt: Date | null } | null;
}

/** Every block there was, of the accounts that are still here, newest first. */
export async function listBlocks(db: Db): Promise<BlockRecord[]> {
  const { rows } = await db.query<Omit<BlockRecord, 'plan'> & { askedAt: Date | null; attempts: number; doneAt: Date | null }>(
    `SELECT u."email", b.reason, b.blocked_at AS "blockedAt", b.lifted_at AS "liftedAt", e.asked_at AS "askedAt", e.attempts, e.done_at AS "doneAt"
       FROM model_me.account_blocks b JOIN model_me_auth."user" u ON u."id" = b.user_id
       LEFT JOIN model_me.plan_endings e ON e.user_id = b.user_id AND NOT EXISTS (SELECT 1 FROM model_me.account_blocks later WHERE later.user_id = b.user_id AND later.blocked_at > b.blocked_at)
      ORDER BY b.blocked_at DESC, b.id DESC`,
  );
  return rows.map(({ askedAt, attempts, doneAt, ...block }) => ({ ...block, plan: askedAt === null ? null : { askedAt, attempts, doneAt } }));
}
