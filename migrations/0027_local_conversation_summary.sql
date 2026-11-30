-- 0027 — conversations: browser-side compaction summary
--
-- A browser-executed model summarizes its own older turns when the local context window fills up.
-- The summary is conversation state, not a message: later prompts send only messages with
-- `seq > local_summary_through_seq` and prepend the summary as a system message. Keeping it off the
-- message list means history ordering, role alternation and the read API stay unchanged.

ALTER TABLE conversations
  ADD COLUMN local_summary text,
  ADD COLUMN local_summary_through_seq bigint;

ALTER TABLE conversations
  ADD CONSTRAINT conversations_local_summary_check
  CHECK ((local_summary IS NULL) = (local_summary_through_seq IS NULL));
