import type { NormalizedMessage } from '../domain/pal.ts';

export interface CompactionSummarizerInput {
  readonly modelId: string;
  readonly system: string;
  readonly messages: readonly NormalizedMessage[];
  readonly maxOutputTokens: number;
  readonly requestId: string;
  readonly deadline?: number | undefined;
}

export interface CompactionSummarizer {
  summarize(input: CompactionSummarizerInput): Promise<string | null>;
}
