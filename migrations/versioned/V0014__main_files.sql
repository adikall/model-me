-- The main photo, video or voice of a character (decision 0021): one file for each character and
-- media type, chosen by the user, that comes first whenever an agent asks who the character is.
--
-- The column holds the media type of the file, so that one unique index can say "one for each kind".
-- Null for every other file, and for every file of a version that does not know the column.
ALTER TABLE model_me.ref_labels
  ADD COLUMN main_of text CHECK (main_of IN ('image', 'video', 'audio')),
  ADD CONSTRAINT ref_labels_main_defines CHECK (main_of IS NULL OR role = 'primary_identity');
CREATE UNIQUE INDEX ref_labels_main_idx ON model_me.ref_labels (workspace_id, character_id, main_of) WHERE main_of IS NOT NULL;

-- Only a file that defines the character can be its main one, so the mark goes with the role, also when
-- the role is taken away by the version before this one, which knows of no mark.
CREATE FUNCTION model_me.main_goes_with_role() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.main_of := NULL;
  RETURN NEW;
END
$$;
CREATE TRIGGER ref_labels_main_goes_with_role BEFORE UPDATE OF role ON model_me.ref_labels
  FOR EACH ROW WHEN (NEW.role <> 'primary_identity' AND NEW.main_of IS NOT NULL) EXECUTE FUNCTION model_me.main_goes_with_role();

-- When the anchor of a scene was chosen (decision 0019): somebody wears what the user decided last, which is the newest file
-- that shows them or an anchor chosen after it. updated_at moves with a rename too. Set by a trigger, so that it also holds
-- while the version before this one runs, and so that choosing the same file again counts as a choice. Null for a choice made
-- before this migration: nobody knows when that was, and it counts as earlier than every file.
ALTER TABLE model_me.scenes ADD COLUMN anchor_set_at timestamptz;
CREATE FUNCTION model_me.anchor_was_set() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.anchor_set_at := now();
  RETURN NEW;
END
$$;
CREATE TRIGGER scenes_anchor_was_set BEFORE INSERT OR UPDATE OF anchor_reference_id ON model_me.scenes
  FOR EACH ROW WHEN (NEW.anchor_reference_id IS NOT NULL) EXECUTE FUNCTION model_me.anchor_was_set();
