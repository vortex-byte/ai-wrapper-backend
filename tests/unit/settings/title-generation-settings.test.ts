import { describe, expect, it } from 'vitest';
import {
  KNOWN_SETTINGS,
  TitleGenerationConfigSchema,
  parseSettingValue,
} from '@/settings/domain/settings.ts';

const PROVIDER_ID = '0192a000-0000-7000-8000-000000000001';
const MODEL_ID = '0192a000-0000-7000-8000-000000000002';

describe('title generation settings schema', () => {
  it('accepts an unconfigured pair', () => {
    expect(
      TitleGenerationConfigSchema.parse({ schemaVersion: 1, providerId: null, modelId: null }),
    ).toEqual({ schemaVersion: 1, providerId: null, modelId: null });
  });

  it('accepts a configured pair', () => {
    expect(
      TitleGenerationConfigSchema.parse({
        schemaVersion: 1,
        providerId: PROVIDER_ID,
        modelId: MODEL_ID,
      }),
    ).toEqual({ schemaVersion: 1, providerId: PROVIDER_ID, modelId: MODEL_ID });
  });

  it('rejects a half-configured pair', () => {
    expect(() =>
      TitleGenerationConfigSchema.parse({ schemaVersion: 1, providerId: PROVIDER_ID, modelId: null }),
    ).toThrow();
    expect(() =>
      TitleGenerationConfigSchema.parse({ schemaVersion: 1, providerId: null, modelId: MODEL_ID }),
    ).toThrow();
  });

  it('rejects ids that are not uuids', () => {
    expect(() =>
      TitleGenerationConfigSchema.parse({
        schemaVersion: 1,
        providerId: 'not-a-uuid',
        modelId: MODEL_ID,
      }),
    ).toThrow();
  });

  it('rejects unknown fields', () => {
    expect(() =>
      TitleGenerationConfigSchema.parse({
        schemaVersion: 1,
        providerId: null,
        modelId: null,
        prompt: 'title me',
      }),
    ).toThrow();
  });

  it('is the schema behind the known setting key', () => {
    const value = parseSettingValue(KNOWN_SETTINGS.titleGeneration, {
      schemaVersion: 1,
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
    });
    expect(value).toEqual({
      key: KNOWN_SETTINGS.titleGeneration,
      value: {
        schemaVersion: 1,
        providerId: PROVIDER_ID,
        modelId: MODEL_ID,
      },
    });
  });
});
