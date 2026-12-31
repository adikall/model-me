-- How much each workspace stores, and what is reserved for files that are still arriving (decision 0028).
--
-- An account is one person, and its storage is that of all workspaces it has. Nothing here says how much
-- anybody may store: an installation without a limit only counts.

-- Kept by the trigger below, in the transaction that changes a file, so that no way of saving or
-- removing one can forget it. `npm run storage:recount` works it out again from the files.
CREATE TABLE model_me.storage_used (
  workspace_id text   PRIMARY KEY REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  bytes        bigint NOT NULL CHECK (bytes >= 0)
);

-- Space held for one file while it arrives. It ends with the file, or by itself soon after the process
-- that received it has ended.
CREATE TABLE model_me.storage_reserved (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  media_id     text        NOT NULL,
  bytes        bigint      NOT NULL CHECK (bytes > 0),
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, media_id)
);
CREATE INDEX storage_reserved_expires_idx ON model_me.storage_reserved (expires_at);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['storage_used', 'storage_reserved'] LOOP
    EXECUTE format('ALTER TABLE model_me.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE model_me.%I FORCE ROW LEVEL SECURITY', t);
    -- As with agents: the workspace a transaction acts for, or all workspaces of the person it acts for.
    EXECUTE format(
      'CREATE POLICY %I ON model_me.%I
         USING (workspace_id = model_me.current_workspace()
                OR workspace_id IN (SELECT w.id FROM model_me.workspaces w WHERE w.owner_user_id = model_me.current_owner()))
         WITH CHECK (workspace_id = model_me.current_workspace())',
      t || '_workspace', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.%I TO model_me_app', t);
  END LOOP;
END
$$;
-- The hourly cleanup acts for nobody, and may see and delete only what is over.
CREATE POLICY storage_reserved_over_read ON model_me.storage_reserved FOR SELECT USING (expires_at < now() AND model_me.current_workspace() IS NULL AND model_me.current_owner() IS NULL);
CREATE POLICY storage_reserved_over ON model_me.storage_reserved FOR DELETE USING (expires_at < now() AND model_me.current_workspace() IS NULL AND model_me.current_owner() IS NULL);

-- A file counts from the moment it is complete, saved as a reference or not, until its row is gone.
CREATE FUNCTION model_me.count_stored_bytes() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  before_ bigint := CASE WHEN TG_OP <> 'INSERT' AND OLD.status = 'ready' THEN OLD.size_bytes ELSE 0 END;
  after_  bigint := CASE WHEN TG_OP <> 'DELETE' AND NEW.status = 'ready' THEN NEW.size_bytes ELSE 0 END;
BEGIN
  IF after_ > before_ THEN
    INSERT INTO model_me.storage_used AS u (workspace_id, bytes) VALUES (NEW.workspace_id, after_ - before_)
      ON CONFLICT (workspace_id) DO UPDATE SET bytes = u.bytes + EXCLUDED.bytes;
  ELSIF after_ < before_ THEN
    -- A count that is wrong must never stand in the way of deleting. Without a row the workspace itself is going.
    UPDATE model_me.storage_used SET bytes = greatest(bytes - (before_ - after_), 0) WHERE workspace_id = OLD.workspace_id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER media_count_stored_bytes AFTER INSERT OR DELETE OR UPDATE OF status, size_bytes ON model_me.media
  FOR EACH ROW EXECUTE FUNCTION model_me.count_stored_bytes();

-- What is there already. The forced policy is lifted for the table owner inside this transaction only, as in V0004.
ALTER TABLE model_me.media NO FORCE ROW LEVEL SECURITY;
ALTER TABLE model_me.storage_used NO FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF row_security_active('model_me.media') OR row_security_active('model_me.storage_used') THEN
    RAISE EXCEPTION 'this migration must run as the owner of the model_me tables';
  END IF;
END
$$;
INSERT INTO model_me.storage_used (workspace_id, bytes)
SELECT workspace_id, sum(size_bytes) FROM model_me.media WHERE status = 'ready' GROUP BY workspace_id;
ALTER TABLE model_me.media FORCE ROW LEVEL SECURITY;
ALTER TABLE model_me.storage_used FORCE ROW LEVEL SECURITY;

-- One line for each time a person is told that their storage is filling up: once for 80 and once for 95
-- percent of one limit. Like agent_keys it has no workspace policy, because the mail is sent for
-- nobody in particular; it holds the id of a person and numbers, and neither an address nor a word of a library.
CREATE TABLE model_me.storage_notices (
  id           text        PRIMARY KEY CHECK (id ~ '^[0-9a-f]{32}$'),
  user_id      text        NOT NULL REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  limit_bytes  bigint      NOT NULL CHECK (limit_bytes > 0),
  percent      integer     NOT NULL CHECK (percent IN (80, 95)),
  used_bytes   bigint      NOT NULL,
  -- `passed` was never mailed, because the higher one was reached in the same moment.
  mail         text        NOT NULL CHECK (mail IN ('waiting', 'sent', 'passed', 'gave_up')),
  attempts     integer     NOT NULL DEFAULT 0,
  first_try_at timestamptz,
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, limit_bytes, percent)
);
CREATE INDEX storage_notices_waiting_idx ON model_me.storage_notices (next_try_at) WHERE mail = 'waiting';
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.storage_notices TO model_me_app;
