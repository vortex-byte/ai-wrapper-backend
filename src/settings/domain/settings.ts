import { z } from 'zod';

export interface SettingUpdater {
  readonly id: string;
  readonly displayName: string;
  readonly email: string;
}

export interface SystemSetting<T = unknown> {
  readonly key: string;
  readonly value: T;
  readonly version: number;
  readonly updatedBy: SettingUpdater | null;
  readonly updatedAt: Date;
}

export const KNOWN_SETTINGS = {
  quotaTimezone: 'quota.timezone',
  systemPrompt: 'system.prompt',
  attachments: 'attachments.config',
  security: 'security.config',
  imageGeneration: 'imageGeneration.config',
  titleGeneration: 'titleGeneration.config',
  compaction: 'compaction.config',
} as const;

export const QuotaTimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .refine((tz) => {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Invalid IANA time zone');

export const SystemPromptSchema = z.string().trim().max(10_000);

export const AttachmentsConfigSchema = z.object({
  maxBytesPerFile: z
    .number()
    .int()
    .min(1024 * 1024)
    .max(100 * 1024 * 1024),
  maxFilesPerRequest: z.number().int().min(1).max(20),
  retentionHours: z.number().int().min(1).max(720),
  providerFileRetentionDays: z.number().int().min(1).max(365).default(30),
});

export const SecurityConfigSchema = z.object({
  sessionIdleMinutes: z.number().int().min(5).max(10_080),
  loginMaxFailures: z.number().int().min(3).max(50),
  loginLockoutMinutes: z.number().int().min(1).max(1440),
});

export type AttachmentsConfig = z.infer<typeof AttachmentsConfigSchema>;
export type SecurityConfig = z.infer<typeof SecurityConfigSchema>;

export const IMAGE_ASPECT_RATIOS = [
  '1:1',
  '2:3',
  '3:2',
  '3:4',
  '4:3',
  '4:5',
  '5:4',
  '9:16',
  '16:9',
  '21:9',
] as const;

export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

export const IMAGE_SIZES = ['1K', '2K', '4K'] as const;

export type ImageSize = (typeof IMAGE_SIZES)[number];

export const GeminiImageProviderSchema = z
  .object({
    modelKey: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const OpenAiImageProviderSchema = z
  .object({
    modelKey: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export const ImageGenerationConfigSchema = z
  .object({
    schemaVersion: z.number().int().positive().default(1),
    gemini: GeminiImageProviderSchema.optional(),
    openai: OpenAiImageProviderSchema.optional(),
  })
  .strict();

export type GeminiImageProviderConfig = z.infer<typeof GeminiImageProviderSchema>;
export type OpenAiImageProviderConfig = z.infer<typeof OpenAiImageProviderSchema>;
export type ImageGenerationConfig = z.infer<typeof ImageGenerationConfigSchema>;

/** Conversation title generator; both ids are null when the feature is off. */
export const TitleGenerationConfigSchema = z
  .object({
    schemaVersion: z.number().int().positive().default(1),
    providerId: z.string().uuid().nullable(),
    modelId: z.string().uuid().nullable(),
  })
  .strict()
  .refine((value) => (value.providerId === null) === (value.modelId === null), {
    message: 'Both providerId and modelId must be set, or both must be empty.',
    path: ['providerId'],
  });

export type TitleGenerationConfig = z.infer<typeof TitleGenerationConfigSchema>;

export const DEFAULT_COMPACTION_PROMPT = [
  'Summarize the conversation so another assistant can continue it later.',
  'Reply with the summary only: no preamble, no markdown fences, and do not answer the last message.',
  'Keep decisions, requirements, names, numbers, files, open questions, and next steps.',
  'Use these sections when relevant: Objective, Requirements, Decisions, Completed, In Progress, Blockers & Open Questions, Next Steps, Relevant Context.',
].join('\n');

export const CompactionConfigSchema = z
  .object({
    schemaVersion: z.number().int().positive().default(1),
    bufferPercent: z.number().int().min(1).max(99),
    keepTokens: z.number().int().min(0).max(1_000_000),
    providerId: z.string().uuid().nullable(),
    modelId: z.string().uuid().nullable(),
    summaryPrompt: z.string().trim().min(1).max(10_000),
    summaryMaxOutputTokens: z.number().int().min(256).max(4096),
  })
  .strict()
  .refine((value) => (value.providerId === null) === (value.modelId === null), {
    message: 'Both providerId and modelId must be set, or both must be empty.',
    path: ['providerId'],
  });

export type CompactionConfig = z.infer<typeof CompactionConfigSchema>;

export interface ImageOutputOptions {
  readonly aspectRatio?: ImageAspectRatio;
  readonly imageSize?: ImageSize;
}

export const DEFAULT_SETTINGS = {
  quotaTimezone: 'Asia/Jakarta',
  systemPrompt: '',
  attachments: {
    maxBytesPerFile: 30 * 1024 * 1024,
    maxFilesPerRequest: 5,
    retentionHours: 24,
    providerFileRetentionDays: 30,
  },
  security: {
    sessionIdleMinutes: 480,
    loginMaxFailures: 8,
    loginLockoutMinutes: 15,
  },
  imageGeneration: {
    schemaVersion: 1,
    gemini: {},
    openai: {},
  },
  titleGeneration: {
    schemaVersion: 1,
    providerId: null,
    modelId: null,
  },
  compaction: {
    schemaVersion: 1,
    bufferPercent: 15,
    keepTokens: 15_000,
    providerId: null,
    modelId: null,
    summaryPrompt: DEFAULT_COMPACTION_PROMPT,
    summaryMaxOutputTokens: 1500,
  },
} as const;

export type ParsedSettingValue =
  | { readonly key: typeof KNOWN_SETTINGS.quotaTimezone; readonly value: string }
  | { readonly key: typeof KNOWN_SETTINGS.systemPrompt; readonly value: string }
  | { readonly key: typeof KNOWN_SETTINGS.attachments; readonly value: AttachmentsConfig }
  | { readonly key: typeof KNOWN_SETTINGS.security; readonly value: SecurityConfig }
  | { readonly key: typeof KNOWN_SETTINGS.imageGeneration; readonly value: ImageGenerationConfig }
  | { readonly key: typeof KNOWN_SETTINGS.titleGeneration; readonly value: TitleGenerationConfig }
  | { readonly key: typeof KNOWN_SETTINGS.compaction; readonly value: CompactionConfig };

export function parseSettingValue(key: string, value: unknown): ParsedSettingValue {
  if (key === KNOWN_SETTINGS.quotaTimezone) {
    return { key, value: QuotaTimezoneSchema.parse(value) };
  }
  if (key === KNOWN_SETTINGS.systemPrompt) {
    return { key, value: SystemPromptSchema.parse(value) };
  }
  if (key === KNOWN_SETTINGS.attachments) {
    return { key, value: AttachmentsConfigSchema.parse(value) };
  }
  if (key === KNOWN_SETTINGS.security) {
    return { key, value: SecurityConfigSchema.parse(value) };
  }
  if (key === KNOWN_SETTINGS.imageGeneration) {
    return { key, value: ImageGenerationConfigSchema.parse(value) };
  }
  if (key === KNOWN_SETTINGS.titleGeneration) {
    return { key, value: TitleGenerationConfigSchema.parse(value) };
  }
  if (key === KNOWN_SETTINGS.compaction) {
    return { key, value: CompactionConfigSchema.parse(value) };
  }
  // Keys come from KNOWN_SETTINGS; anything else is a programming error, not user input.
  throw new Error(`Unknown setting '${key}'.`);
}
