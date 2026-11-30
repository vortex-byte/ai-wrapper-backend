import { Pool } from 'pg';
import { getConfig } from '../config/index.ts';
import { getLogger } from '../observability/logger.ts';

let pool: Pool | undefined;
let reportingPool: Pool | undefined;

function createPool(max: number, statementTimeoutMs: number): Pool {
  const config = getConfig();
  return new Pool({
    connectionString: config.DATABASE_URL,
    max,
    application_name: 'ai-chat-api',
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    allowExitOnIdle: config.ROLE === 'worker',
    ...(statementTimeoutMs > 0 ? { statement_timeout: statementTimeoutMs } : {}),
  });
}

/** Hot path: checkpoints, finalize, auth, quota, conversations. */
export function getPool(): Pool {
  if (!pool) {
    const config = getConfig();
    pool = createPool(config.DB_POOL_MAX, config.DB_STATEMENT_TIMEOUT_MS);
    pool.on('error', (error) => {
      getLogger().error({ err: error }, 'idle database client error');
    });
  }
  return pool;
}

/**
 * Reporting/admin reads get a separate, smaller pool. A dashboard aggregate or CSV export must
 * never hold the connection a streaming run needs for its next checkpoint.
 */
export function getReportingPool(): Pool {
  if (!reportingPool) {
    const config = getConfig();
    reportingPool = createPool(config.DB_REPORTING_POOL_MAX, 0);
    reportingPool.on('error', (error) => {
      getLogger().error({ err: error }, 'idle reporting database client error');
    });
  }
  return reportingPool;
}

export async function closePool(): Promise<void> {
  const current = pool;
  const currentReporting = reportingPool;
  pool = undefined;
  reportingPool = undefined;

  if (current !== undefined) await current.end();
  if (currentReporting !== undefined) await currentReporting.end();
}
