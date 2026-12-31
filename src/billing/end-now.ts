import { setTimeout as wait } from 'node:timers/promises';
import { createPlanEndings } from '../account/plan-endings.ts';
import { RateLimited } from '../auth/rate-limit.ts';
import { loadConfig } from '../config/index.ts';
import { createPool } from '../db/pool.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { createPlans } from './plans.ts';
import { createStripe } from './stripe.ts';

/** The operator waits for it. */
const LIMIT_MS = 60_000;

/**
 * Ends the plan of somebody who was blocked a moment ago, in the process of the operator's command (decision 0031): it cannot wake the service, which may
 * look only an hour later while nobody uses it. It is the same work on the same note, so nothing is lost if it fails here: the note stays, and the
 * service goes on with it. Never rejects. Nothing where these settings are not those of the Cloud edition.
 */
export async function endPlanNow(env: NodeJS.ProcessEnv, logger: Logger, userId: string): Promise<void> {
  let pool: ReturnType<typeof createPool> | undefined;
  try {
    const config = loadConfig(env);
    if (!config.cloud) return;
    const { stripe } = config.cloud;
    pool = createPool(config.database, logger);
    const plans = createPlans({ pool, logger, stripe: createStripe(stripe), prices: stripe.prices, automaticTax: stripe.automaticTax, site: config.http.browserOrigins[0] ?? config.http.publicUrl, deleteAfterPlan: config.cloud.deleteAfterPlan });
    const endings = createPlanEndings({ pool, logger, end: (id, signal, spares) => plans.end(id, signal, spares) });
    const signal = AbortSignal.timeout(LIMIT_MS);
    for (;;) {
      // It may have been tried a moment ago, by this command or by the service, and then the next try is minutes away. Whoever runs it means now.
      await pool.query('UPDATE model_me.plan_endings SET next_try_at = now() WHERE user_id = $1 AND done_at IS NULL', [userId]);
      try {
        await endings.one(userId, signal);
        return;
      } catch (error) {
        // They are being sent to Stripe this very moment. That page is closed as soon as it is known.
        if (!(error instanceof RateLimited)) throw error;
        await wait(2_000, undefined, { signal });
      }
    }
  } catch (error) {
    logger.warn('account.plan_ending_failed', { ...diagnose(error) });
  } finally {
    await pool?.end().catch(() => undefined);
  }
}
