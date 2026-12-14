import { z } from 'zod';
import { decodeSeqCursor } from '@/cursor.ts';
import { REASONING_EFFORTS } from '@/providers/domain/capabilities.ts';
import { IMAGE_ASPECT_RATIOS, IMAGE_SIZES } from '@/settings/domain/settings.ts';
import { SKILL_LIMITS, SkillSlugSchema } from '@/skills/domain/skill.ts';
import type { GenerationOptions } from '@/generations/application/send-service.ts';

const CursorSchema = z
  .string()
  .refine((value) => {
    try {
      const decoded = Buffer.from(value, 'base64url').toString('utf8');
      const separator = decoded.indexOf('|');
      if (separator <= 0 || separator === decoded.length - 1) return false;
      const [key, id] = [decoded.slice(0, separator), decoded.slice(separator + 1)];
      return key.length > 0 && id.length > 0;
    } catch {
      return false;
    }
  }, 'The cursor is invalid or expired.')
  .optional();

export const ListConversationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: CursorSchema,
});

export const CreateConversationBodySchema = z.object({
  modelId: z.uuid(),
  title: z.string().trim().max(200).nullable().optional(),
});

export const RenameConversationBodySchema = z.object({
  title: z.string().trim().min(1).max(200),
});

const MessageBeforeSchema = z
  .union([z.string(), z.number()])
  .transform((val, ctx) => {
    if (typeof val === 'number') {
      if (Number.isSafeInteger(val) && val > 0) {
        return { seq: val };
      }
    } else if (typeof val === 'string') {
      if (/^\d+$/.test(val)) {
        const seq = Number(val);
        if (Number.isSafeInteger(seq) && seq > 0) {
          return { seq };
        }
      }
      const decoded = decodeSeqCursor(val);
      if (decoded !== null) {
        return { seq: decoded.seq };
      }
    }
    ctx.addIssue({
      code: 'custom',
      message: 'The before parameter is invalid.',
    });
    return z.NEVER;
  })
  .optional();

export const ListMessagesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: MessageBeforeSchema,
});

const SendPartSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().min(1) }),
  z.object({ type: z.literal('file'), fileId: z.uuid() }),
]);

const SendOptionsSchema = z
  .object({
    maxOutputTokens: z.number().int().min(1).max(1_000_000).optional(),
    tools: z.object({ imageGeneration: z.boolean().optional() }).optional(),
    reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
    imageOutput: z
      .object({
        aspectRatio: z.enum(IMAGE_ASPECT_RATIOS).optional(),
        imageSize: z.enum(IMAGE_SIZES).optional(),
      })
      .optional(),
    skillSlugs: z.array(SkillSlugSchema).max(SKILL_LIMITS.maxPerTurn).optional(),
  })
  .optional();

export const SendMessageBodySchema = z.object({
  parts: z.array(SendPartSchema).min(1).max(50),
  options: SendOptionsSchema,
});

export const RetryMessageBodySchema = z.object({
  options: SendOptionsSchema,
});

/** Browser-executed turns carry text only: the local runtime has no attachment pipeline. */
const LocalTextPartSchema = z
  .object({
    type: z.literal('text'),
    text: z.string().min(1),
  })
  .strict();

export const LocalUserTurnBodySchema = z
  .object({
    parts: z.array(LocalTextPartSchema).min(1).max(50),
  })
  .strict();

export const LocalReplyBodySchema = z
  .object({
    parts: z.array(LocalTextPartSchema).min(1).max(50),
    finishReason: z.enum(['stop', 'length']),
    clientUsage: z
      .object({
        inputTokens: z.number().int().min(0).optional(),
        outputTokens: z.number().int().min(0).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const LocalTitleBodySchema = z
  .object({
    title: z.string().trim().min(1).max(400),
  })
  .strict();

export const LocalCompactionBodySchema = z
  .object({
    summary: z.string().trim().min(1).max(4000),
    throughSeq: z.number().int().min(1),
  })
  .strict();

export const IdempotencyKeySchema = z.uuid();
export const UuidSchema = z.uuid();

export type CreateConversationBody = z.infer<typeof CreateConversationBodySchema>;
export type RenameConversationBody = z.infer<typeof RenameConversationBodySchema>;
export type SendMessageBody = z.infer<typeof SendMessageBodySchema>;

/** Zod emits `key?: T | undefined`; the PAL option type is exact under `exactOptionalPropertyTypes`. */
export function toGenerationOptions(
  options: z.infer<typeof SendOptionsSchema>,
): GenerationOptions | undefined {
  if (options === undefined) return undefined;
  const imageOutput = options.imageOutput;
  return {
    ...(options.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options.tools !== undefined
      ? {
          tools: {
            ...(options.tools.imageGeneration !== undefined
              ? { imageGeneration: options.tools.imageGeneration }
              : {}),
          },
        }
      : {}),
    ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(imageOutput !== undefined
      ? {
          imageOutput: {
            ...(imageOutput.aspectRatio !== undefined
              ? { aspectRatio: imageOutput.aspectRatio }
              : {}),
            ...(imageOutput.imageSize !== undefined ? { imageSize: imageOutput.imageSize } : {}),
          },
        }
      : {}),
    ...(options.skillSlugs !== undefined ? { skillSlugs: options.skillSlugs } : {}),
  };
}
export type RetryMessageBody = z.infer<typeof RetryMessageBodySchema>;
