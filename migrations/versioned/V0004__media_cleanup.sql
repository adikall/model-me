-- Uploads awaiting a decision: every uploaded file that has not been saved as a reference
-- yet, and every stored file whose deletion still has to be finished.
--
-- The cleanup of abandoned uploads has to find its work without acting for any workspace,
-- and must not depend on a workspace still having an agent key. Like agent_keys, this table
-- therefore has no workspace policy, and like agent_keys it holds nothing but opaque ids:
-- a workspace id, a media handle and a time. No name, description, tag, type, size or
-- checksum is here, and nothing in it can be used to read a file. The rows of the media
-- table itself stay behind their workspace policy, which this migration does not change.
--
-- A row is added with the upload, in the same transaction as its media row. It is removed
-- when the upload is refused, when the cleanup finds the file saved, or when the cleanup
-- has deleted both the media row and the stored file. There is deliberately no foreign key
-- to media: when deleting the stored file fails, the media row is already gone and this row
-- is what still points at the file, so a later pass tries again.
CREATE TABLE model_me.media_cleanup (
  workspace_id text        NOT NULL CHECK (workspace_id ~ '^wsp_[0-9a-hjkmnp-tv-z]{26}$'),
  media_id     text        NOT NULL CHECK (media_id ~ '^mh_[A-Za-z0-9_-]{22,64}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, media_id)
);
CREATE INDEX media_cleanup_created_idx ON model_me.media_cleanup (created_at);
GRANT SELECT, INSERT, DELETE ON model_me.media_cleanup TO model_me_app;

-- Uploads that already exist and were never saved go on the list. Reading every workspace's
-- media needs the forced policies lifted for the table owner, which is done here inside the
-- migration's own transaction and put back before it ends: no other session ever sees the
-- tables unforced.
ALTER TABLE model_me.media NO FORCE ROW LEVEL SECURITY;
ALTER TABLE model_me.refs NO FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF row_security_active('model_me.media') OR row_security_active('model_me.refs') THEN
    RAISE EXCEPTION 'this migration must run as the owner of the model_me tables';
  END IF;
END
$$;
INSERT INTO model_me.media_cleanup (workspace_id, media_id, created_at)
SELECT m.workspace_id, m.id, COALESCE(m.completed_at, m.created_at)
  FROM model_me.media m
 WHERE NOT EXISTS (SELECT 1 FROM model_me.refs r WHERE r.workspace_id = m.workspace_id AND r.media_id = m.id);
ALTER TABLE model_me.media FORCE ROW LEVEL SECURITY;
ALTER TABLE model_me.refs FORCE ROW LEVEL SECURITY;
