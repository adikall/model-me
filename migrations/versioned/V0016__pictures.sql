-- Small pictures of every file, and uploads by a person (decision 0023).
--
-- The three sizes lie in the media store, under names made from the media handle. Here stands only whether
-- they are there: `not_yet` until somebody asks or has time, `none` for what has no picture. With them come
-- the average colour, as 0xRRGGBB, and the hue, null for a grey picture.
ALTER TABLE model_me.media
  ADD COLUMN picture text NOT NULL DEFAULT 'not_yet' CHECK (picture IN ('not_yet', 'made', 'none')),
  ADD COLUMN colour integer CHECK (colour BETWEEN 0 AND 16777215),
  ADD COLUMN hue integer CHECK (hue BETWEEN 0 AND 359);
-- The same bytes are not saved twice by a person.
CREATE INDEX media_sha256_idx ON model_me.media (workspace_id, sha256) WHERE sha256 IS NOT NULL;

-- Sound has no picture. As in V0004 the forced policies are lifted for the table owner inside this
-- transaction and put back before it ends.
ALTER TABLE model_me.media NO FORCE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF row_security_active('model_me.media') THEN
    RAISE EXCEPTION 'this migration must run as the owner of the model_me tables';
  END IF;
END
$$;
UPDATE model_me.media SET picture = 'none' WHERE media_type = 'audio';
ALTER TABLE model_me.media FORCE ROW LEVEL SECURITY;

-- Files whose small pictures have to be looked for once more. Whoever deletes a file deletes its pictures
-- with it, but one may be written at that very moment, by a process that ends before it notices, or the file
-- may be deleted by the version before this one, which knows of no pictures. So the database itself writes
-- down every file that goes, and the sweep deletes whatever is left once nothing can be under way any more.
-- Like media_cleanup: opaque ids and a time, no workspace policy.
CREATE TABLE model_me.picture_cleanup (
  workspace_id text        NOT NULL,
  media_id     text        NOT NULL,
  gone_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, media_id)
);
CREATE INDEX picture_cleanup_gone_idx ON model_me.picture_cleanup (gone_at);
GRANT SELECT, INSERT, DELETE ON model_me.picture_cleanup TO model_me_app;
CREATE FUNCTION model_me.pictures_go_with_media() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  INSERT INTO model_me.picture_cleanup (workspace_id, media_id) VALUES (OLD.workspace_id, OLD.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
CREATE TRIGGER media_pictures_go AFTER DELETE ON model_me.media
  FOR EACH ROW WHEN (OLD.media_type IN ('image', 'video')) EXECUTE FUNCTION model_me.pictures_go_with_media();

-- An address belongs to an agent or, for an upload from the website, to the session of the person who asked
-- for it, and goes with that session: signing out or a new password ends both. The version before this one
-- finds no agent for such an address and answers that it is gone.
ALTER TABLE model_me.file_addresses
  ALTER COLUMN agent_id DROP NOT NULL,
  ADD COLUMN session_id text REFERENCES model_me_auth."session" ("id") ON DELETE CASCADE,
  ADD CONSTRAINT file_addresses_one_holder CHECK ((agent_id IS NULL) <> (session_id IS NULL)),
  ADD CONSTRAINT file_addresses_person_uploads CHECK (session_id IS NULL OR upload_id IS NOT NULL);
CREATE INDEX file_addresses_session_idx ON model_me.file_addresses (session_id) WHERE session_id IS NOT NULL;
-- The project a person's file goes into once it has arrived. No foreign key: a project that was removed
-- meanwhile must not take the file with it.
ALTER TABLE model_me.upload_files ADD COLUMN project_id text;

-- One file of one person, for the browser, which asks for a hundred pictures at once. Everything it takes is in
-- one function so that it is one trip to the database: it enters the workspace while it looks, and the policies
-- of the tables still decide what can be read there. Nothing for a workspace of somebody else. Afterwards the
-- transaction acts for whom it acted before, so that nobody is left standing in a library.
CREATE FUNCTION model_me.file_of_person(person text, workspace text, reference text)
RETURNS TABLE (media_id text, media_type text, format text, size_bytes bigint, picture text)
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  earlier text := current_setting('model_me.workspace_id', true);
BEGIN
  PERFORM set_config('model_me.workspace_id', workspace, true);
  RETURN QUERY
    SELECT m.id, m.media_type, m.format, m.size_bytes, m.picture
      FROM model_me.workspaces w
      JOIN model_me.refs r ON r.workspace_id = w.id
      JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
     WHERE w.id = workspace AND w.owner_user_id = person AND r.id = reference AND m.status = 'ready';
  PERFORM set_config('model_me.workspace_id', COALESCE(earlier, ''), true);
END
$$;
GRANT EXECUTE ON FUNCTION model_me.file_of_person(text, text, text) TO model_me_app;
