import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { getPool, getReportingPool } from './pool.ts';
import type { TransactionContext } from './tx.ts';
import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;

let database: Database | undefined;
let reportingDatabase: Database | undefined;

export function getDb(): Database {
  if (!database) {
    database = drizzle(getPool(), { schema });
  }
  return database;
}

/** Read-only-ish reporting client on its own pool; see `getReportingPool`. */
export function getReportingDb(): Database {
  if (!reportingDatabase) {
    reportingDatabase = drizzle(getReportingPool(), { schema });
  }
  return reportingDatabase;
}

export function runDb(tx?: TransactionContext): Database {
  if (tx === undefined) return getDb();
  return drizzle(tx.client, { schema });
}

/**
 * Reporting queries use the isolated pool when no transaction is supplied. Inside a transaction
 * the caller's client wins, so admin mutations that read reporting tables stay atomic.
 */
export function runReportingDb(tx?: TransactionContext): Database {
  if (tx === undefined) return getReportingDb();
  return drizzle(tx.client, { schema });
}
