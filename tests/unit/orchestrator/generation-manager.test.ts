import { describe, expect, it, vi } from 'vitest';
import { GenerationManager } from '@/orchestrator/generation-manager.ts';
import { FakeProvider } from '@/providers/infrastructure/fake/fake-provider.ts';
import { loadConfig } from '@/config/env.ts';
import type { ProviderAdapter } from '@/providers/ports/provider-adapter.ts';
import type { ProviderRegistry } from '@/providers/ports/provider-registry.ts';
import type { NormalizedChatRequest } from '@/providers/domain/capabilities.ts';
import { resolveDialect } from '@/providers/domain/dialect.ts';
import type {
  GenerationRecord,
  GenerationRepository,
} from '@/generations/ports/generation-repository.ts';
import type { Finalizer } from '@/generations/application/finalizer.ts';
import { captureLogs } from '../../helpers/capture-logs.ts';

function createDummyRequest(): NormalizedChatRequest {
  return {
    requestId: 'req-1',
    generationId: 'gen-1',
    model: {
      modelId: 'm-1',
      providerId: 'p-1',
      apiModelId: 'gpt-4o',
      displayName: 'GPT-4o',
      capabilities: {
        streaming: true,
        vision: false,
        documents: { pdf: false },
        imageGeneration: null,
        documentGeneration: false,
        systemPrompt: true,
        tools: false,
        contextWindow: 128000,
        maxOutputTokens: 4096,
      },
      maxOutputTokens: 4096,
      defaultMaxOutputTokens: 2048,
      quotaWeight: 1,
      config: {},
    },
    provider: {
      providerId: 'p-1',
      key: 'openai',
      adapter: 'fake',
      config: {},
      secrets: {},
    },
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Hello' }] }],
    maxOutputTokens: 2048,
    responseModalities: ['text'],
    metadata: { userIdHash: 'hash' },
  };
}

function createDummyRecord(id: string): GenerationRecord {
  return {
    id,
    requestId: `req-${id}`,
    userId: 'u-1',
    conversationId: 'c-1',
    assistantMessageId: `m-assistant-${id}`,
    modelId: 'm-1',
    providerId: 'p-1',
    status: 'pending',
    runnerId: null,
    cancelReason: null,
    startedAt: null,
    heartbeatAt: null,
    finishedAt: null,
    lastEventSeq: 0,
    estInputTokens: 10,
    maxOutputTokens: 2048,
    modelLock: { modelId: 'm-1', providerId: 'p-1', configVersion: null },
    options: {},
    contextInfo: { truncated: false },
    errorCategory: null,
    errorDetail: null,
    providerRequestId: null,
    providerLatencyMs: null,
    attempt: 1,
    supersededBy: null,
    createdAt: new Date(),
  };
}

