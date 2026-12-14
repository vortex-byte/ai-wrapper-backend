import { z } from 'zod';
import {
  SkillBodySchema,
  SkillDescriptionSchema,
  SkillNameSchema,
  SkillSlugSchema,
} from '../domain/skill.ts';

export const CreateSkillBodySchema = z.object({
  slug: SkillSlugSchema.optional(),
  name: SkillNameSchema,
  description: SkillDescriptionSchema.optional(),
  body: SkillBodySchema,
  enabled: z.boolean().optional(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
});

export const UpdateSkillBodySchema = z
  .object({
    slug: SkillSlugSchema.optional(),
    name: SkillNameSchema.optional(),
    description: SkillDescriptionSchema.optional(),
    body: SkillBodySchema.optional(),
    enabled: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
  })
  .refine(
    (data) =>
      data.slug !== undefined ||
      data.name !== undefined ||
      data.description !== undefined ||
      data.body !== undefined ||
      data.enabled !== undefined ||
      data.sortOrder !== undefined,
    { message: 'At least one field must be provided for update.' },
  );

export type CreateSkillBody = z.infer<typeof CreateSkillBodySchema>;
export type UpdateSkillBody = z.infer<typeof UpdateSkillBodySchema>;
