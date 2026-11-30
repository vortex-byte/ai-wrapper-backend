import { z } from 'zod';
import type { AuditLogRepository } from '@/audit/ports/audit-log-repository.ts';
import { AUDIT_ACTIONS } from '@/audit/actions.ts';
import type { Clock, IdGenerator } from '@/clock/index.ts';
import { withTransaction } from '@/db/index.ts';
import type { TransactionContext } from '@/db/tx.ts';
import { KNOWN_SETTINGS } from '@/settings/domain/settings.ts';
import { AppError, isUniqueViolation } from '@/errors.ts';
import type { RequestMeta } from '@/request-context.ts';
import { parseCapabilities } from '../domain/capabilities-schema.ts';
import { validateCapabilitiesForDialect } from '../domain/dialect.ts';
import type { ProviderDialect } from '../domain/dialect.ts';
import type {
  ModelCapabilities,
  PartialModelCapabilities,
  PartialReasoningCapability,
  ProviderRuntimeConfig,
  ReasoningCapability,
} from '../domain/capabilities.ts';
import { modelKind } from '../domain/registry.ts';
import type { TitleGenerationTarget } from './configured-title-model-lookup.ts';
import {
  isLocalAdapter,
  LOCAL_PROVIDER_SECRET_REF,
  LocalModelInfoSchema,
  validateLocalCapabilities,
} from '../domain/local-model.ts';
import type {
  ModelRecord,
  ModelStatus,
  ProviderRecord,
  ProviderStatus,
} from '../domain/registry.ts';
import type { ModelRegistry } from '../ports/model-registry.ts';
import type { ProviderAdapter, ProviderModelInfo } from '../ports/provider-adapter.ts';
import type { ProviderRegistry } from '../ports/provider-registry.ts';
import type { ModelPrice, ListModelsQuery, ListModelsResult, RegistryRepository } from '../ports/registry-repository.ts';
import type { SecretResolver } from '../ports/secret-resolver.ts';

/** Admin service for managing providers, models, pricing, and health checks. */

export interface RegistryAdminDeps {
  readonly repository: RegistryRepository;
  readonly registry: ModelRegistry;
  readonly adapters: ProviderRegistry;
  readonly secrets: SecretResolver;
  readonly audit: AuditLogRepository;
  readonly clock: Clock;
  readonly idGen: IdGenerator;
  readonly configuredImageModel: (model: ModelRecord) => Promise<string | null>;
  readonly titleGenerationUsage: (target: TitleGenerationTarget, tx?: TransactionContext) => Promise<string | null>;
}

