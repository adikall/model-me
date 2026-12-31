import type pg from 'pg';
import { RateLimited } from '../auth/rate-limit.ts';
import { asOwner } from '../db/tx.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { END_SUBSCRIPTION } from './closing.ts';

/**
 * Ends what somebody who was blocked still has at Stripe (decision 0031). The block wrote it down in its own
 * transaction (auth/blocks.ts). It stays written down until Stripe confirmed it, whatever becomes of this process, and is
 * tried again meanwhile. Two processes at the same one do no harm: ending a plan may be done twice, as for a closing.
 *
 * A process that has nothing to do with plans leaves it alone and tells the operator.
 */
export interface PlanEndings {
  /** Does what is due, one after the other. Never rejects. */
  look(signal?: AbortSignal): Promise<void>;
  /** The same for one person, for whoever waits for it. Rejects when it could not be done now. */
  one(userId: string, signal?: AbortSignal): Promise<void>;
  /** In how many milliseconds one is due next. Null where nobody is waiting. */
  next(): Promise<number | null>;
}

/** Ends everything of one person at Stripe, whenever it was made, and closes every open page. Rejects unless Stripe confirms it. With `spares`, what was begun after the ending of that number stays. */
export type EndPlan = (userId: string, signal: AbortSignal, spares?: number) => Promise<void>;

const BATCH = 100;
const LIMIT_MS = 60_000;
/** Longer than one try may take, so nobody else tries the same meanwhile. */
const TRY_AGAIN = "interval '2 minutes'";
const REPORT_EVERY_MS = 60 * 60_000;

export function createPlanEndings({ pool, logger, end }: { pool: pg.Pool; logger: Logger; /** Absent where this process has no payment settings. */ end?: EndPlan | undefined }): PlanEndings {
  let reportedAt = -Infinity;

  const report = async (): Promise<void> => {
    if (performance.now() - reportedAt < REPORT_EVERY_MS) return;
    const count = Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM model_me.plan_endings WHERE done_at IS NULL')).rows[0]?.n ?? 0);
    if (count === 0) return;
    reportedAt = performance.now();
    logger.error('account.plan_endings_need', { reason: END_SUBSCRIPTION, count });
  };

  const one = async (userId: string, work: EndPlan, signal: AbortSignal | undefined): Promise<void> => {
    const taken = (await pool.query<{ turn: string; spares: string | null }>(
      `UPDATE model_me.plan_endings e SET attempts = attempts + 1, next_try_at = now() + ${TRY_AGAIN}
        WHERE user_id = $1 AND done_at IS NULL AND next_try_at <= now()
        RETURNING turn, CASE WHEN NOT EXISTS (SELECT 1 FROM model_me.account_blocks b WHERE b.user_id = e.user_id AND b.lifted_at IS NULL) THEN spares END AS spares`,
      [userId],
    )).rows[0];
    if (!taken) return;
    const limit = AbortSignal.timeout(LIMIT_MS);
    // Everything ends, also when the block was lifted meanwhile: nobody can have chosen another plan before this is done. Only what comes out of a
    // restore can meet one that was chosen after it was done, in the time that the backup does not know.
    await work(userId, signal ? AbortSignal.any([signal, limit]) : limit, taken.spares === null ? undefined : Number(taken.spares));
    const done = await asOwner(pool, userId, async (tx) => {
      // The copy of the plan comes before this list, as for whoever writes down what Stripe says (decision 0028).
      await tx.query('SELECT 1 FROM model_me.billing_accounts WHERE user_id = model_me.current_owner() FOR UPDATE');
      const { rowCount } = await tx.query('UPDATE model_me.plan_endings SET done_at = now(), spares = NULL WHERE user_id = model_me.current_owner() AND turn = $1 AND done_at IS NULL', [taken.turn]);
      // Ending holds up every new plan for an hour, for the sake of a closing. Whoever is let in again need not wait for that.
      if (rowCount === 1) await tx.query('UPDATE model_me.billing_accounts SET closing_at = NULL WHERE user_id = model_me.current_owner() AND NOT EXISTS (SELECT 1 FROM model_me.closings c WHERE c.user_id = model_me.current_owner() AND c.workspace_id IS NULL)');
      return rowCount === 1;
    });
    if (done) logger.info('account.plan_ended');
  };

  return {
    one: async (userId, signal) => { if (end) await one(userId, end, signal); },
    next: async () => (await pool.query<{ ms: number | null }>('SELECT (extract(epoch FROM min(next_try_at) - now()) * 1000)::float8 AS ms FROM model_me.plan_endings WHERE done_at IS NULL')).rows[0]?.ms ?? null,
    look: async (signal) => {
      try {
        if (!end) {
          await report();
          return;
        }
        // Blocked by a process that knew nothing of plans, or in a backup: nobody who is blocked is left out.
        await pool.query(`INSERT INTO model_me.plan_endings (user_id) SELECT b.user_id FROM model_me.account_blocks b
          WHERE b.lifted_at IS NULL AND NOT EXISTS (SELECT 1 FROM model_me.plan_endings e WHERE e.user_id = b.user_id) ON CONFLICT DO NOTHING`);
        const due = await pool.query<{ user_id: string }>(`SELECT user_id FROM model_me.plan_endings WHERE done_at IS NULL AND next_try_at <= now() ORDER BY next_try_at LIMIT ${BATCH}`);
        for (const { user_id: userId } of due.rows) {
          if (signal?.aborted) return;
          try {
            await one(userId, end, signal);
          } catch (error) {
            if (signal?.aborted) return;
            if (error instanceof RateLimited) {
              // Somebody is being sent to Stripe this very moment. That page is closed as soon as it is known.
              await pool.query("UPDATE model_me.plan_endings SET next_try_at = now() + interval '10 seconds' WHERE user_id = $1 AND done_at IS NULL", [userId]);
              continue;
            }
            logger.warn('account.plan_ending_failed', { ...diagnose(error) });
            // If Stripe is not there for one it is not there for the others. They stay due.
            if (error instanceof ClassifiedError && error.reason === 'billing_unavailable') return;
          }
        }
      } catch (error) {
        logger.warn('account.plan_ending_failed', { ...diagnose(error) });
      }
    },
  };
}
