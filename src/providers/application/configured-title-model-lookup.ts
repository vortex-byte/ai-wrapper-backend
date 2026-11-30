import { KNOWN_SETTINGS, type TitleGenerationConfig } from '@/settings/domain/settings.ts';
import type { SettingsService } from '@/settings/application/settings-service.ts';
import type { TransactionContext } from '@/db/tx.ts';

export type TitleGenerationTargetKind = 'provider' | 'model';

export interface TitleGenerationTarget {
  readonly kind: TitleGenerationTargetKind;
  readonly id: string;
}

export function createTitleGenerationUsageLookup(
  settings: SettingsService,
): (target: TitleGenerationTarget, tx?: TransactionContext) => Promise<string | null> {
  return async (target, tx) => {
    const setting = await settings.get<TitleGenerationConfig>(KNOWN_SETTINGS.titleGeneration, tx);
    const config = setting?.value;
    if (config === undefined) return null;
    if (config.providerId === null || config.modelId === null) return null;

    const used =
      target.kind === 'provider'
        ? target.id === config.providerId
        : target.id === config.modelId;
    return used ? 'conversation title generation' : null;
  };
}
