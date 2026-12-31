-- Projects (decision 0022): a name and the files that belong to it. A file can be in several, and a character
-- is in a project through its files, so nothing about characters is kept here.
CREATE TABLE model_me.projects (
  workspace_id text        NOT NULL REFERENCES model_me.workspaces (id) ON DELETE CASCADE,
  id           text        NOT NULL CHECK (id ~ '^prj_[0-9a-hjkmnp-tv-z]{26}$'),
  name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  version      integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
-- A person tells their agent which project they mean by its name, so a name means one project.
CREATE UNIQUE INDEX projects_name_idx ON model_me.projects (workspace_id, model_me.fold(name));

CREATE TABLE model_me.project_refs (
  workspace_id text NOT NULL,
  project_id   text NOT NULL,
  reference_id text NOT NULL,
  PRIMARY KEY (workspace_id, project_id, reference_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES model_me.projects (workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, reference_id) REFERENCES model_me.refs (workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX project_refs_reference_idx ON model_me.project_refs (workspace_id, reference_id);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['projects', 'project_refs'] LOOP
    EXECUTE format('ALTER TABLE model_me.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE model_me.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON model_me.%I USING (workspace_id = model_me.current_workspace()) WITH CHECK (workspace_id = model_me.current_workspace())',
      t || '_workspace', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON model_me.%I TO model_me_app', t);
  END LOOP;
END
$$;
