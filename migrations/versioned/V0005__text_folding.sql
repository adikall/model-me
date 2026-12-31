-- The one rule by which names, aliases, tags and search words are compared.
--
-- Both sides of every comparison go through this function, so the same spelling always
-- matches itself, in any case, whichever way its accents are encoded and however many
-- spaces it has. Changing case first up and then down also makes one letter of the forms
-- that differ only by position, such as the final sigma. The collation is fixed so that the
-- answer does not depend on how the database was created. What a person typed is stored and
-- shown unchanged; only comparisons use the folded form.
CREATE FUNCTION model_me.fold(value text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog
AS $$ SELECT regexp_replace(lower(upper(normalize(value, NFKC) COLLATE pg_c_utf8) COLLATE pg_c_utf8), '[[:space:]]+', ' ', 'g') $$;

GRANT EXECUTE ON FUNCTION model_me.fold(text) TO model_me_app;
