-- What was deleted for good and still has to go into the removal log, which lies outside this
-- database with the backups (decision 0026). Written in the transaction that deletes, so neither
-- can happen without the other. Where no removal log was ever begun nothing is written here.
--
-- Opaque ids only. Like the cleanup list it has no workspace policy: the service settles what is
-- left for every workspace, and there is nothing in it to read.
CREATE TABLE model_me.removal_outbox (
  removal_id      text        NOT NULL PRIMARY KEY CHECK (removal_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  workspace_id    text        NOT NULL,
  record_ids      text[]      NOT NULL,
  media_ids       text[]      NOT NULL,
  whole_workspace boolean     NOT NULL,
  removed_at      timestamptz NOT NULL DEFAULT now(),
  -- Set when the log has it although nobody was there to be told. Kept a day for the person who asks again.
  logged_at       timestamptz
);
CREATE INDEX removal_outbox_waiting_idx ON model_me.removal_outbox (workspace_id) WHERE logged_at IS NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.removal_outbox TO model_me_app;

-- That a removal log was begun, so that a place that is empty later is known to be the wrong one, or a disk
-- that is not mounted, and never taken for a first start.
CREATE TABLE model_me.removal_log (
  singleton boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  begun_at  timestamptz NOT NULL DEFAULT now()
);
-- Taken away again only by the operator's command that gives the backups up, `account close-without backups`.
GRANT SELECT, INSERT, DELETE ON model_me.removal_log TO model_me_app;
