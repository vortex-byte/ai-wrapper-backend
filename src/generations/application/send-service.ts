import { createHash } from 'node:crypto';
import type { Clock, IdGenerator } from '@/clock/index.ts';
import type { Config } from '@/config/index.ts';
import { AppError, isUniqueViolationOf } from '@/errors.ts';
import { estimateTextTokens } from '@/estimation.ts';
import { withTransaction } from '@/db/tx.ts';
import { buildContext, composeSystemPrompt } from '@/context-builder/context-builder.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type { Message, MessagePart, MessageWithParts } from '@/conversations/domain/conversation.ts';
import { applyConversationTitle } from './conversation-title.ts';
import type { ModelRegistry, ResolvedModel } from '@/providers/ports/model-registry.ts';
import { resolveDialect } from '@/providers/domain/dialect.ts';
import type { NormalizedMessage, NormalizedPart, ResolvedFile } from '@/providers/domain/pal.ts';
import type {
  ModelRuntimeConfig,
  ProviderRuntimeConfig,
} from '@/providers/domain/capabilities.ts';
import type { ModelRecord, ProviderRecord } from '@/providers/domain/registry.ts';
import {
  imageOutputOptionsOf,
  resolveRoutedImageModel,
  toolImageModel,
} from '@/providers/application/image-generation-config.ts';
import type { SettingsService } from '@/settings/application/settings-service.ts';
import {
  KNOWN_SETTINGS,
  type ImageGenerationConfig,
  type ImageOutputOptions,
} from '@/settings/domain/settings.ts';
import type { JobQueue } from '@/jobs/ports/job-queue.ts';
import type { GenerationRepository, GenerationRecord } from '../ports/generation-repository.ts';
import type { QuotaPort } from '../ports/quota-port.ts';
import type { GenerationEnqueuer, EnqueueGenerationInput } from '../ports/generation-enqueuer.ts';
import type { AttachmentService } from '@/attachments/application/attachment-service.ts';
import type { AttachmentRepository } from '@/attachments/ports/attachment-repository.ts';
import type { Attachment, ResolvedAttachmentPart } from '@/attachments/domain/attachment.ts';
import type {
  ModelCapabilities,
  NormalizedChatRequest,
  ReasoningEffort,
} from '@/providers/domain/capabilities.ts';
import { canGenerateImages, conversationCapable, imageToolSupported } from '@/providers/domain/capabilities.ts';
import { validatePartsForModel } from '@/providers/domain/capability-validation.ts';
import type { Finalizer } from './finalizer.ts';
import { outputFloor } from '../domain/output-intent.ts';
import type { CompactionService } from './compaction-service.ts';
import {
  estimateMessageTokens,
  loadHistoryForCompaction,
  type CompactionCheckpoint,
} from './compaction.ts';
import {
  parseSkillRefs,
  renderSkillPrompt,
  skillRefs,
  type SkillRecord,
} from '@/skills/domain/skill.ts';
import type { SkillService } from '@/skills/application/skill-service.ts';

function assertConversationTarget(capabilities: ModelCapabilities): void {
  if (conversationCapable(capabilities)) return;
  throw new AppError(
    'unsupported_for_model',
    'The selected model is an image model and cannot run a conversation.',
  );
}

function assertImageToolSupported(capabilities: ModelCapabilities, requested: boolean): void {
  if (!requested) return;
  if (!canGenerateImages(capabilities)) {
    throw new AppError('unsupported_for_model', 'The selected model cannot generate images.');
  }
  if (!imageToolSupported(capabilities)) {
    throw new AppError(
      'unsupported_for_model',
      'The selected model is an image model and cannot run a conversation.',
    );
  }
}

function resolveImageIntent(
  capabilities: ModelCapabilities,
  options: GenerationOptions | undefined,
  config?: Readonly<Record<string, unknown>>,
): boolean {
  assertConversationTarget(capabilities);
  const requested = options?.tools?.imageGeneration === true;
  assertImageToolSupported(capabilities, requested);
  if (requested && config?.['imageGeneration'] === false) {
    throw new AppError(
      'unsupported_for_model',
      'The selected model has image generation disabled.',
    );
  }
  return requested;
}

/** The model that executes a turn after image routing, plus the tool model and geometry pinned for it. */
interface ImageExecution {
  readonly model: ModelRecord;
  readonly provider: ProviderRecord;
  readonly runtime: { model: ModelRuntimeConfig; provider: ProviderRuntimeConfig };
  readonly imageOutput: ImageOutputOptions | undefined;
  readonly toolImageModel: string | undefined;
}

/** Resolves stored image bytes for history replay; models without vision never receive them. */
async function historyImages(
  deps: SendMessageDeps,
  history: readonly MessageWithParts[],
  userId: string,
): Promise<ResolvedFile[]> {
  if (deps.attachments === undefined) return [];
  const ids: string[] = [];
  for (const item of history) {
    for (const part of item.parts) {
      if (part.type === 'image' && part.fileId !== null && !ids.includes(part.fileId)) {
        ids.push(part.fileId);
      }
    }
  }
  if (ids.length === 0) return [];
  const resolved = await deps.attachments.resolveHistoryImages(ids, userId);
  const files: ResolvedFile[] = [];
  for (const id of ids) {
    const file = resolved.get(id);
    if (file !== undefined) files.push(file);
  }
  return files;
}

/** Image-toggle routing: the whole turn runs on the image model (Gemini) or the tool names it (OpenAI). */
async function resolveImageExecution(
  deps: SendMessageDeps,
  resolved: ResolvedModel,
  wantsImageOutput: boolean,
  requested: ImageOutputOptions | undefined,
): Promise<ImageExecution> {
  const base: ImageExecution = {
    model: resolved.model,
    provider: resolved.provider,
    runtime: resolved.runtime,
    imageOutput: undefined,
    toolImageModel: undefined,
  };
  if (!wantsImageOutput) return base;

  const imageGeneration =
    (await deps.settings?.get<ImageGenerationConfig>(KNOWN_SETTINGS.imageGeneration))?.value ??
    undefined;

  const routed = await resolveRoutedImageModel({
    registry: deps.registry,
    conversationModel: resolved.model,
    imageGeneration,
  });
  if (routed !== null) {
    const target = await deps.registry.getRuntimeConfig(routed.model.id);
    if (target === null || target.model.status !== 'active') {
      throw new AppError('model_unavailable', 'The configured image model is not available.');
    }
    const allowed = imageOutputOptionsOf(target.model);
    if (
      requested?.aspectRatio !== undefined &&
      !allowed.aspectRatios.includes(requested.aspectRatio)
    ) {
      throw new AppError('invalid_request', 'The selected aspect ratio is not supported.', {
        details: { availableAspectRatios: allowed.aspectRatios },
      });
    }
    if (requested?.imageSize !== undefined && !allowed.imageSizes.includes(requested.imageSize)) {
      throw new AppError('invalid_request', 'The selected image size is not supported.', {
        details: { availableImageSizes: allowed.imageSizes },
      });
    }
    return {
      model: target.model,
      provider: target.provider,
      runtime: target.runtime,
      imageOutput: {
        ...routed.options,
        ...(requested?.aspectRatio !== undefined ? { aspectRatio: requested.aspectRatio } : {}),
        ...(requested?.imageSize !== undefined ? { imageSize: requested.imageSize } : {}),
      },
      toolImageModel: undefined,
    };
  }

  return {
    ...base,
    toolImageModel: await toolImageModel(
      deps.registry,
      resolved.model.providerKey,
      imageGeneration,
    ),
  };
}

function toPalParts(parts: readonly ResolvedAttachmentPart[]): NormalizedPart[] {
  return parts.map((part) =>
    part.type === 'image'
      ? { type: 'image', file: part.file }
      : {
          type: 'document',
          file: part.file,
          ...(part.extractedText !== undefined ? { extractedText: part.extractedText } : {}),
          preferNative: part.preferNative,
        },
  );
}

