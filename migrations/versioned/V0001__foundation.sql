-- Foundation: the application schema and a stable identity for this installation.
-- Library, scene and workspace tables belong to later lanes (AGE-126, AGE-127).
CREATE SCHEMA model_me;

CREATE TABLE model_me.instance (
  singleton   boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  instance_id uuid        NOT NULL DEFAULT gen_random_uuid(),
  created_at  timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE model_me.instance IS
  'Exactly one row. Identifies this installation so backups and restores can be told apart.';

INSERT INTO model_me.instance DEFAULT VALUES;
