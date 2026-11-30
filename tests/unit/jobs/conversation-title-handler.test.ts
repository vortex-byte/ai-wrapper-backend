import { describe, expect, it } from 'vitest';
import type { Conversation } from '@/conversations/domain/conversation.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type { Clock } from '@/clock/index.ts';
import type { ModelRecord } from '@/providers/domain/registry.ts';
import type { ModelRegistry } from '@/providers/ports/model-registry.ts';
import type { TitleGenerator } from '@/providers/ports/title-generator.ts';
import type { SettingsService } from '@/settings/application/settings-service.ts';
import {
  KNOWN_SETTINGS,
  type SystemSetting,
  type TitleGenerationConfig,
} from '@/settings/domain/settings.ts';
import {
  createConversationTitleHandler,
  type ConversationTitleOutcome,
} from '@/jobs/application/handlers/conversation-title-handler.ts';

const CONVERSATION_ID = '0192a000-0000-7000-8000-000000000001';
const MODEL_ID = '0192a000-0000-7000-8000-000000000002';
const PROVIDER_ID = '0192a000-0000-7000-8000-000000000003';
const CONFIGURED_MODEL_ID = '0192a000-0000-7000-8000-000000000004';

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: CONVERSATION_ID,
    userId: '0192a000-0000-7000-8000-000000000009',
    modelId: MODEL_ID,
    title: 'New conversation',
    messageCount: 2,
    lastMessageAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletedAt: null,
    ...overrides,
  };
}

function model(id: string, overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id,
    providerId: PROVIDER_ID,
    providerKey: 'openai',
    providerDisplayName: 'OpenAI',
    providerStatus: 'active',
    providerAdapter: 'openai',
    apiModelId: `api-${id}`,
    displayName: id,
    description: null,
    status: 'active',
    capabilities: {},
    contextWindow: 1000,
    maxOutputTokens: 100,
    defaultMaxOutputTokens: 100,
    quotaWeight: 1,
    config: {},
    sortOrder: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  } as ModelRecord;
}

interface Harness {
  readonly titles: string[];
  readonly calls: { readonly modelId: string; readonly deadline?: number }[];
  readonly run: () => Promise<ConversationTitleOutcome>;
}

function harness(options: {
  readonly conversation: Conversation | null;
  readonly config?: TitleGenerationConfig | undefined;
  readonly models?: Readonly<Record<string, ModelRecord>>;
  readonly resultsByModel?: Readonly<Record<string, string | null>>;
  readonly lookupFails?: boolean;
  readonly failsForModelId?: string;
  readonly generatorThrows?: boolean;
}): Harness {
  const titles: string[] = [];
  const calls: { modelId: string; deadline?: number }[] = [];

  const conversations = {
    findById: () => Promise.resolve(options.conversation),
    setTitleIfDefault: (_id: string, title: string) => {
      titles.push(title);
      return Promise.resolve();
    },
  } as unknown as ConversationRepository;

  const settings = {
    get: <T = unknown>(key: string): Promise<SystemSetting<T> | null> => {
      if (key !== KNOWN_SETTINGS.titleGeneration) return Promise.resolve(null);
      if (options.config === undefined) return Promise.resolve(null);
      const value: unknown = options.config;
      return Promise.resolve({
        key,
        value,
        version: 1,
        updatedBy: null,
        updatedAt: new Date(0),
      } as SystemSetting<T> | null);
    },
  } as unknown as SettingsService;

  const models = options.models ?? { [MODEL_ID]: model(MODEL_ID) };
  const registry = {
    getModel: (id: string) => {
      if (options.lookupFails === true) return Promise.reject(new Error('registry down'));
      if (options.failsForModelId === id) return Promise.reject(new Error('registry down'));
      return Promise.resolve(models[id] ?? null);
    },
  } as unknown as ModelRegistry;

  const titleGenerator: TitleGenerator = {
    generate: (input) => {
      calls.push({ modelId: input.modelId, ...(input.deadline !== undefined ? { deadline: input.deadline } : {}) });
      if (options.generatorThrows === true) return Promise.reject(new Error('generator down'));
      return Promise.resolve(options.resultsByModel?.[input.modelId] ?? null);
    },
  };

  const clock: Clock = { now: () => new Date(1_000_000) };

  const handler = createConversationTitleHandler({
    conversations,
    settings,
    registry,
    titleGenerator,
    clock,
  });

  return {
    titles,
    calls,
    run: () =>
      handler({
        conversationId: CONVERSATION_ID,
        prompt: 'Plan the quarterly budget',
        requestId: 'req-1',
      }),
  };
}

