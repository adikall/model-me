-- Blocking an account ends its trial or plan at Stripe (decision 0031).
--
-- Written in the transaction that blocks, so neither can be there without the other. Access has ended by then; this
-- is only what is still to be done at Stripe, and it is tried again until Stripe confirms it. One line for each person, about
-- their last block. Like account_blocks it has no owner policy: it is worked on for nobody in particular, and holds an id and times.
CREATE TABLE model_me.plan_endings (
  user_id     text        PRIMARY KEY REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  asked_at    timestamptz NOT NULL DEFAULT now(),
  -- Counted up when it is asked for anew, so that whoever is still at the time before does not call this one done.
  turn        bigint      NOT NULL DEFAULT 1,
  attempts    integer     NOT NULL DEFAULT 0,
  next_try_at timestamptz NOT NULL DEFAULT now(),
  -- When Stripe said that nothing runs and no page is open. Until then no other plan can be started.
  done_at     timestamptz
);
CREATE INDEX plan_endings_waiting_idx ON model_me.plan_endings (next_try_at) WHERE done_at IS NULL;
GRANT SELECT, INSERT, UPDATE ON model_me.plan_endings TO model_me_app;

-- Who was blocked before cannot cancel either.
INSERT INTO model_me.plan_endings (user_id)
SELECT b.user_id FROM model_me.account_blocks b JOIN model_me.billing_customers c ON c.user_id = b.user_id WHERE b.lifted_at IS NULL;
