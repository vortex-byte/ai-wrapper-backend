import { Hono } from 'hono';
import type { AuthService } from '@/auth/application/auth-service.ts';
import type { Config } from '@/config/index.ts';
import { AppError } from '@/errors.ts';
import { ok } from '@/http/envelope.ts';
import { requireAuth } from '@/http/middleware/require-auth.ts';
import { requireCsrf } from '@/http/middleware/require-csrf.ts';
import { requirePasswordChanged } from '@/http/middleware/require-password-changed.ts';
import { requireSuperAdmin } from '@/http/middleware/require-role.ts';
import { clientIp, requestMeta } from '@/http/request-meta.ts';
import type { AppEnv } from '@/http/types.ts';
import { parseJsonBody } from '@/http/validate.ts';
import type { ModelRegistry } from '@/providers/ports/model-registry.ts';
import type { RegistryRepository } from '@/providers/ports/registry-repository.ts';
import { validateImageGenerationConfig } from '@/providers/application/image-generation-config.ts';
import { validateCompactionSummaryConfig } from '@/providers/application/compaction-summary-config.ts';
import {
  listTitleGenerationOptions,
} from '@/providers/application/title-generation-config.ts';
import {
  syncImageModelCatalog,
  type SyncImageModelDeps,
} from '@/providers/application/image-model-sync.ts';
import type { Clock, IdGenerator } from '@/clock/index.ts';
import type { SettingsService } from '../application/settings-service.ts';
import {
  DEFAULT_SETTINGS,
  KNOWN_SETTINGS,
  type AttachmentsConfig,
  type CompactionConfig,
  type ImageGenerationConfig,
  type SecurityConfig,
  type TitleGenerationConfig,
} from '../domain/settings.ts';
import { UpdatePlatformSettingsBodySchema } from './schemas.ts';

export interface SettingsRoutesDeps {
  readonly settings: SettingsService;
  readonly auth: AuthService;
  readonly config: Config;
  readonly registry: ModelRegistry;
  readonly registryRepository: RegistryRepository;
  readonly clock: Clock;
  readonly idGen: IdGenerator;
}

export function settingsRoutes(deps: SettingsRoutesDeps): Hono<AppEnv> {
  const { settings, auth, config } = deps;
  const sync: SyncImageModelDeps = {
    registry: deps.registry,
    repository: deps.registryRepository,
    clock: deps.clock,
    idGen: deps.idGen,
  };
  const routes = new Hono<AppEnv>();

  routes.use('*', requireCsrf(config));
  routes.use('*', requireAuth(auth, config));
  routes.use('*', requirePasswordChanged());
  routes.use('*', requireSuperAdmin());

  routes.get('/settings', async (c) => {
    const data = await buildSettingsView(settings, deps.registry);
    return c.json(ok(data));
  });

  routes.patch('/settings', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const body = await parseJsonBody(c, UpdatePlatformSettingsBodySchema);
    const meta = requestMeta(c, clientIp(c, config));

    if (body.compaction !== undefined) {
      const problem = await validateCompactionSummaryConfig(deps.registry, body.compaction);
      if (problem !== null) {
        throw new AppError('invalid_request', problem);
      }
    }

    if (body.systemPrompt !== undefined) {
      await settings.set({
        key: KNOWN_SETTINGS.systemPrompt,
        value: body.systemPrompt,
        actorUserId: caller.user.id,
        meta,
      });
    }

    if (body.quotaTimezone !== undefined) {
      await settings.set({
        key: KNOWN_SETTINGS.quotaTimezone,
        value: body.quotaTimezone,
        actorUserId: caller.user.id,
        meta,
      });
    }

    if (body.attachments !== undefined) {
      await settings.set({
        key: KNOWN_SETTINGS.attachments,
        value: body.attachments,
        actorUserId: caller.user.id,
        meta,
      });
    }

    if (body.security !== undefined) {
      await settings.set({
        key: KNOWN_SETTINGS.security,
        value: body.security,
        actorUserId: caller.user.id,
        meta,
      });
    }

    if (body.imageGeneration !== undefined) {
      const problem = validateImageGenerationConfig(body.imageGeneration);
      if (problem !== null) {
        throw new AppError('invalid_request', problem);
      }
      await settings.set({
        key: KNOWN_SETTINGS.imageGeneration,
        value: body.imageGeneration,
        actorUserId: caller.user.id,
        meta,
      });
      await syncImageModelCatalog(sync, body.imageGeneration);
    }

    if (body.titleGeneration !== undefined) {
      await settings.set({
        key: KNOWN_SETTINGS.titleGeneration,
        value: body.titleGeneration,
        actorUserId: caller.user.id,
        meta,
      });
    }

    if (body.compaction !== undefined) {
      await settings.set({
        key: KNOWN_SETTINGS.compaction,
        value: body.compaction,
        actorUserId: caller.user.id,
        meta,
      });
    }

    const data = await buildSettingsView(settings, deps.registry);
    return c.json(ok(data, 'Platform settings updated.'));
  });

  return routes;
}

