-- What an agent asked to have deleted, while it waits for the person to decide (decision 0017).
--
-- It holds ids, versions and hashes, and no word of a library: the names are read when they are
-- shown. The id is what the link carries. It is no permission: only the session of the person who has
-- the workspace can open or answer it. The row goes away with the answer, when its agent is
-- disconnected, or after its time.
CREATE TABLE model_me.removal_requests (
  workspace_id text        NOT NULL,
  id           text        NOT NULL UNIQUE CHECK (id ~ '^[0-9a-f]{32}$'),
  agent_id     text        NOT NULL,
  mutation_key text        NOT NULL CHECK (mutation_key ~ '^#[0-9a-f]{64}$'),
  input_hash   bytea       NOT NULL CHECK (octet_length(input_hash) = 32),
  wish         jsonb       NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, agent_id, mutation_key),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES model_me.agents (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX removal_requests_expires_idx ON model_me.removal_requests (expires_at);
ALTER TABLE model_me.removal_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_me.removal_requests FORCE ROW LEVEL SECURITY;
-- For the agent that asks, and for the person who has the workspace, as with the agents themselves.
CREATE POLICY removal_requests_workspace ON model_me.removal_requests
  USING (
    workspace_id = model_me.current_workspace()
    OR workspace_id IN (SELECT w.id FROM model_me.workspaces w WHERE w.owner_user_id = model_me.current_owner())
  )
  WITH CHECK (workspace_id = model_me.current_workspace());
-- The hourly cleanup acts for nobody, and may see and delete only what is over.
CREATE POLICY removal_requests_over_read ON model_me.removal_requests FOR SELECT USING (expires_at < now());
CREATE POLICY removal_requests_over ON model_me.removal_requests FOR DELETE USING (expires_at < now());
GRANT SELECT, INSERT, DELETE ON model_me.removal_requests TO model_me_app;
