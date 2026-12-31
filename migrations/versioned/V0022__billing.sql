-- What this service remembers of a plan (decision 0028). Stripe is the source of truth: every line here is
-- a copy of what Stripe said last, and can be read from there again. Empty without the Cloud edition.
-- No card, no name, no address and no invoice is kept.

CREATE TABLE model_me.billing_accounts (
  user_id             text        PRIMARY KEY REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  -- One trial for each account. Once set it stays.
  trial_started_at    timestamptz,
  subscription_id     text,
  status              text        CHECK (status IN ('incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused')),
  billed_every        text        CHECK (billed_every IN ('month', 'year')),
  trial_ends_at       timestamptz,
  period_ends_at      timestamptz,
  -- When it stops, for a plan that was cancelled and still runs, or stopped.
  ends_at             timestamptz,
  next_charge_at      timestamptz,
  next_charge_cents   bigint,
  -- A bill is made and not paid yet. The amount is then that of this bill, without a date, and null while it is not known.
  being_charged       boolean     NOT NULL DEFAULT false,
  currency            text,
  -- After a payment that failed: when Stripe tries again.
  retry_at            timestamptz,
  -- Which reading of Stripe this is, so that an older one that took longer does not replace it.
  turn                bigint      NOT NULL DEFAULT 0,
  synced_at           timestamptz,
  -- Set by a restore (decision 0026): what stands here is from an earlier day. Nobody is told anything of it and nothing
  -- is decided by it until Stripe was read again. In Community a restore leaves such a line too, and nothing reads it.
  restored_at         timestamptz,
  -- The page at Stripe that was opened last and where a card can still be entered.
  checkout_session_id text,
  -- Only one such page is made at a time.
  busy_until          timestamptz,
  -- Set while the account is being closed. No plan is started then.
  closing_at          timestamptz
);
ALTER TABLE model_me.billing_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_me.billing_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY billing_accounts_owner ON model_me.billing_accounts
  USING (user_id = model_me.current_owner())
  WITH CHECK (user_id = model_me.current_owner());
-- The regular look acts for nobody, and may see only of whom Stripe has to be asked after a restore.
CREATE POLICY billing_accounts_restored ON model_me.billing_accounts FOR SELECT
  USING (restored_at IS NOT NULL AND model_me.current_owner() IS NULL AND model_me.current_workspace() IS NULL);
GRANT SELECT, INSERT, UPDATE ON model_me.billing_accounts TO model_me_app;

-- From Stripe's id of a customer to the person here, which has to be found before anybody is known, and
-- when to ask Stripe about them next. Like agent_keys it has no owner policy and holds ids only.
CREATE TABLE model_me.billing_customers (
  customer_id text        PRIMARY KEY,
  user_id     text        NOT NULL UNIQUE REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  -- Somebody can be there twice: a customer was made and the process ended before it was written down, or a backup from
  -- before was restored. customer_id is the one whose plan counts; these are the others, and they are read as well.
  others      text[]      NOT NULL DEFAULT '{}',
  check_at    timestamptz NOT NULL DEFAULT now(),
  -- When Stripe was asked last.
  asked_at    timestamptz,
  turn        bigint      NOT NULL DEFAULT 0
);
CREATE INDEX billing_customers_check_idx ON model_me.billing_customers (check_at);
GRANT SELECT, INSERT, UPDATE ON model_me.billing_customers TO model_me_app;

-- Which of Stripe's messages were taken already.
CREATE TABLE model_me.billing_events (
  event_id    text        PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_events_received_idx ON model_me.billing_events (received_at);
GRANT SELECT, INSERT, DELETE ON model_me.billing_events TO model_me_app;
