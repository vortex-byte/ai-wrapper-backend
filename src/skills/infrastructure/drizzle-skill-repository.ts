import { asc, eq, inArray } from 'drizzle-orm';
import { runDb } from '@/db/client.ts';
import { skills } from '@/db/schema.ts';
import type { TransactionContext } from '@/db/tx.ts';
import type { SkillRecord } from '../domain/skill.ts';
import type { CreateSkillRecord, SkillRepository, UpdateSkillRecord } from '../ports/skill-repository.ts';

type SkillRow = typeof skills.$inferSelect;

function toRecord(row: SkillRow): SkillRecord {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    body: row.body,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class DrizzleSkillRepository implements SkillRepository {
  async listAll(tx?: TransactionContext): Promise<readonly SkillRecord[]> {
    const rows = await runDb(tx)
      .select()
      .from(skills)
      .orderBy(asc(skills.sortOrder), asc(skills.slug));
    return rows.map(toRecord);
  }

  async listEnabled(tx?: TransactionContext): Promise<readonly SkillRecord[]> {
    const rows = await runDb(tx)
      .select()
      .from(skills)
      .where(eq(skills.enabled, true))
      .orderBy(asc(skills.sortOrder), asc(skills.slug));
    return rows.map(toRecord);
  }

  async findByIds(ids: readonly string[], tx?: TransactionContext): Promise<readonly SkillRecord[]> {
    if (ids.length === 0) return [];
    const rows = await runDb(tx).select().from(skills).where(inArray(skills.id, [...ids]));
    return rows.map(toRecord);
  }

  async findBySlugs(
    slugs: readonly string[],
    tx?: TransactionContext,
  ): Promise<readonly SkillRecord[]> {
    if (slugs.length === 0) return [];
    const rows = await runDb(tx).select().from(skills).where(inArray(skills.slug, [...slugs]));
    return rows.map(toRecord);
  }

  async create(input: CreateSkillRecord, tx?: TransactionContext): Promise<SkillRecord> {
    const rows = await runDb(tx).insert(skills).values(input).returning();
    const row = rows[0];
    if (row === undefined) throw new Error(`Failed to create skill ${input.slug}.`);
    return toRecord(row);
  }

  async update(
    id: string,
    patch: UpdateSkillRecord,
    tx?: TransactionContext,
  ): Promise<SkillRecord | null> {
    const rows = await runDb(tx)
      .update(skills)
      .set({
        ...(patch.slug !== undefined ? { slug: patch.slug } : {}),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.body !== undefined ? { body: patch.body } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
        updatedAt: new Date(),
      })
      .where(eq(skills.id, id))
      .returning();
    const row = rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async remove(id: string, tx?: TransactionContext): Promise<boolean> {
    const rows = await runDb(tx).delete(skills).where(eq(skills.id, id)).returning({ id: skills.id });
    return rows.length > 0;
  }
}
