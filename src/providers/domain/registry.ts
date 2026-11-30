import type { ModelCapabilities } from './capabilities.ts';

export type ProviderStatus = 'active' | 'disabled';
export type ModelStatus = 'active' | 'disabled';

export interface ProviderRecord {
  readonly id: string;
  readonly key: string;
  readonly displayName: string;
  readonly adapter: string;
  readonly baseUrl: string | null;
  readonly secretRef: string;
  readonly status: ProviderStatus;
  readonly config: Readonly<Record<string, unknown>>;
  readonly configVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ModelRecord {
  readonly id: string;
  readonly providerId: string;
  readonly providerKey: string;
  readonly providerDisplayName: string;
  readonly providerStatus: ProviderStatus;
  readonly providerAdapter: string;
  readonly apiModelId: string;
  readonly displayName: string;
  readonly description: string | null;
  readonly status: ModelStatus;
  /** Hidden models work in existing conversations but cannot start a new one. */
  readonly visible: boolean;
  readonly capabilities: ModelCapabilities;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly defaultMaxOutputTokens: number;
  readonly quotaWeight: number;
  readonly config: Readonly<Record<string, unknown>>;
  readonly sortOrder: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function usableForNewConversation(
  model: Pick<ModelRecord, 'status' | 'visible'>,
): boolean {
  return model.status === 'active' && model.visible;
}

export function sendableInExistingConversation(model: Pick<ModelRecord, 'status'>): boolean {
  return model.status === 'active';
}

export type ModelKind = 'chat' | 'image';

export function modelKind(model: Pick<ModelRecord, 'config'>): ModelKind {
  return model.config['kind'] === 'image' ? 'image' : 'chat';
}

export function visibleInModelPicker(
  model: Pick<ModelRecord, 'status' | 'visible'>,
): boolean {
  return model.status === 'active' && model.visible;
}

export function providerEnabled(provider: Pick<ProviderRecord, 'status'>): boolean {
  return provider.status === 'active';
}
