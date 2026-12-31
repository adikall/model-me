-- The library: characters, scenes, media, references, labels and tags.
--
-- Every table carries workspace_id as the first column of its primary key, and every foreign
-- key includes it, so a row can only ever point at rows of its own workspace. Row level
-- security is enabled and FORCED on each table with one policy: the row's workspace must be
-- the workspace the transaction is acting for.

CREATE TABLE model_me.characters (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  id           text        NOT NULL CHECK (id ~ '^chr_[0-9a-hjkmnp-tv-z]{26}$'),
  name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  aliases      text[]      NOT NULL DEFAULT '{}',
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE model_me.scenes (
  workspace_id        text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  id                  text        NOT NULL CHECK (id ~ '^scn_[0-9a-hjkmnp-tv-z]{26}$'),
  name                text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  anchor_reference_id text,
  version             integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);

-- One uploaded file. It cannot be saved as a reference until status is 'ready', which is set
-- only after the whole file arrived, its SHA-256 matched and its type was recognised.
CREATE TABLE model_me.media (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  id           text        NOT NULL CHECK (id ~ '^mh_[A-Za-z0-9_-]{22,64}$'),
  status       text        NOT NULL CHECK (status IN ('uploading', 'ready')),
  media_type   text        CHECK (media_type IN ('image', 'video', 'audio')),
  format       text,
  size_bytes   bigint      CHECK (size_bytes > 0),
  sha256       bytea       CHECK (octet_length(sha256) = 32),
  width        integer     CHECK (width > 0),
  height       integer     CHECK (height > 0),
  duration_ms  bigint      CHECK (duration_ms >= 0),
  created_by   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  CHECK (status = 'uploading' OR (media_type IS NOT NULL AND format IS NOT NULL AND size_bytes IS NOT NULL AND sha256 IS NOT NULL AND completed_at IS NOT NULL))
);

CREATE TABLE model_me.refs (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  id           text        NOT NULL CHECK (id ~ '^ref_[0-9a-hjkmnp-tv-z]{26}$'),
  media_id     text        NOT NULL,
  origin       text        NOT NULL CHECK (origin IN ('captured', 'generated', 'unknown')),
  description  text        NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  scene_id     text,
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by   text        NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, media_id),
  FOREIGN KEY (workspace_id, media_id) REFERENCES model_me.media (workspace_id, id),
  FOREIGN KEY (workspace_id, scene_id) REFERENCES model_me.scenes (workspace_id, id) ON DELETE SET NULL (scene_id)
);
CREATE INDEX refs_scene_idx ON model_me.refs (workspace_id, scene_id, created_at DESC);
CREATE INDEX refs_recent_idx ON model_me.refs (workspace_id, created_at DESC, id DESC);

ALTER TABLE model_me.scenes
  ADD CONSTRAINT scenes_anchor_fk FOREIGN KEY (workspace_id, anchor_reference_id)
  REFERENCES model_me.refs (workspace_id, id) ON DELETE SET NULL (anchor_reference_id);

-- One character appearing in one reference, with that character's own role.
CREATE TABLE model_me.ref_labels (
  workspace_id text NOT NULL,
  reference_id text NOT NULL,
  character_id text NOT NULL,
  role         text NOT NULL CHECK (role IN ('primary_identity', 'secondary_context')),
  PRIMARY KEY (workspace_id, reference_id, character_id),
  FOREIGN KEY (workspace_id, reference_id) REFERENCES model_me.refs (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, character_id) REFERENCES model_me.characters (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ref_labels_character_idx ON model_me.ref_labels (workspace_id, character_id, role);

-- Tags about the reference as a whole.
CREATE TABLE model_me.ref_tags (
  workspace_id text NOT NULL,
  reference_id text NOT NULL,
  category     text NOT NULL CHECK (char_length(category) BETWEEN 1 AND 40),
  value        text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 80),
  PRIMARY KEY (workspace_id, reference_id, category, value),
  FOREIGN KEY (workspace_id, reference_id) REFERENCES model_me.refs (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX ref_tags_term_idx ON model_me.ref_tags (workspace_id, category, value);

-- Tags about one character in the reference. They hang off that character's label, so they
-- can never drift to another character in the same picture and they go when the label goes.
CREATE TABLE model_me.ref_character_tags (
  workspace_id text NOT NULL,
  reference_id text NOT NULL,
  character_id text NOT NULL,
  category     text NOT NULL CHECK (char_length(category) BETWEEN 1 AND 40),
  value        text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 80),
  PRIMARY KEY (workspace_id, reference_id, character_id, category, value),
  FOREIGN KEY (workspace_id, reference_id, character_id)
    REFERENCES model_me.ref_labels (workspace_id, reference_id, character_id) ON DELETE CASCADE
);
CREATE INDEX ref_character_tags_term_idx ON model_me.ref_character_tags (workspace_id, character_id, category, value);

-- Results of mutations, kept so a retry with the same key returns the first answer.
CREATE TABLE model_me.mutations (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  agent_id     text        NOT NULL,
  operation    text        NOT NULL,
  mutation_key text        NOT NULL,
  input_hash   bytea       NOT NULL CHECK (octet_length(input_hash) = 32),
  result       jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, agent_id, operation, mutation_key)
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['characters', 'scenes', 'media', 'refs', 'ref_labels', 'ref_tags', 'ref_character_tags', 'mutations'] LOOP
    EXECUTE format('ALTER TABLE model_me.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE model_me.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON model_me.%I USING (workspace_id = model_me.current_workspace()) WITH CHECK (workspace_id = model_me.current_workspace())',
      t || '_workspace', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.%I TO model_me_app', t);
  END LOOP;
END
$$;
