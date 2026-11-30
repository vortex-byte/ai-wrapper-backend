import { describe, expect, it, vi } from 'vitest';

vi.mock('@/observability/logger.ts', () => ({
  getLogger: () => ({
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  }),
}));

import type { ModelRegistry, ResolvedModel } from '@/providers/ports/model-registry.ts';
import type { GenerationEvent } from '@/providers/domain/pal.ts';
import type { NormalizedChatRequest } from '@/providers/domain/capabilities.ts';
import type { ExecuteContext } from '@/providers/ports/provider-adapter.ts';
import { FakeProvider } from '@/providers/infrastructure/fake/fake-provider.ts';
import { InMemoryProviderRegistry } from '@/providers/infrastructure/registry.ts';
import { createTitleGenerator } from '@/providers/application/title-generator.ts';

const NOW = new Date('2026-11-01T10:00:00.000Z');

function resolvedModel(): ResolvedModel {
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
      capabilities: {
        streaming: true,
        vision: false,
        documents: { pdf: false },
        imageGeneration: null,
        documentGeneration: false,
        systemPrompt: true,
        tools: false,
        contextWindow: 8_192,
        maxOutputTokens: 1_024,
      },
      contextWindow: 8_192,
      maxOutputTokens: 1_024,
      defaultMaxOutputTokens: 1_024,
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
        capabilities: {
          streaming: true,
          vision: false,
          documents: { pdf: false },
          imageGeneration: null,
          documentGeneration: false,
          systemPrompt: true,
          tools: false,
          contextWindow: 8_192,
          maxOutputTokens: 1_024,
        },
        maxOutputTokens: 1_024,
        defaultMaxOutputTokens: 1_024,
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

function registryWith(model: ResolvedModel | null): ModelRegistry {
  return {
    listVisibleModels: () => Promise.resolve([]),
    listAllModels: () => Promise.resolve(model === null ? [] : [model.model]),
    listAllProviders: () => Promise.resolve([]),
    getModel: () => Promise.resolve(model?.model ?? null),
    getProvider: () => Promise.resolve(model?.provider ?? null),
    getRuntimeConfig: () => Promise.resolve(model),
    invalidate: () => undefined,
  };
}

describe('title generator', () => {
  it('caps large prompts and respects the selected model context budget', async () => {
    const adapter = new FakeProvider({ chunks: ['Short title'] });
    const execute = vi.spyOn(adapter, 'execute');
    const estimate = vi.spyOn(adapter, 'estimateInputTokens');
    const adapters = new InMemoryProviderRegistry();
    adapters.register(adapter);
    const model = resolvedModel();
    const generator = createTitleGenerator({
      registry: registryWith({ ...model, model: { ...model.model, contextWindow: 512 } }),
      adapters,
      clock: { now: () => NOW },
    });
    expect(await generator.generate({ modelId: 'model-1', prompt: '界'.repeat(200_000), requestId: 'req' })).toBe('Short title');
    const request = execute.mock.calls[0]?.[0];
    expect(request).toBeDefined();
    if (request === undefined) return;
    expect((await adapter.estimateInputTokens(request)).tokens + request.maxOutputTokens).toBeLessThan(512);
    expect(JSON.stringify(request.messages).length).toBeLessThan(1024);
    expect(estimate).toHaveBeenCalled();
  });

  it('leaves a reasoning model room to think and still answer', async () => {
    const adapter = new FakeProvider({ chunks: ['Budget review'] });
    const execute = vi.spyOn(adapter, 'execute');
    const adapters = new InMemoryProviderRegistry();
    adapters.register(adapter);
    const generator = createTitleGenerator({
      registry: registryWith(resolvedModel()),
      adapters,
      clock: { now: () => NOW },
    });

    await generator.generate({ modelId: 'model-1', prompt: 'Quarterly budget', requestId: 'req-1' });

    const request = execute.mock.calls[0]?.[0];
    expect(request?.maxOutputTokens).toBe(512);
    expect(request?.reasoningEffort).toBe('none');
  });

  it('drops a model-level reasoning effort so a title never pays for a thinking pass', async () => {
    const adapter = new FakeProvider({ chunks: ['Budget review'] });
    const execute = vi.spyOn(adapter, 'execute');
    const adapters = new InMemoryProviderRegistry();
    adapters.register(adapter);
    const base = resolvedModel();
    const generator = createTitleGenerator({
      registry: registryWith({
        ...base,
        runtime: {
          ...base.runtime,
          model: { ...base.runtime.model, config: { reasoningEffort: 'high' } },
        },
      }),
      adapters,
      clock: { now: () => NOW },
    });

    await generator.generate({ modelId: 'model-1', prompt: 'Quarterly budget', requestId: 'req-1' });

    const request = execute.mock.calls[0]?.[0];
    expect(request?.reasoningEffort).toBe('none');
  });

  it('returns the text the model produced', async () => {
    const adapters = new InMemoryProviderRegistry();
    adapters.register(new FakeProvider({ chunks: ['Budget ', 'review'] }));
    const generator = createTitleGenerator({
      registry: registryWith(resolvedModel()),
      adapters,
      clock: { now: () => NOW },
    });

    const text = await generator.generate({
      modelId: 'model-1',
      prompt: 'Help me plan the quarterly budget',
      requestId: 'req-1',
    });

    expect(text).toBe('Budget review');
  });

  it('is null when the provider fails', async () => {
    const adapters = new InMemoryProviderRegistry();
    adapters.register(new FakeProvider({ scenario: 'error_before_output' }));
    const generator = createTitleGenerator({
      registry: registryWith(resolvedModel()),
      adapters,
      clock: { now: () => NOW },
    });

    const text = await generator.generate({
      modelId: 'model-1',
      prompt: 'Help me plan the quarterly budget',
      requestId: 'req-1',
    });

    expect(text).toBeNull();
  });

  it('is null when the model is unknown', async () => {
    const adapters = new InMemoryProviderRegistry();
    adapters.register(new FakeProvider());
    const generator = createTitleGenerator({
      registry: registryWith(null),
      adapters,
      clock: { now: () => NOW },
    });

    expect(
      await generator.generate({ modelId: 'model-1', prompt: 'Hi', requestId: 'req-1' }),
    ).toBeNull();
  });

  it('is null when no adapter is registered for the provider', async () => {
    const generator = createTitleGenerator({
      registry: registryWith(resolvedModel()),
      adapters: new InMemoryProviderRegistry(),
      clock: { now: () => NOW },
    });

    expect(
      await generator.generate({ modelId: 'model-1', prompt: 'Hi', requestId: 'req-1' }),
    ).toBeNull();
  });

  it('is null when the stream never finishes within the shared deadline', async () => {
    class HangingAdapter extends FakeProvider {
      constructor() {
        super({ chunks: ['Half a'] });
      }
      override execute(): AsyncIterableIterator<GenerationEvent> {
        return {
          [Symbol.asyncIterator]() {
            return this;
          },
          next(): Promise<IteratorResult<GenerationEvent>> {
            return new Promise(() => {});
          },
        };
      }
    }

    const adapters = new InMemoryProviderRegistry();
    adapters.register(new HangingAdapter());
    const generator = createTitleGenerator({
      registry: registryWith(resolvedModel()),
      adapters,
      clock: { now: () => new Date() },
    });

    const text = await generator.generate({
      modelId: 'model-1',
      prompt: 'Help me plan',
      requestId: 'req-1',
      deadline: Date.now() + 200,
    });

    expect(text).toBeNull();
  });

  it('rejects partial output from an adapter that ends normally on abort', async () => {
    class AbortCloseAdapter extends FakeProvider {
      constructor() {
        super({ chunks: ['Half a'] });
      }
      override async *execute(
        _req: NormalizedChatRequest,
        ctx: ExecuteContext,
      ): AsyncGenerator<GenerationEvent> {
        yield { type: 'text_delta', text: 'Half a' } as GenerationEvent;
        while (!ctx.signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    }

    const adapters = new InMemoryProviderRegistry();
    adapters.register(new AbortCloseAdapter());
    const generator = createTitleGenerator({
      registry: registryWith(resolvedModel()),
      adapters,
      clock: { now: () => new Date() },
    });

    const text = await generator.generate({
      modelId: 'model-1',
      prompt: 'Help me plan',
      requestId: 'req-1',
      deadline: Date.now() + 200,
    });

    expect(text).toBeNull();
  });
});
