import type { CompactionConfig } from '@/settings/domain/settings.ts';
import { isLocalAdapter } from '../domain/local-model.ts';
import { modelKind } from '../domain/registry.ts';
import type { ModelRegistry } from '../ports/model-registry.ts';
import { isTitleGenerationCandidate } from './title-generation-config.ts';

export async function validateCompactionSummaryConfig(
  registry: Pick<ModelRegistry, 'getProvider' | 'getModel'>,
  config: CompactionConfig,
): Promise<string | null> {
  if (config.providerId === null || config.modelId === null) {
    return config.providerId === null && config.modelId === null
      ? null
      : 'Select both a provider and a model, or clear both.';
  }

  const provider = await registry.getProvider(config.providerId);
  if (provider === null) return 'The selected provider no longer exists.';
  if (provider.status !== 'active') return 'The selected provider is not active.';
  if (isLocalAdapter(provider.adapter)) {
    return 'The selected provider runs in the browser and cannot summarize conversations.';
  }

  const model = await registry.getModel(config.modelId);
  if (model === null) return 'The selected model no longer exists.';
  if (model.providerId !== config.providerId) {
    return 'The selected model does not belong to the selected provider.';
  }
  if (model.status !== 'active') return 'The selected model is not active.';
  if (modelKind(model) === 'image') return 'Image models cannot summarize conversations.';
  if (!isTitleGenerationCandidate(model)) {
    return 'The selected model cannot summarize conversations.';
  }
  return null;
}
