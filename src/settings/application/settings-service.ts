import type { AuditLogRepository } from '@/audit/ports/audit-log-repository.ts';
import { AUDIT_ACTIONS } from '@/audit/actions.ts';
import { withTransaction } from '@/db/index.ts';
import type { RequestMeta } from '@/request-context.ts';
import type { TransactionContext } from '@/db/tx.ts';
import { KNOWN_SETTINGS, parseSettingValue, type SystemSetting } from '../domain/settings.ts';
import type { SettingsRepository } from '../ports/settings-repository.ts';

export interface SettingsDeps {
  readonly repository: SettingsRepository;
  readonly audit: AuditLogRepository;
  readonly validateTitleGeneration: (value: unknown, tx: TransactionContext) => Promise<void>;
}

export interface SetSettingInput {
  readonly key: string;
  readonly value: unknown;
  readonly actorUserId: string;
  readonly meta: RequestMeta;
}

export interface SettingsService {
  get<T = unknown>(key: string, tx?: TransactionContext): Promise<SystemSetting<T> | null>;
  set(input: SetSettingInput): Promise<SystemSetting>;
  listAll(): Promise<readonly SystemSetting[]>;
}

export function createSettingsService(deps: SettingsDeps): SettingsService {
  return {
    async get<T = unknown>(key: string, tx?: TransactionContext) {
      return deps.repository.get<T>(key, tx);
    },

    async set(input: SetSettingInput) {
      const parsed = parseSettingValue(input.key, input.value);
      const setting = await withTransaction(async (tx) => {
        if (input.key === KNOWN_SETTINGS.titleGeneration) {
          await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [KNOWN_SETTINGS.titleGeneration]);
          await deps.validateTitleGeneration(parsed.value, tx);
        }
        const before = await deps.repository.get(input.key, tx);
        const updated = await deps.repository.set(input.key, parsed.value, input.actorUserId, tx);

        await deps.audit.append(
          {
            actorUserId: input.actorUserId,
            action: AUDIT_ACTIONS.settingsUpdate,
            targetType: 'system_setting',
            targetId: input.key,
            before: before ? { value: before.value, version: before.version } : null,
            after: { value: updated.value, version: updated.version },
            requestId: input.meta.requestId,
            ip: input.meta.ip,
            userAgentHash: input.meta.userAgentHash,
          },
          tx,
        );

        return updated;
      });

      return setting;
    },

    async listAll() {
      return deps.repository.listAll();
    },
  };
}
