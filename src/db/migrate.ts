import type { PoolClient } from 'pg';
import { getLogger } from '../observability/logger.ts';
import {
  isLegacyChecksumAccepted,
  isLegacyRenumberedRow,
  listMigrations,
  loadApplied,
  MIGRATIONS_TABLE,
  type MigrationFile,
} from './migrations.ts';
import { getPool } from './pool.ts';

const ADVISORY_LOCK_KEY = 'ai-chat:migrations';

export interface MigrationRunResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

async function ensureMigrationsTable(client: PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
      version    text PRIMARY KEY,
      name       text NOT NULL,
      checksum   text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function applyOne(client: PoolClient, migration: MigrationFile): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(migration.sql);
    await client.query(
      `INSERT INTO ${MIGRATIONS_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
      [migration.version, migration.name, migration.checksum],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error(`Migration ${migration.filename} failed`, { cause: error });
  }
}

async function applyPending(
  client: PoolClient,
  migrations: readonly MigrationFile[],
  applied: ReadonlyMap<string, { readonly checksum: string }>,
): Promise<MigrationRunResult> {
  const logger = getLogger();
  const newlyApplied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrations) {
    if (applied.has(migration.version)) {
      skipped.push(migration.filename);
      continue;
    }
    await applyOne(client, migration);
    newlyApplied.push(migration.filename);
    logger.info({ migration: migration.filename }, 'migration applied');
  }

  return { applied: newlyApplied, skipped };
}

function assertNoDrift(
  migrations: readonly MigrationFile[],
  applied: ReadonlyMap<string, { readonly checksum: string }>,
): void {
  for (const migration of migrations) {
    const row = applied.get(migration.version);
    if (row !== undefined && row.checksum !== migration.checksum) {
      throw new Error(
        `Checksum mismatch for ${migration.filename}: applied ${row.checksum.slice(0, 12)}…, ` +
          `on disk ${migration.checksum.slice(0, 12)}…. Migrations are forward-only — add a new ` +
          `migration, or run \`migrate:fresh\` on a disposable database.`,
      );
    }
  }
}

async function withLockedClient<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [ADVISORY_LOCK_KEY]);
    return await fn(client);
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [ADVISORY_LOCK_KEY]).catch(
      () => undefined,
    );
    client.release();
  }
}

async function reconcileLegacyMigrations(
  client: PoolClient,
  migrations: readonly MigrationFile[],
  applied: Map<string, { version: string; name: string; checksum: string }>,
): Promise<void> {
  const logger = getLogger();
  await client.query('BEGIN');
  try {
    for (const migration of [...migrations].reverse()) {
      const exact = applied.get(migration.version);
      if (exact !== undefined && exact.name === migration.name) {
        if (exact.checksum !== migration.checksum && isLegacyChecksumAccepted(migration, exact)) {
          await client.query(
            `UPDATE ${MIGRATIONS_TABLE} SET checksum = $1
              WHERE version = $2 AND name = $3 AND checksum = $4`,
            [migration.checksum, exact.version, exact.name, exact.checksum],
          );
          applied.set(migration.version, { ...exact, checksum: migration.checksum });
          logger.info(
            { migration: migration.filename },
            'migration checksum upgraded from legacy file content',
          );
        }
        continue;
      }
      const legacyRows = [...applied.values()].filter((row) =>
        isLegacyRenumberedRow(migration, row),
      );
      for (const row of legacyRows) {
        if (applied.has(migration.version)) break;
        await client.query(
          `UPDATE ${MIGRATIONS_TABLE}
              SET version = $1, name = $2, checksum = $3
            WHERE version = $4 AND name = $5 AND checksum = $6`,
          [migration.version, migration.name, migration.checksum, row.version, row.name, row.checksum],
        );
        applied.delete(row.version);
        applied.set(migration.version, {
          version: migration.version,
          name: migration.name,
          checksum: migration.checksum,
        });
        logger.info(
          { migration: migration.filename, from: row.version, to: migration.version },
          'migration version reconciled',
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** Applies pending forward-only migrations under PostgreSQL advisory lock. */
export async function runMigrations(dir?: string): Promise<MigrationRunResult> {
  const migrations = await listMigrations(dir);

  return withLockedClient(async (client) => {
    await ensureMigrationsTable(client);
    const applied = await loadApplied(client);
    await reconcileLegacyMigrations(client, migrations, applied);
    assertNoDrift(migrations, applied);
    return applyPending(client, migrations, applied);
  });
}

export interface MigrateFreshOptions {
  readonly dir?: string | undefined;
}

/**
 * Drops the `public` schema and replays every migration from scratch, so the schema always
 * matches the files on disk. Destructive; the CLI refuses to run it in production.
 */
export async function resetAndMigrate(
  options: MigrateFreshOptions = {},
): Promise<MigrationRunResult> {
  const migrations = await listMigrations(options.dir);

  return withLockedClient(async (client) => {
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
    await ensureMigrationsTable(client);
    return applyPending(client, migrations, new Map());
  });
}