describe('GenerationManager', () => {
  const clock = { now: () => new Date() };
  let idCounter = 0;
  const idGen = { uuidv7: () => `id-${++idCounter}` };

  const providerRegistry: ProviderRegistry = {
    register: () => {},
    get: (key) => (key === 'fake' ? new FakeProvider({ chunkDelayMs: 10 }) : null),
    has: (key) => key === 'fake',
    keys: () => ['fake'],
    dialect: resolveDialect,
  };

  it('enqueues a generation, manages active count, and cleans up on completion', async () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
      SESSION_SECRET: '01234567890123456789012345678901',
      NODE_ENV: 'test',
      MAX_ACTIVE_GENERATIONS: '5',
    });
    const manager = new GenerationManager({
      providerRegistry,
      clock,
      idGen,
      config,
    });

    const run = manager.enqueue({
      generation: createDummyRecord('gen-1'),
      userMessageId: 'm-user',
      assistantMessageId: 'm-assistant',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    expect(manager.activeCount).toBe(1);
    expect(manager.getRun('gen-1')).toBe(run);

    while (run.currentStatus !== 'completed') {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(manager.activeCount).toBe(0);
    expect(manager.getRun('gen-1')).toBeUndefined();
  });

  it('rejects enqueue with 503 service_busy when MAX_ACTIVE_GENERATIONS capacity is reached', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
      SESSION_SECRET: '01234567890123456789012345678901',
      NODE_ENV: 'test',
      MAX_ACTIVE_GENERATIONS: '1',
    });
    const manager = new GenerationManager({
      providerRegistry,
      clock,
      idGen,
      config,
    });

    manager.enqueue({
      generation: createDummyRecord('gen-1'),
      userMessageId: 'm-user-1',
      assistantMessageId: 'm-assistant-1',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    expect(() =>
      manager.enqueue({
        generation: createDummyRecord('gen-2'),
        userMessageId: 'm-user-2',
        assistantMessageId: 'm-assistant-2',
        chatRequest: createDummyRequest(),
        contextInfo: { truncated: false },
      }),
    ).toThrowError();
  });

  it('subscribes to active generation, and returns found=false for unknown runs', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
      SESSION_SECRET: '01234567890123456789012345678901',
      NODE_ENV: 'test',
    });
    const manager = new GenerationManager({
      providerRegistry,
      clock,
      idGen,
      config,
    });

    const unknown = manager.subscribe('non-existent');
    expect(unknown.found).toBe(false);

    manager.enqueue({
      generation: createDummyRecord('gen-3'),
      userMessageId: 'm-user-3',
      assistantMessageId: 'm-assistant-3',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    const known = manager.subscribe('gen-3');
    expect(known.found).toBe(true);
    expect(known.canReplay).toBe(true);
    expect(known.subscriber).toBeDefined();
  });

  it('records duration, TTFT and provider-error fields on finalization', async () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
      SESSION_SECRET: '01234567890123456789012345678901',
      NODE_ENV: 'test',
      MAX_ACTIVE_GENERATIONS: '5',
    });
    // A real (monotonic-ish) clock so duration/TTFT are non-negative.
    let tick = 0;
    const realClock = { now: () => new Date(1_700_000_000_000 + tick++ * 10) };
    const logs = captureLogs();
    const registry: ProviderRegistry = {
      register: () => {},
      get: () => new FakeProvider({ chunks: ['Hello'] }),
      has: () => true,
      keys: () => ['fake'],
      dialect: resolveDialect,
    };

    try {
      const manager = new GenerationManager({
        providerRegistry: registry,
        clock: realClock,
        idGen,
        config,
      });

      const run = manager.enqueue({
        generation: createDummyRecord('gen-metrics'),
        userMessageId: 'm-user',
        assistantMessageId: 'm-assistant',
        chatRequest: createDummyRequest(),
        contextInfo: { truncated: false },
      });

      while (run.currentStatus !== 'completed') {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const started = logs.records.find((record) => record.msg === 'generation run started');
      expect(started).toBeDefined();
      expect(started?.meta['provider']).toBe('openai');

      const finished = logs.records.find((record) => record.msg === 'generation run finished');
      expect(finished).toBeDefined();
      expect(finished?.meta['status']).toBe('completed');
      expect(finished?.meta['provider']).toBe('openai');
      expect(finished?.meta['model']).toBe('gpt-4o');
      expect(typeof finished?.meta['durationMs']).toBe('number');
      expect(typeof finished?.meta['ttftMs']).toBe('number');
    } finally {
      logs.restore();
    }
  });

  it('proves liveness on the DB when the run streams no text (reaper must not see it as stale)', async () => {
    vi.useFakeTimers();
    try {
      const touched: string[] = [];
      const repo = {
        markGenerating: async () => {},
        touchHeartbeat: async (generationId: string) => {
          touched.push(generationId);
        },
      } as unknown as GenerationRepository;
      const finalizations: Array<{ generationId: string; status: string }> = [];
      const finalizer = {
        finalize: async (input: { generationId: string; status: string }) => {
          finalizations.push({ generationId: input.generationId, status: input.status });
          return true;
        },
      } as unknown as Finalizer;
      // An adapter that streams nothing until the run is aborted (model thinking, tool work).
      const silentAdapter = {
        adapterKey: 'silent',
        execute: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<never>(() => {}),
          }),
        }),
      } as unknown as ProviderAdapter;
      const silentRegistry: ProviderRegistry = {
        register: () => {},
        get: () => silentAdapter,
        has: () => true,
        keys: () => ['silent'],
        dialect: resolveDialect,
      };

      const config = loadConfig({
        DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
        SESSION_SECRET: '01234567890123456789012345678901',
        NODE_ENV: 'test',
      });
      const manager = new GenerationManager({
        providerRegistry: silentRegistry,
        clock,
        idGen,
        config,
        generationRepo: repo,
        finalizer,
      });

      manager.enqueue({
        generation: createDummyRecord('gen-hb'),
        userMessageId: 'm-user',
        assistantMessageId: 'm-assistant',
        chatRequest: createDummyRequest(),
        contextInfo: { truncated: false },
      });

      // Default heartbeat interval is 15 s: after one beat the DB heartbeat must have been
      // touched even though no text was buffered (the checkpointer flush is a no-op).
      await vi.advanceTimersByTimeAsync(16_000);
      expect(touched).toContain('gen-hb');

      manager.cancel('gen-hb', 'user_cancel');
      await vi.advanceTimersByTimeAsync(50);
      expect(finalizations).toHaveLength(1);
      expect(finalizations[0]?.status).toBe('cancelled');
      expect(manager.activeCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels active generation when requested', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
      SESSION_SECRET: '01234567890123456789012345678901',
      NODE_ENV: 'test',
    });
    const manager = new GenerationManager({
      providerRegistry,
      clock,
      idGen,
      config,
    });

    manager.enqueue({
      generation: createDummyRecord('gen-cancel'),
      userMessageId: 'm-user',
      assistantMessageId: 'm-assistant',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    const cancelled = manager.cancel('gen-cancel', 'user_cancel');
    expect(cancelled).toBe(true);

    const unknownCancel = manager.cancel('unknown');
    expect(unknownCancel).toBe(false);
  });

  it('enforces provider-level maxConcurrency when configured', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
      SESSION_SECRET: '01234567890123456789012345678901',
      NODE_ENV: 'test',
    });
    const manager = new GenerationManager({
      providerRegistry,
      clock,
      idGen,
      config,
    });

    const cappedRequest: NormalizedChatRequest = {
      ...createDummyRequest(),
      provider: {
        providerId: 'p-capped',
        key: 'capped-provider',
        adapter: 'fake',
        config: { maxConcurrency: 1 },
        secrets: {},
      },
    };

    manager.enqueue({
      generation: createDummyRecord('gen-capped-1'),
      userMessageId: 'm-user',
      assistantMessageId: 'm-assistant',
      chatRequest: cappedRequest,
      contextInfo: { truncated: false },
    });

    expect(() =>
      manager.enqueue({
        generation: createDummyRecord('gen-capped-2'),
        userMessageId: 'm-user-2',
        assistantMessageId: 'm-assistant-2',
        chatRequest: cappedRequest,
        contextInfo: { truncated: false },
      }),
    ).toThrowError(/Provider concurrency limit reached/);

    manager.cancel('gen-capped-1');
  });
});

