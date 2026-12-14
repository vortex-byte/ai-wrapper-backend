import type { GenerationRecord } from './generation-repository.ts';
import type { NormalizedChatRequest } from '@/providers/domain/capabilities.ts';

export interface EnqueueGenerationInput {
  readonly generation: GenerationRecord;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly chatRequest: NormalizedChatRequest;
  readonly contextInfo: {
    readonly truncated: boolean;
    readonly droppedMessageCount?: number | undefined;
    readonly compactedMessageCount?: number | undefined;
    readonly reason?: 'context_window' | 'quota' | undefined;
    readonly imageOutput?: { readonly aspectRatio?: string; readonly imageSize?: string } | undefined;
    readonly routedFrom?: string | undefined;
  };
  readonly resume?:
    | {
        readonly textPartId: string;
        readonly text: string;
        readonly nextPosition: number;
        readonly seq: number;
        readonly position: number;
      }
    | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface GenerationEnqueuer {
  enqueue(input: EnqueueGenerationInput): void;
  readonly isDraining?: boolean;
}
