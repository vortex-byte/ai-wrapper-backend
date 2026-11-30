import { z } from 'zod';

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );

const optionalString = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
  z.string().min(1).optional(),
);

/** Env booleans arrive as strings; accept the usual spellings and a real boolean in tests. */
function envBoolean(fallback: boolean) {
  return z.preprocess((value) => {
    if (value === undefined) return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const v = value.trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(v)) return true;
      if (['false', '0', 'no', 'off', ''].includes(v)) return false;
    }
    return value;
  }, z.boolean());
}

export const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    ROLE: z.enum(['api', 'worker', 'all']).default('all'),
    HOST: z.string().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(8080),
    TRUST_PROXY: z.coerce.number().int().min(0).default(0),

    DATABASE_URL: z.string().min(1),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
    /** Reporting/admin reads get their own pool so a slow export cannot starve a stream's checkpoint. */
    DB_REPORTING_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
    /** Applied to the hot pool only; 0 disables the per-statement ceiling. */
    DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).max(600_000).default(0),
    TEST_DATABASE_URL: optionalString,
    // Consumed **only** by the migration CLI (src/cli/migration-env.ts) — never by the server.
    MIGRATION_DATABASE_URL: optionalString,
    SHUTDOWN_DRAIN_SECONDS: z.coerce.number().int().min(0).max(600).default(120),

    SESSION_COOKIE_NAME: z.literal('__Host-session').default('__Host-session'),
    SESSION_ABSOLUTE_MINUTES: z.coerce.number().int().min(1).default(1440),
    SESSION_SECRET: z.string().min(32),

    STORAGE_LOCAL_ROOT: z.string().min(1).default('./.var/files'),
    STORAGE_MIN_FREE_MIB: z.coerce.number().int().min(0).default(512),
    /** Hard ceiling for one HTTP request body; must exceed the 30 MiB attachment cap. */
    MAX_REQUEST_BODY_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(200 * 1024 * 1024)
      .default(40 * 1024 * 1024),
    /** Extract uploaded documents on the worker role instead of the request that serves SSE. */
    ASYNC_EXTRACTION: envBoolean(false),

    MAX_ACTIVE_GENERATIONS: z.coerce.number().int().min(1).default(200),
    GENERATION_DETACH_TIMEOUT_SECONDS: z.coerce.number().int().min(10).max(900).default(60),

    // Checkpoint cadence. Defaults reproduce the PRD policy (≈1 s / 2 KB); the scaling profile
    // relaxes them together, because a checkpoint write is the dominant per-stream DB cost.
    CHECKPOINT_INTERVAL_MS: z.coerce.number().int().min(200).max(10_000).default(1000),
    /** Do not flush less than this many bytes on a tick; 0 flushes every tick (today's behaviour). */
    CHECKPOINT_MIN_BYTES: z.coerce.number().int().min(0).max(65_536).default(0),
    CHECKPOINT_MAX_BUFFER_BYTES: z.coerce.number().int().min(512).max(65_536).default(2048),

    PASSWORD_MIN_LENGTH: z.coerce.number().int().min(8).max(256).default(8),

    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    LOG_DIR: z.string().min(1).default('./.var/logs'),
    LOG_FILE_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(14),
    LOG_MAX_SIZE: z.string().min(1).default('20m'),
    LOG_TO_FILES: z.preprocess(
      (value) => {
        if (value === undefined) return undefined;
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') {
          const v = value.trim().toLowerCase();
          if (['true', '1', 'yes', 'on'].includes(v)) return true;
          if (['false', '0', 'no', 'off', ''].includes(v)) return false;
        }
        return value;
      },
      z.boolean().optional(),
    ),

    ALLOWED_ORIGINS: csv,

    RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
    RATE_LIMIT_IP_REQUESTS: z.coerce.number().int().min(1).default(60),
    RATE_LIMIT_API_IP_REQUESTS: z.coerce.number().int().min(1).default(600),
    RATE_LIMIT_USER_REQUESTS: z.coerce.number().int().min(1).default(300),
    RATE_LIMIT_LOGIN_REQUESTS: z.coerce.number().int().min(1).default(10),
    RATE_LIMIT_UPLOAD_REQUESTS: z.coerce.number().int().min(1).default(30),
    RATE_LIMIT_GENERATION_REQUESTS: z.coerce.number().int().min(1).default(20),
    RATE_LIMIT_REPORTING_REQUESTS: z.coerce.number().int().min(1).default(60),

    CONVERSATION_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),

    JOB_POLL_INTERVAL_MS: z.coerce.number().int().min(50).default(1000),
    JOB_POLL_INTERVAL_IDLE_MS: z.coerce.number().int().min(100).default(5000),
  })
  .superRefine((value, ctx) => {
    // Enqueued extraction jobs need a consumer; an api-only process would leave uploads
    // `processing` forever and the SPA would poll until the attachment expires.
    if (value.ASYNC_EXTRACTION && value.ROLE === 'api') {
      ctx.addIssue({
        code: 'custom',
        path: ['ASYNC_EXTRACTION'],
        message: 'ASYNC_EXTRACTION=true requires ROLE=worker or ROLE=all.',
      });
    }
  });

export type Config = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export function loadConfig(source: Record<string, unknown> = process.env): Config {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`,
    );
    throw new ConfigError(issues);
  }
  return parsed.data;
}

let cached: Config | undefined;

export function getConfig(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

export function isProduction(config: Config): boolean {
  return config.NODE_ENV === 'production';
}

export function isDevelopment(config: Config): boolean {
  return config.NODE_ENV === 'development';
}

export function resetConfigForTests(): void {
  cached = undefined;
}

export function setConfigForTests(config: Config): void {
  cached = config;
}
