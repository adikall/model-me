-- Shared trigger function for tables that carry an updated_at column.
CREATE OR REPLACE FUNCTION model_me.set_updated_at() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