export interface SendMessageDeps {
  readonly conversations: ConversationRepository;
  readonly generations: GenerationRepository;
  readonly quota: QuotaPort;
  readonly registry: ModelRegistry;
  readonly clock: Clock;
  readonly idGen: IdGenerator;
  readonly config: Config;
  readonly orchestrator?: GenerationEnqueuer | undefined;
  readonly attachments?: AttachmentService | undefined;
  readonly attachmentRepo?: AttachmentRepository | undefined;
  readonly finalizer?: Finalizer | undefined;
  readonly settings?: SettingsService | undefined;
  readonly skills?: SkillService | undefined;
  readonly jobQueue?: JobQueue | undefined;
  readonly compaction?: CompactionService | undefined;
}

export type SendPartInput =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'file'; readonly fileId: string };

export interface GenerationOptions {
  readonly maxOutputTokens?: number | undefined;
  readonly tools?: { readonly imageGeneration?: boolean | undefined } | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly imageOutput?: ImageOutputOptions | undefined;
  readonly skillSlugs?: readonly string[] | undefined;
}

export interface SendMessageInput {
  readonly userId: string;
  readonly conversationId: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
  readonly parts: readonly SendPartInput[];
  readonly options?: GenerationOptions | undefined;
}

export interface SendMessagePayload {
  readonly userMessage: WireMessage;
  readonly assistantMessage: WireMessage;
  readonly generation: { readonly id: string; readonly status: string; readonly streamUrl: string };
  readonly quota: {
    readonly reservedTokens: number;
    readonly remainingTokens: number | null;
  } | null;
}

interface WireMessage {
  readonly id: string;
  readonly seq: number;
  readonly role: string;
  readonly status: string;
  readonly finishReason: string | null;
  readonly error: { readonly code: string; readonly message: string; readonly retryable: boolean } | null;
  readonly createdAt: string;
  readonly generationId: string | null;
  readonly parts: readonly unknown[];
}

export interface RetryMessageInput {
  readonly userId: string;
  readonly conversationId: string;
  readonly userMessageId: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
  readonly options?: GenerationOptions | undefined;
}

export interface ContinueMessageInput {
  readonly userId: string;
  readonly conversationId: string;
  readonly assistantMessageId: string;
  readonly idempotencyKey: string;
  readonly requestId: string;
}

export interface SendOutcome {
  readonly replayed: boolean;
  readonly payload: SendMessagePayload;
}

export interface SendService {
  send(input: SendMessageInput): Promise<SendOutcome>;
  retry(input: RetryMessageInput): Promise<SendOutcome>;
  continue(input: ContinueMessageInput): Promise<SendOutcome>;
}

const MAX_CONTENT_CHARS = 200_000;
const MIN_REASONING_OUTPUT_TOKENS = 256;
const MAX_CONTINUES_PER_MESSAGE = 3;
const CONTINUE_PROMPT = 'Continue exactly where you left off. Do not repeat any text.';

async function resolveSkills(
  deps: SendMessageDeps,
  slugs: readonly string[] | undefined,
): Promise<readonly SkillRecord[]> {
  if (slugs === undefined || slugs.length === 0) return [];
  if (deps.skills === undefined) {
    throw new AppError('invalid_request', 'Skills are not available.');
  }
  return deps.skills.resolveSelection(slugs);
}

