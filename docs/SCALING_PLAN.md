# Scaling Plan — from MVP single node to thousands of concurrent streams

Status: **Phase 0 implemented** (see §4). Phases 1–2 are planned work.
Owner: backend. Complements `docs/IMPLEMENTATION_PLAN.md` (build/deploy) and
`docs/PRD.md` (behaviour). Where this plan changes a documented default it says so explicitly.

---

## 1. Goal and non-goals

**Goal.** Serve a chat *playground* workload — many short conversations, high tab churn,
1–4 concurrent streams per active user — at **1,000–2,000 concurrent streams** on a small number
of nodes, with PostgreSQL kept as the single system of record (no client-side history store).

**Non-goals (unchanged from the PRD):**

- Provider load balancing, fallback or cross-provider routing (D-3; the checklist excludes it).
- Multi-tenancy.
- Replacing Postgres with a document store or moving history into the browser.
- Moving off the modular monolith.

**What "thousands of users" means here.** 5,000 monthly users typically peak at 200–500
concurrent streams; 10% of them generating at a 100 tok/s provider rate is already 20–50k tok/s of
provider spend. Size against **concurrent streams**, not registered users.

---

## 2. Service levels and load model

| Signal | Target | Where it is measured today |
|---|---|---|
| p95 time-to-first-token | < 3 s (provider-bound) | run log `ttftMs` (not persisted — see §7) |
| p95 end-to-end duration | model/answer dependent | `usage_events.duration_ms` |
| Stream smoothness | no gap > 250 ms without a frame or heartbeat | logs / load harness |
| Admission rejections | < 0.5 % of POSTs at peak | log `service_busy` |
| Leaked runs | 0 after drain | `generation_jobs` status vs process `activeCount` |
| DB pool wait | p95 < 20 ms | `pg_stat_activity` / pool instrument |

Load profiles used for acceptance (mock provider, `scripts/load-test.ts`):

| Profile | Streams | Answer | Readers | Purpose |
|---|---|---|---|---|
| P1 | 150 | 400 tok | 1 | launch baseline (M5.6) |
| P2 | 500 | 400 tok | 1 | single node ceiling |
| P3 | 1,000 | 400 tok | 1 | two/three nodes + affinity |
| P4 | 500 | 400 tok | 20 % disconnect + reconnect | churn / detach behaviour |

---

## 3. Capacity model (post-Phase 0/1)

Assumptions: 400-token answers, 100 tok/s, ~5 s per stream, 2–3 s checkpoint cadence.

| Concurrent streams | DB statements/s (est.) | Frames/s (est.) | First wall |
|---|---|---|---|
| 150 | ~250 | ~1.5k | nothing |
| 500 | ~700 | ~5k | node CPU |
| 1,000 | ~1.5k | ~10k | provider rate limits, PG write latency |
| 2,000–3,000 | ~4k | ~20k | PG WAL/IO, then sockets/FDs |

The design constraint that matters: **per-stream work must be O(1) per second, never O(tokens)**.
Everything in Phase 0 protects that invariant.

---

## 4. Phase 0 — remove per-stream waste (implemented)

Each item is independent and reversible. "Shipped" means the code is in this change; the
performance effect is enabled by the config profile in §4.1.

### 4.1 Shipped in this change

