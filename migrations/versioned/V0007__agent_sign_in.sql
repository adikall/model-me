-- Connecting an agent by signing in, and one-time addresses for files (decision 0014).
--
-- ── The authorization server's tables ──────────────────────────────────────────────────────
-- Names and types are the ones the session library (Better Auth) expects. They hold who may
-- ask, what was allowed and the hashes of tokens: no workspace data, so no workspace policy.

-- The keys that sign access tokens. The private half is encrypted with AUTH_SECRET.
CREATE TABLE model_me_auth."jwks" (
  "id"         text        NOT NULL PRIMARY KEY,
  "publicKey"  text        NOT NULL,
  "privateKey" text        NOT NULL,
  "createdAt"  timestamptz NOT NULL,
  "expiresAt"  timestamptz,
  "alg"        text,
  "crv"        text
);

-- An agent program that has introduced itself. Anybody can write one of these.
CREATE TABLE model_me_auth."oauthClient" (
  "id"                               text        NOT NULL PRIMARY KEY,
  "clientId"                         text        NOT NULL UNIQUE,
  "clientSecret"                     text,
  "clientDiscoveryId"                text,
  "disabled"                         boolean,
  "skipConsent"                      boolean,
  "enableEndSession"                 boolean,
  "subjectType"                      text,
  "scopes"                           jsonb,
  "clientCredentialsScopes"          jsonb,
  "userId"                           text REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  "createdAt"                        timestamptz,
  "updatedAt"                        timestamptz,
  "name"                             text,
  "uri"                              text,
  "icon"                             text,
  "contacts"                         jsonb,
  "tos"                              text,
  "policy"                           text,
  "softwareId"                       text,
  "softwareVersion"                  text,
  "softwareStatement"                text,
  "redirectUris"                     jsonb       NOT NULL,
  "postLogoutRedirectUris"           jsonb,
  "backchannelLogoutUri"             text,
  "backchannelLogoutSessionRequired" boolean,
  "tokenEndpointAuthMethod"          text,
  "applicationType"                  text,
  "jwks"                             text,
  "jwksUri"                          text,
  "grantTypes"                       jsonb,
  "responseTypes"                    jsonb,
  "requirePKCE"                      boolean,
  "dpopBoundAccessTokens"            boolean,
  "referenceId"                      text,
  "metadata"                         jsonb,
  -- Ours, not the library's: when a person first allowed it. Without it the registration is cleaned up.
  "allowedAt"                        timestamptz
);
CREATE INDEX "oauthClient_userId_idx" ON model_me_auth."oauthClient" ("userId");
CREATE INDEX "oauthClient_never_allowed_idx" ON model_me_auth."oauthClient" ("createdAt") WHERE "allowedAt" IS NULL;

-- The library would call this address when a session ends. This service calls no address that
-- an agent gave for that, so none is kept, whichever way the agent introduced itself.
CREATE FUNCTION model_me_auth.no_logout_calls() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW."backchannelLogoutUri" := NULL;
  RETURN NEW;
END
$$;
CREATE TRIGGER "oauthClient_no_logout_calls" BEFORE INSERT OR UPDATE ON model_me_auth."oauthClient"
  FOR EACH ROW EXECUTE FUNCTION model_me_auth.no_logout_calls();

CREATE TABLE model_me_auth."oauthResource" (
  "id"                            text NOT NULL PRIMARY KEY,
  "identifier"                    text NOT NULL UNIQUE,
  "name"                          text NOT NULL,
  "accessTokenTtl"                integer,
  "refreshTokenTtl"               integer,
  "signingAlgorithm"              text,
  "signingKeyId"                  text,
  "allowedScopes"                 jsonb,
  "customClaims"                  jsonb,
  "dpopBoundAccessTokensRequired" boolean,
  "disabled"                      boolean,
  "createdAt"                     timestamptz,
  "updatedAt"                     timestamptz,
  "policyVersion"                 integer,
  "metadata"                      jsonb
);

CREATE TABLE model_me_auth."oauthClientResource" (
  "id"         text NOT NULL PRIMARY KEY,
  "clientId"   text NOT NULL REFERENCES model_me_auth."oauthClient" ("clientId") ON DELETE CASCADE,
  "resourceId" text NOT NULL REFERENCES model_me_auth."oauthResource" ("identifier") ON DELETE CASCADE,
  "metadata"   jsonb,
  "createdAt"  timestamptz
);
CREATE UNIQUE INDEX "oauthClientResource_clientId_resourceId_uidx" ON model_me_auth."oauthClientResource" ("clientId", "resourceId");
CREATE INDEX "oauthClientResource_resourceId_idx" ON model_me_auth."oauthClientResource" ("resourceId");

-- "referenceId" is the agent (agt_…) in the three tables below. Disconnecting it deletes its rows.
CREATE TABLE model_me_auth."oauthRefreshToken" (
  "id"                      text        NOT NULL PRIMARY KEY,
  "token"                   text        NOT NULL UNIQUE,
  "clientId"                text        NOT NULL REFERENCES model_me_auth."oauthClient" ("clientId") ON DELETE CASCADE,
  "sessionId"               text REFERENCES model_me_auth."session" ("id") ON DELETE SET NULL,
  "userId"                  text        NOT NULL REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  "referenceId"             text,
  "authorizationCodeId"     text,
  "resources"               jsonb,
  "requestedUserInfoClaims" jsonb,
  "expiresAt"               timestamptz NOT NULL,
  "createdAt"               timestamptz NOT NULL,
  "revoked"                 timestamptz,
  "rotatedAt"               timestamptz,
  "rotationReplayResponse"  text,
  "rotationReplayExpiresAt" timestamptz,
  "authTime"                timestamptz,
  "confirmation"            jsonb,
  "scopes"                  jsonb       NOT NULL
);
CREATE INDEX "oauthRefreshToken_clientId_idx" ON model_me_auth."oauthRefreshToken" ("clientId");
CREATE INDEX "oauthRefreshToken_sessionId_idx" ON model_me_auth."oauthRefreshToken" ("sessionId");
CREATE INDEX "oauthRefreshToken_userId_idx" ON model_me_auth."oauthRefreshToken" ("userId");
CREATE INDEX "oauthRefreshToken_referenceId_idx" ON model_me_auth."oauthRefreshToken" ("referenceId");
CREATE INDEX "oauthRefreshToken_authorizationCodeId_idx" ON model_me_auth."oauthRefreshToken" ("authorizationCodeId");

