import { afterAll, describe, expect, it } from 'vitest';
import { closePool, getPool } from '@/db/index.ts';
import { resetAndMigrate } from '@/db/migrate.ts';
import { getMigrationState, listMigrations } from '@/db/migrations.ts';

describe('migrate:fresh', () => {
  afterAll(async () => {
    await closePool();
  });

  it('replays every migration on an empty public schema', async () => {
    const result = await resetAndMigrate();
    const migrations = await listMigrations();

    expect(result.applied).toEqual(migrations.map((migration) => migration.filename));
    expect(result.skipped).toEqual([]);

    const state = await getMigrationState();
    expect(state.pending).toEqual([]);
    expect(state.drifted).toEqual([]);
    expect(state.ready).toBe(true);

    const tables = await getPool().query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toContain('skills');

    const second = await resetAndMigrate();
    expect(second.applied).toHaveLength(migrations.length);
  });
});