| ID | Patch | Files | Effect | Risk |
|---|---|---|---|---|
| **0.1** | **Configurable checkpoint policy.** `Checkpointer` gains `minFlushBytes` / `maxWaitMs`; the flush decision is now "bytes ≥ max, or window ≥ maxWait, or (window ≥ interval and bytes ≥ minFlush)". Defaults reproduce today's behaviour. | `generations/application/checkpointer.ts`, `orchestrator/generation-manager.ts`, `config/env.ts` | Slower/thinking streams stop writing once per second; the scale profile cuts checkpoint writes 2–3× | Low — defaults unchanged |
| **0.2** | **Serialize each SSE frame once.** The ring buffer already renders the exact wire string to measure bytes and then discarded it; the frame now carries it, heartbeats are built by one factory, and the route writes the string raw instead of re-running `writeSSE`. | `orchestrator/events.ts`, `orchestrator/ring-buffer.ts`, `orchestrator/generation-run.ts`, `generations/http/routes.ts` | Removes one JSON + one format per frame per subscriber (~2× less CPU on the hottest loop) | Low |
| **0.3** | **Batch ring-buffer eviction.** Replaced per-frame `Array.shift()` with a single `splice` per eviction burst. | `orchestrator/ring-buffer.ts` | Removes an O(n) copy per frame once a long answer fills the buffer | Low |
| **0.4** | **Request body ceiling.** `Bun.serve({ maxRequestBodySize })` from `MAX_REQUEST_BODY_BYTES` (default 40 MiB, above the 30 MiB attachment cap). | `server.ts`, `config/env.ts` | Bounds memory per upload request; a client cannot buffer the process to death | Low |
| **0.5** | **Reporting pool isolation.** Reporting/admin reads get their own connection pool; the hot path keeps its own. Optional `DB_STATEMENT_TIMEOUT_MS` on the hot pool. | `db/pool.ts`, `db/client.ts`, `reporting/infrastructure/drizzle-reporting-repository.ts`, `config/env.ts` | A dashboard/CSV export can no longer starve a stream's checkpoint of a connection | Low |
| **0.6** | **Admission index.** Partial index on live generations for the global active count taken on every POST. | `migrations/0027_generation_jobs_active_status_idx.sql` | Turns the per-POST `count(*)` into an index-only scan | Low |
| **0.7** | **Async extraction (opt-in).** Uploads can persist immediately and hand PDF/DOCX/XLSX/CSV text extraction to a worker job; the attachment stays `processing` until the job completes. Off by default. | `attachments/application/attachment-service.ts`, `attachments/ports/extraction-queue.ts`, `jobs/application/handlers/attachment-extract-handler.ts`, `services.ts`, `config/env.ts` | Removes CPU-heavy extraction from the process that serves SSE | Medium — default off; falls back inline if enqueueing fails |

**Not changed in code (config/ops only):**

- `GENERATION_DETACH_TIMEOUT_SECONDS` — the PRD fixes 60 s (A-12). The scaling profile sets **10**
  (the minimum allowed) to cut the abandoned-stream tail; the reconnect window is still longer
  than any browser retry.
- `MAX_ACTIVE_GENERATIONS` — raise to the measured per-node ceiling, never above it. Default 200;
  the VPS profile uses 150 per `docs/IMPLEMENTATION_PLAN.md`.
- `ulimit -n` — set `nofile` to ≥ 8192 in the systemd unit; each stream holds one upstream and one
  downstream socket.

### 4.2 Scale profile (env only)

```ini
# --- Streaming / checkpointing ---
# Tick granularity for checkpoint evaluation.
CHECKPOINT_INTERVAL_MS=2000
# Do not flush less than this many bytes on a tick (slow/thinking streams write less often).
CHECKPOINT_MIN_BYTES=512
# Flush immediately once this much text is buffered (batching fewer, larger UPDATEs).
CHECKPOINT_MAX_BUFFER_BYTES=4096
# Abandoned-stream tail: PRD default is 60; 10 is the supported minimum.
GENERATION_DETACH_TIMEOUT_SECONDS=10
# Per-node admission cap — set to the measured P2 ceiling, not higher.
MAX_ACTIVE_GENERATIONS=150

# --- Database ---
DB_POOL_MAX=20
DB_REPORTING_POOL_MAX=4
# Guards against a pathological HTTP-path query holding a connection.
DB_STATEMENT_TIMEOUT_MS=15000

# --- Request / uploads ---
MAX_REQUEST_BODY_BYTES=41943040
# Off unless `ROLE` includes worker and uploads are CPU-heavy.
ASYNC_EXTRACTION=false
```

**Trade-offs to state in the release note.** A 2 s checkpoint window (max wait 4 s) widens the
crash-loss window for partial assistant text from ~1 s to ~4 s. Terminal state and quota are still
settled exactly once from the in-memory buffer at finalize, so nothing is lost on a graceful
cancel, abort, or timeout — only a hard process kill can lose up to one window. Keep 1000/2048
for workloads where that matters.

### 4.3 Acceptance for Phase 0

1. `bun run typecheck`, `bun run lint`, `bun run test` green.
2. P1 profile: no regression in p95 frame gap or duration; checkpoint statements/s measured before
   and after the profile change (expect ≥ 2× fewer for slow streams).
3. `EXPLAIN (ANALYZE, BUFFERS)` on the active-count query uses the new partial index.
4. Kill `-9` during a stream with `CHECKPOINT_INTERVAL_MS=2000`: at most ~4 s of text is missing
   from `message_parts`, and the reaper finalizes the row within 45 s.
5. Upload with `ASYNC_EXTRACTION=true`: response is 202, `GET /api/attachments/:id` flips to
   `ready`, and `POST /messages` refuses `file_not_ready` before then.

---

## 5. Phase 1 — horizontal scale (multi-node)

