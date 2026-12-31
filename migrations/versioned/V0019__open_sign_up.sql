-- Open sign-up, shutting an account out, and an export for the person themselves (decision 0027).

-- What a person agreed to before their account was made, and when. Null for everybody who was
-- invited, or set up from the terminal: nobody showed them a version to agree to.
ALTER TABLE model_me_auth."user"
  ADD COLUMN "agreedTo" text CHECK (char_length("agreedTo") BETWEEN 1 AND 40),
  ADD COLUMN "agreedAt" timestamptz,
  -- When they were given their first workspace, so that it is made once and never again after they delete it.
  ADD COLUMN "firstWorkspaceAt" timestamptz,
  ADD CONSTRAINT "user_agreement_whole" CHECK (("agreedTo" IS NULL) = ("agreedAt" IS NULL));

-- Every time an operator shut an account out, and let it in again. Like agent_keys it is read before
-- anybody is known to be acting, so it has no workspace policy, and holds no word about a person: the
-- random id of the account, two times and a short code from a fixed list in the command.
CREATE TABLE model_me.account_blocks (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    text        NOT NULL REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  reason     text        NOT NULL CHECK (reason ~ '^[a-z_]{1,40}$'),
  blocked_at timestamptz NOT NULL DEFAULT now(),
  lifted_at  timestamptz
);
CREATE UNIQUE INDEX account_blocks_one_at_a_time ON model_me.account_blocks (user_id) WHERE lifted_at IS NULL;
CREATE INDEX account_blocks_user_idx ON model_me.account_blocks (user_id);
GRANT SELECT, INSERT ON model_me.account_blocks TO model_me_app;
-- What was recorded stays as it was recorded. Only its end is added.
GRANT UPDATE (lifted_at) ON model_me.account_blocks TO model_me_app;

-- An address for one part of an export belongs to the agent that asked for it, or to the person who
-- pressed for it on their own page. A person's has to go with the workspace and with the person.
ALTER TABLE model_me.export_addresses
  ALTER COLUMN agent_id DROP NOT NULL,
  ADD COLUMN user_id text REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  ADD CONSTRAINT export_addresses_one_holder CHECK ((agent_id IS NULL) <> (user_id IS NULL)),
  ADD CONSTRAINT export_addresses_workspace_fkey FOREIGN KEY (workspace_id) REFERENCES model_me.workspaces (id) ON DELETE CASCADE;
CREATE INDEX export_addresses_user_idx ON model_me.export_addresses (user_id) WHERE user_id IS NOT NULL;
