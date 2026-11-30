-- 0028 — conversations: bound the browser-side compaction summary length.

ALTER TABLE conversations
  ADD CONSTRAINT conversations_local_summary_length_check
  CHECK (local_summary IS NULL OR char_length(local_summary) <= 4000);
