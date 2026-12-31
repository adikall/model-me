-- What becomes of the files of somebody whose trial or plan has ended (decision 0032). Only the Cloud edition writes here, and
-- only with its own setting. Empty everywhere else.

-- When what this person could store ended last, as Stripe says it. Null while a plan runs and where there never was one. Kept with and
-- without the setting, so that the operator can see beforehand whom it would be about.
ALTER TABLE model_me.billing_accounts ADD COLUMN access_ended_at timestamptz;

-- One countdown for each person, from one end of access. Another plan deletes the line, and a later end makes a new one.
-- Like plan_endings it has no owner policy: it is worked on for nobody in particular, and holds an id and times.
CREATE TABLE model_me.file_countdowns (
  user_id       text        PRIMARY KEY REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  -- The end of access it counts from.
  ended_at      timestamptz NOT NULL,
  -- Nothing is deleted before this. It moves to a later day when the mail about it cannot be sent in time, and never to an earlier one.
  delete_at     timestamptz NOT NULL,
  -- Nobody else deletes for this person until then: one process is at it, or was held up a moment ago.
  held_until    timestamptz,
  -- When the first of it was deleted, and when all of it was gone, here, in the storage and in the removal log.
  erasing_at    timestamptz,
  finished_at   timestamptz,
  -- When the person first saw on their plan page that it is done. Until then no plan is sold to them by a page that is older.
  shown_at      timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX file_countdowns_open_idx ON model_me.file_countdowns (delete_at) WHERE finished_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.file_countdowns TO model_me_app;

-- The two mails about it. Nothing is deleted unless `week` was accepted by the mail service seven days before.
CREATE TABLE model_me.countdown_mails (
  user_id      text        NOT NULL REFERENCES model_me.file_countdowns (user_id) ON DELETE CASCADE,
  kind         text        NOT NULL CHECK (kind IN ('begun', 'week')),
  -- What the mail service knows it by. With another date, or after a day of trying, it is another mail.
  id           text        NOT NULL CHECK (id ~ '^[0-9a-f]{32}$'),
  -- The date it names.
  says         timestamptz NOT NULL,
  -- Whether an earlier mail may have named another date.
  moved        boolean     NOT NULL DEFAULT false,
  attempts     integer     NOT NULL DEFAULT 0,
  first_try_at timestamptz,
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  accepted_at  timestamptz,
  PRIMARY KEY (user_id, kind)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.countdown_mails TO model_me_app;
