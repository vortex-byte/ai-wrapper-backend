# AI Wrapper API

Enterprise multi-provider AI Wrapper backend service built with Bun, Hono, and PostgreSQL.

## Overview

AI Wrapper API provides a secure, unified backend for conversational AI applications within enterprise environments. It decouples client applications from upstream model providers, preventing direct browser access to third-party endpoints and centralizing credential management, usage tracking, per-user token quotas, attachment validation, and streaming delivery.

The system is designed as a feature-first modular monolith with hexagonal boundaries separating three core concerns:
- Conversation persistence: Threads, messages, parts, and lifecycle history.
- Provider execution: The Provider Abstraction Layer (PAL) and streaming orchestrator.
- Binary artifact storage: Local file persistence and generated artifact hydration.

## Features

### Multi-Provider Architecture
- Unified Provider Abstraction Layer (PAL) normalizing requests and responses across OpenAI, Anthropic, and Google Gemini.
- Dynamic model and provider registry stored in PostgreSQL, allowing runtime configuration adjustments without application redeployment.
- Secure secret management referencing environment variable names instead of persisting raw API credentials in database tables.

### Streaming and Real-Time Orchestration
- Server-Sent Events (SSE) streaming for generation responses.
- In-memory ring buffer for message replay, allowing dropped connections to resume without repeating inference.
- Multi-subscriber fan-out with backpressure management.
- Checkpointing mechanism that periodically persists partial streaming content to PostgreSQL while keeping long-lived streams free of open database connections.

### Quota and Accounting
- Hierarchical quota policies resolved across user, division, and global scopes.
- Atomic token reservation executed within a single transaction to prevent quota oversubscription under concurrent workloads.
- Idempotent finalization settling actual token consumption against reserved balances.
- Append-only quota ledger recording all balance changes for financial and compliance reconciliation.
- Disposable daily rollups for dashboard performance.

### Attachments and Binary Processing
- Content validation utilizing magic byte detection, file size verification, and dimension inspection.
- Path traversal protection and atomic file writing for local disk storage.
- Document text extraction supporting PDF, DOCX, XLSX, PPTX, and plain text formats.
- Sandboxed artifact hydration downloading provider-generated files and diagrams before exposing download references to clients.

### Security and Access Control
- Server-backed sessions utilizing secure, HTTP-only cookie tokens with SHA-256 server indexing.
- Password hashing utilizing Argon2id with automatic forced password resets on initial login.
- Stateless HMAC CSRF protection with strict origin validation for all mutation routes.
- Multi-tier role-based access control supporting user, admin, and super_admin privileges.
- Rate limiting covering IP, user, login, upload, and generation endpoints.
- Strict isolation preventing unauthorized access to conversations and files owned by other users.

### Operations and Reliability
- Single unified deployable supporting multiple operational roles: api, worker, and all.
- PostgreSQL-backed job queue utilizing SKIP LOCKED concurrency for asynchronous background tasks.
- Background worker executing soft-deleted conversation purges, attachment expiration, and daily rollups.
- Comprehensive JSON logging using Winston with daily log rotation and automatic retention pruning.
- Sanitized system error event recording avoiding exposure of sensitive message text, prompts, or provider responses.
- Idempotency key handling ensuring duplicate requests return cached results without re-executing generations.

## Prerequisites

Before deploying or running the application, ensure the following dependencies are installed:

- Bun runtime: Version 1.2.0 or higher.
- PostgreSQL: Version 15 or higher with the citext extension enabled.
- System tools: openssl (for secret key generation) and standard POSIX shell utilities.

## Configuration

Environment variables configure runtime behavior, database connections, security parameters, and provider secrets. Copy `.env.example` to `.env` to begin configuration:

```bash
cp .env.example .env
```

### Core Configuration Variables

