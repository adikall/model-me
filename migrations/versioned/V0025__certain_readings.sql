-- What a deletion, a start of a plan, an ending and a closing go by, so that none of them has to trust a time (decisions 0028, 0031, 0032).

-- Whose `busy_until` it is. Whoever took longer than that finds that it is somebody else's by now, and nobody gives back what is not theirs.
ALTER TABLE model_me.billing_accounts ADD COLUMN busy_id text;

-- Set by a restore, for an ending that comes out of a backup: a plan that was begun when this ending, or a later one, had been
-- confirmed was chosen after it, and stays. Every subscription says at Stripe which one that was. Null in ordinary operation: then everything ends.
ALTER TABLE model_me.plan_endings ADD COLUMN spares bigint;

-- When this installation first ran as the Cloud edition. It goes into every backup, so a restore knows whether somebody may have a plan
-- of which nothing is written down.
ALTER TABLE model_me.instance ADD COLUMN cloud_since timestamptz;
GRANT UPDATE (cloud_since) ON model_me.instance TO model_me_app;
