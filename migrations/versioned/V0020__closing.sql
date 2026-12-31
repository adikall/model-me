-- Deleting a workspace, and closing an account (decision 0027).
--
-- A person's press writes a row here, and in the same transaction what it is about is out of reach.
-- The rest is done afterwards, step by step, and goes on from this row after a crash. The row is
-- deleted together with the last thing it was about.
--
-- Read before anybody is known to be acting, so it has no workspace policy. It holds ids and times.
CREATE TABLE model_me.closings (
  -- What the removal log knows it by.
  id            text        PRIMARY KEY CHECK (id ~ '^rmv_[0-9a-hjkmnp-tv-z]{26}$'),
  user_id       text        NOT NULL REFERENCES model_me_auth."user" ("id"),
  -- Null for the account as a whole. Then each of its workspaces has a row of its own besides.
  workspace_id  text        UNIQUE REFERENCES model_me.workspaces (id),
  begun_at      timestamptz NOT NULL DEFAULT now(),
  -- What has to be done before anything is erased, as it was at the press: the names of the steps, and an entry in the
  -- removal log. Whoever goes on with it may run with other settings. Without defaults, so that nobody forgets to say it.
  needs_steps   text[]      NOT NULL,
  needs_log     boolean     NOT NULL,
  -- An account: when every step that comes first was done. A workspace: when its entry was safe in the removal log.
  ready_at      timestamptz,
  -- The time of its entry in the removal log: directly before the first of it is erased, not when the button was pressed.
  -- Backups made while it waited still hold everything, and an entry is forgotten by this time (decision 0026).
  erasing_at    timestamptz,
  -- Somebody is working on it until then. After a crash nobody is, and the next one takes over.
  working_until timestamptz
);
CREATE UNIQUE INDEX closings_account_key ON model_me.closings (user_id) WHERE workspace_id IS NULL;
CREATE INDEX closings_user_idx ON model_me.closings (user_id);
GRANT SELECT, INSERT, DELETE ON model_me.closings TO model_me_app;
GRANT UPDATE (needs_steps, needs_log, ready_at, erasing_at, working_until) ON model_me.closings TO model_me_app;

-- A workspace that is being deleted is invisible from the moment of the press: to its person, to its
-- agents and to every file that is still arriving. The policies say so, and not each query, so that no
-- way in can forget it. Every one of them reads the workspace first.
ALTER TABLE model_me.workspaces ADD COLUMN closing_at timestamptz;
DROP POLICY workspaces_owner ON model_me.workspaces;
CREATE POLICY workspaces_owner ON model_me.workspaces
  USING (owner_user_id = model_me.current_owner() AND closing_at IS NULL)
  WITH CHECK (owner_user_id = model_me.current_owner() AND closing_at IS NULL);
DROP POLICY workspaces_member_read ON model_me.workspaces;
CREATE POLICY workspaces_member_read ON model_me.workspaces FOR SELECT
  USING (id = model_me.current_workspace() AND closing_at IS NULL);
DROP POLICY workspaces_join_read ON model_me.workspaces;
CREATE POLICY workspaces_join_read ON model_me.workspaces FOR SELECT
  USING (owner_user_id = model_me.joining_owner() AND closing_at IS NULL);

-- Only the one who deletes it still sees it, by saying so for the length of a transaction, and only
-- the workspaces of the person it acts for.
CREATE FUNCTION model_me.is_closing() RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog
AS $$ SELECT coalesce(current_setting('model_me.closing', true), '') = 'on' $$;
GRANT EXECUTE ON FUNCTION model_me.is_closing() TO model_me_app;
CREATE POLICY workspaces_closing ON model_me.workspaces
  USING (owner_user_id = model_me.current_owner() AND model_me.is_closing())
  WITH CHECK (owner_user_id = model_me.current_owner() AND model_me.is_closing());

-- The one owner of an installation with a password may close their account like everybody else.
GRANT DELETE ON model_me.owner TO model_me_app;
