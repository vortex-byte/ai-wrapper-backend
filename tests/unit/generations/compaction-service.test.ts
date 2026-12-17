import { describe, expect, it, vi } from 'vitest';

vi.mock('@/observability/logger.ts', () => ({
  getLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import type { MessagePart, MessageWithParts } from '@/conversations/domain/conversation.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import { createCompactionService } from '@/generations/application/compaction-service.ts';
import type { CompactionCheckpoint } from '@/generations/application/compaction.ts';
import type { CompactionSummarizer, CompactionSummarizerInput } from '@/providers/ports/compaction-summarizer.ts';
import type { ModelRegistry, ResolvedModel } from '@/providers/ports/model-registry.ts';
import type { SettingsService } from '@/settings/application/settings-service.ts';
import { DEFAULT_SETTINGS, KNOWN_SETTINGS, type CompactionConfig } from '@/settings/domain/settings.ts';

const NOW = new Date('2026-11-01T10:00:00.000Z');

function message(seq: number, role: 'user' | 'assistant', chars: number): MessageWithParts {
  const parts: MessagePart[] = [
    {
      id: `p-${seq}`,
      messageId: `m-${seq}`,
      position: 0,
      type: 'text',
      status: 'complete',
      textContent: 'x'.repeat(chars),
      data: {},
      fileId: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];
  return {
    message: {
      id: `m-${seq}`,
      conversationId: 'conv-1',
      seq,
      role,
      status: 'complete',
      finishReason: 'stop',
      supersededBy: null,
      metadata: {},
      createdAt: NOW,
      completedAt: NOW,
    },
    parts,
  };
}

function historyOf(count: number, chars = 2000): MessageWithParts[] {
  return Array.from({ length: count }, (_, index) => {
    const seq = index + 1;
    return message(seq, seq % 2 === 1 ? 'user' : 'assistant', chars);
  });
}

function resolvedModel(overrides: { id?: string; providerId?: string; adapter?: string; contextWindow?: number } = {}): ResolvedModel {
  const id = overrides.id ?? 'model-1';
  const providerId = overrides.providerId ?? 'provider-1';
  const contextWindow = overrides.contextWindow ?? 20_000;
  const capabilities = {
    streaming: true,
    vision: false,
    documents: { pdf: false },
    imageGeneration: null,
    documentGeneration: false,
    systemPrompt: true,
    tools: false,
    contextWindow,
    maxOutputTokens: 1024,
  };
  return {
    model: {
      id,
      providerId,
      providerKey: 'fake',
      providerDisplayName: 'Fake',
      providerStatus: 'active',
      providerAdapter: overrides.adapter ?? 'fake',
      apiModelId: 'fake-model',
      displayName: 'Fake Model',
      description: null,
      status: 'active',
      visible: true,
      capabilities,
      contextWindow,
      maxOutputTokens: 1024,
      defaultMaxOutputTokens: 1024,
      quotaWeight: 1,
      config: {},
      sortOrder: 0,
      createdAt: NOW,
      updatedAt: NOW,
    },
    provider: {
      id: providerId,
      key: 'fake',
      displayName: 'Fake',
      adapter: overrides.adapter ?? 'fake',
      baseUrl: null,
      secretRef: 'FAKE_KEY',
      status: 'active',
      config: {},
      configVersion: 1,
      createdAt: NOW,
      updatedAt: NOW,
    },
    runtime: {
      model: {
        modelId: id,
        providerId,
        apiModelId: 'fake-model',
        displayName: 'Fake Model',
        capabilities,
        maxOutputTokens: 1024,
        defaultMaxOutputTokens: 1024,
        quotaWeight: 1,
        config: {},
      },
      provider: {
        providerId,
        key: 'fake',
        adapter: overrides.adapter ?? 'fake',
        config: {},
        secrets: {},
      },
    },
  };
}

function settingsWith(overrides: Partial<CompactionConfig> = {}): SettingsService {
  const value: CompactionConfig = { ...DEFAULT_SETTINGS.compaction, keepTokens: 1000, ...overrides };
  return {
    get: async (key: string) =>
      key === KNOWN_SETTINGS.compaction
        ? { key, value, version: 1, updatedBy: null, updatedAt: NOW }
        : null,
    set: async () => {
      throw new Error('unused');
    },
    listAll: async () => [],
  } as unknown as SettingsService;
}

function registryWith(primary: ResolvedModel, summaryModel?: ResolvedModel): ModelRegistry {
  return {
    listVisibleModels: async () => [],
    listAllModels: async () => [],
    listAllProviders: async () => [],
    getModel: async (id: string) =>
      id === primary.model.id
        ? primary.model
        : summaryModel !== undefined && id === summaryModel.model.id
          ? summaryModel.model
          : null,
    getProvider: async () => null,
    getRuntimeConfig: async (id: string) => {
      if (id === primary.model.id) return primary;
      if (summaryModel !== undefined && id === summaryModel.model.id) return summaryModel;
      return null;
    },
    invalidate: () => undefined,
  };
}

function conversationRepo(
  current: CompactionCheckpoint | null = null,
  saveResult = true,
): { repo: ConversationRepository; save: ReturnType<typeof vi.fn> } {
  const save = vi.fn(async () => saveResult);
  const repo = {
    setCompactionSummary: save,
    clearCompactionSummary: vi.fn(async () => undefined),
    findById: vi.fn(async () =>
      current === null
        ? null
        : {
            id: 'conv-1',
            userId: 'user-1',
            modelId: 'model-1',
            title: 'Title',
            messageCount: 0,
            compaction: current,
            lastMessageAt: null,
            createdAt: NOW,
            updatedAt: NOW,
            deletedAt: null,
          },
    ),
  } as unknown as ConversationRepository;
  return { repo, save };
}

function summarizerReturning(text: string | null): { summarizer: CompactionSummarizer; calls: CompactionSummarizerInput[] } {
  const calls: CompactionSummarizerInput[] = [];
  return {
    calls,
    summarizer: {
      summarize: async (input) => {
        calls.push(input);
        return text;
      },
    },
  };
}

describe('compaction service', () => {
  it('does nothing below the compaction threshold', async () => {
    const model = resolvedModel();
    const { repo, save } = conversationRepo();
    const { summarizer, calls } = summarizerReturning('summary');
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model),
      settings: settingsWith({ keepTokens: 1000 }),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(4),
      previous: null,
      requestId: 'req-1',
    });
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  });

  it('summarizes the older range and persists the checkpoint', async () => {
    const model = resolvedModel();
    const { repo, save } = conversationRepo();
    const { summarizer, calls } = summarizerReturning('handoff summary');
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model),
      settings: settingsWith({ keepTokens: 1000 }),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(24),
      previous: null,
      systemTokens: 10,
      pendingTokens: 10,
      requestId: 'req-1',
    });
    expect(result).toEqual({ summary: 'handoff summary', throughSeq: 22, updatedAt: NOW });
    expect(save).toHaveBeenCalledWith({
      conversationId: 'conv-1',
      summary: 'handoff summary',
      throughSeq: 22,
      updatedAt: NOW,
    });
    const input = calls[0];
    expect(input?.modelId).toBe('model-1');
    expect(input?.system).toContain('summarize conversations');
    expect(input?.messages.at(-1)?.role).toBe('user');
    expect(JSON.stringify(input?.messages.at(-1))).toContain('Write the summary in the same language');
  });

  it('uses the configured summary model with a detached transcript', async () => {
    const model = resolvedModel();
    const summaryModel = resolvedModel({ id: 'model-2', providerId: 'provider-2' });
    const { repo } = conversationRepo();
    const { summarizer, calls } = summarizerReturning('summary');
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model, summaryModel),
      settings: settingsWith({
        keepTokens: 1000,
        providerId: 'provider-2',
        modelId: 'model-2',
      }),
      summarizer,
      clock: { now: () => NOW },
    });
    await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(24),
      previous: null,
      systemTokens: 10,
      requestId: 'req-1',
    });
    const input = calls[0];
    expect(input?.modelId).toBe('model-2');
    expect(input?.system).toContain('summarize conversations');
    expect(input?.messages).toHaveLength(1);
    expect(JSON.stringify(input?.messages[0])).toContain('Conversation transcript');
  });

  it('updates an existing summary using only the turns after the checkpoint', async () => {
    const model = resolvedModel();
    const previous: CompactionCheckpoint = { summary: 'old summary', throughSeq: 8, updatedAt: NOW };
    const { repo } = conversationRepo();
    const { summarizer, calls } = summarizerReturning('new summary');
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model),
      settings: settingsWith({ keepTokens: 1000 }),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(40),
      previous,
      systemTokens: 10,
      requestId: 'req-1',
    });
    expect(result?.summary).toBe('new summary');
    expect(result?.throughSeq).toBe(38);
    const instruction = JSON.stringify(calls[0]?.messages.at(-1));
    expect(instruction).toContain('old summary');
    expect(calls[0]?.messages).toHaveLength(31);
  });

  it('aborts when a concurrent retry cleared the checkpoint', async () => {
    const model = resolvedModel();
    const previous: CompactionCheckpoint = { summary: 'old', throughSeq: 4, updatedAt: NOW };
    const { repo, save } = conversationRepo();
    const clearedRepo = {
      ...repo,
      findById: vi.fn(async () => ({
        id: 'conv-1',
        userId: 'user-1',
        modelId: 'model-1',
        title: 'Title',
        messageCount: 0,
        lastMessageAt: null,
        createdAt: NOW,
        updatedAt: NOW,
        deletedAt: null,
      })),
    } as unknown as ConversationRepository;
    const { summarizer, calls } = summarizerReturning('new');
    const service = createCompactionService({
      conversations: clearedRepo,
      registry: registryWith(model),
      settings: settingsWith({ keepTokens: 1000 }),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(40),
      previous,
      systemTokens: 10,
      requestId: 'req-1',
    });
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  });

  it('keeps the previous checkpoint when summarization fails', async () => {
    const model = resolvedModel();
    const previous: CompactionCheckpoint = { summary: 'old', throughSeq: 4, updatedAt: NOW };
    const { repo, save } = conversationRepo();
    const { summarizer } = summarizerReturning(null);
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model),
      settings: settingsWith({ keepTokens: 1000 }),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(24),
      previous,
      requestId: 'req-1',
    });
    expect(result).toEqual(previous);
    expect(save).not.toHaveBeenCalled();
  });

  it('skips browser-executed providers', async () => {
    const model = resolvedModel({ adapter: 'local' });
    const { repo, save } = conversationRepo();
    const { summarizer, calls } = summarizerReturning('summary');
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model),
      settings: settingsWith(),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(24),
      previous: null,
      requestId: 'req-1',
    });
    expect(result).toBeNull();
    expect(calls).toHaveLength(0);
    expect(save).not.toHaveBeenCalled();
  });

  it('returns the stored checkpoint when a newer writer won the race', async () => {
    const model = resolvedModel();
    const current: CompactionCheckpoint = { summary: 'newer', throughSeq: 44, updatedAt: NOW };
    const { repo } = conversationRepo(current, false);
    const { summarizer } = summarizerReturning('summary');
    const service = createCompactionService({
      conversations: repo,
      registry: registryWith(model),
      settings: settingsWith({ keepTokens: 1000 }),
      summarizer,
      clock: { now: () => NOW },
    });
    const result = await service.maybeCompact({
      conversationId: 'conv-1',
      resolved: model,
      history: historyOf(24),
      previous: null,
      requestId: 'req-1',
    });
    expect(result).toEqual(current);
  });
});