export function createSendService(deps: SendMessageDeps): SendService {
  /** Finalizes a committed generation that could not be enqueued into the orchestrator. */
  const recoverUnenqueuedGeneration = async (generationId: string): Promise<void> => {
    try {
      await deps.finalizer?.finalize({
        generationId,
        status: 'failed',
        finishReason: 'error',
        accumulatedText: '',
        error: {
          code: 'service_busy',
          message: 'The server could not start this generation.',
          retryable: true,
        },
      });
    } catch {
      // Best-effort: the reaper remains the backstop if this write fails too.
    }
  };

  /** Converts a quota allowance back into raw model tokens (the unit the context builder uses). */
  const remainingRawInputTokens = async (
    userId: string,
    quotaWeight: number,
  ): Promise<number | null> => {
    const remaining = await deps.quota.remainingTokens(userId);
    if (remaining === null) return null;
    return Math.floor(remaining / quotaWeight);
  };

  return {
    async send(input) {
      const conversation = await deps.conversations.findByIdForUser(
        input.conversationId,
        input.userId,
      );
      if (conversation === null) {
        throw new AppError('not_found', 'Conversation not found.');
      }

      const resolved = await deps.registry.getRuntimeConfig(conversation.modelId);
      if (resolved === null || resolved.provider.status !== 'active') {
        throw new AppError('model_unavailable', 'This model is not available.');
      }
      if (resolved.model.status !== 'active') {
        throw new AppError('model_unavailable', 'This model is not available.');
      }

      const fileParts = input.parts.filter(
        (part): part is { type: 'file'; fileId: string } => part.type === 'file',
      );
      if (fileParts.length > 0 && deps.attachments === undefined) {
        throw new AppError('unsupported_for_model', 'File attachments are not supported yet.');
      }

      const wantsImageOutput = resolveImageIntent(
        resolved.model.capabilities,
        input.options,
        resolved.model.config,
      );

      const execution = await resolveImageExecution(
        deps,
        resolved,
        wantsImageOutput,
        input.options?.imageOutput,
      );
      const model = execution.model;
      const provider = execution.provider;
      const runtime = execution.runtime;

      const reasoningEffort = resolveReasoningEffort(model, input.options?.reasoningEffort);

      const replayImages = model.capabilities.vision === true;

      let resolvedAttachmentParts: NormalizedPart[] = [];
      let resolvedAttachments: Attachment[] = [];
      const fileIds = fileParts.map((p) => p.fileId);

      if (fileIds.length > 0 && deps.attachments !== undefined) {
        // Pinned to this conversation and to an unbound upload: a file id belonging to another
        // conversation (or already consumed by another message) is refused, never re-bound.
        const resolved = await deps.attachments.resolveParts(fileIds, input.userId, {
          conversationId: input.conversationId,
          requireUnbound: true,
        });
        resolvedAttachmentParts = toPalParts(resolved.parts);
        resolvedAttachments = resolved.attachments;

        const hasImages = resolvedAttachments.some((a) => a.kind === 'image');
        if (hasImages && !model.capabilities.vision) {
          throw new AppError(
            'unsupported_for_model',
            'The selected model does not support image attachments.',
          );
        }
      }

      const textParts = input.parts.filter(
        (part): part is { type: 'text'; text: string } => part.type === 'text',
      );
      if (textParts.length === 0 || textParts.every((part) => part.text.trim().length === 0)) {
        throw new AppError('invalid_request', 'A message needs at least one non-empty text part.');
      }
      const contentChars = textParts.reduce((total, part) => total + part.text.length, 0);
      if (contentChars > MAX_CONTENT_CHARS) {
        throw new AppError('invalid_request', 'The message is too long.');
      }

      const skills = await resolveSkills(deps, input.options?.skillSlugs);
      const skillPrompt = renderSkillPrompt(skills);
      const platformSystemPrompt = await readPlatformSystemPrompt(deps.settings);
      const requestHash = canonicalRequestHash(input.conversationId, input.parts, input.options);
      const newParts: NormalizedPart[] = [
        ...textParts.map((part) => ({
          type: 'text' as const,
          text: part.text,
        })),
        ...resolvedAttachmentParts,
      ];

      const capabilityCheck = validatePartsForModel(model.capabilities, newParts);
      if (!capabilityCheck.ok) {
        throw new AppError(
          'unsupported_for_model',
          `Content not supported by model: ${capabilityCheck.violation}`,
          { details: { violation: capabilityCheck.violation } },
        );
      }

      if (deps.orchestrator?.isDraining) {
        throw new AppError('service_busy', 'Server is shutting down.', {
          details: { retryAfterSeconds: 5 },
        });
      }
      const active = await deps.generations.countActiveNodeWide();
      if (active >= deps.config.MAX_ACTIVE_GENERATIONS) {
        throw new AppError('service_busy', undefined, {
          details: { retryAfterSeconds: 5 },
        });
      }

      let compaction: CompactionCheckpoint | null = conversation.compaction ?? null;
      if (deps.compaction !== undefined) {
        const previousThroughSeq = compaction?.throughSeq ?? 0;
        const compactHistory = await loadHistoryForCompaction(deps.conversations, {
          conversationId: conversation.id,
          throughSeq: previousThroughSeq,
        });
        if (compactHistory !== null) {
          const systemPrompt = composeSystemPrompt({
            ...(platformSystemPrompt !== undefined ? { platformSystemPrompt } : {}),
            ...(skillPrompt !== undefined ? { skillPrompt } : {}),
            model: runtime.model,
            provider: runtime.provider,
          });
          const pendingTokens =
            textParts.reduce((sum, part) => sum + estimateTextTokens(part.text) + 8, 0) +
            resolvedAttachmentParts.length * 1000;
          compaction = await deps.compaction.maybeCompact({
            conversationId: conversation.id,
            resolved: { model, provider, runtime },
            history: compactHistory,
            previous: compaction,
            systemTokens: estimateTextTokens(systemPrompt),
            pendingTokens,
            requestId: input.requestId,
          });
        }
      }

      const generationId = deps.idGen.uuidv7();
      const userIdHash = createHash('sha256').update(input.userId).digest('hex').slice(0, 32);
      const remainingQuotaTokens = await remainingRawInputTokens(
        input.userId,
        runtime.model.quotaWeight,
      );
      let enqueuePayload: EnqueueGenerationInput | null = null;

      const outcome = await withTransaction(async (tx) => {
        const claim = await deps.generations.claimIdempotencyKey(
          {
            userId: input.userId,
            key: input.idempotencyKey,
            endpoint: 'POST /api/conversations/:id/messages',
            requestHash,
            expiresAt: new Date(deps.clock.now().getTime() + 24 * 60 * 60 * 1000),
          },
          tx,
        );
        if (!claim.claimed) {
          if (claim.stored.requestHash !== requestHash) {
            throw new AppError(
              'idempotency_key_reuse',
              'This idempotency key was used with a different request.',
            );
          }
          if (claim.stored.responseStatus === 0 || !claim.stored.responseBody) {
            throw new AppError(
              'conflict',
              'A generation with this idempotency key is currently in progress.',
            );
          }
          return { replayed: true, payload: claim.stored.responseBody as SendMessagePayload };
        }

        // Inside the transaction so history and budgeting read one consistent snapshot.
        const history = await deps.conversations.listMessagesWithParts(
          { conversationId: conversation.id, limit: 200, before: null },
          tx,
        );
        const requestedMaxOutput = clampMaxOutputTokens(
          input.options?.maxOutputTokens,
          model.defaultMaxOutputTokens,
          model.maxOutputTokens,
        );
        const containerEnabled = isContainerEnabled(runtime.provider, model);
        const floor = outputFloor({
          fileOutput: containerEnabled,
          hasDocument: resolvedAttachmentParts.some((part) => part.type === 'document'),
          latestText: textParts.map((part) => part.text).join('\n'),
        });
        const desiredMaxOutput =
          input.options?.maxOutputTokens !== undefined
            ? requestedMaxOutput
            : Math.min(model.maxOutputTokens, Math.max(requestedMaxOutput, floor));
        const built = buildContext({
          requestId: input.requestId,
          generationId,
          model: runtime.model,
          provider: runtime.provider,
          ...(platformSystemPrompt !== undefined ? { platformSystemPrompt } : {}),
          ...(skillPrompt !== undefined ? { skillPrompt } : {}),
          newParts,
          history: history.items,
          ...(compaction !== null ? { compaction } : {}),
          maxOutputTokensOverride: desiredMaxOutput,
          minOutputTokens: Math.min(floor, desiredMaxOutput),
          userIdHash,
          ...(wantsImageOutput ? { imageGeneration: true } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          userRemainingQuota: remainingQuotaTokens,
          ...(replayImages
            ? { images: await historyImages(deps, history.items, input.userId) }
            : {}),
        });
        const maxOutputTokens = built.request.maxOutputTokens;
        const thinkingReserve = thinkingReserveTokens(model.capabilities, maxOutputTokens);
        const affordableOutput =
          remainingQuotaTokens === null
            ? Number.POSITIVE_INFINITY
            : Math.max(0, remainingQuotaTokens - built.estimatedTokens);
        const effectiveReasoningEffort: ReasoningEffort | 'none' | undefined =
          reasoningEffort !== undefined &&
          thinkingReserve > 0 &&
          affordableOutput < thinkingReserve + MIN_REASONING_OUTPUT_TOKENS
            ? 'none'
            : reasoningEffort;

        const seqs = await deps.conversations.allocateSeqPair(conversation.id, tx);
        if (seqs === null) {
          throw new AppError('not_found', 'Conversation not found.');
        }

        const now = deps.clock.now();
        const userMessage: Message = {
          id: deps.idGen.uuidv7(),
          conversationId: conversation.id,
          seq: seqs.userSeq,
          role: 'user',
          status: 'complete',
          finishReason: null,
          supersededBy: null,
          metadata: {},
          createdAt: now,
          completedAt: now,
        };
        const userParts: MessagePart[] = [];
        let position = 0;
        for (const part of input.parts) {
          if (part.type === 'text') {
            userParts.push({
              id: deps.idGen.uuidv7(),
              messageId: userMessage.id,
              position: position++,
              type: 'text',
              status: 'complete',
              textContent: part.text,
              data: {},
              fileId: null,
              createdAt: now,
              updatedAt: now,
            });
          } else {
            const att = resolvedAttachments.find((a) => a.id === part.fileId);
            userParts.push({
              id: deps.idGen.uuidv7(),
              messageId: userMessage.id,
              position: position++,
              type: att?.kind === 'image' ? 'image' : 'document',
              status: 'complete',
              textContent: null,
              data: att ? { name: att.downloadName, mimeType: att.detectedMime } : {},
              fileId: part.fileId,
              createdAt: now,
              updatedAt: now,
            });
          }
        }

        await deps.conversations.insertMessage(userMessage, tx);
        await deps.conversations.insertParts(userParts, tx);
        if (fileIds.length > 0 && deps.attachmentRepo !== undefined) {
          await deps.attachmentRepo.attachToMessage(fileIds, userMessage.id, tx);
        }

        const assistantMessage: Message = {
          id: deps.idGen.uuidv7(),
          conversationId: conversation.id,
          seq: seqs.assistantSeq,
          role: 'assistant',
          status: 'streaming',
          finishReason: null,
          supersededBy: null,
          metadata: {},
          createdAt: now,
          completedAt: null,
        };
        await deps.conversations.insertMessage(assistantMessage, tx);

        // The reservation references the generation row, so it must exist first.
        let generation: GenerationRecord;
        try {
          generation = await deps.generations.insert(
            {
              id: generationId,
              requestId: input.requestId,
              userId: input.userId,
              conversationId: conversation.id,
              assistantMessageId: assistantMessage.id,
              modelId: model.id,
              providerId: provider.id,
              estInputTokens: built.estimatedTokens,
              maxOutputTokens,
              modelLock: { modelId: model.id, providerId: provider.id, configVersion: null },
              options: toStoredOptions(input.options, reasoningEffort, skills),
              contextInfo: {
                truncated: built.truncation.truncated,
                droppedMessageCount: built.truncation.droppedMessageCount,
                compactedMessageCount: built.truncation.compactedMessageCount,
                reason: built.truncation.reason,
              },
            },
            tx,
          );
        } catch (error) {
          if (isUniqueViolationOf(error, 'one_active_generation_per_conversation')) {
            throw new AppError(
              'generation_in_progress',
              'A generation is already running for this conversation.',
            );
          }
          throw error;
        }

        const reservation = await deps.quota.reserve(
          {
            userId: input.userId,
            generationId,
            providerId: provider.id,
            modelId: model.id,
            estimatedInputTokens: built.estimatedTokens,
            requestedMaxOutputTokens: maxOutputTokens,
            modelMaxOutputTokens: model.maxOutputTokens,
            quotaWeight: runtime.model.quotaWeight,
            hasMediaParts: newParts.some((part) => part.type !== 'text'),
            ...(built.request.responseModalities.includes('image')
              ? { imageGeneration: true }
              : {}),
            ...(containerEnabled ? { containerGeneration: true } : {}),
            maxInputTokensForRequest: runtime.model.capabilities.contextWindow,
          },
          tx,
        );
        // When quota is short the reservation shrinks the output bound; provider max_tokens must match so it is enforced.
        const effectiveMaxOutput =
          reservation.effectiveMaxOutputTokens !== null &&
          reservation.effectiveMaxOutputTokens < maxOutputTokens
            ? reservation.effectiveMaxOutputTokens
            : maxOutputTokens;

        const containerConfig = containerEnabled
          ? {
              codeExecution: true,
              skills: (model.config['containerSkills'] as
                ('pdf' | 'docx' | 'xlsx' | 'pptx')[] | undefined) ?? [
                'pdf',
                'docx',
                'xlsx',
                'pptx',
              ],
            }
          : undefined;

        const chatRequest: NormalizedChatRequest = {
          ...built.request,
          ...(effectiveReasoningEffort !== undefined
            ? { reasoningEffort: effectiveReasoningEffort }
            : {}),
          responseModalities: chatResponseModalities(
            containerConfig !== undefined,
            built.request.responseModalities.includes('image'),
          ),
          ...(effectiveMaxOutput !== maxOutputTokens
            ? { maxOutputTokens: effectiveMaxOutput }
            : {}),
          ...(containerConfig !== undefined ? { container: containerConfig } : {}),
          ...(execution.imageOutput !== undefined
            ? { imageOutput: execution.imageOutput }
            : {}),
          ...(execution.toolImageModel !== undefined
            ? {
                toolOptions: {
                  imageGeneration: { model: execution.toolImageModel },
                },
              }
            : {}),
        };
        if (effectiveMaxOutput !== maxOutputTokens) {
          await deps.generations.updateMaxOutputTokens(generation.id, effectiveMaxOutput, tx);
          generation = { ...generation, maxOutputTokens: effectiveMaxOutput };
        }

        const firstText =
          seqs !== null && seqs.userSeq === 1 ? textParts.map((part) => part.text).join('\n') : null;
        if (firstText !== null) {
          await applyConversationTitle(
            {
              conversations: deps.conversations,
              ...(deps.jobQueue !== undefined ? { jobQueue: deps.jobQueue } : {}),
            },
            {
              conversationId: conversation.id,
              prompt: firstText,
              requestId: input.requestId,
              isFirstTurn: true,
            },
            tx,
          );
        }

        const modelTimeoutMs =
          typeof model.config['timeoutMs'] === 'number' && model.config['timeoutMs'] > 0
            ? (model.config['timeoutMs'] as number)
            : undefined;

        enqueuePayload = {
          generation,
          userMessageId: userMessage.id,
          assistantMessageId: assistantMessage.id,
          chatRequest,
          contextInfo: {
            truncated: built.truncation.truncated,
            droppedMessageCount: built.truncation.droppedMessageCount,
            compactedMessageCount: built.truncation.compactedMessageCount,
            ...(built.truncation.reason !== 'none' ? { reason: built.truncation.reason } : {}),
            ...(execution.imageOutput !== undefined
              ? { imageOutput: execution.imageOutput }
              : {}),
            routedFrom: conversation.modelId,
          },
          ...(modelTimeoutMs !== undefined ? { timeoutMs: modelTimeoutMs } : {}),
        };

        const payload: SendMessagePayload = {
          userMessage: toWireMessage(userMessage, userParts),
          assistantMessage: toWireMessage(assistantMessage, [], generationId),
          generation: {
            id: generation.id,
            status: generation.status,
            streamUrl: `/api/generations/${generation.id}/stream`,
          },
          quota:
            reservation.accountId === null
              ? null
              : {
                  reservedTokens: reservation.reservedTokens,
                  remainingTokens: reservation.remainingTokens,
                },
        };

        await deps.generations.storeIdempotentResponse(
          {
            userId: input.userId,
            key: input.idempotencyKey,
            responseStatus: 202,
            responseBody: payload,
          },
          tx,
        );

        return { replayed: false, payload };
      });

      // After commit only. `enqueue` re-checks the in-memory capacity gate that the DB count
      // cannot see, so it may still refuse a committed generation: finalize that row here instead
      // of leaving the conversation blocked until the reaper sweeps it.
      const pendingEnqueue: EnqueueGenerationInput | null = enqueuePayload;
      if (!outcome.replayed && deps.orchestrator !== undefined && pendingEnqueue !== null) {
        const pendingGenerationId = outcome.payload.generation.id;
        try {
          deps.orchestrator.enqueue(pendingEnqueue);
        } catch (error) {
          await recoverUnenqueuedGeneration(pendingGenerationId);
          throw error;
        }
      }

      return outcome;
    },

    async retry(input) {
      const conversation = await deps.conversations.findByIdForUser(
        input.conversationId,
        input.userId,
      );
      if (conversation === null) {
        throw new AppError('not_found', 'Conversation not found.');
      }

      const userMsgWithParts = await deps.conversations.findMessageForUser(
        input.userMessageId,
        input.userId,
      );
      if (
        userMsgWithParts === null ||
        userMsgWithParts.message.conversationId !== conversation.id ||
        userMsgWithParts.message.role !== 'user'
      ) {
        throw new AppError('not_found', 'User message not found.');
      }

      const pairedAssistant = await deps.conversations.findPairedAssistantMessage(
        userMsgWithParts.message.seq,
        conversation.id,
      );
      if (pairedAssistant === null) {
        throw new AppError('not_found', 'Paired assistant message not found.');
      }

      const oldAssistant = pairedAssistant.message;
      if (oldAssistant.status === 'streaming') {
        throw new AppError('conflict', 'This assistant message is still generating.');
      }

      const resolved = await deps.registry.getRuntimeConfig(conversation.modelId);
      if (
        resolved === null ||
        resolved.provider.status !== 'active' ||
        resolved.model.status !== 'active'
      ) {
        throw new AppError('model_unavailable', 'This model is not available.');
      }

      const wantsImageOutput = resolveImageIntent(
        resolved.model.capabilities,
        input.options,
        resolved.model.config,
      );

      const execution = await resolveImageExecution(
        deps,
        resolved,
        wantsImageOutput,
        input.options?.imageOutput,
      );
      const model = execution.model;
      const provider = execution.provider;
      const runtime = execution.runtime;

      const reasoningEffort = resolveReasoningEffort(model, input.options?.reasoningEffort);

      const replayImages = model.capabilities.vision === true;

      if (deps.orchestrator?.isDraining) {
        throw new AppError('service_busy', 'Server is shutting down.', {
          details: { retryAfterSeconds: 5 },
        });
      }
      const active = await deps.generations.countActiveNodeWide();
      if (active >= deps.config.MAX_ACTIVE_GENERATIONS) {
        throw new AppError('service_busy', undefined, {
          details: { retryAfterSeconds: 5 },
        });
      }

      const fileIdsInRetry = userMsgWithParts.parts
        .map((p) => p.fileId)
        .filter((id): id is string => typeof id === 'string');
      let resolvedFileParts: NormalizedPart[] = [];
      if (fileIdsInRetry.length > 0 && deps.attachments !== undefined) {
        // Retry re-reads the files the original message carries so they stay bound; only conversation scoping applies.
        const resolved = await deps.attachments.resolveParts(fileIdsInRetry, input.userId, {
          conversationId: conversation.id,
        });
        resolvedFileParts = toPalParts(resolved.parts);
      }

      const userParts: NormalizedPart[] = [
        ...userMsgWithParts.parts
          .filter((part) => part.type === 'text')
          .map((part) => ({
            type: 'text' as const,
            text: part.textContent ?? '',
          })),
        ...resolvedFileParts,
      ];

      const retryCapabilityCheck = validatePartsForModel(model.capabilities, userParts);
      if (!retryCapabilityCheck.ok) {
        throw new AppError(
          'unsupported_for_model',
          `Content not supported by model: ${retryCapabilityCheck.violation}`,
          { details: { violation: retryCapabilityCheck.violation } },
        );
      }

      const skills = await resolveSkills(deps, input.options?.skillSlugs);
      const skillPrompt = renderSkillPrompt(skills);
      const platformSystemPrompt = await readPlatformSystemPrompt(deps.settings);
      const staleCompaction =
        conversation.compaction !== undefined &&
        userMsgWithParts.message.seq <= conversation.compaction.throughSeq;
      let compaction: CompactionCheckpoint | null = staleCompaction
        ? null
        : (conversation.compaction ?? null);
      if (!staleCompaction && deps.compaction !== undefined) {
        const previousThroughSeq = compaction?.throughSeq ?? 0;
        const compactHistory = await loadHistoryForCompaction(deps.conversations, {
          conversationId: conversation.id,
          throughSeq: previousThroughSeq,
          before: { seq: userMsgWithParts.message.seq },
        });
        if (compactHistory !== null) {
          const systemPrompt = composeSystemPrompt({
            ...(platformSystemPrompt !== undefined ? { platformSystemPrompt } : {}),
            ...(skillPrompt !== undefined ? { skillPrompt } : {}),
            model: runtime.model,
            provider: runtime.provider,
          });
          compaction = await deps.compaction.maybeCompact({
            conversationId: conversation.id,
            resolved: { model, provider, runtime },
            history: compactHistory,
            previous: compaction,
            systemTokens: estimateTextTokens(systemPrompt),
            pendingTokens: estimateMessageTokens(userMsgWithParts),
            requestId: input.requestId,
          });
        }
      }
      const requestHash = createHash('sha256')
        .update(JSON.stringify({ retryUserMessageId: input.userMessageId, options: input.options }))
        .digest('hex');

      const generationId = deps.idGen.uuidv7();
      const userIdHash = createHash('sha256').update(input.userId).digest('hex').slice(0, 32);
      const remainingQuotaTokens = await remainingRawInputTokens(
        input.userId,
        runtime.model.quotaWeight,
      );
      let enqueuePayload: EnqueueGenerationInput | null = null;

      const outcome = await withTransaction(async (tx) => {
        const claim = await deps.generations.claimIdempotencyKey(
          {
            userId: input.userId,
            key: input.idempotencyKey,
            endpoint: `POST /api/conversations/:id/messages/${input.userMessageId}/retry`,
            requestHash,
            expiresAt: new Date(deps.clock.now().getTime() + 24 * 60 * 60 * 1000),
          },
          tx,
        );
        if (!claim.claimed) {
          if (claim.stored.requestHash !== requestHash) {
            throw new AppError(
              'idempotency_key_reuse',
              'This idempotency key was used with a different request.',
            );
          }
          if (claim.stored.responseStatus === 0 || !claim.stored.responseBody) {
            throw new AppError(
              'conflict',
              'A generation with this idempotency key is currently in progress.',
            );
          }
          return { replayed: true, payload: claim.stored.responseBody as SendMessagePayload };
        }

        const history = await deps.conversations.listMessagesWithParts(
          {
            conversationId: conversation.id,
            limit: 200,
            before: { seq: userMsgWithParts.message.seq },
          },
          tx,
        );
        if (staleCompaction) {
          await deps.conversations.clearCompactionSummary(conversation.id, tx);
        }
        const requestedMaxOutput = clampMaxOutputTokens(
          input.options?.maxOutputTokens,
          model.defaultMaxOutputTokens,
          model.maxOutputTokens,
        );
        const containerEnabled = isContainerEnabled(runtime.provider, model);
        const floor = outputFloor({
          fileOutput: containerEnabled,
          hasDocument: userParts.some((part) => part.type === 'document'),
          latestText: userParts
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n'),
        });
        const desiredMaxOutput =
          input.options?.maxOutputTokens !== undefined
            ? requestedMaxOutput
            : Math.min(model.maxOutputTokens, Math.max(requestedMaxOutput, floor));
        const built = buildContext({
          requestId: input.requestId,
          generationId,
          model: runtime.model,
          provider: runtime.provider,
          ...(platformSystemPrompt !== undefined ? { platformSystemPrompt } : {}),
          ...(skillPrompt !== undefined ? { skillPrompt } : {}),
          newParts: userParts,
          history: history.items,
          ...(compaction !== null ? { compaction } : {}),
          maxOutputTokensOverride: desiredMaxOutput,
          minOutputTokens: Math.min(floor, desiredMaxOutput),
          userIdHash,
          ...(wantsImageOutput ? { imageGeneration: true } : {}),
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          userRemainingQuota: remainingQuotaTokens,
          ...(replayImages
            ? { images: await historyImages(deps, history.items, input.userId) }
            : {}),
        });
        const maxOutputTokens = built.request.maxOutputTokens;
        const thinkingReserve = thinkingReserveTokens(model.capabilities, maxOutputTokens);
        const affordableOutput =
          remainingQuotaTokens === null
            ? Number.POSITIVE_INFINITY
            : Math.max(0, remainingQuotaTokens - built.estimatedTokens);
        const effectiveReasoningEffort: ReasoningEffort | 'none' | undefined =
          reasoningEffort !== undefined &&
          thinkingReserve > 0 &&
          affordableOutput < thinkingReserve + MIN_REASONING_OUTPUT_TOKENS
            ? 'none'
            : reasoningEffort;

        const newAssistantSeq = await deps.conversations.allocateSeq(conversation.id, 1, tx);
        if (newAssistantSeq === null) {
          throw new AppError('not_found', 'Conversation not found.');
        }

        const now = deps.clock.now();
        const newAssistantMessage: Message = {
          id: deps.idGen.uuidv7(),
          conversationId: conversation.id,
          seq: newAssistantSeq,
          role: 'assistant',
          status: 'streaming',
          finishReason: null,
          supersededBy: null,
          metadata: {},
          createdAt: now,
          completedAt: null,
        };
        await deps.conversations.insertMessage(newAssistantMessage, tx);

        await deps.conversations.supersedeMessagesAfter(
          conversation.id,
          userMsgWithParts.message.seq,
          newAssistantMessage.id,
          tx,
        );

        await deps.conversations.updateMessage(
          oldAssistant.id,
          { supersededBy: newAssistantMessage.id },
          tx,
        );

        let generation: GenerationRecord;
        try {
          generation = await deps.generations.insert(
            {
              id: generationId,
              requestId: input.requestId,
              userId: input.userId,
              conversationId: conversation.id,
              assistantMessageId: newAssistantMessage.id,
              modelId: model.id,
              providerId: provider.id,
              estInputTokens: built.estimatedTokens,
              maxOutputTokens,
              modelLock: { modelId: model.id, providerId: provider.id, configVersion: null },
              options: toStoredOptions(input.options, reasoningEffort, skills),
              contextInfo: {
                truncated: built.truncation.truncated,
                droppedMessageCount: built.truncation.droppedMessageCount,
                compactedMessageCount: built.truncation.compactedMessageCount,
                reason: built.truncation.reason,
              },
            },
            tx,
          );
        } catch (error) {
          if (isUniqueViolationOf(error, 'one_active_generation_per_conversation')) {
            throw new AppError(
              'generation_in_progress',
              'A generation is already running for this conversation.',
            );
          }
          throw error;
        }

        // Same as above: the reservation references the new generation row.
        const reservation = await deps.quota.reserve(
          {
            userId: input.userId,
            generationId,
            providerId: provider.id,
            modelId: model.id,
            estimatedInputTokens: built.estimatedTokens,
            requestedMaxOutputTokens: maxOutputTokens,
            modelMaxOutputTokens: model.maxOutputTokens,
            quotaWeight: runtime.model.quotaWeight,
            hasMediaParts: userParts.some((part) => part.type !== 'text'),
            ...(built.request.responseModalities.includes('image')
              ? { imageGeneration: true }
              : {}),
            ...(containerEnabled ? { containerGeneration: true } : {}),
            maxInputTokensForRequest: runtime.model.capabilities.contextWindow,
          },
          tx,
        );
        const effectiveMaxOutput =
          reservation.effectiveMaxOutputTokens !== null &&
          reservation.effectiveMaxOutputTokens < maxOutputTokens
            ? reservation.effectiveMaxOutputTokens
            : maxOutputTokens;

        const containerConfig = containerEnabled
          ? {
              codeExecution: true,
              skills: (model.config['containerSkills'] as
                ('pdf' | 'docx' | 'xlsx' | 'pptx')[] | undefined) ?? [
                'pdf',
                'docx',
                'xlsx',
                'pptx',
              ],
            }
          : undefined;

        const chatRequest: NormalizedChatRequest = {
          ...built.request,
          ...(effectiveReasoningEffort !== undefined
            ? { reasoningEffort: effectiveReasoningEffort }
            : {}),
          responseModalities: chatResponseModalities(
            containerConfig !== undefined,
            built.request.responseModalities.includes('image'),
          ),
          ...(effectiveMaxOutput !== maxOutputTokens
            ? { maxOutputTokens: effectiveMaxOutput }
            : {}),
          ...(containerConfig !== undefined ? { container: containerConfig } : {}),
          ...(execution.imageOutput !== undefined
            ? { imageOutput: execution.imageOutput }
            : {}),
          ...(execution.toolImageModel !== undefined
            ? {
                toolOptions: {
                  imageGeneration: { model: execution.toolImageModel },
                },
              }
            : {}),
        };
        if (effectiveMaxOutput !== maxOutputTokens) {
          await deps.generations.updateMaxOutputTokens(generation.id, effectiveMaxOutput, tx);
          generation = { ...generation, maxOutputTokens: effectiveMaxOutput };
        }

        const modelTimeoutMs =
          typeof model.config['timeoutMs'] === 'number' && model.config['timeoutMs'] > 0
            ? (model.config['timeoutMs'] as number)
            : undefined;

        enqueuePayload = {
          generation,
          userMessageId: userMsgWithParts.message.id,
          assistantMessageId: newAssistantMessage.id,
          chatRequest,
          contextInfo: {
            truncated: built.truncation.truncated,
            droppedMessageCount: built.truncation.droppedMessageCount,
            compactedMessageCount: built.truncation.compactedMessageCount,
            ...(built.truncation.reason !== 'none' ? { reason: built.truncation.reason } : {}),
            ...(execution.imageOutput !== undefined
              ? { imageOutput: execution.imageOutput }
              : {}),
            routedFrom: conversation.modelId,
          },
          ...(modelTimeoutMs !== undefined ? { timeoutMs: modelTimeoutMs } : {}),
        };

        const payload: SendMessagePayload = {
          userMessage: toWireMessage(userMsgWithParts.message, userMsgWithParts.parts),
          assistantMessage: toWireMessage(newAssistantMessage, [], generationId),
          generation: {
            id: generation.id,
            status: generation.status,
            streamUrl: `/api/generations/${generation.id}/stream`,
          },
          quota:
            reservation.accountId === null
              ? null
              : {
                  reservedTokens: reservation.reservedTokens,
                  remainingTokens: reservation.remainingTokens,
                },
        };

        await deps.generations.storeIdempotentResponse(
          {
            userId: input.userId,
            key: input.idempotencyKey,
            responseStatus: 202,
            responseBody: payload,
          },
          tx,
        );

        return { replayed: false, payload };
      });

      const pendingEnqueue: EnqueueGenerationInput | null = enqueuePayload;
      if (!outcome.replayed && deps.orchestrator !== undefined && pendingEnqueue !== null) {
        const pendingGenerationId = outcome.payload.generation.id;
        try {
          deps.orchestrator.enqueue(pendingEnqueue);
        } catch (error) {
          await recoverUnenqueuedGeneration(pendingGenerationId);
          throw error;
        }
      }

      return outcome;
    },

    async continue(input) {
      const conversation = await deps.conversations.findByIdForUser(
        input.conversationId,
        input.userId,
      );
      if (conversation === null) {
        throw new AppError('not_found', 'Conversation not found.');
      }

      const resolved = await deps.registry.getRuntimeConfig(conversation.modelId);
      if (
        resolved === null ||
        resolved.provider.status !== 'active' ||
        resolved.model.status !== 'active'
      ) {
        throw new AppError('model_unavailable', 'This model is not available.');
      }

      const model = resolved.model;
      const provider = resolved.provider;
      const runtime = resolved.runtime;

      if (deps.orchestrator?.isDraining) {
        throw new AppError('service_busy', 'Server is shutting down.', {
          details: { retryAfterSeconds: 5 },
        });
      }
      const active = await deps.generations.countActiveNodeWide();
      if (active >= deps.config.MAX_ACTIVE_GENERATIONS) {
        throw new AppError('service_busy', undefined, {
          details: { retryAfterSeconds: 5 },
        });
      }

      const generationId = deps.idGen.uuidv7();
      const userIdHash = createHash('sha256').update(input.userId).digest('hex').slice(0, 32);
      const remainingQuotaTokens = await remainingRawInputTokens(
        input.userId,
        runtime.model.quotaWeight,
      );
      let enqueuePayload: EnqueueGenerationInput | null = null;

      const outcome = await withTransaction(async (tx) => {
        const requestHash = createHash('sha256')
          .update(
            JSON.stringify({
              conversationId: conversation.id,
              assistantMessageId: input.assistantMessageId,
            }),
          )
          .digest('hex');
        const claim = await deps.generations.claimIdempotencyKey(
          {
            userId: input.userId,
            key: input.idempotencyKey,
            endpoint: 'POST /api/conversations/:id/messages/:mid/continue',
            requestHash,
            expiresAt: new Date(deps.clock.now().getTime() + 24 * 60 * 60 * 1000),
          },
          tx,
        );
        if (!claim.claimed) {
          if (claim.stored.requestHash !== requestHash) {
            throw new AppError(
              'idempotency_key_reuse',
              'This idempotency key was used with a different request.',
            );
          }
          if (claim.stored.responseStatus === 0 || !claim.stored.responseBody) {
            throw new AppError(
              'conflict',
              'A generation with this idempotency key is currently in progress.',
            );
          }
          return { replayed: true, payload: claim.stored.responseBody as SendMessagePayload };
        }

        const assistant = await deps.conversations.findMessageForUser(
          input.assistantMessageId,
          input.userId,
          tx,
        );
        if (
          assistant === null ||
          assistant.message.conversationId !== conversation.id ||
          assistant.message.role !== 'assistant'
        ) {
          throw new AppError('not_found', 'Assistant message not found.');
        }
        if (assistant.message.status === 'streaming') {
          throw new AppError('conflict', 'This assistant message is still generating.');
        }
        if (assistant.message.finishReason !== 'length') {
          throw new AppError('invalid_request', 'This answer was not truncated.');
        }
        if (assistant.parts.length === 0 || assistant.parts.some((part) => part.type !== 'text')) {
          throw new AppError('invalid_request', 'Only text answers can be continued.');
        }

        const partialText = assistant.parts.map((part) => part.textContent ?? '').join('');
        if (partialText.trim().length === 0) {
          throw new AppError('invalid_request', 'There is no text to continue.');
        }
        const lastPart = assistant.parts[assistant.parts.length - 1];
        if (lastPart === undefined) {
          throw new AppError('invalid_request', 'There is no text to continue.');
        }

        const newest = await deps.conversations.listMessagesWithParts(
          { conversationId: conversation.id, limit: 1, before: null },
          tx,
        );
        if (newest.items[0]?.message.id !== assistant.message.id) {
          throw new AppError('conflict', 'Only the latest assistant message can be continued.');
        }

        const parent = await deps.generations.findLatestByAssistantMessageId(
          assistant.message.id,
          tx,
        );
        if (parent === null || parent.status === 'pending' || parent.status === 'generating') {
          throw new AppError('conflict', 'The previous generation is not finished.');
        }
        if (parent.contextInfo['truncated'] === true) {
          throw new AppError('context_too_large', 'The conversation is too large to continue.');
        }

        const generations = await deps.generations.countByAssistantMessageId(
          assistant.message.id,
          tx,
        );
        if (generations - 1 >= MAX_CONTINUES_PER_MESSAGE) {
          throw new AppError('conflict', 'This answer was continued too many times.');
        }

        const before = await deps.conversations.listMessagesWithParts(
          {
            conversationId: conversation.id,
            limit: 200,
            before: { seq: assistant.message.seq },
          },
          tx,
        );
        const preceding = before.items[before.items.length - 1];
        if (preceding === undefined || preceding.message.role !== 'user') {
          throw new AppError('not_found', 'User message not found.');
        }
        const historyItems = before.items.slice(0, -1);
        const precedingFileIds = preceding.parts
          .map((part) => part.fileId)
          .filter((id): id is string => typeof id === 'string');
        let promptMedia: NormalizedPart[] = [];
        if (precedingFileIds.length > 0) {
          if (deps.attachments === undefined) {
            throw new AppError(
              'unsupported_for_model',
              'This answer cannot be continued with its attachments.',
            );
          }
          const resolved = await deps.attachments.resolveParts(
            precedingFileIds,
            input.userId,
            { conversationId: conversation.id },
          );
          promptMedia = toPalParts(resolved.parts);
        }
        const promptParts: NormalizedPart[] = [
          ...preceding.parts
            .filter((part) => part.type === 'text')
            .map((part) => ({ type: 'text' as const, text: part.textContent ?? '' })),
          ...promptMedia,
        ];

        const partialTokens = estimateTextTokens(partialText) + 8;
        const continuePromptTokens = estimateTextTokens(CONTINUE_PROMPT) + 8;

        const skillRefs = parseSkillRefs(parent.options['skills']);
        const skills =
          skillRefs.length > 0 && deps.skills !== undefined
            ? await deps.skills.resolveSnapshot(skillRefs)
            : [];
        const skillPrompt = renderSkillPrompt(skills);
        const platformSystemPrompt = await readPlatformSystemPrompt(deps.settings);
        const storedEffort = parent.options['reasoningEffort'];
        const reasoning = runtime.model.capabilities.reasoning;
        const reasoningEffort: ReasoningEffort | undefined =
          reasoning !== undefined &&
          typeof storedEffort === 'string' &&
          reasoning.availableEfforts.includes(storedEffort as ReasoningEffort)
            ? (storedEffort as ReasoningEffort)
            : reasoning?.defaultEffort;

        const built = buildContext({
          requestId: input.requestId,
          generationId,
          model: runtime.model,
          provider: runtime.provider,
          ...(platformSystemPrompt !== undefined ? { platformSystemPrompt } : {}),
          ...(skillPrompt !== undefined ? { skillPrompt } : {}),
          newParts: [{ type: 'text', text: CONTINUE_PROMPT }],
          history: historyItems,
          ...(conversation.compaction !== undefined
            ? {
                compaction: {
                  summary: conversation.compaction.summary,
                  throughSeq: conversation.compaction.throughSeq,
                },
              }
            : {}),
          maxOutputTokensOverride: parent.maxOutputTokens,
          minOutputTokens: Math.min(4096, parent.maxOutputTokens),
          userIdHash,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          userRemainingQuota: remainingQuotaTokens,
          ...(runtime.model.capabilities.vision === true
            ? { images: await historyImages(deps, historyItems, input.userId) }
            : {}),
        });
        if (built.truncation.truncated) {
          throw new AppError('context_too_large', 'The conversation is too large to continue.');
        }

        const promptTokens = promptParts.reduce(
          (sum, part) =>
            part.type === 'text' ? sum + estimateTextTokens(part.text) + 8 : sum,
          0,
        );
        const estInputTokens =
          parent.estInputTokens !== null
            ? parent.estInputTokens + partialTokens + continuePromptTokens
            : built.estimatedTokens + promptTokens + partialTokens;
        const safetyMargin = Math.max(
          1000,
          Math.floor(runtime.model.capabilities.contextWindow * 0.03),
        );
        if (
          estInputTokens + parent.maxOutputTokens + safetyMargin >
          runtime.model.capabilities.contextWindow
        ) {
          throw new AppError(
            'context_too_large',
            'There is no room left in the context window to continue this answer.',
          );
        }

        const messages: NormalizedMessage[] = [...built.request.messages];
        messages.splice(
          messages.length - 1,
          0,
          { role: 'user', parts: promptParts },
          {
            role: 'assistant',
            parts: [{ type: 'text', text: partialText }],
          },
        );

        const generation = await deps.generations.insert(
          {
            id: generationId,
            requestId: input.requestId,
            userId: input.userId,
            conversationId: conversation.id,
            assistantMessageId: assistant.message.id,
            modelId: model.id,
            providerId: provider.id,
            estInputTokens,
            maxOutputTokens: parent.maxOutputTokens,
            modelLock: { modelId: model.id, providerId: provider.id, configVersion: null },
            options: {
              ...parent.options,
              continuationOf: parent.id,
              ...(skillRefs.length > 0 ? { skills: skillRefs } : {}),
            },
            contextInfo: {
              truncated: built.truncation.truncated,
              droppedMessageCount: built.truncation.droppedMessageCount,
              compactedMessageCount: built.truncation.compactedMessageCount,
              ...(built.truncation.reason !== 'none' ? { reason: built.truncation.reason } : {}),
            },
          },
          tx,
        ).catch((error: unknown) => {
          if (isUniqueViolationOf(error, 'one_active_generation_per_conversation')) {
            throw new AppError(
              'generation_in_progress',
              'A generation is already running for this conversation.',
            );
          }
          throw error;
        });

        const reservation = await deps.quota.reserve(
          {
            userId: input.userId,
            generationId,
            providerId: provider.id,
            modelId: model.id,
            estimatedInputTokens: estInputTokens,
            requestedMaxOutputTokens: parent.maxOutputTokens,
            modelMaxOutputTokens: model.maxOutputTokens,
            quotaWeight: runtime.model.quotaWeight,
            hasMediaParts: promptParts.some((part) => part.type !== 'text'),
            maxInputTokensForRequest: runtime.model.capabilities.contextWindow,
          },
          tx,
        );
        const effectiveMaxOutput =
          reservation.effectiveMaxOutputTokens !== null &&
          reservation.effectiveMaxOutputTokens < parent.maxOutputTokens
            ? reservation.effectiveMaxOutputTokens
            : parent.maxOutputTokens;

        const chatRequest: NormalizedChatRequest = {
          ...built.request,
          messages,
          ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
          ...(effectiveMaxOutput !== parent.maxOutputTokens
            ? { maxOutputTokens: effectiveMaxOutput }
            : {}),
        };
        if (effectiveMaxOutput !== parent.maxOutputTokens) {
          await deps.generations.updateMaxOutputTokens(generation.id, effectiveMaxOutput, tx);
        }

        await deps.conversations.updateMessage(
          assistant.message.id,
          { status: 'streaming', completedAt: null },
          tx,
        );

        const modelTimeoutMs =
          typeof model.config['timeoutMs'] === 'number' && model.config['timeoutMs'] > 0
            ? (model.config['timeoutMs'] as number)
            : undefined;

        enqueuePayload = {
          generation,
          userMessageId: preceding.message.id,
          assistantMessageId: assistant.message.id,
          chatRequest,
          contextInfo: {
            truncated: built.truncation.truncated,
            droppedMessageCount: built.truncation.droppedMessageCount,
            compactedMessageCount: built.truncation.compactedMessageCount,
            ...(built.truncation.reason !== 'none' ? { reason: built.truncation.reason } : {}),
          },
          resume: {
            textPartId: lastPart.id,
            text: partialText,
            nextPosition: Math.max(...assistant.parts.map((part) => part.position)) + 1,
            seq: assistant.message.seq,
            position: lastPart.position,
          },
          ...(modelTimeoutMs !== undefined ? { timeoutMs: modelTimeoutMs } : {}),
        };

        const payload: SendMessagePayload = {
          userMessage: toWireMessage(preceding.message, preceding.parts),
          assistantMessage: toWireMessage(
            { ...assistant.message, status: 'streaming' },
            assistant.parts,
            generationId,
          ),
          generation: {
            id: generation.id,
            status: generation.status,
            streamUrl: `/api/generations/${generation.id}/stream`,
          },
          quota:
            reservation.accountId === null
              ? null
              : {
                  reservedTokens: reservation.reservedTokens,
                  remainingTokens: reservation.remainingTokens,
                },
        };

        await deps.generations.storeIdempotentResponse(
          {
            userId: input.userId,
            key: input.idempotencyKey,
            responseStatus: 202,
            responseBody: payload,
          },
          tx,
        );

        return { replayed: false, payload };
      });

      const pendingEnqueue: EnqueueGenerationInput | null = enqueuePayload;
      if (!outcome.replayed && deps.orchestrator !== undefined && pendingEnqueue !== null) {
        const pendingGenerationId = outcome.payload.generation.id;
        try {
          deps.orchestrator.enqueue(pendingEnqueue);
        } catch (error) {
          await recoverUnenqueuedGeneration(pendingGenerationId);
          throw error;
        }
      }

      return outcome;
    },
  };
}

function toWireMessage(
  message: Message,
  parts: readonly MessagePart[],
  generationId: string | null = null,
): WireMessage {
  return {
    id: message.id,
    seq: message.seq,
    role: message.role,
    status: message.status,
    finishReason: message.finishReason,
    error: null,
    createdAt: message.createdAt.toISOString(),
    generationId,
    parts: parts.map((part) => ({
      id: part.id,
      position: part.position,
      type: part.type,
      format: 'markdown',
      text: part.textContent ?? '',
      ...(part.fileId !== null ? { fileId: part.fileId } : {}),
      ...(part.data && Object.keys(part.data).length > 0 ? { data: part.data } : {}),
    })),
  };
}

/** Canonical, order-sensitive hash of the fields that define "the same request". */
export function canonicalRequestHash(
  conversationId: string,
  parts: readonly SendPartInput[],
  options: GenerationOptions | undefined,
): string {
  const canonical = JSON.stringify({
    conversationId,
    parts: parts.map((part) =>
      part.type === 'text'
        ? { type: 'text', text: part.text }
        : { type: 'file', fileId: part.fileId },
    ),
    maxOutputTokens: options?.maxOutputTokens ?? null,
    imageGeneration: options?.tools?.imageGeneration === true,
    imageOutput: options?.imageOutput ?? null,
    reasoningEffort: options?.reasoningEffort ?? null,
    skillSlugs: options?.skillSlugs ?? null,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** Text plus any output modality the provider may also return. */
function chatResponseModalities(
  hasContainer: boolean,
  hasImageOutput: boolean,
): readonly ('text' | 'image' | 'file')[] {
  return [
    'text',
    ...(hasContainer ? (['file'] as const) : []),
    ...(hasImageOutput ? (['image'] as const) : []),
  ];
}

/** `generation_jobs.options` is an open jsonb blob; keep it to the fields we accept. */
function toStoredOptions(
  options: GenerationOptions | undefined,
  resolvedReasoningEffort: ReasoningEffort | undefined,
  skills: readonly SkillRecord[],
): Readonly<Record<string, unknown>> {
  const reasoningEffort = options?.reasoningEffort ?? resolvedReasoningEffort;
  return {
    ...(options?.maxOutputTokens !== undefined ? { maxOutputTokens: options.maxOutputTokens } : {}),
    ...(options?.tools !== undefined ? { tools: { ...options.tools } } : {}),
    ...(options?.imageOutput !== undefined ? { imageOutput: { ...options.imageOutput } } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(skills.length > 0 ? { skills: skillRefs(skills) } : {}),
  };
}

/** Rejects an effort the model does not offer; falls back to the model default when omitted. */
function resolveReasoningEffort(
  model: { readonly capabilities: ModelCapabilities },
  requested: ReasoningEffort | undefined,
): ReasoningEffort | undefined {
  const capability = model.capabilities.reasoning;
  if (capability === undefined) {
    if (requested !== undefined) {
      throw new AppError(
        'unsupported_for_model',
        'The selected model does not support reasoning effort.',
      );
    }
    return undefined;
  }
  if (requested === undefined) return capability.defaultEffort;
  if (!capability.availableEfforts.includes(requested)) {
    throw new AppError(
      'unsupported_for_model',
      'The selected reasoning effort is not available for this model.',
      { details: { availableEfforts: capability.availableEfforts } },
    );
  }
  return requested;
}

function thinkingReserveTokens(capabilities: ModelCapabilities, ceiling: number): number {
  const reasoning = capabilities.reasoning;
  if (reasoning === undefined) return 0;
  if (reasoning.thinkingReserveTokens !== undefined) return reasoning.thinkingReserveTokens;
  return Math.max(2_048, Math.floor(ceiling * 0.25));
}

function isContainerEnabled(
  provider: ProviderRuntimeConfig,
  model: Pick<ModelRecord, 'capabilities' | 'config'>,
): boolean {
  return (
    resolveDialect(provider).containers &&
    (model.capabilities.documentGeneration ||
      (model.config['container'] as boolean | undefined) === true)
  );
}

function clampMaxOutputTokens(
  requested: number | undefined,
  modelDefault: number,
  modelMax: number,
): number {
  const base = requested ?? modelDefault;
  return Math.max(1, Math.min(base, modelMax));
}

async function readPlatformSystemPrompt(settings?: SettingsService): Promise<string | undefined> {
  if (!settings) return undefined;
  const setting = await settings.get<string>(KNOWN_SETTINGS.systemPrompt);
  return setting?.value && typeof setting.value === 'string' && setting.value.trim().length > 0
    ? setting.value.trim()
    : undefined;
}