| Variable | Description | Default |
| --- | --- | --- |
| `NODE_ENV` | Environment mode (`development`, `test`, `production`) | `development` |
| `ROLE` | Process operational role (`api`, `worker`, `all`) | `all` |
| `HOST` | Bind host interface | `127.0.0.1` |
| `PORT` | Listening HTTP port | `8080` |
| `DATABASE_URL` | PostgreSQL connection string | Required |
| `TEST_DATABASE_URL` | PostgreSQL connection string for integration tests | Required for tests |
| `MIGRATION_DATABASE_URL` | Dedicated connection string for migrations (optional) | Unset |
| `SESSION_SECRET` | 32-character secret for sessions and CSRF signing | Required |
| `SESSION_COOKIE_NAME` | Name of the session cookie | `__Host-session` |
| `SESSION_ABSOLUTE_MINUTES` | Maximum lifetime of a session (idle timeout is admin Settings → `security.config`) | `1440` |
| `STORAGE_LOCAL_ROOT` | Directory for file uploads and hydrated artifacts | `./.var/files` |
| `STORAGE_MIN_FREE_MIB` | Minimum free disk space before rejecting uploads | `512` |
| `MAX_ACTIVE_GENERATIONS` | Maximum concurrent streaming generations per process (set to the measured ceiling; `150` on the VPS) | `200` |
| `GENERATION_DETACH_TIMEOUT_SECONDS` | Grace before an abandoned stream is cancelled (`10`–`900`; the PRD default is 60) | `60` |
| `CHECKPOINT_INTERVAL_MS` | Checkpoint tick; larger values mean fewer per-stream `UPDATE`s | `1000` |
| `CHECKPOINT_MIN_BYTES` | Skip a tick's flush below this many buffered bytes (`0` = flush every tick) | `0` |
| `CHECKPOINT_MAX_BUFFER_BYTES` | Flush immediately once this much text is buffered | `2048` |
| `DB_POOL_MAX` | Connections in the hot-path pool | `20` |
| `DB_REPORTING_POOL_MAX` | Connections in the separate reporting/admin pool | `5` |
| `DB_STATEMENT_TIMEOUT_MS` | Per-statement ceiling on the hot pool (`0` disables) | `0` |
| `MAX_REQUEST_BODY_BYTES` | Hard ceiling for one HTTP request body | `40 MiB` |
| `ASYNC_EXTRACTION` | Extract uploaded documents on the worker role instead of the request | `false` |
| `ALLOWED_ORIGINS` | Comma-separated allowlist of allowed CORS origins | `""` |
| `LOG_LEVEL` | Log level (`debug`, `info`, `warn`, `error`) | `info` |
| `LOG_DIR` | Directory path for rotating log files | `./.var/logs` |

### Provider API Keys

Provider adapters resolve API keys dynamically from environment variable names configured in the database `ai_providers.secret_ref` column. Add the required provider keys to your environment:

```bash
OPENAI_API_KEY=your-openai-key
ANTHROPIC_API_KEY=your-anthropic-key
GEMINI_API_KEY=your-gemini-key
```

## Installation

1. Clone the repository:
   ```bash
   git clone <repository-url>
   cd ai-wrapper-api
   ```

2. Install dependencies using Bun:
   ```bash
   bun install
   ```

3. Ensure PostgreSQL is running and create the application databases:
   ```sql
   CREATE DATABASE aiwrapper;
   CREATE DATABASE aiwrapper_test;
   ```

4. Generate a secure session secret:
   ```bash
   openssl rand -hex 32
   ```
   Paste the generated value into the `SESSION_SECRET` variable in your `.env` file.

5. Apply database migrations:
   ```bash
   bun run db:migrate
   ```

6. Bootstrap the initial Super Administrator account:
   ```bash
   bun run cli bootstrap-admin --email admin@example.com --display-name "System Administrator"
   ```
   The command outputs a temporary password. The administrator must update this password upon initial login.

7. (Optional for local development) Seed example provider and model configurations:
   ```bash
   bun run db:seed:example
   ```
   This inserts demonstration records for OpenAI, Anthropic, and Gemini models. Do not run this script in production environments.

## Operational Guide

### Running the Application

To start the server in watch mode for development:
```bash
bun run dev
```

To run the server in production mode:
```bash
bun run start
```

### Process Roles