CREATE TABLE model_me_auth."oauthAccessToken" (
  "id"                      text        NOT NULL PRIMARY KEY,
  "token"                   text        NOT NULL UNIQUE,
  "clientId"                text        NOT NULL REFERENCES model_me_auth."oauthClient" ("clientId") ON DELETE CASCADE,
  "sessionId"               text REFERENCES model_me_auth."session" ("id") ON DELETE SET NULL,
  "userId"                  text REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  "referenceId"             text,
  "authorizationCodeId"     text,
  "resources"               jsonb,
  "requestedUserInfoClaims" jsonb,
  "refreshId"               text REFERENCES model_me_auth."oauthRefreshToken" ("id") ON DELETE CASCADE,
  "expiresAt"               timestamptz NOT NULL,
  "createdAt"               timestamptz NOT NULL,
  "revoked"                 timestamptz,
  "confirmation"            jsonb,
  "scopes"                  jsonb       NOT NULL
);
CREATE INDEX "oauthAccessToken_clientId_idx" ON model_me_auth."oauthAccessToken" ("clientId");
CREATE INDEX "oauthAccessToken_sessionId_idx" ON model_me_auth."oauthAccessToken" ("sessionId");
CREATE INDEX "oauthAccessToken_userId_idx" ON model_me_auth."oauthAccessToken" ("userId");
CREATE INDEX "oauthAccessToken_referenceId_idx" ON model_me_auth."oauthAccessToken" ("referenceId");
CREATE INDEX "oauthAccessToken_authorizationCodeId_idx" ON model_me_auth."oauthAccessToken" ("authorizationCodeId");
CREATE INDEX "oauthAccessToken_refreshId_idx" ON model_me_auth."oauthAccessToken" ("refreshId");

CREATE TABLE model_me_auth."oauthConsent" (
  "id"                      text        NOT NULL PRIMARY KEY,
  "clientId"                text        NOT NULL REFERENCES model_me_auth."oauthClient" ("clientId") ON DELETE CASCADE,
  "userId"                  text REFERENCES model_me_auth."user" ("id") ON DELETE CASCADE,
  "referenceId"             text,
  "resources"               jsonb,
  "requestedUserInfoClaims" jsonb,
  "scopes"                  jsonb       NOT NULL,
  "createdAt"               timestamptz NOT NULL,
  "updatedAt"               timestamptz NOT NULL
);
CREATE INDEX "oauthConsent_clientId_idx" ON model_me_auth."oauthConsent" ("clientId");
CREATE INDEX "oauthConsent_userId_idx" ON model_me_auth."oauthConsent" ("userId");
CREATE INDEX "oauthConsent_referenceId_idx" ON model_me_auth."oauthConsent" ("referenceId");

CREATE TABLE model_me_auth."oauthClientAssertion" (
  "id"        text        NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON
  model_me_auth."jwks", model_me_auth."oauthClient", model_me_auth."oauthResource", model_me_auth."oauthClientResource",
  model_me_auth."oauthRefreshToken", model_me_auth."oauthAccessToken", model_me_auth."oauthConsent", model_me_auth."oauthClientAssertion"
  TO model_me_app;

-- ── One row per agent ──────────────────────────────────────────────────────────────────────
-- Set for an agent that connected by signing in: which program it is, as far as that can be
-- told. Null for an agent with a key. The same program connecting again uses the same row; a
-- disconnected row is never used again, so an old token cannot come back to life with it.
ALTER TABLE model_me.agents ADD COLUMN program text CHECK (program ~ '^(document|registered):[0-9a-f]{64}$');
CREATE UNIQUE INDEX agents_program_key ON model_me.agents (workspace_id, program) WHERE program IS NOT NULL AND revoked_at IS NULL;

-- ── One-time file addresses ────────────────────────────────────────────────────────────────
-- Like agent_keys, the lookup happens before any workspace is known, so there is no workspace
-- policy. A row holds the SHA-256 of a 256-bit random value, whom it acts for and what it is
-- good for: one upload (reference_id null) or one download of that reference. It is deleted
-- when it is used, when the agent is disconnected and after it ended.
CREATE TABLE model_me.file_addresses (
  token_hash   bytea       NOT NULL PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  workspace_id text        NOT NULL,
  agent_id     text        NOT NULL,
  reference_id text,
  expires_at   timestamptz NOT NULL,
  FOREIGN KEY (workspace_id, agent_id) REFERENCES model_me.agents (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, reference_id) REFERENCES model_me.refs (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX file_addresses_agent_idx ON model_me.file_addresses (workspace_id, agent_id);
CREATE INDEX file_addresses_reference_idx ON model_me.file_addresses (workspace_id, reference_id);
CREATE INDEX file_addresses_expires_idx ON model_me.file_addresses (expires_at);
GRANT SELECT, INSERT, DELETE ON model_me.file_addresses TO model_me_app;