The run lives in process memory (D-2/A-4). Two ways to keep that and still scale; pick one.

### 5.1 Option A — affinity (recommended)

- Load balancer routes `/api/generations/:id/stream` and `/cancel` by consistent hash on the path,
  so the SSE request reaches the owning node.
- Deploy/drain: `services.orchestrator.shutdown()` already stops admission and aborts after the
  drain window; on rebalance the client reconnects and hits the new owner, which serves the
  snapshot path once.
- Keep the DB snapshot path **only** as failover. Today it costs 3 reads every 2 s per client
  (`routes.ts:230-241`); make it incremental (single status read + parts only when
  `last_event_seq` moved) before relying on it.

### 5.2 Option B — Postgres relay (no affinity)

- After each checkpoint, `pg_notify('generation:' || id, seq)`; any node holding the SSE connection
  `LISTEN`s, reads the delta from `message_parts` since the last seq, and writes frames.
- Cost: ~1 notification per stream per checkpoint window; cross-node smoothness inherits the
  checkpoint cadence. Acceptable for failover, worse than affinity for the happy path.

### 5.3 Cross-node correctness work (required for either option)

| Task | Why |
|---|---|
| Shared rate limiter (PG token bucket or Redis) | `MemoryRateLimiter` multiplies every limit by the node count |
| Session lookup cache (30 s per node) + revocation broadcast | `resolve-session` does a DB read on every request, including SSE polls |
| Policy cache (30 s per user) | Each reserve resolves 4 policy/division rows |
| Global provider semaphore | `providerActiveRuns` is per process; provider rate limits are not |
| Per-user concurrency 4–6 + expected-output reservation | Default 2 blocks side-by-side comparison; worst-case 16k reservations exhaust 500k monthly quotas |
| Incremental snapshot fallback | 3 reads / 2 s / client is 1.5k qps at 1,000 watchers |

---

## 6. Phase 2 — operate at scale

1. **`/metrics`** (Prometheus or JSON): active runs, admission rejections, checkpoint/finalize
   latency, frames/s, TTFT/duration histograms, pool wait, provider semaphore depth, event-loop lag.
2. **Alerts**: admission rejection rate, p95 TTFT regression, reaper count spike, pool wait,
   detached-run rate, disk free (storage already exposes it).
3. **Load gate**: run P1–P4 on every release; fail on leaked runs, RSS growth, or p95 frame gap.
4. **Postgres**: dedicated host; PgBouncer (transaction mode) above ~40 conns/node; enable
   `pg_stat_statements`; `EXPLAIN ANALYZE` the four hot statements; partition `usage_events`,
   `audit_logs`, `quota_ledger` past ~50M rows.
5. **Optional playwright mode**: persist only final messages for playground conversations
   (flag on the conversation), keeping work chats crash-safe.

---

## 7. Deliberately deferred

| Item | Why |
|---|---|
| Persisting `time_to_first_token_ms` | Write-only telemetry; the column exists, the value is logged. Cheap to add later, worthless for latency itself. |
| Streaming upload validation (`putStream` + head sniffing) | Needs a streaming validator (PDF/zip parsing); the 30 MiB cumulative cap and the new body ceiling already bound memory. |
| Redis | Not needed until multi-node shared state; Postgres can carry limits at this scale. |
| Provider routing/fallback | Out of scope per PRD. |

---

## 8. Rollout and rollback

1. Migrate (`0027`) — additive index, safe while serving.
2. Deploy with defaults first; confirm no behaviour change (checkpoint policy defaults are
   identical, async extraction off).
3. Apply the §4.2 profile; watch the §2 signals for 24 h.
4. Roll back by resetting the env values — no schema rollback needed.

---

## Appendix A — benchmark queries

```sql
-- Latency and throughput per model (7 days)
SELECT model_id,
       count(*)                                                   AS requests,
       percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)   AS p50_ms,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)  AS p95_ms,
       sum(output_tokens)::numeric
         / nullif(sum(duration_ms), 0) * 1000                     AS output_tok_per_s
FROM usage_events
WHERE created_at > now() - interval '7 days'
GROUP BY model_id
ORDER BY requests DESC;

-- Reliability mix per provider
SELECT provider_id, outcome, error_category, count(*)
FROM usage_events
WHERE created_at > now() - interval '7 days'
GROUP BY 1, 2, 3
ORDER BY 4 DESC;

-- Reservation accuracy
SELECT sum(overshoot_tokens)::numeric / nullif(sum(quota_tokens), 0) AS overshoot_ratio
FROM usage_events
WHERE created_at > now() - interval '30 days';
```
