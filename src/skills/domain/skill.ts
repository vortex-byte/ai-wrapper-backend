import { z } from 'zod';

export const SKILL_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const SKILL_LIMITS = {
  maxPerTurn: 8,
  maxNameChars: 120,
  maxDescriptionChars: 280,
  maxBodyChars: 20_000,
  maxTotalTokens: 4_000,
} as const;

export const SkillSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(SKILL_SLUG_PATTERN, 'Use lowercase letters, digits, and single hyphens.');

export function slugifySkillName(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  return base.length > 0 ? base : 'skill';
}

export const SkillNameSchema = z.string().trim().min(1).max(SKILL_LIMITS.maxNameChars);

export const SkillDescriptionSchema = z.string().trim().max(SKILL_LIMITS.maxDescriptionChars);

export const SkillBodySchema = z.string().trim().min(1).max(SKILL_LIMITS.maxBodyChars);

export interface SkillRecord {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly createdBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SkillSummary {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
}

export interface SkillRef {
  readonly id: string;
  readonly slug: string;
}

export function renderSkillPrompt(
  skills: readonly Pick<SkillRecord, 'slug' | 'body'>[],
): string | undefined {
  if (skills.length === 0) return undefined;
  return skills.map((skill) => `<skill name="${skill.slug}">\n${skill.body}\n</skill>`).join('\n\n');
}

export function skillRefs(skills: readonly SkillRecord[]): readonly SkillRef[] {
  return skills.map((skill) => ({ id: skill.id, slug: skill.slug }));
}

export function parseSkillRefs(value: unknown): readonly SkillRef[] {
  if (!Array.isArray(value)) return [];
  const refs: SkillRef[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    const { id, slug } = record;
    if (typeof id !== 'string' || typeof slug !== 'string') continue;
    refs.push({ id, slug });
  }
  return refs;
}
