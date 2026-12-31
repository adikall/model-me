-- One upload of several files: which names an agent said it would send, and which file arrived for each.
--
-- A name is what an agent calls its file by until the file is saved. From then on it stands only in the
-- reference (refs.file_name), where a correction or a removal takes it away, and is null here. A row
-- that was never saved goes with its time, a little after the file it waits for would be removed.
CREATE TABLE model_me.upload_files (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  upload_id    text        NOT NULL CHECK (upload_id ~ '^upl_[0-9a-hjkmnp-tv-z]{26}$'),
  position     integer     NOT NULL CHECK (position >= 1),
  name         text        CHECK (char_length(name) BETWEEN 1 AND 255),
  -- The file that is arriving or arrived. Null before that, and after a refusal, whose code is in `refused`.
  media_id     text,
  refused      text        CHECK (refused ~ '^[a-z_]{1,40}$'),
  expires_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, upload_id, position),
  FOREIGN KEY (workspace_id, media_id) REFERENCES model_me.media (workspace_id, id) ON DELETE SET NULL (media_id)
);
CREATE INDEX upload_files_media_idx ON model_me.upload_files (workspace_id, media_id);
CREATE INDEX upload_files_expires_idx ON model_me.upload_files (expires_at);
ALTER TABLE model_me.upload_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_me.upload_files FORCE ROW LEVEL SECURITY;
CREATE POLICY upload_files_workspace ON model_me.upload_files
  USING (workspace_id = model_me.current_workspace())
  WITH CHECK (workspace_id = model_me.current_workspace());
-- The hourly cleanup acts for nobody. Only then, and only for what is over: these rows hold names.
CREATE POLICY upload_files_over_read ON model_me.upload_files FOR SELECT USING (expires_at < now() AND model_me.current_workspace() IS NULL);
CREATE POLICY upload_files_over ON model_me.upload_files FOR DELETE USING (expires_at < now() AND model_me.current_workspace() IS NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.upload_files TO model_me_app;

-- Which file of an upload an address takes. Null for a download, and for an upload of the version
-- before this one, which knows no names: nothing could be saved with one, so it is not taken any more.
-- Still no word of a library in this table, which is read before anybody is known to be acting.
ALTER TABLE model_me.file_addresses
  ADD COLUMN upload_id text,
  ADD COLUMN upload_position integer,
  ADD CONSTRAINT file_addresses_upload_whole CHECK ((upload_id IS NULL) = (upload_position IS NULL) AND (upload_id IS NULL OR reference_id IS NULL)),
  ADD CONSTRAINT file_addresses_upload_fkey FOREIGN KEY (workspace_id, upload_id, upload_position) REFERENCES model_me.upload_files (workspace_id, upload_id, position) ON DELETE CASCADE;
CREATE INDEX file_addresses_upload_idx ON model_me.file_addresses (workspace_id, upload_id, upload_position) WHERE upload_id IS NOT NULL;
-- While one file of an upload arrives, the addresses of the others are kept from running out.
GRANT UPDATE (expires_at) ON model_me.file_addresses TO model_me_app;
