import { describe, expect, it } from 'vitest';
import {
  CompactionConfigSchema,
  DEFAULT_COMPACTION_PROMPT,
  DEFAULT_SETTINGS,
  KNOWN_SETTINGS,
  parseSettingValue,
} from '@/settings/domain/settings.ts';

const PROVIDER_ID = '0192a000-0000-7000-8000-000000000001';
const MODEL_ID = '0192a000-0000-7000-8000-000000000002';

const BASE = {
  schemaVersion: 1,
  bufferPercent: 15,
  keepTokens: 15_000,
  providerId: null,
  modelId: null,
  summaryPrompt: DEFAULT_COMPACTION_PROMPT,
  summaryMaxOutputTokens: 1500,
};

describe('compaction settings schema', () => {
  it('accepts the default configuration', () => {
    expect(CompactionConfigSchema.parse(BASE)).toEqual(BASE);
  });

  it('accepts a configured summary model pair', () => {
    expect(
      CompactionConfigSchema.parse({ ...BASE, providerId: PROVIDER_ID, modelId: MODEL_ID }),
    ).toEqual({ ...BASE, providerId: PROVIDER_ID, modelId: MODEL_ID });
  });

  it('rejects a half-configured model pair', () => {
    expect(() =>
      CompactionConfigSchema.parse({ ...BASE, providerId: PROVIDER_ID, modelId: null }),
    ).toThrow();
    expect(() =>
      CompactionConfigSchema.parse({ ...BASE, providerId: null, modelId: MODEL_ID }),
    ).toThrow();
  });

  it('validates buffer, keep tokens, prompt, and output limits', () => {
    expect(() => CompactionConfigSchema.parse({ ...BASE, bufferPercent: 0 })).toThrow();
    expect(() => CompactionConfigSchema.parse({ ...BASE, bufferPercent: 100 })).toThrow();
    expect(() => CompactionConfigSchema.parse({ ...BASE, keepTokens: -1 })).toThrow();
    expect(() => CompactionConfigSchema.parse({ ...BASE, summaryPrompt: ' ' })).toThrow();
    expect(() =>
      CompactionConfigSchema.parse({ ...BASE, summaryMaxOutputTokens: 100 }),
    ).toThrow();
  });

  it('rejects unknown fields', () => {
    expect(() => CompactionConfigSchema.parse({ ...BASE, auto: true })).toThrow();
  });

  it('is the schema behind the known setting key', () => {
    expect(parseSettingValue(KNOWN_SETTINGS.compaction, BASE)).toEqual({
      key: KNOWN_SETTINGS.compaction,
      value: BASE,
    });
    expect(DEFAULT_SETTINGS.compaction.bufferPercent).toBe(15);
    expect(DEFAULT_SETTINGS.compaction.keepTokens).toBe(15_000);
  });
});
