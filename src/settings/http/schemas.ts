import { z } from 'zod';
import {
  AttachmentsConfigSchema,
  CompactionConfigSchema,
  ImageGenerationConfigSchema,
  QuotaTimezoneSchema,
  SecurityConfigSchema,
  SystemPromptSchema,
  TitleGenerationConfigSchema,
} from '../domain/settings.ts';

export const UpdatePlatformSettingsBodySchema = z
  .object({
    systemPrompt: SystemPromptSchema.optional(),
    quotaTimezone: QuotaTimezoneSchema.optional(),
    attachments: AttachmentsConfigSchema.optional(),
    security: SecurityConfigSchema.optional(),
    imageGeneration: ImageGenerationConfigSchema.optional(),
    titleGeneration: TitleGenerationConfigSchema.optional(),
    compaction: CompactionConfigSchema.optional(),
  })
  .refine(
    (data) =>
      data.systemPrompt !== undefined ||
      data.quotaTimezone !== undefined ||
      data.attachments !== undefined ||
      data.security !== undefined ||
      data.imageGeneration !== undefined ||
      data.titleGeneration !== undefined ||
      data.compaction !== undefined,
    { message: 'At least one setting must be provided for update.' },
  );

export type UpdatePlatformSettingsBody = z.infer<typeof UpdatePlatformSettingsBodySchema>;
