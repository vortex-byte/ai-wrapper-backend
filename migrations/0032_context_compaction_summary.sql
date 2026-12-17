-- 0032 — conversations: server-side compaction summary checkpoint

ALTER TABLE conversations
  ADD COLUMN summary text,
  ADD COLUMN summary_through_seq bigint,
  ADD COLUMN summary_updated_at timestamptz;

ALTER TABLE conversations
  ADD CONSTRAINT conversations_summary_check
  CHECK (
    (summary IS NULL) = (summary_through_seq IS NULL)
    AND (summary IS NULL) = (summary_updated_at IS NULL)
  );

ALTER TABLE conversations
  ADD CONSTRAINT conversations_summary_length_check
  CHECK (summary IS NULL OR char_length(summary) <= 20000);
