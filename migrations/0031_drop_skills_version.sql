-- Skills are edited in place: nothing reads a revision number, so drop the column
-- that only ever incremented on body edits.

ALTER TABLE skills DROP COLUMN version;
