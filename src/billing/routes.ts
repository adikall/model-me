import express, { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import { jsonBody, parseInput, sameOriginOnly } from '../account/http.ts';
import type { OwnerSessions } from '../auth/owner-session.ts';
import { RateLimited } from '../auth/rate-limit.ts';
import { ClassifiedError } from '../diagnostics.ts';
import { sendError } from '../http/respond.ts';
import type { Logger } from '../logger.ts';
import { OperationError } from '../ops/errors.ts';
import { reached } from '../quota/notices.ts';
import type { StorageState } from '../quota/storage.ts';
import type { Plans } from './plans.ts';
import { BILLING_ROUTES } from './schemas.ts';
import { signedByStripe, stripeEvent } from './stripe.ts';

/** Where Stripe sends its messages. */
export const EVENTS_PATH = '/v1/billing/stripe-events';
const MAX_EVENT_BYTES = 1_048_576;
/** Something was bought by a customer nobody here knows. A person has to look at that. */
const BOUGHT = new Set(['customer.subscription.created', 'invoice.paid']);

export interface BillingRoutesOptions {
  pool: pg.Pool;
  logger: Logger;
  plans: Plans;
  state: (userId: string) => Promise<StorageState>;
  sessions: OwnerSessions;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  stripe: { webhookSecret: string; live: boolean };
  /** Something was heard that has to be looked into now. */
  wake: () => void;
}

/** Stripe out of reach is this service being out of reach for a moment, and nothing more is said about it. */
const answering = (work: (req: Request, res: Response) => Promise<void>): RequestHandler => async (req, res) => {
  try {
    await work(req, res);
  } catch (error) {
    if (error instanceof RateLimited) sendError(res, 'rate_limited', { retryAfterSeconds: error.retryAfterSeconds });
    else if (error instanceof ClassifiedError) throw new OperationError('service_unavailable', { cause: error });
    else throw error;
  }
};

/** What /plan asks, behind the checks of every account route, and the messages of Stripe, behind their signature. */
export function createBillingRoutes(options: BillingRoutesOptions): Router {
  const { logger, plans, sessions } = options;
  const router = Router();
  const guards = [sameOriginOnly(options.browserOrigins), jsonBody(options.maxBodyBytes)];

  const person = async (req: Request, res: Response): Promise<{ userId: string; email: string } | undefined> => {
    const { userId, email, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId !== null) return { userId, email };
    sendError(res, 'unauthenticated');
    return undefined;
  };

  router.get(BILLING_ROUTES.plan.path, sameOriginOnly(options.browserOrigins), answering(async (req, res) => {
    const who = await person(req, res);
    const query = who && parseInput(BILLING_ROUTES.plan.request, res, req.query);
    if (!who || !query) return;
    const fresh = query.refresh !== undefined && await plans.refresh(who.userId);
    const { usedBytes } = await options.state(who.userId);
    // The limit from the same look at the plan that is shown beside it.
    const { limitBytes, ...shown } = await plans.show(who.userId);
    const full = limitBytes !== null && usedBytes >= limitBytes;
    res.json(BILLING_ROUTES.plan.response.parse({
      email: who.email,
      storage: { usedBytes, limitBytes, reached: full ? 100 : reached({ usedBytes, limitBytes }) },
      uploads: limitBytes === null ? 'no_plan' : full ? 'storage_full' : 'open',
      ...shown,
      fresh,
    }));
  }));

  router.post(BILLING_ROUTES.startPlan.path, ...guards, answering(async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(BILLING_ROUTES.startPlan.request, res, req.body);
    if (!who || !body) return;
    const url = await plans.start(who, body.every, body.trialEndsAt === null ? null : new Date(body.trialEndsAt));
    res.json(BILLING_ROUTES.startPlan.response.parse({ url }));
  }));

  router.post(BILLING_ROUTES.managePlan.path, ...guards, answering(async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(BILLING_ROUTES.managePlan.request, res, req.body);
    if (!who || !body) return;
    const url = await plans.manage(who.userId, body.cancel === true);
    if (url === null) sendError(res, 'not_found');
    else res.json(BILLING_ROUTES.managePlan.response.parse({ url }));
  }));

  // The signature is over the bytes as they came, so they are read as bytes. It opens nothing but this:
  // a message only says whom to ask Stripe about.
  router.post(EVENTS_PATH, express.raw({ type: () => true, limit: MAX_EVENT_BYTES }), async (req, res) => {
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || !signedByStripe(body, req.get('stripe-signature'), options.stripe.webhookSecret, Date.now())) {
      sendError(res, 'invalid_request');
      return;
    }
    let said: unknown;
    try {
      said = JSON.parse(body.toString('utf8'));
    } catch {
      said = undefined;
    }
    const event = stripeEvent.safeParse(said).data;
    if (event?.livemode !== options.stripe.live) {
      sendError(res, 'invalid_request');
      return;
    }
    const { customer } = event.data.object;
    const customerId = typeof customer === 'string' ? customer : customer?.id;
    const { first, known } = await plans.heard(event.id, customerId);
    if (first && customerId !== undefined && !known && BOUGHT.has(event.type)) logger.error('billing.customer_unknown');
    // Answered before Stripe is asked: it is written down, and Stripe does not wait long.
    res.json({ received: true });
    if (first && known) options.wake();
  });

  return router;
}
