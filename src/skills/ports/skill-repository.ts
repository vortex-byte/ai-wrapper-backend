import type { TransactionContext } from '@/db/tx.ts';
import type { SkillRecord } from '../domain/skill.ts';

export interface CreateSkillRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly createdBy: string;
}

export interface UpdateSkillRecord {
  readonly slug?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly body?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly sortOrder?: number | undefined;
}

export interface SkillRepository {
  listAll(tx?: TransactionContext): Promise<readonly SkillRecord[]>;
  listEnabled(tx?: TransactionContext): Promise<readonly SkillRecord[]>;
  findByIds(ids: readonly string[], tx?: TransactionContext): Promise<readonly SkillRecord[]>;
  findBySlugs(slugs: readonly string[], tx?: TransactionContext): Promise<readonly SkillRecord[]>;
  create(input: CreateSkillRecord, tx?: TransactionContext): Promise<SkillRecord>;
  update(
    id: string,
    patch: UpdateSkillRecord,
    tx?: TransactionContext,
  ): Promise<SkillRecord | null>;
  remove(id: string, tx?: TransactionContext): Promise<boolean>;
}
