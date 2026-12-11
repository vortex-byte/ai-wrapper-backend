import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUTPUT_FLOOR,
  FILE_OUTPUT_FLOOR,
  LONG_FORM_FLOOR,
  outputFloor,
} from '@/generations/domain/output-intent.ts';

describe('outputFloor', () => {
  it('reserves the largest budget for file output', () => {
    expect(
      outputFloor({ fileOutput: true, hasDocument: true, latestText: 'hello' }),
    ).toBe(FILE_OUTPUT_FLOOR);
  });

  it('reserves a long-form budget when a document is attached', () => {
    expect(
      outputFloor({ fileOutput: false, hasDocument: true, latestText: 'hello' }),
    ).toBe(LONG_FORM_FLOOR);
  });

  it('reserves a long-form budget for explicit long-form text', () => {
    expect(
      outputFloor({
        fileOutput: false,
        hasDocument: false,
        latestText: 'Write me a detailed report about the migration',
      }),
    ).toBe(LONG_FORM_FLOOR);
  });

  it('reserves a long-form budget for very long prompts', () => {
    expect(
      outputFloor({
        fileOutput: false,
        hasDocument: false,
        latestText: 'x'.repeat(1_500),
      }),
    ).toBe(LONG_FORM_FLOOR);
  });

  it('falls back to the default floor for a short question', () => {
    expect(
      outputFloor({ fileOutput: false, hasDocument: false, latestText: 'What is PostgreSQL?' }),
    ).toBe(DEFAULT_OUTPUT_FLOOR);
  });
});