The application binary supports running in segregated roles using the `ROLE` environment variable:

- `ROLE=api`: Starts only the HTTP server and SSE streaming orchestrator. Background job pollers and schedulers remain inactive. Suitable for horizontally scaled web nodes.
- `ROLE=worker`: Starts only the PostgreSQL job queue processor and recurring schedulers. The HTTP server is not bound. Suitable for background worker instances.
- `ROLE=all`: Runs both HTTP endpoints and background job processing within a single unified process. Recommended for single-instance VPS deployments.

### Command Line Interface

The project includes an operational CLI for management tasks:

- Apply pending SQL migrations:
  ```bash
  bun run cli migrate
  ```
- Check migration status and detect checksum drift:
  ```bash
  bun run cli migrate:check
  ```
- Rebuild a disposable database from scratch (drops `public`, replays every migration; refuses when `NODE_ENV=production`):
  ```bash
  bun run cli migrate:fresh --yes
  ```
- Provision or update an administrator account:
  ```bash
  bun run cli bootstrap-admin --email <email> [--display-name <name>] [--password <password>] [--force]
  ```
- Seed development models:
  ```bash
  bun run cli seed-example
  ```
- Run a live streaming smoke test against a configured provider:
  ```bash
  bun run cli smoke-live --provider <provider_key>
  ```

### Code Quality and Verification

Run the full verification gate (TypeScript typechecking, ESLint, dependency boundaries, unit tests):
```bash
bun run verify
```

Run unit tests:
```bash
bun run test
```

Run integration tests against PostgreSQL:
```bash
bun run test:integration
```
Note: Integration tests require `TEST_DATABASE_URL` pointing to a PostgreSQL database whose name includes `test`.

Check dependency boundary rules:
```bash
bun run depcruise
```

## Deployment

The supported production target is a **single Ubuntu LTS VPS running native `systemd` services with
PostgreSQL on the same host — no Docker**. The complete operator procedure (host hardening, tuning,
go-live checklist) lives in [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) Part B; the
steps below are the condensed release path.

### Target Topology

```text
Internet (HTTPS 443)
        │
  Caddy / nginx  ── TLS, HTTP/2, SSE pass-through (no buffering, no compression)
        │
  127.0.0.1:8080 (ai-chat@blue)      :8081 (ai-chat@green, idle standby)
        │
  PostgreSQL 15+ @ 127.0.0.1:5432
  /var/lib/ai-chat/files  (local disk, disposable — not backed up)
```

- Run **one active** instance. `ROLE=all` is sufficient on a single small box; split into
  `ROLE=api` + `ROLE=worker` when background jobs should not compete with streaming.
- PostgreSQL binds to loopback only and is never exposed publicly.
- Redis is optional and never required for sign-in or correctness.
- The file volume is temporary by design: after a restore, missing blobs are marked `missing`. Back
  up the database, not the blobs.

### Directory & Service Layout

| Path | Purpose |
| --- | --- |
| `/srv/ai-chat/releases/<timestamp>` | Immutable release snapshots |
| `/srv/ai-chat/current` | Symlink to the active release |
| `/etc/ai-chat/ai-chat.env` | Runtime environment (`root:root`, `0600`) |
| `/etc/ai-chat/migrate.env` | Migrator credentials, deploy-time only (`0600`) |
| `/var/lib/ai-chat/files` | `STORAGE_LOCAL_ROOT` |
| `/var/log/ai-chat` | Rotating JSON logs |
| `/var/backups/ai-chat` | Database dumps |

```bash
sudo useradd --system --home /srv/ai-chat --shell /usr/sbin/nologin aichat
sudo mkdir -p /srv/ai-chat/releases /etc/ai-chat /var/lib/ai-chat/files /var/log/ai-chat /var/backups/ai-chat
sudo chown -R aichat:aichat /srv/ai-chat /var/lib/ai-chat /var/log/ai-chat
sudo chmod 750 /etc/ai-chat
```

### 1. Prepare PostgreSQL

Create separate roles so the service cannot run DDL and migrations cannot touch runtime traffic:

