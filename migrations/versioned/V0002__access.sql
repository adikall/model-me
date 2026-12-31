-- Access: the application role, the owner session tables, workspaces, agents and setup codes.
--
-- The service connects as model_me_app. That role owns nothing, is not a superuser and cannot
-- bypass row level security, so the workspace policies below bind every query it runs. The
-- migrate command (which connects as the database owner) gives it a login password; nothing
-- in this file contains one.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'model_me_app') THEN
    CREATE ROLE model_me_app NOLOGIN NOINHERIT;
  END IF;
  -- Whoever created it, the role must not be able to step around the policies below.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'model_me_app' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'role model_me_app must be neither a superuser nor BYPASSRLS';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA model_me TO model_me_app;
GRANT USAGE ON SCHEMA model_me_meta TO model_me_app;
GRANT SELECT ON model_me_meta.schema_migrations TO model_me_app;
GRANT SELECT ON model_me.instance TO model_me_app;

-- The workspace or owner a transaction is acting for. The service sets these with
-- set_config(..., true), so they end with the transaction. Unset means "nobody": every
-- policy below then matches no row.
CREATE FUNCTION model_me.current_workspace() RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog
AS $$ SELECT nullif(current_setting('model_me.workspace_id', true), '') $$;

CREATE FUNCTION model_me.current_owner() RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog
AS $$ SELECT nullif(current_setting('model_me.owner_id', true), '') $$;

GRANT EXECUTE ON FUNCTION model_me.current_workspace(), model_me.current_owner() TO model_me_app;

-- ── Owner session (Better Auth) ────────────────────────────────────────────────────────────
-- Table and column names are the ones the Better Auth library expects. They hold the single
-- owner and that owner's browser sessions: no workspace data, so no workspace policy.
CREATE SCHEMA model_me_auth;
GRANT USAGE ON SCHEMA model_me_auth TO model_me_app;

CREATE TABLE model_me_auth."user" (
  "id"            text        NOT NULL PRIMARY KEY,
  "name"          text        NOT NULL,
  "email"         text        NOT NULL UNIQUE,
  "emailVerified" boolean     NOT NULL,
  "image"         text,
  "createdAt"     timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE model_me_auth."session" (
  "id"        text        NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  "token"     text        NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL,
  "ipAddress" text,
  "userAgent" text,
  "userId"    text        NOT NULL REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE
);
CREATE INDEX "session_userId_idx" ON model_me_auth."session" ("userId");

CREATE TABLE model_me_auth."account" (
  "id"                    text        NOT NULL PRIMARY KEY,
  "accountId"             text        NOT NULL,
  "providerId"            text        NOT NULL,
  "userId"                text        NOT NULL REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  "accessToken"           text,
  "refreshToken"          text,
  "idToken"               text,
  "accessTokenExpiresAt"  timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope"                 text,
  "password"              text,
  "createdAt"             timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"             timestamptz NOT NULL
);
CREATE INDEX "account_userId_idx" ON model_me_auth."account" ("userId");

CREATE TABLE model_me_auth."verification" (
  "id"         text        NOT NULL PRIMARY KEY,
  "identifier" text        NOT NULL,
  "value"      text        NOT NULL,
  "expiresAt"  timestamptz NOT NULL,
  "createdAt"  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "verification_identifier_idx" ON model_me_auth."verification" ("identifier");

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA model_me_auth TO model_me_app;

-- Exactly one owner per installation.
CREATE TABLE model_me.owner (
  singleton  boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  user_id    text        NOT NULL UNIQUE REFERENCES model_me_auth."user" ("id"),
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON model_me.owner TO model_me_app;

-- Single-use owner setup codes. Only a SHA-256 hash is stored.
CREATE TABLE model_me.setup_codes (
  code_hash   bytea       PRIMARY KEY CHECK (octet_length(code_hash) = 32),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz
);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.setup_codes TO model_me_app;

-- ── Workspaces ─────────────────────────────────────────────────────────────────────────────
CREATE TABLE model_me.workspaces (
  id            text        PRIMARY KEY CHECK (id ~ '^wsp_[0-9a-hjkmnp-tv-z]{26}$'),
  owner_user_id text        NOT NULL REFERENCES model_me_auth."user" ("id"),
  name          text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workspaces_owner_idx ON model_me.workspaces (owner_user_id);
ALTER TABLE model_me.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_me.workspaces FORCE ROW LEVEL SECURITY;
CREATE POLICY workspaces_owner ON model_me.workspaces
  USING (owner_user_id = model_me.current_owner())
  WITH CHECK (owner_user_id = model_me.current_owner());
CREATE POLICY workspaces_member_read ON model_me.workspaces FOR SELECT
  USING (id = model_me.current_workspace());
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.workspaces TO model_me_app;

-- ── Agents ─────────────────────────────────────────────────────────────────────────────────
-- An agent belongs to one workspace. Its key is never stored: see agent_keys.
CREATE TABLE model_me.agents (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  id           text        NOT NULL CHECK (id ~ '^agt_[0-9a-hjkmnp-tv-z]{26}$'),
  name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  scopes       text[]      NOT NULL CHECK (scopes <@ ARRAY['library:read', 'library:write']),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at   timestamptz,
  PRIMARY KEY (workspace_id, id)
);
ALTER TABLE model_me.agents ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_me.agents FORCE ROW LEVEL SECURITY;
CREATE POLICY agents_workspace ON model_me.agents
  USING (
    workspace_id = model_me.current_workspace()
    OR workspace_id IN (SELECT w.id FROM model_me.workspaces w WHERE w.owner_user_id = model_me.current_owner())
  )
  WITH CHECK (
    workspace_id = model_me.current_workspace()
    OR workspace_id IN (SELECT w.id FROM model_me.workspaces w WHERE w.owner_user_id = model_me.current_owner())
  );
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.agents TO model_me_app;

-- The lookup from a presented key to its agent has to happen before any workspace is known,
-- so this one table has no workspace policy. It holds nothing but the SHA-256 hash of a
-- 256-bit random key and the two ids it maps to. Revoking an agent marks the agent revoked
-- and deletes its row here.
CREATE TABLE model_me.agent_keys (
  key_hash     bytea NOT NULL PRIMARY KEY CHECK (octet_length(key_hash) = 32),
  workspace_id text  NOT NULL,
  agent_id     text  NOT NULL,
  UNIQUE (workspace_id, agent_id),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES model_me.agents (workspace_id, id) ON DELETE CASCADE
);
GRANT SELECT, INSERT, DELETE ON model_me.agent_keys TO model_me_app;
