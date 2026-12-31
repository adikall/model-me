-- The file's own name, as the caller gave it, so that somebody who remembers IMG_2041 finds the
-- file. A name only, never a path. Null for every file saved without one.
ALTER TABLE model_me.refs ADD COLUMN file_name text CHECK (char_length(file_name) BETWEEN 1 AND 255);