describe('GenerationManager failure and finalization', () => {
  const clock = { now: () => new Date() };
  let idCounter = 0;
  const idGen = { uuidv7: () => `id-${++idCounter}` };
  const config = loadConfig({
    DATABASE_URL: 'postgresql://aichat:changeme@127.0.0.1:5432/aichat_test',
    SESSION_SECRET: '01234567890123456789012345678901',
    NODE_ENV: 'test',
  });

  const failingRegistry: ProviderRegistry = {
    register: () => {},
    get: (key) => (key === 'fake' ? new FakeProvider({ scenario: 'error_before_output' }) : null),
    has: (key) => key === 'fake',
    keys: () => ['fake'],
    dialect: resolveDialect,
  };

  const failingRecord = (id: string): GenerationRecord => ({
    ...createDummyRecord(id),
    status: 'generating',
    startedAt: new Date(),
  });

  const conversationRepo = () => ({
    insertParts: vi.fn(async () => {}),
    updateMessage: vi.fn(async () => null),
  });

  const runToTerminal = async (manager: GenerationManager, id: string): Promise<void> => {
    const run = manager.getRun(id);
    expect(run).toBeDefined();
    while (run?.currentStatus !== 'failed' && run?.currentStatus !== 'completed') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    while (manager.getRun(id) !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  it('marks the assistant message failed when there is no finalizer', async () => {
    const conversations = conversationRepo();
    const manager = new GenerationManager({
      providerRegistry: failingRegistry,
      clock,
      idGen,
      config,
      conversationRepo: conversations as never,
    });

    manager.enqueue({
      generation: failingRecord('gen-fail-nofinal'),
      userMessageId: 'm-user',
      assistantMessageId: 'm-assistant-fail-nofinal',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    await runToTerminal(manager, 'gen-fail-nofinal');

    expect(conversations.insertParts).toHaveBeenCalledTimes(1);
    expect(conversations.updateMessage).toHaveBeenCalledTimes(1);
    expect(conversations.updateMessage).toHaveBeenCalledWith(
      'm-assistant-fail-nofinal',
      expect.objectContaining({ status: 'failed', finishReason: 'error' }),
    );
  });

  it('does not rewrite the message status after the finalizer handled the failure', async () => {
    const conversations = conversationRepo();
    const finalize = vi.fn(async () => true);
    const manager = new GenerationManager({
      providerRegistry: failingRegistry,
      clock,
      idGen,
      config,
      conversationRepo: conversations as never,
      finalizer: { finalize } as unknown as Finalizer,
    });

    manager.enqueue({
      generation: failingRecord('gen-fail-finalized'),
      userMessageId: 'm-user',
      assistantMessageId: 'm-assistant-fail-finalized',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    await runToTerminal(manager, 'gen-fail-finalized');

    expect(finalize).toHaveBeenCalledTimes(1);
    expect(finalize).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', generationId: 'gen-fail-finalized' }),
    );
    expect(conversations.insertParts).toHaveBeenCalledTimes(1);
    expect(conversations.updateMessage).not.toHaveBeenCalled();
  });

  it('marks the message failed when the finalizer throws', async () => {
    const conversations = conversationRepo();
    const finalize = vi.fn(async () => {
      throw new Error('pool exhausted');
    });
    const manager = new GenerationManager({
      providerRegistry: failingRegistry,
      clock,
      idGen,
      config,
      conversationRepo: conversations as never,
      finalizer: { finalize } as unknown as Finalizer,
    });

    manager.enqueue({
      generation: failingRecord('gen-fail-throws'),
      userMessageId: 'm-user',
      assistantMessageId: 'm-assistant-fail-throws',
      chatRequest: createDummyRequest(),
      contextInfo: { truncated: false },
    });

    await runToTerminal(manager, 'gen-fail-throws');

    expect(conversations.updateMessage).toHaveBeenCalledWith(
      'm-assistant-fail-throws',
      expect.objectContaining({ status: 'failed', finishReason: 'error' }),
    );
  });
});