```sql
CREATE ROLE ai_chat_migrator LOGIN PASSWORD '<migrator-password>';  -- owns DDL
CREATE ROLE ai_chat_app      LOGIN PASSWORD '<app-password>';       -- runs the service
CREATE DATABASE ai_chat OWNER ai_chat_migrator ENCODING 'UTF8'
  LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0;
```

```bash
sudo -u postgres psql -d ai_chat -c 'CREATE EXTENSION IF NOT EXISTS citext;'
```

Grant `SELECT, INSERT, UPDATE, DELETE` on the mutable tables to `ai_chat_app`, and **only**
`SELECT, INSERT` on `quota_ledger` and `audit_logs` (append-only is enforced by grants). The exact
grant list is in [`AGENTS.md`](AGENTS.md) §6.11.

### 2. Write the Environment File

Systemd reads `EnvironmentFile` as root before dropping privileges, so `root:root 0600` is correct.
At minimum, production overrides are:

```bash
NODE_ENV=production
ROLE=all
HOST=127.0.0.1
PORT=8080
DATABASE_URL=postgres://ai_chat_app:<app-password>@127.0.0.1:5432/ai_chat
SESSION_SECRET=<openssl rand -hex 32>
ALLOWED_ORIGINS=https://ai.corp.example
TRUST_PROXY=1
STORAGE_LOCAL_ROOT=/var/lib/ai-chat/files
STORAGE_MIN_FREE_MIB=512
LOG_DIR=/var/log/ai-chat
LOG_LEVEL=info
LOG_TO_FILES=true
LOG_CONTENT=false
MAX_ACTIVE_GENERATIONS=150
SHUTDOWN_DRAIN_SECONDS=120
PASSWORD_MIN_LENGTH=12
OPENAI_API_KEY=<key>
ANTHROPIC_API_KEY=<key>
GEMINI_API_KEY=<key>
```

`MIGRATION_DATABASE_URL` belongs only in `/etc/ai-chat/migrate.env`:

```bash
MIGRATION_DATABASE_URL=postgres://ai_chat_migrator:<migrator-password>@127.0.0.1:5432/ai_chat
```

`ALLOWED_ORIGINS` must list the exact SPA origin (never `*`) with `credentials: true`; `TRUST_PROXY=1`
behind a single reverse proxy so client IPs and rate limits are correct.

### 3. Build a Release

```bash
RELEASE=/srv/ai-chat/releases/$(date -u +%Y%m%dT%H%M%S)
sudo -u aichat mkdir -p "$RELEASE"
git archive --format=tar.gz <tag> | sudo -u aichat tar -xz -C "$RELEASE"
sudo -u aichat sh -c "cd '$RELEASE' && bun install --frozen-lockfile --production"
# optional single-file bundle:
sudo -u aichat sh -c "cd '$RELEASE' && bun run build"
```

### 4. Migrate Before Switching Traffic

Migrations are forward-only and must never run on application boot. Run them once as the migrator
role under the advisory lock:

```bash
# the env file is root-owned, so root reads it and passes the values through
sudo -u aichat env $(grep -v '^#' /etc/ai-chat/migrate.env | xargs) \
  sh -c 'cd /srv/ai-chat/current && bun run db:migrate'
```

`bun run db:migrate:check` is a read-only probe used by `ExecStartPre`; it never writes.

### 5. Install the systemd Unit

`/etc/systemd/system/ai-chat@.service` (`%i` = `blue` or `green`):

```ini
[Unit]
Description=AI Wrapper API (%i)
After=network-online.target postgresql.service
Wants=network-online.target
Requires=postgresql.service

[Service]
Type=exec
User=aichat
Group=aichat
WorkingDirectory=/srv/ai-chat/current
EnvironmentFile=/etc/ai-chat/ai-chat.env
Environment=PORT=8080
ExecStartPre=/usr/local/bin/bun run db:migrate:check
ExecStart=/usr/local/bin/bun run start
Restart=always
RestartSec=3
TimeoutStopSec=150
KillSignal=SIGTERM
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/ai-chat/files
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ai-chat@blue
```

