-- 0029 — admission control: partial index over live generations
--
-- Every send/retry takes a global `count(*)` of live generations before committing
-- (`countActiveNodeWide`). The existing indexes are (conversation_id) and (user_id) partials plus
-- the one-active-per-conversation unique partial; none serve a status-only count. On a loaded
-- table this is a sequential scan on the hottest POST path.
--
-- The partial predicate matches the query exactly, so the plan is an index-only scan whose size is
-- proportional to live streams, not to total history.

CREATE INDEX IF NOT EXISTS generation_jobs_active_status_idx
  ON generation_jobs (status)
  WHERE status IN ('pending', 'generating');