export interface CreateProviderInput {
  readonly key: string;
  readonly displayName: string;
  readonly adapter: string;
  readonly baseUrl?: string | null;
  /** Optional for browser-executed providers, which hold no credential. */
  readonly secretRef?: string;
  readonly status?: ProviderStatus;
  readonly config?: Record<string, unknown>;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface UpdateProviderInput {
  readonly id: string;
  readonly displayName?: string;
  readonly baseUrl?: string | null;
  readonly secretRef?: string;
  readonly status?: ProviderStatus;
  readonly config?: Record<string, unknown>;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface DeleteProviderInput {
  readonly id: string;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface CreateModelInput {
  readonly providerId: string;
  readonly apiModelId: string;
  readonly displayName: string;
  readonly description?: string | null;
  readonly status?: ModelStatus;
  readonly visible?: boolean;
  readonly capabilities: ModelCapabilities;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly defaultMaxOutputTokens?: number;
  readonly quotaWeight?: number;
  readonly config?: Record<string, unknown>;
  readonly sortOrder?: number;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface UpdateModelInput {
  readonly id: string;
  readonly displayName?: string;
  readonly description?: string | null;
  readonly status?: ModelStatus;
  readonly visible?: boolean;
  readonly capabilities?: PartialModelCapabilities;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly defaultMaxOutputTokens?: number;
  readonly quotaWeight?: number;
  readonly config?: Record<string, unknown>;
  readonly sortOrder?: number;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface DeleteModelInput {
  readonly id: string;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface SetPriceInput {
  readonly modelId: string;
  readonly effectiveFrom: Date;
  readonly inputMicrosPerMtok: number;
  readonly outputMicrosPerMtok: number;
  readonly cachedInputMicrosPerMtok?: number | null;
  readonly currency?: string;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface ProviderHealth {
  readonly providerId: string;
  readonly key: string;
  readonly status: 'healthy' | 'unhealthy' | 'unknown';
  readonly lastCheckAt: Date | null;
  readonly latencyMs: number | null;
  readonly detail: string | null;
}

export interface RegistryAdminService {
  listProviders(): Promise<readonly ProviderRecord[]>;
  providerDialect(provider: ProviderRecord): ProviderDialect;
  listModels(query: ListModelsQuery): Promise<ListModelsResult>;
  listPrices(modelId: string): Promise<readonly ModelPrice[]>;
  createProvider(input: CreateProviderInput): Promise<ProviderRecord>;
  updateProvider(input: UpdateProviderInput): Promise<ProviderRecord>;
  deleteProvider(input: DeleteProviderInput): Promise<void>;
  createModel(input: CreateModelInput): Promise<ModelRecord>;
  updateModel(input: UpdateModelInput): Promise<ModelRecord>;
  deleteModel(input: DeleteModelInput): Promise<void>;
  setPrice(input: SetPriceInput): Promise<ModelPrice>;
  testProvider(id: string): Promise<{ ok: boolean; latencyMs: number; detail: string }>;
  listProviderModels(id: string): Promise<readonly ProviderModelInfo[]>;
  healthSnapshot(): Promise<readonly ProviderHealth[]>;
}

const DEFAULT_PROVIDER_CONFIG: Record<string, unknown> = {};

export function createRegistryAdminService(deps: RegistryAdminDeps): RegistryAdminService {
  async function protectTitleConfiguration(target: TitleGenerationTarget, tx: TransactionContext): Promise<void> {
    await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [KNOWN_SETTINGS.titleGeneration]);
    const usage = await deps.titleGenerationUsage(target, tx);
    if (usage !== null) {
      throw new AppError('conflict', `This ${target.kind} cannot be disabled or deleted: it is used for ${usage}.`);
    }
  }
  const lastHealth = new Map<
    string,
    { at: Date; ok: boolean; latencyMs: number; detail: string | null }
  >();

  function requireAdapter(adapter: string): void {
    if (!deps.adapters.has(adapter)) {
      throw new AppError('invalid_request', `Unknown adapter "${adapter}".`, {
        details: { fields: [{ field: 'adapter', message: 'No such adapter is registered.' }] },
      });
    }
  }

  function dialectFor(provider: ProviderRecord) {
    return deps.adapters.dialect({
      adapter: provider.adapter,
      ...(provider.baseUrl !== null ? { baseUrl: provider.baseUrl } : {}),
      config: provider.config,
    });
  }

  function assertDialectCapabilities(
    provider: ProviderRecord,
    capabilities: Parameters<typeof validateCapabilitiesForDialect>[0],
  ): void {
    const violations = validateCapabilitiesForDialect(capabilities, dialectFor(provider));
    if (violations.length === 0) return;
    throw new AppError('invalid_request', violations[0]?.message ?? 'Invalid capabilities.', {
      details: {
        fields: violations.map((violation) => ({
          field: violation.field,
          message: violation.message,
        })),
      },
    });
  }

  function assertOutputTokenBounds(input: {
    maxOutputTokens: number;
    defaultMaxOutputTokens: number;
  }): void {
    if (input.defaultMaxOutputTokens > input.maxOutputTokens) {
      throw new AppError(
        'invalid_request',
        'defaultMaxOutputTokens must not exceed maxOutputTokens.',
      );
    }
  }

  /** Browser-executed providers hold no credential and never talk to a remote endpoint. */
  function assertLocalProviderShape(input: {
    readonly baseUrl?: string | null | undefined;
    readonly secretRef?: string | undefined;
    readonly config?: Record<string, unknown> | undefined;
  }): void {
    if (input.baseUrl !== undefined && input.baseUrl !== null && input.baseUrl !== '') {
      throw new AppError('invalid_request', 'A local provider has no base URL.', {
        details: { fields: [{ field: 'baseUrl', message: 'Local providers have no base URL.' }] },
      });
    }
    if (input.secretRef !== undefined) {
      throw new AppError(
        'invalid_request',
        'A local provider holds no credential.',
        {
          details: {
            fields: [{ field: 'secretRef', message: 'Not supported for local providers.' }],
          },
        },
      );
    }
    if (input.config?.['dialect'] !== undefined) {
      throw new AppError(
        'invalid_request',
        'A local provider has no provider dialect.',
        { details: { fields: [{ field: 'config.dialect', message: 'Not supported for local providers.' }] } },
      );
    }
  }

  /** Local models must declare their runtime metadata and stay text-only. */
  function assertLocalModelShape(input: {
    readonly apiModelId: string;
    readonly capabilities: ModelCapabilities;
    readonly config: Record<string, unknown> | undefined;
  }): void {
    const raw = input.config?.['local'];
    const parsed = LocalModelInfoSchema.safeParse(raw);
    if (!parsed.success) {
      throw new AppError(
        'invalid_request',
        'A local model needs a valid config.local block.',
        {
          details: {
            fields: parsed.success
              ? []
              : parsed.error.issues.map((issue) => ({
                  field: `config.local${issue.path.length > 0 ? `.${issue.path.join('.')}` : ''}`,
                  message: issue.message,
                })),
          },
        },
      );
    }
    if (parsed.data.webllmModelId !== input.apiModelId) {
      throw new AppError(
        'invalid_request',
        'config.local.webllmModelId must match the model API id.',
        {
          details: {
            fields: [
              {
                field: 'config.local.webllmModelId',
                message: `Must equal the model API id "${input.apiModelId}".`,
              },
            ],
          },
        },
      );
    }
    const violations = validateLocalCapabilities(input.capabilities);
    if (violations.length > 0) {
      throw new AppError('invalid_request', 'A local model must be text-only.', {
        details: {
          fields: violations.map((violation) => ({
            field: 'capabilities',
            message: violation,
          })),
        },
      });
    }
  }

  /** A `config.local` block on a server model would silently change where inference runs. */
  function assertNoLocalConfigOnServerModel(config: Record<string, unknown> | undefined): void {
    if (config?.['local'] === undefined) return;
    throw new AppError(
      'invalid_request',
      'Only local providers may carry a config.local block.',
      {
        details: {
          fields: [
            { field: 'config.local', message: 'This model runs on the server.' },
          ],
        },
      },
    );
  }

  /** `null` clears the capability, omission keeps it, an object replaces what it sets. */
  function mergeReasoningCapability(
    current: ReasoningCapability | undefined,
    patch: PartialReasoningCapability | null | undefined,
  ): ReasoningCapability | undefined {
    if (patch === undefined) return current;
    if (patch === null) return undefined;

    const availableEfforts = patch.availableEfforts ?? current?.availableEfforts;
    const defaultEffort = patch.defaultEffort ?? current?.defaultEffort;
    if (availableEfforts === undefined || defaultEffort === undefined) {
      throw new AppError(
        'invalid_request',
        'Reasoning capabilities require availableEfforts and defaultEffort.',
      );
    }
    if (!availableEfforts.includes(defaultEffort)) {
      throw new AppError('invalid_request', 'defaultEffort must be one of availableEfforts.', {
        details: {
          fields: [
            {
              field: 'capabilities.reasoning.defaultEffort',
              message: 'Pick a default from the available efforts.',
            },
          ],
        },
      });
    }
    return { availableEfforts: [...availableEfforts], defaultEffort };
  }

  return {
    async listProviders() {
      return deps.repository.findAllProviders();
    },

    providerDialect(provider) {
      return dialectFor(provider);
    },

    async listModels(query) {
      return deps.repository.findModels(query);
    },

    async listPrices(modelId) {
      const model = await deps.repository.findModelById(modelId);
      if (!model) throw new AppError('not_found', 'Model not found.');
      return deps.repository.listPrices(modelId);
    },

    async createProvider(input) {
      requireAdapter(input.adapter);
      const existing = await deps.repository.findProviderByKey(input.key);
      if (existing) {
        throw new AppError('conflict', 'A provider with this key already exists.');
      }
      const isLocal = isLocalAdapter(input.adapter);
      if (isLocal) {
        assertLocalProviderShape(input);
      }
      const id = deps.idGen.uuidv7();
      const config = input.config ?? DEFAULT_PROVIDER_CONFIG;
      const createdAt = deps.clock.now();

      const provider = await withTransaction(async (tx) => {
        let created: ProviderRecord;
        try {
          created = await deps.repository.createProvider(
            {
              id,
              key: input.key,
              displayName: input.displayName,
              adapter: input.adapter,
              baseUrl: input.baseUrl ?? null,
              secretRef: input.secretRef ?? LOCAL_PROVIDER_SECRET_REF,
              status: input.status ?? 'active',
              config,
            },
            tx,
          );
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new AppError('conflict', 'A provider with this key already exists.', {
              cause: error,
            });
          }
          throw error;
        }
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.providerCreate,
            targetType: 'provider',
            targetId: created.id,
            after: publicProvider(created),
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
        return created;
      });

      void createdAt;
      deps.registry.invalidate();
      return provider;
    },

    async updateProvider(input) {
      const existing = await deps.repository.findProviderById(input.id);
      if (!existing) throw new AppError('not_found', 'Provider not found.');

      if (isLocalAdapter(existing.adapter)) {
        assertLocalProviderShape(input);
      }

      const prospective: ProviderRecord = {
        ...existing,
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
        ...(input.secretRef !== undefined ? { secretRef: input.secretRef } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.config !== undefined ? { config: input.config } : {}),
      };
      if (input.config !== undefined || input.baseUrl !== undefined) {
        const models = (await deps.repository.findAllModels()).filter(
          (model) => model.providerId === existing.id,
        );
        for (const model of models) {
          assertDialectCapabilities(prospective, model.capabilities);
        }
      }

      const updated = await withTransaction(async (tx) => {
        if (input.status === 'disabled') await protectTitleConfiguration({ kind: 'provider', id: input.id }, tx);
        const result = await deps.repository.updateProvider(
          {
            id: input.id,
            ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
            ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
            ...(input.secretRef !== undefined ? { secretRef: input.secretRef } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.config !== undefined ? { config: input.config } : {}),
          },
          tx,
        );
        if (!result) throw new AppError('not_found', 'Provider not found.');
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.providerUpdate,
            targetType: 'provider',
            targetId: result.id,
            before: publicProvider(existing),
            after: publicProvider(result),
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
        return result;
      });

      deps.registry.invalidate();
      return updated;
    },

    async deleteProvider(input) {
      const existing = await deps.repository.findProviderById(input.id);
      if (!existing) throw new AppError('not_found', 'Provider not found.');

      const modelCount = await deps.repository.countModelsByProviderId(existing.id);
      if (modelCount > 0) {
        throw new AppError(
          'conflict',
          `Provider cannot be deleted: it is still referenced by ${modelCount} model(s). Reassign or delete them first.`,
        );
      }

      await withTransaction(async (tx) => {
        await protectTitleConfiguration({ kind: 'provider', id: existing.id }, tx);
        const removed = await deps.repository.deleteProvider(existing.id, tx);
        if (!removed) throw new AppError('not_found', 'Provider not found.');
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.providerDelete,
            targetType: 'provider',
            targetId: existing.id,
            before: publicProvider(existing),
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
      });

      lastHealth.delete(existing.id);
      deps.registry.invalidate();
    },

    async createModel(input) {
      const provider = await deps.repository.findProviderById(input.providerId);
      if (!provider) {
        throw new AppError('invalid_request', 'Provider not found.', {
          details: { fields: [{ field: 'providerId', message: 'No such provider.' }] },
        });
      }
      const capabilities = input.capabilities;
      assertDialectCapabilities(provider, capabilities);
      const contextWindow = input.contextWindow ?? capabilities.contextWindow;
      const maxOutputTokens = input.maxOutputTokens ?? capabilities.maxOutputTokens;
      const defaultMaxOutputTokens = input.defaultMaxOutputTokens ?? capabilities.maxOutputTokens;
      assertOutputTokenBounds({ maxOutputTokens, defaultMaxOutputTokens });

      const isLocal = isLocalAdapter(provider.adapter);
      if (isLocal) {
        assertLocalModelShape({
          apiModelId: input.apiModelId,
          capabilities,
          config: input.config,
        });
      } else {
        assertNoLocalConfigOnServerModel(input.config);
      }

      const existing = await deps.repository.findModelByProviderAndApiId(
        input.providerId,
        input.apiModelId,
      );
      if (existing) {
        throw new AppError('conflict', 'This provider already has a model with that API id.');
      }

      const id = deps.idGen.uuidv7();
      const model = await withTransaction(async (tx) => {
        let created: ModelRecord;
        try {
          created = await deps.repository.createModel(
            {
              id,
              providerId: input.providerId,
              apiModelId: input.apiModelId,
              displayName: input.displayName,
              description: input.description ?? null,
              status: input.status ?? 'disabled',
              visible: input.visible ?? true,
              capabilities,
              contextWindow,
              maxOutputTokens,
              defaultMaxOutputTokens,
              quotaWeight: isLocal ? 1 : (input.quotaWeight ?? 1),
              config: input.config ?? {},
              sortOrder: input.sortOrder ?? 0,
            },
            tx,
          );
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new AppError(
              'conflict',
              'A model with this key or provider/api id already exists.',
              {
                cause: error,
              },
            );
          }
          throw error;
        }
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.modelCreate,
            targetType: 'model',
            targetId: created.id,
            after: publicModel(created),
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
        return created;
      });

      deps.registry.invalidate();
      return model;
    },

    async updateModel(input) {
      const existing = await deps.repository.findModelById(input.id);
      if (!existing) throw new AppError('not_found', 'Model not found.');

      if (input.status === 'disabled' && existing.status !== 'disabled') {
        const configuredBy = await deps.configuredImageModel(existing);
        if (configuredBy !== null) {
          throw new AppError(
            'conflict',
            `Model cannot be disabled: it renders images for ${configuredBy}.`,
          );
        }
      }

      if (modelKind(existing) === 'image') {
        const patch = input.capabilities?.imageGeneration;
        if (patch === null || (patch !== undefined && patch.mode !== 'tool')) {
          throw new AppError(
            'invalid_request',
            'An image model must keep image generation enabled; it is what renders the turn.',
          );
        }
      }

      if (input.maxOutputTokens !== undefined || input.defaultMaxOutputTokens !== undefined) {
        const maxOutputTokens = input.maxOutputTokens ?? existing.maxOutputTokens;
        const defaultMaxOutputTokens =
          input.defaultMaxOutputTokens ?? existing.defaultMaxOutputTokens;
        assertOutputTokenBounds({ maxOutputTokens, defaultMaxOutputTokens });
      }

      const mergedCapabilities: ModelCapabilities | undefined =
        input.capabilities !== undefined ||
        input.contextWindow !== undefined ||
        input.maxOutputTokens !== undefined
          ? (() => {
              const {
                reasoning: reasoningPatch,
                compaction: compactionPatch,
                imageGeneration: imageGenerationPatch,
                maxImagesPerRequest: maxImagesPatch,
                ...capabilityPatch
              } = input.capabilities ?? {};
              const {
                reasoning: _existingReasoning,
                compaction: _existingCompaction,
                imageGeneration: _existingImageGeneration,
                maxImagesPerRequest: existingMaxImages,
                ...existingCapabilities
              } = existing.capabilities;
              const reasoning = mergeReasoningCapability(
                existing.capabilities.reasoning,
                reasoningPatch,
              );
              const compaction =
                compactionPatch === null
                  ? undefined
                  : (compactionPatch ?? existing.capabilities.compaction);
              const imageGeneration =
                imageGenerationPatch === null
                  ? null
                  : (imageGenerationPatch ?? existing.capabilities.imageGeneration ?? null);

              const contextWindow =
                input.contextWindow ??
                input.capabilities?.contextWindow ??
                existing.capabilities.contextWindow;
              const maxOutputTokens =
                input.maxOutputTokens ??
                input.capabilities?.maxOutputTokens ??
                existing.capabilities.maxOutputTokens;

              const vision = capabilityPatch.vision ?? existingCapabilities.vision;
              const hasImageGen = imageGeneration !== null && imageGeneration !== undefined;

              let maxImagesPerRequest: number | undefined;
              if (maxImagesPatch === null) {
                maxImagesPerRequest = undefined;
              } else if (maxImagesPatch !== undefined) {
                maxImagesPerRequest = maxImagesPatch;
              } else if (!vision && !hasImageGen) {
                maxImagesPerRequest = undefined;
              } else {
                maxImagesPerRequest = existingMaxImages;
              }

              const merged = {
                ...existingCapabilities,
                ...capabilityPatch,
                documents: {
                  ...existing.capabilities.documents,
                  ...(input.capabilities?.documents ?? {}),
                },
                contextWindow,
                maxOutputTokens,
                imageGeneration,
                ...(compaction !== undefined ? { compaction } : {}),
                ...(reasoning !== undefined ? { reasoning } : {}),
                ...(maxImagesPerRequest !== undefined ? { maxImagesPerRequest } : {}),
              };

              try {
                return parseCapabilities(merged, { contextWindow, maxOutputTokens });
              } catch (err) {
                if (err instanceof z.ZodError) {
                  throw new AppError(
                    'invalid_request',
                    err.issues[0]?.message ?? 'Invalid capabilities.',
                  );
                }
                throw err;
              }
            })()
          : undefined;

      if (mergedCapabilities !== undefined) {
        const provider = await deps.repository.findProviderById(existing.providerId);
        if (provider !== null) assertDialectCapabilities(provider, mergedCapabilities);
      }

      const modelProvider = await deps.repository.findProviderById(existing.providerId);
      const effectiveCapabilities = mergedCapabilities ?? existing.capabilities;
      const effectiveConfig = input.config ?? existing.config;
      const isLocal = modelProvider !== null && isLocalAdapter(modelProvider.adapter);
      if (isLocal) {
        assertLocalModelShape({
          apiModelId: existing.apiModelId,
          capabilities: effectiveCapabilities,
          config: effectiveConfig,
        });
      } else {
        assertNoLocalConfigOnServerModel(effectiveConfig);
      }

      const updated = await withTransaction(async (tx) => {
        if (input.status === 'disabled' || input.config?.kind === 'image') {
          await protectTitleConfiguration({ kind: 'model', id: input.id }, tx);
        }
        const result = await deps.repository.updateModel(
          {
            id: input.id,
            ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.visible !== undefined ? { visible: input.visible } : {}),
            ...(mergedCapabilities !== undefined ? { capabilities: mergedCapabilities } : {}),
            ...(input.contextWindow !== undefined ? { contextWindow: input.contextWindow } : {}),
            ...(input.maxOutputTokens !== undefined
              ? { maxOutputTokens: input.maxOutputTokens }
              : {}),
            ...(input.defaultMaxOutputTokens !== undefined
              ? { defaultMaxOutputTokens: input.defaultMaxOutputTokens }
              : {}),
            ...(isLocal
              ? { quotaWeight: 1 }
              : input.quotaWeight !== undefined
                ? { quotaWeight: input.quotaWeight }
                : {}),
            ...(input.config !== undefined ? { config: input.config } : {}),
            ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
          },
          tx,
        );
        if (!result) throw new AppError('not_found', 'Model not found.');
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.modelUpdate,
            targetType: 'model',
            targetId: result.id,
            before: publicModel(existing),
            after: publicModel(result),
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
        return result;
      });

      deps.registry.invalidate();
      return updated;
    },

    async deleteModel(input) {
      const existing = await deps.repository.findModelById(input.id);
      if (!existing) throw new AppError('not_found', 'Model not found.');

      const configuredBy = await deps.configuredImageModel(existing);
      if (configuredBy !== null) {
        throw new AppError(
          'conflict',
          `Model cannot be deleted: it renders images for ${configuredBy}.`,
        );
      }

      const references = await deps.repository.countModelReferences(existing.id);
      if (references > 0) {
        throw new AppError(
          'conflict',
          'Model cannot be deleted: it is still referenced by existing conversations or generations. Disable it instead.',
        );
      }

      await withTransaction(async (tx) => {
        await protectTitleConfiguration({ kind: 'model', id: existing.id }, tx);
        const removed = await deps.repository.deleteModel(existing.id, tx);
        if (!removed) throw new AppError('not_found', 'Model not found.');
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.modelDelete,
            targetType: 'model',
            targetId: existing.id,
            before: publicModel(existing),
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
      });

      deps.registry.invalidate();
    },

    async setPrice(input) {
      const model = await deps.repository.findModelById(input.modelId);
      if (!model) throw new AppError('not_found', 'Model not found.');
      const id = deps.idGen.uuidv7();

      return withTransaction(async (tx) => {
        const price = await deps.repository.upsertPrice(
          {
            id,
            modelId: input.modelId,
            effectiveFrom: input.effectiveFrom,
            inputMicrosPerMtok: input.inputMicrosPerMtok,
            outputMicrosPerMtok: input.outputMicrosPerMtok,
            cachedInputMicrosPerMtok: input.cachedInputMicrosPerMtok ?? null,
            currency: input.currency ?? 'USD',
          },
          tx,
        );
        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.modelPriceSet,
            targetType: 'model',
            targetId: input.modelId,
            after: {
              effectiveFrom: price.effectiveFrom.toISOString(),
              inputMicrosPerMtok: price.inputMicrosPerMtok,
              outputMicrosPerMtok: price.outputMicrosPerMtok,
              cachedInputMicrosPerMtok: price.cachedInputMicrosPerMtok,
              currency: price.currency,
            },
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );
        return price;
      });
    },

    async listProviderModels(id) {
      const provider = await deps.repository.findProviderById(id);
      if (!provider) throw new AppError('not_found', 'Provider not found.');
      const adapter = deps.adapters.get(provider.adapter);
      if (!adapter) {
        throw new AppError('invalid_request', `Unknown adapter "${provider.adapter}".`);
      }
      const runtime = await resolveProviderRuntime(deps, provider);
      const timeoutMs =
        typeof provider.config['connectTimeoutMs'] === 'number'
          ? provider.config['connectTimeoutMs']
          : 15_000;
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        return await adapter.listModels({ provider: runtime, signal });
      } catch (error) {
        const detail = error instanceof Error ? error.message : 'unknown_error';
        if (detail === 'secret_not_configured') {
          throw new AppError(
            'invalid_request',
            `Secret "${provider.secretRef}" is not configured for this provider.`,
            { cause: error },
          );
        }
        if (detail === 'model_catalogue_unavailable') {
          throw new AppError(
            'invalid_request',
            `"${provider.displayName}" has no model catalogue endpoint; enter the model ID manually.`,
            { cause: error },
          );
        }
        throw new AppError(
          'provider_unavailable',
          `Could not list models from "${provider.displayName}": ${detail}`,
          { retryable: true, cause: error },
        );
      }
    },

    async testProvider(id) {
      const provider = await deps.repository.findProviderById(id);
      if (!provider) throw new AppError('not_found', 'Provider not found.');
      const adapter = deps.adapters.get(provider.adapter);
      if (!adapter) {
        throw new AppError('invalid_request', `Unknown adapter "${provider.adapter}".`);
      }
      const runtime = await resolveProviderRuntime(deps, provider);
      const timeoutMs =
        typeof provider.config['connectTimeoutMs'] === 'number'
          ? provider.config['connectTimeoutMs']
          : 15_000;
      const signal = AbortSignal.timeout(timeoutMs);
      const result = await healthCheckAdapter(adapter, runtime, signal);
      lastHealth.set(provider.id, {
        at: deps.clock.now(),
        ok: result.ok,
        latencyMs: result.latencyMs,
        detail: result.detail ?? null,
      });
      return { ok: result.ok, latencyMs: result.latencyMs, detail: result.detail ?? '' };
    },

    async healthSnapshot() {
      const providers = await deps.repository.findAllProviders();
      return providers.map((provider) => {
        const entry = lastHealth.get(provider.id);
        return {
          providerId: provider.id,
          key: provider.key,
          status:
            entry === undefined
              ? ('unknown' as const)
              : entry.ok
                ? ('healthy' as const)
                : ('unhealthy' as const),
          lastCheckAt: entry?.at ?? null,
          latencyMs: entry?.latencyMs ?? null,
          detail: entry?.detail ?? null,
        };
      });
    },
  };
}

async function firstModelIdForProvider(
  deps: RegistryAdminDeps,
  providerId: string,
): Promise<string | null> {
  const models = await deps.repository.findAllModels();
  return models.find((model) => model.providerId === providerId)?.id ?? null;
}

async function resolveProviderRuntime(
  deps: RegistryAdminDeps,
  provider: ProviderRecord,
): Promise<ProviderRuntimeConfig> {
  const resolved = await deps.registry.getRuntimeConfig(
    (await firstModelIdForProvider(deps, provider.id)) ?? '',
  );
  const secret = deps.secrets.resolve(provider.secretRef);
  const secrets: Record<string, string> =
    resolved?.runtime.provider.secrets ?? (secret !== null ? { apiKey: secret } : {});
  return (
    resolved?.runtime.provider ?? {
      providerId: provider.id,
      key: provider.key,
      adapter: provider.adapter,
      ...(provider.baseUrl !== null ? { baseUrl: provider.baseUrl } : {}),
      config: provider.config,
      secrets,
    }
  );
}

async function healthCheckAdapter(
  adapter: ProviderAdapter,
  provider: Parameters<ProviderAdapter['healthCheck']>[0]['provider'],
  signal: AbortSignal,
): Promise<{ ok: boolean; latencyMs: number; detail?: string }> {
  return adapter.healthCheck({ provider, signal });
}

/** Registry projections for audit rows — never includes any secret value (only `secretRef`). */
function publicProvider(provider: ProviderRecord): Record<string, unknown> {
  return {
    key: provider.key,
    displayName: provider.displayName,
    adapter: provider.adapter,
    baseUrl: provider.baseUrl,
    secretRef: provider.secretRef,
    status: provider.status,
    configVersion: provider.configVersion,
  };
}

function publicModel(model: ModelRecord): Record<string, unknown> {
  return {
    apiModelId: model.apiModelId,
    displayName: model.displayName,
    providerId: model.providerId,
    status: model.status,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    quotaWeight: model.quotaWeight,
  };
}
