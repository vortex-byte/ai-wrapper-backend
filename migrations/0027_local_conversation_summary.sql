-- 0027 — conversations: browser-side compaction summary
--
-- A browser-executed model summarizes its own older turns when the local context window fills up.
-- The summary is conversation state, not a message: later prompts send only messages with
-- `seq > local_summary_through_seq` and prepend the summary as a system message. Keeping it off the
-- message list means history ordering, role alternation and the read API stay unchanged.

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS local_summary text,
  ADD COLUMN IF NOT EXISTS local_summary_through_seq bigint;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'conversations'::regclass
      AND conname = 'conversations_local_summary_check'
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_local_summary_check
      CHECK ((local_summary IS NULL) = (local_summary_through_seq IS NULL));
  END IF;
END $$;
