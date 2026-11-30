import type { SupportedUploadKind } from '../domain/attachment.ts';

export interface ExtractionJobInput {
  readonly attachmentId: string;
  readonly userId: string;
  /** Detected at upload time, so the worker does not re-sniff the bytes. */
  readonly kind: SupportedUploadKind;
}

/**
 * Schedules document text extraction away from the request that serves SSE.
 *
 * Implemented by the composition root on top of the job queue; absent ⇒ extraction stays inline.
 */
export interface ExtractionQueue {
  schedule(input: ExtractionJobInput): Promise<void>;
}
