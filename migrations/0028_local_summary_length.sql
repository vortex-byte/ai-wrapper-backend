-- 0028 — conversations: bound the browser-side compaction summary length.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'conversations'::regclass
      AND conname = 'conversations_local_summary_length_check'
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_local_summary_length_check
      CHECK (local_summary IS NULL OR char_length(local_summary) <= 4000);
  END IF;
END $$;
