-- Email and password for the owner. The tables are there already: an address in
-- model_me_auth."user", and a hashed password in model_me_auth."account" with the provider
-- "credential".
--
-- What is new is one step. An owner who began with a setup code may since have signed in with
-- Google or GitHub, and has two libraries for that reason. When they set a password under that
-- address, the workspaces of the second person become the owner's. For the length of that one
-- transaction it names whose workspaces they are; they can only be read, or given to the owner it
-- acts for.
CREATE FUNCTION model_me.joining_owner() RETURNS text
LANGUAGE sql STABLE
SET search_path = pg_catalog
AS $$ SELECT nullif(current_setting('model_me.joining_owner_id', true), '') $$;
GRANT EXECUTE ON FUNCTION model_me.joining_owner() TO model_me_app;

CREATE POLICY workspaces_join_read ON model_me.workspaces FOR SELECT
  USING (owner_user_id = model_me.joining_owner());
CREATE POLICY workspaces_join ON model_me.workspaces FOR UPDATE
  USING (owner_user_id = model_me.joining_owner())
  WITH CHECK (owner_user_id = model_me.current_owner());