const configured: TitleGenerationConfig = {
  schemaVersion: 1,
  providerId: PROVIDER_ID,
  modelId: CONFIGURED_MODEL_ID,
};

describe('conversation title job', () => {
  it('uses the configured model first and stops there', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      models: { [MODEL_ID]: model(MODEL_ID), [CONFIGURED_MODEL_ID]: model(CONFIGURED_MODEL_ID) },
      resultsByModel: { [CONFIGURED_MODEL_ID]: 'Quarterly budget plan' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'model', reason: 'model' });
    expect(h.titles).toEqual(['Quarterly budget plan']);
    expect(h.calls.map((call) => call.modelId)).toEqual([CONFIGURED_MODEL_ID]);
  });

  it('falls back to the conversation chat model when none is configured', async () => {
    const h = harness({
      conversation: conversation(),
      config: undefined,
      resultsByModel: { [MODEL_ID]: 'Quarterly budget plan' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'model', reason: 'model' });
    expect(h.titles).toEqual(['Quarterly budget plan']);
    expect(h.calls.map((call) => call.modelId)).toEqual([MODEL_ID]);
  });

  it('tries the chat model after the configured model returns nothing', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      models: { [MODEL_ID]: model(MODEL_ID), [CONFIGURED_MODEL_ID]: model(CONFIGURED_MODEL_ID) },
      resultsByModel: { [CONFIGURED_MODEL_ID]: null, [MODEL_ID]: 'Chat model title' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'model', reason: 'model' });
    expect(h.titles).toEqual(['Chat model title']);
    expect(h.calls.map((call) => call.modelId)).toEqual([CONFIGURED_MODEL_ID, MODEL_ID]);
  });

  it('tries each candidate once when both resolve to the same model', async () => {
    const h = harness({
      conversation: conversation(),
      config: { ...configured, modelId: MODEL_ID },
      resultsByModel: { [MODEL_ID]: null },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'prompt', reason: 'provider-error' });
    expect(h.titles).toEqual(['Plan the quarterly budget']);
    expect(h.calls.map((call) => call.modelId)).toEqual([MODEL_ID]);
  });

  it('uses the prompt when the configured model is gone and the chat model is ineligible', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      models: {
        [MODEL_ID]: model(MODEL_ID, { providerAdapter: 'local' }),
      },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'prompt', reason: 'prompt' });
    expect(h.titles).toEqual(['Plan the quarterly budget']);
    expect(h.calls).toEqual([]);
  });

  it('passes a shared deadline to every candidate', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      models: { [MODEL_ID]: model(MODEL_ID), [CONFIGURED_MODEL_ID]: model(CONFIGURED_MODEL_ID) },
    });

    await h.run();

    expect(h.calls.length).toBeGreaterThan(0);
    expect(new Set(h.calls.map((call) => call.deadline)).size).toBe(1);
    expect(h.calls[0]?.deadline).toBe(1_030_000);
  });

  it('uses the prompt when the generated text is unusable', async () => {
    const h = harness({
      conversation: conversation(),
      config: undefined,
      resultsByModel: { [MODEL_ID]: '   ' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'prompt', reason: 'unusable-text' });
    expect(h.titles).toEqual(['Plan the quarterly budget']);
  });

  it('titles a browser-executed conversation with the configured model', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      models: { [MODEL_ID]: model(MODEL_ID, { providerAdapter: 'local' }), [CONFIGURED_MODEL_ID]: model(CONFIGURED_MODEL_ID) },
      resultsByModel: { [CONFIGURED_MODEL_ID]: 'Remote title' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'model', reason: 'model' });
    expect(h.titles).toEqual(['Remote title']);
    expect(h.calls.map((call) => call.modelId)).toEqual([CONFIGURED_MODEL_ID]);
  });

  it('falls back to the prompt for a browser-executed conversation with no configured model', async () => {
    const h = harness({
      conversation: conversation(),
      config: undefined,
      models: { [MODEL_ID]: model(MODEL_ID, { providerAdapter: 'local' }) },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'prompt', reason: 'prompt' });
    expect(h.titles).toEqual(['Plan the quarterly budget']);
    expect(h.calls).toEqual([]);
  });

  it('still tries the configured model when the chat model cannot be resolved', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      failsForModelId: MODEL_ID,
      models: { [MODEL_ID]: model(MODEL_ID), [CONFIGURED_MODEL_ID]: model(CONFIGURED_MODEL_ID) },
      resultsByModel: { [CONFIGURED_MODEL_ID]: 'Remote title' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'model', reason: 'model' });
    expect(h.titles).toEqual(['Remote title']);
    expect(h.calls.map((call) => call.modelId)).toEqual([CONFIGURED_MODEL_ID]);
  });

  it('uses the prompt when the registry cannot resolve any model', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      lookupFails: true,
      resultsByModel: { [CONFIGURED_MODEL_ID]: 'Remote title' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'prompt', reason: 'prompt' });
    expect(h.titles).toEqual(['Plan the quarterly budget']);
    expect(h.calls).toEqual([]);
  });

  it('tries the chat model when the configured model no longer resolves', async () => {
    const h = harness({
      conversation: conversation(),
      config: configured,
      models: { [MODEL_ID]: model(MODEL_ID) },
      resultsByModel: { [MODEL_ID]: 'Chat model title' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'model', reason: 'model' });
    expect(h.titles).toEqual(['Chat model title']);
    expect(h.calls.map((call) => call.modelId)).toEqual([MODEL_ID]);
  });

  it('falls back to the prompt when the title generator itself fails', async () => {
    const h = harness({
      conversation: conversation(),
      config: undefined,
      generatorThrows: true,
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'prompt', reason: 'provider-error' });
    expect(h.titles).toEqual(['Plan the quarterly budget']);
    expect(h.calls.map((call) => call.modelId)).toEqual([MODEL_ID]);
  });

  it('skips a conversation the user already renamed', async () => {
    const h = harness({
      conversation: conversation({ title: 'My own title' }),
      config: configured,
      models: { [MODEL_ID]: model(MODEL_ID), [CONFIGURED_MODEL_ID]: model(CONFIGURED_MODEL_ID) },
      resultsByModel: { [CONFIGURED_MODEL_ID]: 'Quarterly budget plan' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'skipped', reason: 'skipped' });
    expect(h.titles).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('skips a deleted conversation', async () => {
    const h = harness({
      conversation: conversation({ deletedAt: new Date(0) }),
      config: configured,
      resultsByModel: { [MODEL_ID]: 'Quarterly budget plan' },
    });

    const outcome = await h.run();

    expect(outcome).toEqual({ source: 'skipped', reason: 'skipped' });
    expect(h.titles).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('skips a missing conversation', async () => {
    const h = harness({
      conversation: null,
      config: configured,
      resultsByModel: { [MODEL_ID]: 'Quarterly budget plan' },
    });

    expect(await h.run()).toEqual({ source: 'skipped', reason: 'skipped' });
    expect(h.titles).toEqual([]);
    expect(h.calls).toEqual([]);
  });
});
