import type { Router } from 'express';
import type pg from 'pg';
import type { ClosingPlan } from '../account/close.ts';
import { END_SUBSCRIPTION } from '../account/closing.ts';
import type { ClosingStep } from '../account/closing.ts';
import { createPlanEndings } from '../account/plan-endings.ts';
import type { OwnerSessions } from '../auth/owner-session.ts';
import type { CloudConfig } from '../config/cloud.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import type { RemovalOutbox } from '../backup/outbox.ts';
import type { Looks } from '../looks.ts';
import type { MediaStore } from '../media/store.ts';
import type { UploadRefusal } from '../quota/allowance.ts';
import { createMailer } from '../quota/mail.ts';
import { nextNotice, noteMissed, noteThreshold, sendNotices } from '../quota/notices.ts';
import { createStorage, sweepReservations } from '../quota/storage.ts';
import type { Storage } from '../quota/storage.ts';
import { createAfterPlan } from './after-plan.ts';
import { createPlans, limitOf } from './plans.ts';
import { goneOf } from './countdown.ts';
import { createBillingRoutes } from './routes.ts';
import { standingOf } from './standing.ts';
import { createStripe } from './stripe.ts';

/**
 * Everything the Cloud edition adds, put together in one place. src/runtime.ts loads this file only
 * when the edition is `cloud`, so a Community service never has any of it in memory.
 */
export interface Cloud {
  storage: Storage;
  /** Whether an agent that is about to send files has to be told no. It is told before it sends one. */
  newFilesRefused: (workspaceId: string) => Promise<UploadRefusal | null>;
  routes: Router;
  /** For the closing of an account: ends what the person pays for. */
  closing: ClosingStep;
  /** For the page that closes an account: what of the kind there is to end. */
  planOf: ClosingPlan;
  /** Where files are deleted some time after a plan ended: what the library page says once that began. */
  gone?: typeof goneOf;
  stop(): Promise<void>;
}

/** The longest that work with Stripe or the mail service may hold up the end of the process. */
const STOP_MS = 2_000;
const sooner = (...times: (number | null)[]): number | null => times.reduce((a, b) => (a === null ? b : b === null ? a : Math.min(a, b)), null);

export function createCloud(options: { config: CloudConfig; pool: pg.Pool; logger: Logger; sessions: OwnerSessions; browserOrigins: readonly string[]; publicUrl: string; maxBodyBytes: number; store: Pick<MediaStore, 'remove'>; removals: Pick<RemovalOutbox, 'note' | 'settled'>; /** What is due is looked for with everything else (looks.ts). */ looks: Pick<Looks, 'add'> }): Cloud {
  const { config, pool, logger, sessions, browserOrigins, publicUrl, maxBodyBytes, store, removals, looks } = options;
  const site = browserOrigins[0] ?? publicUrl;
  const plans = createPlans({ pool, logger, stripe: createStripe(config.stripe), prices: config.stripe.prices, automaticTax: config.stripe.automaticTax, site, deleteAfterPlan: config.deleteAfterPlan, afterReading: () => { customers.soon(); endPlans.soon(); deleteFiles?.soon(); } });
  const storage: Storage = createStorage({
    pool,
    limitOf,
    onArrival: async (userId) => {
      await noteThreshold(pool, userId, await storage.state(userId)).catch((error: unknown) => { logger.warn('storage.notices_failed', { ...diagnose(error) }); });
    },
  });
  const send = createMailer(config.mail);
  const afterPlan = config.deleteAfterPlan ? createAfterPlan({ pool, logger, plans, store, removals, send, site, taxAdded: config.stripe.automaticTax }) : undefined;

  const ending = new AbortController();
  const { signal } = ending;
  // By itself, so that whoever was blocked does not wait until everybody else was looked at.
  const endings = createPlanEndings({ pool, logger, end: (userId, stop, spares) => plans.end(userId, stop, spares) });
  const endPlans = looks.add(config.checkEveryMs, async () => { await endings.look(signal); return endings.next(); });
  /** Whether it was written down that this is the Cloud edition. Every backup says it from then on (V0025). */
  let isSaid = false;
  let missed = false;
  const customers = looks.add(config.checkEveryMs, async (hourly) => {
    missed ||= hourly;
    if (!isSaid) {
      await pool.query('UPDATE model_me.instance SET cloud_since = now() WHERE cloud_since IS NULL')
        .then(() => { isSaid = true; })
        .catch((error: unknown) => { logger.warn('billing.check_failed', { ...diagnose(error) }); });
    }
    await plans.checkDue(signal);
    if (signal.aborted) return null;
    if (missed) {
      await plans.people()
        .then((people) => noteMissed(pool, people, (userId) => storage.state(userId), signal))
        .then(() => { missed = false; })
        .catch((error: unknown) => { logger.warn('storage.notices_failed', { ...diagnose(error) }); });
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by stop() while this waits
    if (signal.aborted) return null;
    await sendNotices({ pool, logger, send, state: (userId) => storage.state(userId), planPage: `${site}/plan` });
    await sweepReservations(pool).catch((error: unknown) => { logger.warn('storage.sweep_failed', { ...diagnose(error) }); });
    return sooner(await plans.next(), await nextNotice(pool));
  });
  // By itself as well: many files take a while, and nobody else's plan waits for that.
  const deleteFiles = afterPlan && looks.add(config.checkEveryMs, async () => { await afterPlan.look(signal); return afterPlan.next(); });

  return {
    storage,
    newFilesRefused: (workspaceId) => storage.mayUpload(workspaceId, 1),
    routes: createBillingRoutes({ pool, logger, plans, state: (userId) => storage.state(userId), sessions, browserOrigins, maxBodyBytes, stripe: config.stripe, wake: () => { customers.now(); } }),
    closing: { name: END_SUBSCRIPTION, run: (userId, signal) => plans.end(userId, signal) },
    planOf: standingOf,
    ...(config.deleteAfterPlan ? { gone: goneOf } : {}),
    stop: async () => {
      ending.abort();
      await Promise.race([Promise.all([customers.running, endPlans.running, deleteFiles?.running]), new Promise((resolve) => { setTimeout(resolve, STOP_MS).unref(); })]);
    },
  };
}