`TimeoutStopSec` must exceed `SHUTDOWN_DRAIN_SECONDS` so in-flight streams finish before `SIGKILL`.
The green instance overrides the port with a drop-in
(`/etc/systemd/system/ai-chat@green.service.d/port.conf` → `Environment=PORT=8081`).

### 6. Reverse Proxy & TLS

TLS is mandatory because the session cookie uses the `__Host-` prefix (`Secure`, `Path=/`, no
`Domain`). The SSE route must be streamed without buffering or compression.

Caddy:

```caddyfile
ai.corp.example {
    @not_sse not path /api/generations/*/stream
    encode @not_sse zstd gzip
    request_body {
        max_size 35MB
    }
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
        transport http {
            read_timeout 330s
            write_timeout 0
        }
    }
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options nosniff
        Referrer-Policy no-referrer
    }
}
```

For nginx, set `client_max_body_size 35m`, `proxy_buffering off`, `proxy_read_timeout 330s`, and
keep `text/event-stream` out of `gzip_types`. If the SPA proxies the API, its stream route handler
must pass the upstream body through untouched and set `X-Accel-Buffering: no`.

### 7. Verify the Deployment

```bash
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
curl -fsS https://ai.corp.example/readyz
bun run cli smoke-live --provider <provider_key>
```

`/readyz` validates database connectivity and migration status. A live smoke test confirms the
provider key resolution and streaming path end to end.

### 8. Zero-Downtime Deploy & Rollback

```bash
# 1) new release already installed, then point the symlink at it
sudo -u aichat ln -sfn "$RELEASE" /srv/ai-chat/current
# 2) migrate (pre-deploy, migrator role)
# 3) start the idle instance on :8081 and wait for readiness
sudo systemctl restart ai-chat@green
curl -fsS http://127.0.0.1:8081/readyz
# 4) flip the proxy upstream to :8081, reload it
# 5) drain and stop the old instance
sudo systemctl stop ai-chat@blue
```

Alternate blue/green on every release. Rollback is the reverse: repoint `current` at the previous
release (or flip the proxy back) and restart. Because migrations are backward-compatible, N-1 code
runs on the N schema. A short-restart deploy (`systemctl restart ai-chat@blue`) is acceptable for the
MVP: existing streams drain via `SIGTERM` while new connections wait ~1 s.

### 9. Backups & Retention

```bash
# /etc/cron.d/ai-chat-backup
0 2 * * *  postgres  pg_dump -Fc -d ai_chat -f /var/backups/ai-chat/ai_chat-$(date +\%F).dump
30 2 * * * postgres  find /var/backups/ai-chat -name 'ai_chat-*.dump' -mtime +14 -delete
```

Ship dumps offsite — same-host backups do not survive a lost VPS. For an RPO under 5 minutes enable
WAL archiving / PITR. The restore drill is documented in
[`docs/runbooks/database-pitr-restore.md`](docs/runbooks/database-pitr-restore.md).

### Per-Release Checklist

- [ ] CI green: typecheck, lint, dependency boundaries, unit + integration tests.
- [ ] Database backup completed **before** migrating.
- [ ] Migration applied once as the migrator role; N-1 compatibility confirmed.
- [ ] New release installed with `--frozen-lockfile --production`; `current` repointed.
- [ ] `/readyz` healthy on the new instance and the proxy still unbuffered for SSE.
- [ ] Live smoke generation succeeds; previous release retained for one-step rollback.
- [ ] Errors and latency watched for 15 minutes.

### Operations

Incident procedures live in [`docs/runbooks/`](docs/runbooks/README.md): PITR restore, provider
secret rotation, provider outage, disk full, quota reconciliation mismatch, and log operations.
Logs are JSON lines under `/var/log/ai-chat`; correlate a request with the `X-Request-Id` response
header. Never paste log lines containing emails, IPs, or provider payloads into a ticket.

## API Overview

The HTTP API is mounted under the unversioned `/api` prefix. Health inspection routes `/healthz` and `/readyz` are served from the root.

