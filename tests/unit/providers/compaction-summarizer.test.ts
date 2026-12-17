import { describe, expect, it, vi } from 'vitest';

vi.mock('@/observability/logger.ts', () => ({
  getLogger: () => ({ debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
}));

import type { NormalizedChatRequest } from '@/providers/domain/capabilities.ts';
import { FakeProvider } from '@/providers/infrastructure/fake/fake-provider.ts';
import { InMemoryProviderRegistry } from '@/providers/infrastructure/registry.ts';
import { createCompactionSummarizer } from '@/providers/application/compaction-summarizer.ts';
import type { ModelRegistry, ResolvedModel } from '@/providers/ports/model-registry.ts';

const NOW = new Date('2026-11-01T10:00:00.000Z');

function resolved(contextWindow = 8_192): ResolvedModel {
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
      id: 'model-1',
      providerId: 'provider-1',
      providerKey: 'fake',
      providerDisplayName: 'Fake',
      providerStatus: 'active',
      providerAdapter: 'fake',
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
      id: 'provider-1',
      key: 'fake',
      displayName: 'Fake',
      adapter: 'fake',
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
        modelId: 'model-1',
        providerId: 'provider-1',
        apiModelId: 'fake-model',
        displayName: 'Fake Model',
        capabilities,
        maxOutputTokens: 1024,
        defaultMaxOutputTokens: 1024,
        quotaWeight: 1,
        config: {},
      },
      provider: {
        providerId: 'provider-1',
        key: 'fake',
        adapter: 'fake',
        config: {},
        secrets: {},
      },
    },
  };
}

function registry(model: ResolvedModel | null): ModelRegistry {
  return {
    listVisibleModels: async () => [],
    listAllModels: async () => [],
    listAllProviders: async () => [],
    getModel: async () => model?.model ?? null,
    getProvider: async () => model?.provider ?? null,
    getRuntimeConfig: async () => model,
    invalidate: () => undefined,
  };
}

function messages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
    parts: [{ type: 'text' as const, text: `turn ${index} ${'x'.repeat(200)}` }],
  }));
}

describe('compaction summarizer', () => {
  it('returns the generated summary text', async () => {
    const adapters = new InMemoryProviderRegistry();
    adapters.register(new FakeProvider({ chunks: ['Summary ', 'text'] }));
    const summarizer = createCompactionSummarizer({
      registry: registry(resolved()),
      adapters,
      clock: { now: () => NOW },
    });
    const result = await summarizer.summarize({
      modelId: 'model-1',
      system: 'system',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
        { role: 'user', parts: [{ type: 'text', text: 'summarize' }] },
      ],
      maxOutputTokens: 1500,
      requestId: 'req-1',
    });
    expect(result).toBe('Summary text');
  });

  it('drops oldest history messages to fit the model budget', async () => {
    const adapters = new InMemoryProviderRegistry();
    const adapter = new FakeProvider({ chunks: ['Ok'] });
    adapters.register(adapter);
    const execute = vi.spyOn(adapter, 'execute');
    const summarizer = createCompactionSummarizer({
      registry: registry(resolved(1_000)),
      adapters,
      clock: { now: () => NOW },
    });
    await summarizer.summarize({
      modelId: 'model-1',
      system: 'system',
      messages: messages(20),
      maxOutputTokens: 256,
      requestId: 'req-1',
    });
    const request = execute.mock.calls[0]?.[0] as NormalizedChatRequest | undefined;
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect(request.messages.length).toBeLessThan(20);
    expect((await adapter.estimateInputTokens(request)).tokens + request.maxOutputTokens).toBeLessThanOrEqual(1000);
  });

  it('returns null when the model is unknown', async () => {
    const adapters = new InMemoryProviderRegistry();
    const summarizer = createCompactionSummarizer({
      registry: registry(null),
      adapters,
      clock: { now: () => NOW },
    });
    expect(
      await summarizer.summarize({
        modelId: 'missing',
        system: 'system',
        messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
        maxOutputTokens: 1500,
        requestId: 'req-1',
      }),
    ).toBeNull();
  });
});
