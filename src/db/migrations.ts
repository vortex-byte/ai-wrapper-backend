import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool } from './pool.ts';

export interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
}

export const MIGRATIONS_TABLE = 'schema_migrations';
export const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../migrations',
);

export function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

/** Historical version numbers applied by databases created before migrations were renumbered. */
export interface LegacyMigrationNumbering {
  readonly version: string;
  readonly checksums?: readonly string[];
}

export const LEGACY_MIGRATION_NUMBERING: Readonly<Record<string, readonly LegacyMigrationNumbering[]>> = {
  generation_jobs_active_status_idx: [
    {
      version: '0027',
      checksums: ['a5ebfdd6f59c160ed094cdc06898fe29f7b367a87639a0bc577de2218798e285'],
    },
  ],
  output_budget: [{ version: '0028' }],
  output_limits: [{ version: '0029' }],
  skills: [{ version: '0030' }],
  drop_skills_version: [{ version: '0031' }],
};

export const LEGACY_MIGRATION_CHECKSUMS: Readonly<Record<string, readonly string[]>> = {
  local_conversation_summary: [
    '946fb179dbf5cc19c5613c369269fe53ce976b44c146506510fc679fb815f05b',
  ],
  local_summary_length: [
    '24114f5b643091601456298b3f7ac201ac60393b2c01506874aa0f7785972ef0',
  ],
};

export function isLegacyChecksumAccepted(
  migration: Pick<MigrationFile, 'name' | 'version'>,
  row: { readonly version: string; readonly checksum: string },
): boolean {
  if (row.version !== migration.version) return false;
  return (LEGACY_MIGRATION_CHECKSUMS[migration.name] ?? []).includes(row.checksum);
}

export function isLegacyRenumberedRow(
  migration: Pick<MigrationFile, 'name'>,
  row: { readonly version: string; readonly name: string; readonly checksum: string },
): boolean {
  if (row.name !== migration.name) return false;
  return (LEGACY_MIGRATION_NUMBERING[migration.name] ?? []).some(
    (alias) =>
      alias.version === row.version &&
      (alias.checksums === undefined || alias.checksums.includes(row.checksum)),
  );
}

export async function listMigrations(dir: string = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    throw new Error(`Migrations directory not found: ${dir}`);
  }

  const filenames = entries.filter((entry) => entry.endsWith('.sql')).sort();
  const migrations: MigrationFile[] = [];
  const seen = new Set<string>();

  for (const filename of filenames) {
    const match = /^(\d+)_([A-Za-z0-9_.-]+)\.sql$/.exec(filename);
    if (!match) {
      throw new Error(`Invalid migration filename "${filename}" (expected NNNN_name.sql)`);
    }
    const version = match[1] as string;
    const name = match[2] as string;
    if (seen.has(version)) {
      throw new Error(`Duplicate migration version ${version} (${filename})`);
    }
    seen.add(version);
    const sql = await fs.readFile(path.join(dir, filename), 'utf8');
    migrations.push({ version, name, filename, sql, checksum: checksumOf(sql) });
  }

  return migrations;
}

export interface MigrationState {
  readonly ready: boolean;
  readonly pending: readonly string[];
  readonly drifted: readonly string[];
  readonly appliedCount: number;
}

interface AppliedRow {
  version: string;
  name: string;
  checksum: string;
}

export async function loadApplied(client: {
  query: (text: string, values?: unknown[]) => Promise<{ rows: AppliedRow[] }>;
}): Promise<Map<string, AppliedRow>> {
  const { rows } = await client.query(
    `SELECT version, name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY version`,
  );
  return new Map(rows.map((row) => [row.version, row]));
}

export async function getMigrationState(dir?: string): Promise<MigrationState> {
  const migrations = await listMigrations(dir);
  const client = await getPool().connect();
  try {
    const { rows } = await client.query<{ present: string | null }>(
      `SELECT to_regclass('public.' || $1)::text AS present`,
      [MIGRATIONS_TABLE],
    );
    if (rows[0]?.present === null || rows[0]?.present === undefined) {
      return { ready: false, pending: migrations.map((m) => m.filename), drifted: [], appliedCount: 0 };
    }

    const applied = await loadApplied(client);
    const legacyClaimed = new Set<string>();
    for (const migration of migrations) {
      for (const row of applied.values()) {
        if (isLegacyRenumberedRow(migration, row)) legacyClaimed.add(row.version);
      }
    }
    const pending = migrations
      .filter((migration) => {
        const row = applied.get(migration.version);
        if (row !== undefined && row.name === migration.name) {
          return row.checksum !== migration.checksum && !isLegacyChecksumAccepted(migration, row);
        }
        return ![...applied.values()].some((candidate) =>
          isLegacyRenumberedRow(migration, candidate),
        );
      })
      .map((m) => m.filename);
    const drifted = migrations
      .filter((migration) => {
        const row = applied.get(migration.version);
        if (row === undefined) return false;
        if (row.name === migration.name) {
          return (
            row.checksum !== migration.checksum && !isLegacyChecksumAccepted(migration, row)
          );
        }
        return !legacyClaimed.has(row.version);
      })
      .map((m) => m.filename);

    return { ready: pending.length === 0 && drifted.length === 0, pending, drifted, appliedCount: applied.size };
  } finally {
    client.release();
  }
}