async function buildSettingsView(settings: SettingsService, registry: ModelRegistry) {
  const [
    systemPromptSetting,
    quotaTimezoneSetting,
    attachmentsSetting,
    securitySetting,
    imageGenerationSetting,
    titleGenerationSetting,
    compactionSetting,
  ] = await Promise.all([
    settings.get<string>(KNOWN_SETTINGS.systemPrompt),
    settings.get<string>(KNOWN_SETTINGS.quotaTimezone),
    settings.get<AttachmentsConfig>(KNOWN_SETTINGS.attachments),
    settings.get<SecurityConfig>(KNOWN_SETTINGS.security),
    settings.get<ImageGenerationConfig>(KNOWN_SETTINGS.imageGeneration),
    settings.get<TitleGenerationConfig>(KNOWN_SETTINGS.titleGeneration),
    settings.get<CompactionConfig>(KNOWN_SETTINGS.compaction),
  ]);

  const titleGenerationOptions = await listTitleGenerationOptions(registry);

  return {
    systemPrompt: {
      value: systemPromptSetting?.value ?? DEFAULT_SETTINGS.systemPrompt,
      version: systemPromptSetting?.version ?? 0,
      updatedAt: systemPromptSetting?.updatedAt.toISOString() ?? null,
      updatedBy: systemPromptSetting?.updatedBy ?? null,
    },
    quotaTimezone: {
      value: quotaTimezoneSetting?.value ?? DEFAULT_SETTINGS.quotaTimezone,
      version: quotaTimezoneSetting?.version ?? 0,
      updatedAt: quotaTimezoneSetting?.updatedAt.toISOString() ?? null,
      updatedBy: quotaTimezoneSetting?.updatedBy ?? null,
    },
    attachments: {
      value: attachmentsSetting?.value ?? DEFAULT_SETTINGS.attachments,
      version: attachmentsSetting?.version ?? 0,
      updatedAt: attachmentsSetting?.updatedAt.toISOString() ?? null,
      updatedBy: attachmentsSetting?.updatedBy ?? null,
    },
    security: {
      value: securitySetting?.value ?? DEFAULT_SETTINGS.security,
      version: securitySetting?.version ?? 0,
      updatedAt: securitySetting?.updatedAt.toISOString() ?? null,
      updatedBy: securitySetting?.updatedBy ?? null,
    },
    imageGeneration: {
      value: imageGenerationSetting?.value ?? DEFAULT_SETTINGS.imageGeneration,
      version: imageGenerationSetting?.version ?? 0,
      updatedAt: imageGenerationSetting?.updatedAt.toISOString() ?? null,
      updatedBy: imageGenerationSetting?.updatedBy ?? null,
    },
    titleGeneration: {
      value: titleGenerationSetting?.value ?? DEFAULT_SETTINGS.titleGeneration,
      providers: titleGenerationOptions.providers,
      models: titleGenerationOptions.models,
      version: titleGenerationSetting?.version ?? 0,
      updatedAt: titleGenerationSetting?.updatedAt.toISOString() ?? null,
      updatedBy: titleGenerationSetting?.updatedBy ?? null,
    },
    compaction: {
      value: compactionSetting?.value ?? DEFAULT_SETTINGS.compaction,
      providers: titleGenerationOptions.providers,
      models: titleGenerationOptions.models,
      version: compactionSetting?.version ?? 0,
      updatedAt: compactionSetting?.updatedAt.toISOString() ?? null,
      updatedBy: compactionSetting?.updatedBy ?? null,
    },
  };
}
