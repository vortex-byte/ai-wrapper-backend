import type { TitleGenerationConfig } from '@/settings/domain/settings.ts';
import { isLocalAdapter } from '../domain/local-model.ts';
import type { ModelRecord, ProviderRecord } from '../domain/registry.ts';
import { modelKind } from '../domain/registry.ts';
import type { ModelRegistry } from '../ports/model-registry.ts';

export interface TitleGenerationProviderOption {
  readonly id: string;
  readonly key: string;
  readonly displayName: string;
}

export interface TitleGenerationModelOption {
  readonly id: string;
  readonly providerId: string;
  readonly providerLabel: string;
  readonly displayName: string;
  readonly apiModelId: string;
}

export interface TitleGenerationOptions {
  readonly providers: readonly TitleGenerationProviderOption[];
  readonly models: readonly TitleGenerationModelOption[];
}

export function isTitleGenerationCandidate(model: ModelRecord): boolean {
  return (
    model.status === 'active' &&
    model.providerStatus === 'active' &&
    !isLocalAdapter(model.providerAdapter) &&
    modelKind(model) === 'chat'
  );
}

export async function listTitleGenerationOptions(
  registry: ModelRegistry,
): Promise<TitleGenerationOptions> {
  const models = (await registry.listAllModels()).filter(isTitleGenerationCandidate);
  const providers = new Map<string, TitleGenerationProviderOption>();
  for (const model of models) {
    if (providers.has(model.providerId)) continue;
    providers.set(model.providerId, {
      id: model.providerId,
      key: model.providerKey,
      displayName: model.providerDisplayName,
    });
  }
  return {
    providers: [...providers.values()].sort((a, b) => a.displayName.localeCompare(b.displayName)),
    models: models
      .map((model) => ({
        id: model.id,
        providerId: model.providerId,
        providerLabel: model.providerDisplayName,
        displayName: model.displayName,
        apiModelId: model.apiModelId,
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
  };
}

async function providerProblem(
  registry: Pick<ModelRegistry, 'getProvider'>,
  providerId: string,
): Promise<{ readonly provider: ProviderRecord } | { readonly problem: string }> {
  const provider = await registry.getProvider(providerId);
  if (provider === null) return { problem: 'The selected provider no longer exists.' };
  if (provider.status !== 'active') {
    return { problem: 'The selected provider is not active.' };
  }
  if (isLocalAdapter(provider.adapter)) {
    return { problem: 'The selected provider runs in the browser and cannot generate titles.' };
  }
  return { provider };
}

export async function validateTitleGenerationConfig(
  registry: Pick<ModelRegistry, 'getProvider' | 'getModel'>,
  config: TitleGenerationConfig,
): Promise<string | null> {
  if (config.providerId === null || config.modelId === null) {
    return config.providerId === null && config.modelId === null
      ? null
      : 'Select both a provider and a model, or clear both.';
  }

  const provider = await providerProblem(registry, config.providerId);
  if ('problem' in provider) return provider.problem;

  const model = await registry.getModel(config.modelId);
  if (model === null) return 'The selected model no longer exists.';
  if (model.providerId !== config.providerId) {
    return 'The selected model does not belong to the selected provider.';
  }
  if (model.status !== 'active') return 'The selected model is not active.';
  if (modelKind(model) === 'image') return 'Image models cannot generate conversation titles.';
  if (!isTitleGenerationCandidate(model)) {
    return 'The selected model cannot generate conversation titles.';
  }
  return null;
}

export async function resolveTitleGenerationModel(
  registry: ModelRegistry,
  config: TitleGenerationConfig | undefined,
): Promise<ModelRecord | null> {
  if (config === undefined || config.providerId === null || config.modelId === null) return null;
  const model = await registry.getModel(config.modelId);
  if (model === null) return null;
  if (model.providerId !== config.providerId) return null;
  return isTitleGenerationCandidate(model) ? model : null;
}