### Wire Format

All JSON endpoints utilize standard wire envelopes.

Success envelope:
```json
{
  "status": "ok",
  "message": "Operation completed successfully.",
  "data": { ... }
}
```

Error envelope:
```json
{
  "status": "error",
  "code": "quota_exceeded",
  "message": "Your monthly token quota is exhausted.",
  "retryable": false,
  "details": { ... }
}
```
Note: The `trace` attribute is only present in the error envelope when `NODE_ENV=development`.

### Core Endpoint Summary

| Method | Endpoint | Description | Auth Required |
| --- | --- | --- | --- |
| `GET` | `/healthz` | Process liveness check | No |
| `GET` | `/readyz` | Database readiness and migration status | No |
| `POST` | `/api/auth/login` | Authenticate credentials and receive session cookie with CSRF token | Origin only |
| `POST` | `/api/auth/logout` | Revoke session and clear authentication cookie | Yes |
| `GET` | `/api/me` | Fetch authenticated user profile and permissions | Yes |
| `POST` | `/api/me/password` | Update current user password | Yes |
| `GET` | `/api/models` | List active models available to the caller | Yes |
| `GET` | `/api/conversations` | List conversation threads using keyset pagination | Yes |
| `POST` | `/api/conversations` | Create a new conversation thread | Yes |
| `GET` | `/api/conversations/:id` | Retrieve conversation details and messages | Yes |
| `DELETE` | `/api/conversations/:id` | Soft-delete a conversation thread | Yes |
| `POST` | `/api/conversations/:id/messages` | Send message and initialize generation job | Yes |
| `GET` | `/api/generations/:id/stream` | Connect to SSE stream for generation output | Yes |
| `POST` | `/api/generations/:id/cancel` | Cancel an in-flight generation | Yes |
| `POST` | `/api/conversations/:id/attachments` | Upload binary attachment with magic byte inspection | Yes |
| `GET` | `/api/files/:id/content` | Download binary attachment file | Yes |
| `GET` | `/api/admin/users` | List users with keyset pagination | Admin |
| `POST` | `/api/admin/users` | Create user account | Admin |
| `GET` | `/api/admin/quotas` | Inspect quota accounts and policies | Admin |
| `GET` | `/api/admin/reporting/usage` | Aggregated token usage analytics | Super Admin |
| `GET` | `/api/admin/reporting/audit-logs` | Search immutable security audit log | Super Admin |

## Project Structure

```text
src/
├── admin/            # Administrative user, division, and policy management
├── artifactsink/     # Hydration of provider-generated files into local storage
├── attachments/      # File upload validation, text extraction, and attachment storage
├── audit/            # Immutable audit logging repository and action catalog
├── auth/             # Password verification, session management, and RBAC
├── cli/              # Management CLI commands (migrations, bootstrap, seeding)
├── clock/            # System clock and UUIDv7 ID generator abstractions
├── config/           # Environment validation via Zod schemas
├── context-builder/  # Token estimation, context truncation, and prompt assembly
├── conversations/    # Threads, messages, parts, and sequence allocation
├── db/               # PostgreSQL pool, Drizzle schema, transactions, and migrations
├── generations/      # Execution records, checkpointer, and settlement finalizer
├── http/             # Hono middleware, error handling, rate limiting, and wire envelopes
├── jobs/             # PostgreSQL SKIP LOCKED job queue, runners, and recurring schedulers
├── observability/    # Winston logging setup, redaction filters, and daily rotation
├── orchestrator/     # SSE streaming, run lifecycle manager, and ring buffer
├── providers/        # Provider Abstraction Layer (PAL) and adapters (OpenAI, Anthropic, Gemini)
├── quota/            # Quota accounts, policies, atomic reservations, and tariffs
├── reporting/        # Usage aggregations, daily rollups, and audit log search
├── storage/          # Storage abstraction port and atomic local filesystem adapter
├── app.ts            # Hono application routing assembly
├── server.ts         # Process entry point, role initialization, and graceful shutdown
└── services.ts       # Dependency injection and infrastructure wiring
```
