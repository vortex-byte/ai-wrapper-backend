-- 0028 — output budget: hard-limit write-offs
--
-- Settlement clamps used_tokens at the period limit. The unbilled remainder is
-- recorded on the usage event and as a dedicated ledger entry so quota and
-- provider reconciliations both stay exact. Additive only.

ALTER TABLE usage_events
  ADD COLUMN write_off_tokens bigint NOT NULL DEFAULT 0
  CHECK (write_off_tokens >= 0);

ALTER TABLE usage_daily
  ADD COLUMN write_off_tokens bigint NOT NULL DEFAULT 0
  CHECK (write_off_tokens >= 0);

ALTER TABLE quota_ledger
  DROP CONSTRAINT IF EXISTS quota_ledger_entry_type_check;
ALTER TABLE quota_ledger
  ADD CONSTRAINT quota_ledger_entry_type_check
  CHECK (entry_type IN
    ('period_open','reserve','settle','release','expire_release','adjust','grant','rebase','write_off'));
