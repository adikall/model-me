-- One-time addresses for the parts of an export: each gives one part, once, within ten minutes.
--
-- A table of its own, and not more columns in file_addresses: there a row without a reference is an
-- upload, for this version and for the one that may still be running beside it. An export address is
-- in no table that anything asks for an upload or a download of one file.
--
-- Like file_addresses it is read before anybody is known to be acting for a workspace, so it has no
-- workspace policy, and holds no word of a library: the hash of an address, ids, two numbers and
-- three places in the order of saving. A part is everything after one place up to another, so no list
-- of files has to be stored. `library_*` is where the whole export ends, for the first part, which
-- describes all of it; null there means a library without files.
CREATE TABLE model_me.export_addresses (
  token_hash   bytea       NOT NULL PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  workspace_id text        NOT NULL,
  agent_id     text        NOT NULL,
  part         integer     NOT NULL CHECK (part >= 1),
  parts        integer     NOT NULL CHECK (parts BETWEEN part AND 50),
  after_at     timestamptz,
  after_id     text,
  through_at   timestamptz,
  through_id   text,
  library_at   timestamptz,
  library_id   text,
  expires_at   timestamptz NOT NULL,
  CHECK ((after_at IS NULL) = (after_id IS NULL)),
  CHECK ((through_at IS NULL) = (through_id IS NULL)),
  CHECK ((library_at IS NULL) = (library_id IS NULL)),
  FOREIGN KEY (workspace_id, agent_id) REFERENCES model_me.agents (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX export_addresses_agent_idx ON model_me.export_addresses (workspace_id, agent_id);
CREATE INDEX export_addresses_expires_idx ON model_me.export_addresses (expires_at);
GRANT SELECT, INSERT, DELETE ON model_me.export_addresses TO model_me_app;
