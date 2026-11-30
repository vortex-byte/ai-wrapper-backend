import type { AttachmentService } from '@/attachments/application/attachment-service.ts';
import type { ExtractionJobInput } from '@/attachments/ports/extraction-queue.ts';
import type { Job } from '../../ports/job-queue.ts';
import { getLogger } from '@/observability/logger.ts';

export const ATTACHMENT_EXTRACT_JOB_TYPE = 'attachment.extract';
export type AttachmentExtractJobPayload = ExtractionJobInput;

export interface AttachmentExtractHandlerDeps {
  readonly attachments: Pick<AttachmentService, 'extractQueued' | 'markExtractionFailed'>;
}

/**
 * Runs on the worker role. Retries are deliberate (a transient storage read can fail); only the
 * last attempt flips the attachment to `failed`, otherwise a single blip would permanently break
 * a usable upload.
 */
export function createAttachmentExtractHandler(deps: AttachmentExtractHandlerDeps) {
  return async (
    payload: AttachmentExtractJobPayload,
    job: Job<AttachmentExtractJobPayload>,
  ): Promise<{ extracted: boolean }> => {
    try {
      const extracted = await deps.attachments.extractQueued(payload);
      return { extracted };
    } catch (error) {
      const isLastAttempt = job.attempts + 1 >= job.maxAttempts;
      if (!isLastAttempt) throw error;

      getLogger().error(
        { err: error, attachmentId: payload.attachmentId },
        'attachment extraction failed permanently',
      );
      await deps.attachments.markExtractionFailed(payload.attachmentId);
      return { extracted: false };
    }
  };
}
