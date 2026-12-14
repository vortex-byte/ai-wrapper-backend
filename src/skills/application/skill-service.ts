import type { AuditLogRepository } from '@/audit/ports/audit-log-repository.ts';
import { AUDIT_ACTIONS } from '@/audit/actions.ts';
import type { Clock, IdGenerator } from '@/clock/index.ts';
import { withSavepoint, withTransaction } from '@/db/tx.ts';
import { AppError, isUniqueViolationOf } from '@/errors.ts';
import { estimateTextTokens } from '@/estimation.ts';
import type { RequestMeta } from '@/request-context.ts';
import {
  renderSkillPrompt,
  SKILL_LIMITS,
  slugifySkillName,
  type SkillRecord,
  type SkillRef,
  type SkillSummary,
} from '../domain/skill.ts';
import type { SkillRepository } from '../ports/skill-repository.ts';

export interface CreateSkillInput {
  readonly slug?: string | undefined;
  readonly name: string;
  readonly description?: string | undefined;
  readonly body: string;
  readonly enabled?: boolean | undefined;
  readonly sortOrder?: number | undefined;
}

export interface UpdateSkillInput {
  readonly slug?: string | undefined;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly body?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly sortOrder?: number | undefined;
}

export interface SkillServiceDeps {
  readonly repository: SkillRepository;
  readonly audit: AuditLogRepository;
  readonly clock: Clock;
  readonly idGen: IdGenerator;
}

export interface SkillService {
  list(): Promise<readonly SkillRecord[]>;
  listEnabled(): Promise<readonly SkillSummary[]>;
  resolveSelection(slugs: readonly string[] | undefined): Promise<readonly SkillRecord[]>;
  resolveSnapshot(refs: readonly SkillRef[]): Promise<readonly SkillRecord[]>;
  create(input: CreateSkillInput, actorUserId: string, meta: RequestMeta): Promise<SkillRecord>;
  update(
    id: string,
    input: UpdateSkillInput,
    actorUserId: string,
    meta: RequestMeta,
  ): Promise<SkillRecord>;
  remove(id: string, actorUserId: string, meta: RequestMeta): Promise<void>;
}

export function createSkillService(deps: SkillServiceDeps): SkillService {
  return {
    async list() {
      return deps.repository.listAll();
    },

    async listEnabled() {
      const records = await deps.repository.listEnabled();
      return records.map((record) => ({
        slug: record.slug,
        name: record.name,
        description: record.description,
      }));
    },

    async resolveSelection(slugs) {
      if (slugs === undefined || slugs.length === 0) return [];
      if (slugs.length > SKILL_LIMITS.maxPerTurn) {
        throw new AppError(
          'invalid_request',
          `At most ${SKILL_LIMITS.maxPerTurn} skills can be applied per message.`,
        );
      }
      const unique = [...new Set(slugs)];
      if (unique.length !== slugs.length) {
        throw new AppError('invalid_request', 'A skill was selected more than once.');
      }

      const found = await deps.repository.findBySlugs(unique);
      const bySlug = new Map(found.map((record) => [record.slug, record]));
      const missing = unique.filter((slug) => !bySlug.has(slug));
      const disabled = unique.filter((slug) => bySlug.get(slug)?.enabled === false);
      if (missing.length > 0 || disabled.length > 0) {
        throw new AppError('invalid_request', 'One or more selected skills are unavailable.', {
          details: { unknown: missing, disabled },
        });
      }

      const ordered: SkillRecord[] = [];
      for (const slug of unique) {
        const record = bySlug.get(slug);
        if (record !== undefined) ordered.push(record);
      }

      const prompt = renderSkillPrompt(ordered);
      if (prompt !== undefined && estimateTextTokens(prompt) > SKILL_LIMITS.maxTotalTokens) {
        throw new AppError('invalid_request', 'The selected skills exceed the prompt budget.');
      }
      return ordered;
    },

    async resolveSnapshot(refs) {
      if (refs.length === 0) return [];
      const found = await deps.repository.findByIds(refs.map((ref) => ref.id));
      const byId = new Map(found.map((record) => [record.id, record]));
      const ordered: SkillRecord[] = [];
      for (const ref of refs) {
        const record = byId.get(ref.id);
        if (record !== undefined) ordered.push(record);
      }
      return ordered;
    },

    async create(input, actorUserId, meta) {
      return withTransaction(async (tx) => {
        const requestedSlug = input.slug;
        const base = requestedSlug ?? slugifySkillName(input.name);
        let created: SkillRecord | null = null;

        for (let attempt = 1; attempt <= 50 && created === null; attempt++) {
          const slug = attempt === 1 ? base : `${base}-${attempt}`;
          try {
            created = await withSavepoint(tx.client, () =>
              deps.repository.create(
                {
                  id: deps.idGen.uuidv7(),
                  slug,
                  name: input.name,
                  description: input.description ?? '',
                  body: input.body,
                  enabled: input.enabled ?? true,
                  sortOrder: input.sortOrder ?? 0,
                  createdBy: actorUserId,
                },
                tx,
              ),
            );
          } catch (error) {
            if (!isUniqueViolationOf(error, 'skills_slug_uq')) throw error;
            if (requestedSlug !== undefined) {
              throw new AppError('conflict', 'That skill slug is already in use.');
            }
          }
        }

        if (created === null) {
          throw new AppError('conflict', 'Could not generate a unique skill slug.');
        }
        const skill = created;

        await deps.audit.append(
          {
            actorUserId,
            action: AUDIT_ACTIONS.skillCreate,
            targetType: 'skill',
            targetId: skill.id,
            after: { slug: skill.slug, name: skill.name },
            requestId: meta.requestId,
            ip: meta.ip,
            userAgentHash: meta.userAgentHash,
          },
          tx,
        );
        return skill;
      });
    },

    async update(id, input, actorUserId, meta) {
      try {
        return await withTransaction(async (tx) => {
          const before = await deps.repository.findByIds([id], tx);
          const existing = before[0];
          if (existing === undefined) throw new AppError('not_found', 'Skill not found.');

          const updated = await deps.repository.update(id, input, tx);
          if (updated === null) throw new AppError('not_found', 'Skill not found.');

          await deps.audit.append(
            {
              actorUserId,
              action: AUDIT_ACTIONS.skillUpdate,
              targetType: 'skill',
              targetId: id,
              before: { slug: existing.slug, name: existing.name },
              after: { slug: updated.slug, name: updated.name },
              requestId: meta.requestId,
              ip: meta.ip,
              userAgentHash: meta.userAgentHash,
            },
            tx,
          );
          return updated;
        });
      } catch (error) {
        if (isUniqueViolationOf(error, 'skills_slug_uq')) {
          throw new AppError('conflict', 'That skill slug is already in use.');
        }
        throw error;
      }
    },

    async remove(id, actorUserId, meta) {
      await withTransaction(async (tx) => {
        const before = await deps.repository.findByIds([id], tx);
        const existing = before[0];
        if (existing === undefined) throw new AppError('not_found', 'Skill not found.');

        const removed = await deps.repository.remove(id, tx);
        if (!removed) throw new AppError('not_found', 'Skill not found.');

        await deps.audit.append(
          {
            actorUserId,
            action: AUDIT_ACTIONS.skillDelete,
            targetType: 'skill',
            targetId: id,
            before: { slug: existing.slug, name: existing.name },
            requestId: meta.requestId,
            ip: meta.ip,
            userAgentHash: meta.userAgentHash,
          },
          tx,
        );
      });
    },
  };
}
