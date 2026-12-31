-- Which file a recorded answer describes, so that a correction finds and empties the earlier answers
-- of its file without reading all of them. The database keeps it by itself, also for answers recorded
-- before this and by a version that does not know the column; it is null again once an answer is
-- emptied. A plain column and not an index on the expression: under row level security the planner may
-- not use an index through a function it does not trust, and reading a JSON field is one.
ALTER TABLE model_me.mutations ADD COLUMN reference_id text GENERATED ALWAYS AS (result #>> '{reference,referenceId}') STORED;
CREATE INDEX mutations_reference_idx ON model_me.mutations (workspace_id, reference_id) WHERE reference_id IS NOT NULL;
