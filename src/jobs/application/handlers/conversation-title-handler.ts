import { DEFAULT_CONVERSATION_TITLE, deriveTitleFromText } from '@/conversations/domain/conversation.ts';
import { normalizeGeneratedTitle } from '@/conversations/domain/title.ts';
import type { Clock } from '@/clock/index.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import { resolveTitleGenerationModel } from '@/providers/application/title-generation-config.ts';
import { isLocalAdapter } from '@/providers/domain/local-model.ts';
import type { ModelRegistry } from '@/providers/ports/model-registry.ts';
import type { TitleGenerator } from '@/providers/ports/title-generator.ts';
import type { SettingsService } from '@/settings/application/settings-service.ts';
import { KNOWN_SETTINGS, type TitleGenerationConfig } from '@/settings/domain/settings.ts';
import { getLogger } from '@/observability/logger.ts';

export const CONVERSATION_TITLE_JOB_TYPE = 'conversation.title_generate';

export interface ConversationTitleJobPayload {
  readonly conversationId: string;
  readonly prompt: string;
  readonly requestId: string;
}

export interface ConversationTitleHandlerDeps {
  readonly conversations: ConversationRepository;
  readonly settings: SettingsService;
  readonly registry: ModelRegistry;
  readonly titleGenerator: TitleGenerator;
  readonly clock: Clock;
}

export type ConversationTitleReason =
  | 'model'
  | 'prompt'
  | 'skipped'
  | 'no-model'
  | 'provider-error'
  | 'unusable-text'
  | 'deadline';

export interface ConversationTitleOutcome {
  readonly source: 'model' | 'prompt' | 'skipped';
  readonly reason: ConversationTitleReason;
}

const TITLE_BUDGET_MS = 30_000;

export function createConversationTitleHandler(
  deps: ConversationTitleHandlerDeps,
): (payload: ConversationTitleJobPayload) => Promise<ConversationTitleOutcome> {
  return async (payload) => {
    const conversation = await deps.conversations.findById(payload.conversationId);
    if (conversation === null || conversation.deletedAt !== null) {
      return { source: 'skipped', reason: 'skipped' };
    }
    if (conversation.title !== DEFAULT_CONVERSATION_TITLE) {
      return { source: 'skipped', reason: 'skipped' };
    }

    const conversationId = conversation.id;
    const deadline = deps.clock.now().getTime() + TITLE_BUDGET_MS;
    let failure: ConversationTitleReason = 'no-model';
    const resolvedChatModel = await lookup(() => deps.registry.getModel(conversation.modelId));
    const chatModel =
      resolvedChatModel !== null && !isLocalAdapter(resolvedChatModel.providerAdapter)
        ? resolvedChatModel
        : null;

    let generated: string | null = null;
    const tried = new Set<string>();

    const attempt = async (modelId: string | null): Promise<void> => {
      if (modelId === null || tried.has(modelId)) return;
      tried.add(modelId);
      if (deps.clock.now().getTime() >= deadline) {
        failure = 'deadline';
        return;
      }
      let raw: string | null;
      try {
        raw = await deps.titleGenerator.generate({
          modelId,
          prompt: payload.prompt,
          requestId: payload.requestId,
          deadline,
        });
      } catch {
        failure = 'provider-error';
        return;
      }
      if (raw === null) {
        failure = 'provider-error';
        return;
      }
      const normalized = normalizeGeneratedTitle(raw);
      if (normalized === null) {
        failure = 'unusable-text';
        return;
      }
      generated = normalized;
    };

    const setting = await lookup(() =>
      deps.settings.get<TitleGenerationConfig>(KNOWN_SETTINGS.titleGeneration),
    );
    const configured =
      setting === null
        ? null
        : await lookup(() => resolveTitleGenerationModel(deps.registry, setting.value));

    await attempt(configured === null ? null : configured.id);
    if (generated === null && chatModel !== null) {
      await attempt(chatModel.id);
    }

    if (generated !== null) {
      await deps.conversations.setTitleIfDefault(conversationId, generated);
      return { source: 'model', reason: 'model' };
    }

    getLogger().warn(
      { conversationId, reason: failure },
      'conversation title fell back to the first prompt',
    );
    return writePromptTitle();

    async function writePromptTitle(): Promise<ConversationTitleOutcome> {
      await deps.conversations.setTitleIfDefault(
        conversationId,
        deriveTitleFromText(payload.prompt),
      );
      return { source: 'prompt', reason: failure === 'no-model' ? 'prompt' : failure };
    }
  };
}

async function lookup<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}