import { describe, expect, it } from 'vitest';
import type { ModelRecord, ProviderRecord } from '@/providers/domain/registry.ts';
import type { ModelRegistry } from '@/providers/ports/model-registry.ts';
import type { TitleGenerationConfig } from '@/settings/domain/settings.ts';
import {
  isTitleGenerationCandidate,
  listTitleGenerationOptions,
  resolveTitleGenerationModel,
  validateTitleGenerationConfig,
} from '@/providers/application/title-generation-config.ts';

const PROVIDER_ID = '0192a000-0000-7000-8000-000000000001';
const OTHER_PROVIDER_ID = '0192a000-0000-7000-8000-000000000003';
const MODEL_ID = '0192a000-0000-7000-8000-000000000002';

function provider(overrides: Partial<ProviderRecord> = {}): ProviderRecord {
  return {
    id: PROVIDER_ID,
    key: 'openai',
    displayName: 'OpenAI',
    adapter: 'openai',
    baseUrl: null,
    secretRef: 'OPENAI_API_KEY',
    status: 'active',
    config: {},
    configVersion: 1,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function model(overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: MODEL_ID,
    providerId: PROVIDER_ID,
    providerKey: 'openai',
    providerDisplayName: 'OpenAI',
    providerStatus: 'active',
    providerAdapter: 'openai',
    apiModelId: 'gpt-6-astra',
    displayName: 'GPT-6 Astra',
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
      contextWindow: 128_000,
      maxOutputTokens: 16_384,
    },
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    defaultMaxOutputTokens: 4_096,
    quotaWeight: 1,
    config: {},
    sortOrder: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

function registryOf(
  models: readonly ModelRecord[],
  providers: readonly ProviderRecord[] = [provider()],
): ModelRegistry {
  return {
    listVisibleModels: () => Promise.resolve(models),
    listAllModels: () => Promise.resolve(models),
    listAllProviders: () => Promise.resolve(providers),
    getModel: (id: string) => Promise.resolve(models.find((m) => m.id === id) ?? null),
    getProvider: (id: string) =>
      Promise.resolve(providers.find((p) => p.id === id) ?? null),
    getRuntimeConfig: () => Promise.resolve(null),
    invalidate: () => undefined,
  };
}

const configured: TitleGenerationConfig = {
  schemaVersion: 1,
  providerId: PROVIDER_ID,
  modelId: MODEL_ID,
};

const unconfigured: TitleGenerationConfig = {
  schemaVersion: 1,
  providerId: null,
  modelId: null,
};

describe('isTitleGenerationCandidate', () => {
  it('accepts an active server chat model', () => {
    expect(isTitleGenerationCandidate(model())).toBe(true);
  });

  it('rejects a disabled model', () => {
    expect(isTitleGenerationCandidate(model({ status: 'disabled' }))).toBe(false);
  });

  it('rejects a model whose provider is disabled', () => {
    expect(isTitleGenerationCandidate(model({ providerStatus: 'disabled' }))).toBe(false);
  });

  it('rejects a browser-executed model', () => {
    expect(isTitleGenerationCandidate(model({ providerAdapter: 'local' }))).toBe(false);
  });

  it('rejects an image model', () => {
    expect(isTitleGenerationCandidate(model({ config: { kind: 'image' } }))).toBe(false);
  });
});

describe('listTitleGenerationOptions', () => {
  it('offers only active server chat models', async () => {
    const options = await listTitleGenerationOptions(
      registryOf([
        model(),
        model({ id: 'model-disabled', status: 'disabled' }),
        model({ id: 'model-image', config: { kind: 'image' } }),
        model({ id: 'model-local', providerAdapter: 'local' }),
      ]),
    );

    expect(options.models.map((m) => m.id)).toEqual([MODEL_ID]);
    expect(options.providers.map((p) => p.id)).toEqual([PROVIDER_ID]);
  });

  it('labels the provider a model belongs to', async () => {
    const options = await listTitleGenerationOptions(registryOf([model()]));
    expect(options.models[0]).toEqual({
      id: MODEL_ID,
      providerId: PROVIDER_ID,
      providerLabel: 'OpenAI',
      displayName: 'GPT-6 Astra',
      apiModelId: 'gpt-6-astra',
    });
  });
});

describe('validateTitleGenerationConfig', () => {
  it('accepts an unconfigured pair', async () => {
    expect(await validateTitleGenerationConfig(registryOf([model()]), unconfigured)).toBeNull();
  });

  it('accepts a configured pair', async () => {
    expect(await validateTitleGenerationConfig(registryOf([model()]), configured)).toBeNull();
  });

  it('rejects a model that belongs to another provider', async () => {
    const problem = await validateTitleGenerationConfig(
      registryOf([model({ providerId: OTHER_PROVIDER_ID })], [provider(), provider({ id: OTHER_PROVIDER_ID, key: 'anthropic' })]),
      configured,
    );
    expect(problem).toContain('does not belong');
  });

  it('rejects an unknown provider', async () => {
    const problem = await validateTitleGenerationConfig(
      registryOf([model()], []),
      configured,
    );
    expect(problem).toContain('provider no longer exists');
  });

  it('rejects a disabled provider', async () => {
    const problem = await validateTitleGenerationConfig(
      registryOf([model()], [provider({ status: 'disabled' })]),
      configured,
    );
    expect(problem).toContain('provider is not active');
  });

  it('rejects a disabled model', async () => {
    const problem = await validateTitleGenerationConfig(
      registryOf([model({ status: 'disabled' })]),
      configured,
    );
    expect(problem).toContain('model is not active');
  });

  it('rejects a browser-executed provider', async () => {
    const problem = await validateTitleGenerationConfig(
      registryOf([model()], [provider({ adapter: 'local' })]),
      configured,
    );
    expect(problem).toContain('runs in the browser');
  });

  it('rejects an image model', async () => {
    const problem = await validateTitleGenerationConfig(
      registryOf([model({ config: { kind: 'image' } })]),
      configured,
    );
    expect(problem).toContain('Image models');
  });
});

describe('resolveTitleGenerationModel', () => {
  it('resolves the configured model', async () => {
    const resolved = await resolveTitleGenerationModel(registryOf([model()]), configured);
    expect(resolved?.id).toBe(MODEL_ID);
  });

  it('is null when the feature is off', async () => {
    expect(await resolveTitleGenerationModel(registryOf([model()]), unconfigured)).toBeNull();
    expect(await resolveTitleGenerationModel(registryOf([model()]), undefined)).toBeNull();
  });

  it('is null when the configured model is no longer usable', async () => {
    expect(
      await resolveTitleGenerationModel(registryOf([model({ status: 'disabled' })]), configured),
    ).toBeNull();
  });

  it('is null when the pair no longer matches', async () => {
    expect(
      await resolveTitleGenerationModel(
        registryOf([model({ providerId: OTHER_PROVIDER_ID })]),
        configured,
      ),
    ).toBeNull();
  });
});
