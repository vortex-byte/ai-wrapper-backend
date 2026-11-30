import type { Clock, IdGenerator } from '@/clock/index.ts';
import type { Config } from '@/config/index.ts';
import { AppError } from '@/errors.ts';
import type { StorageProviderPort, StorageHealthProbe } from '@/storage/ports/storage-provider.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type {
  MessageFileLookup,
  MessageFileStatus,
  MessageFileSummary,
} from '@/conversations/ports/message-file-lookup.ts';
import {
  FILE_LIMITS,
  detectUploadKind,
  isAttachmentValidationError,
  sanitizeDisplayName,
  validateUpload,
  type Attachment,
  type AttachmentFileRef,
  type AttachmentStatus,
  type FileExtraction,
  type ResolvedAttachmentPart,
  type SupportedUploadKind,
} from '../domain/attachment.ts';
import type { AttachmentRepository } from '../ports/attachment-repository.ts';
import type { ExtractionJobInput, ExtractionQueue } from '../ports/extraction-queue.ts';
import { extractTextForKind } from './text-extraction.ts';
import { readAttachmentRetention, type SettingsLookup } from './retention.ts';

export interface UploadInput {
  readonly userId: string;
  readonly conversationId: string;
  readonly fileName: string;
  readonly declaredMime: string | null;
  readonly bytes: Uint8Array;
}

export interface UploadResult {
  readonly attachment: Attachment;
  readonly extraction: FileExtraction | null;
}

export interface AttachmentView {
  readonly id: string;
  readonly conversationId: string;
  readonly origin: Attachment['origin'];
  readonly kind: Attachment['kind'];
  readonly storedName: string;
  readonly detectedMime: string;
  readonly sizeBytes: number;
  readonly status: AttachmentStatus;
  readonly errorCode: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly pageCount: number | null;
  readonly extraction: {
    readonly status: FileExtraction['status'];
    readonly charCount: number | null;
    readonly truncated: boolean;
    readonly errorCode: string | null;
  } | null;
  readonly createdAt: Date;
}

function toView(attachment: Attachment, extraction: FileExtraction | null): AttachmentView {
  return {
    id: attachment.id,
    conversationId: attachment.conversationId,
    origin: attachment.origin,
    kind: attachment.kind,
    storedName: attachment.displayName,
    detectedMime: attachment.detectedMime,
    sizeBytes: attachment.sizeBytes,
    status: attachment.status,
    errorCode: attachment.errorCode,
    width: attachment.width,
    height: attachment.height,
    pageCount: attachment.pageCount,
    extraction:
      extraction !== null
        ? {
            status: extraction.status,
            charCount: extraction.charCount,
            truncated: extraction.truncated,
            errorCode: extraction.errorCode,
          }
        : null,
    createdAt: attachment.createdAt,
  };
}

/** Opaque key layout: `files/<yyyy-mm>/<uuid>`, never a filesystem path. */
function storageKeyFor(clock: Clock, idGen: IdGenerator): string {
  const now = clock.now();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return `files/${month}/${idGen.uuidv7()}`;
}

/** Images are never text-extracted, so they skip the worker round-trip. */
const IMAGE_KINDS: ReadonlySet<SupportedUploadKind> = new Set(['png', 'jpeg', 'webp', 'gif']);

function pendingExtraction(attachment: Attachment): FileExtraction {
  return {
    fileId: attachment.id,
    status: 'pending',
    extractor: null,
    text: null,
    charCount: null,
    tokenEstimate: null,
    truncated: false,
    pageCount: attachment.pageCount,
    errorCode: null,
  };
}

/** Maps storage status to the read-API vocabulary; tombstones read as `expired`. */
const MESSAGE_FILE_STATUS: Readonly<Record<AttachmentStatus, MessageFileStatus>> = {
  uploading: 'processing',
  validating: 'processing',
  processing: 'processing',
  ready: 'available',
  rejected: 'missing',
  failed: 'missing',
  missing: 'missing',
  expired: 'expired',
  deleted: 'expired',
};

export class AttachmentService implements MessageFileLookup {
  constructor(
    private readonly config: Config,
    private readonly storage: StorageProviderPort,
    private readonly attachments: AttachmentRepository,
    private readonly conversations: ConversationRepository,
    private readonly clock: Clock,
    private readonly idGen: IdGenerator,
    private readonly settings?: SettingsLookup | undefined,
    /** Present only when document extraction runs on the worker role (`ASYNC_EXTRACTION`). */
    private readonly extractionQueue?: ExtractionQueue | undefined,
  ) {}

  /** Validates, stores, then extracts inline or schedules the extraction job (`ASYNC_EXTRACTION`). */
  async upload(input: UploadInput): Promise<UploadResult> {
    if (input.bytes.byteLength === 0) {
      throw new AppError('unsupported_file_type', 'The file is empty.');
    }
    if (input.bytes.byteLength > FILE_LIMITS.maxBytes) {
      throw new AppError('file_too_large');
    }

    // Refuse before writing when the disk is already too full to take the file.
    if (isHealthProbe(this.storage)) {
      const health = await this.storage.health();
      if (health.freeBytes < this.config.STORAGE_MIN_FREE_MIB * 1024 * 1024) {
        throw new AppError('storage_unavailable', 'File storage is low on space.');
      }
    }

    const conversation = await this.conversations.findByIdForUser(
      input.conversationId,
      input.userId,
    );
    if (conversation === null) {
      throw new AppError('not_found');
    }

    const kind = detectUploadKind(input.bytes);
    if (kind === null) {
      throw new AppError('unsupported_file_type');
    }

    let validation;
    try {
      validation = validateUpload({
        kind,
        bytes: input.bytes,
        declaredMime: input.declaredMime,
      });
    } catch (err) {
      if (isAttachmentValidationError(err)) {
        throw new AppError(err.code, err.message, { status: err.status, retryable: err.retryable });
      }
      throw err;
    }

    const id = this.idGen.uuidv7();
    const key = storageKeyFor(this.clock, this.idGen);
    const stored = await this.storage.putStream(key, input.bytes, {
      contentType: validation.detectedMime,
      maxBytes: FILE_LIMITS.maxBytes,
    });

    // Fail the upload if the streamed bytes disagree with the request size (truncated body).
    if (stored.sizeBytes !== input.bytes.byteLength) {
      await this.storage.delete(key);
      throw new AppError('invalid_request', 'Upload size mismatch.');
    }

    const retention = await readAttachmentRetention(this.settings);
    const displayName = sanitizeDisplayName(input.fileName);
    const queue = this.extractionQueue;
    const extractOnWorker = queue !== undefined && !IMAGE_KINDS.has(kind);

    const attachment: Attachment = {
      id,
      ownerUserId: input.userId,
      conversationId: input.conversationId,
      messageId: null,
      messagePartId: null,
      origin: 'input',
      kind: validation.kind,
      displayName,
      downloadName: displayName,
      declaredMime: input.declaredMime,
      detectedMime: validation.detectedMime,
      sizeBytes: stored.sizeBytes,
      sha256: stored.sha256,
      storageProvider: this.storage.kind,
      storageBucket: null,
      storageKey: key,
      status: extractOnWorker ? 'processing' : 'ready',
      errorCode: null,
      width: validation.width,
      height: validation.height,
      pageCount: validation.pageCount,
      metadata: {},
      expiresAt: new Date(this.clock.now().getTime() + retention.retentionHours * 3_600_000),
      createdAt: this.clock.now(),
      deletedAt: null,
    };

    if (!extractOnWorker || queue === undefined) {
      const extraction = await this.extractFor(attachment, kind, input.bytes);
      await this.attachments.insert(attachment, extraction);
      return { attachment, extraction };
    }

    // Persist first so the worker can find the row. The extraction row starts `pending` and the
    // attachment stays `processing`; `GET /attachments/:id` reports that until the job finishes.
    const pending = pendingExtraction(attachment);
    await this.attachments.insert(attachment, pending);

    try {
      await queue.schedule({
        attachmentId: attachment.id,
        userId: attachment.ownerUserId,
        kind,
      });
      return { attachment, extraction: pending };
    } catch {
      // No worker consumed the job (e.g. ROLE=api) — fall back inline so the upload stays usable.
      const extraction = await this.extractFor(attachment, kind, input.bytes);
      if (extraction !== null) await this.attachments.upsertExtraction(extraction);
      await this.attachments.updateStatus({ attachmentId: attachment.id, status: 'ready' });
      return { attachment: { ...attachment, status: 'ready' }, extraction };
    }
  }

  /** Worker entry point: extracts text for an upload the request left `processing`. Idempotent. */
  async extractQueued(input: ExtractionJobInput): Promise<boolean> {
    const attachment = await this.attachments.findByIdAndUser(input.attachmentId, input.userId);
    if (attachment === null) return false;
    if (attachment.status !== 'processing') return true;

    const extraction = await this.extractFor(attachment, input.kind);
    if (extraction !== null) await this.attachments.upsertExtraction(extraction);
    await this.attachments.updateStatus({ attachmentId: attachment.id, status: 'ready' });
    return true;
  }

  /** Terminal failure after the job's last attempt, so the client stops polling. */
  async markExtractionFailed(attachmentId: string): Promise<void> {
    await this.attachments.updateStatus({
      attachmentId,
      status: 'failed',
      errorCode: 'extraction_failed',
    });
  }

  /** Metadata view for the owner; another user's id is `404`. */
  async getForUser(attachmentId: string, userId: string): Promise<AttachmentView> {
    const attachment = await this.attachments.findByIdAndUser(attachmentId, userId);
    if (attachment === null || attachment.deletedAt !== null) {
      throw new AppError('not_found');
    }
    const extraction = await this.attachments.findExtraction(attachment.id);
    return toView(attachment, extraction);
  }

  async listFiles(
    attachmentIds: readonly string[],
    userId: string,
  ): Promise<readonly MessageFileSummary[]> {
    if (attachmentIds.length === 0) return [];
    const rows = await this.attachments.findManyByIdsForUser(attachmentIds, userId);
    return rows.map((attachment) => ({
      id: attachment.id,
      name: attachment.downloadName,
      mimeType: attachment.detectedMime,
      sizeBytes: attachment.sizeBytes,
      width: attachment.width,
      height: attachment.height,
      status: MESSAGE_FILE_STATUS[attachment.status],
    }));
  }

  /** Resolves upload records into message parts for context building, validating ownership and conversation binding. */
  async resolveParts(
    fileIds: readonly string[],
    userId: string,
    options: {
      readonly conversationId?: string | undefined;
      readonly requireUnbound?: boolean | undefined;
    } = {},
  ): Promise<{ parts: ResolvedAttachmentPart[]; attachments: Attachment[] }> {
    const parts: ResolvedAttachmentPart[] = [];
    const resolved: Attachment[] = [];

    for (const fileId of fileIds) {
      const attachment = await this.attachments.findByIdAndUser(fileId, userId);
      if (attachment === null || attachment.deletedAt !== null) {
        throw new AppError('not_found', 'Attachment not found.');
      }
      if (
        options.conversationId !== undefined &&
        attachment.conversationId !== options.conversationId
      ) {
        throw new AppError('not_found', 'Attachment not found.');
      }
      if (options.requireUnbound === true && attachment.messageId !== null) {
        throw new AppError('conflict', 'This attachment is already part of another message.');
      }
      if (attachment.status !== 'ready') {
        throw new AppError('file_not_ready', 'The file is still being processed.');
      }

      const extraction = await this.attachments.findExtraction(attachment.id);
      const file = this.resolvedFile(attachment);

      if (attachment.kind === 'image') {
        parts.push({ type: 'image', file });
      } else {
        parts.push({
          type: 'document',
          file,
          ...(extraction?.text !== null && extraction?.text !== undefined
            ? { extractedText: extraction.text }
            : {}),
          // Native document blocks preserve layout; the extracted text is the fallback context.
          preferNative: true,
        });
      }
      resolved.push(attachment);
    }

    return { parts, attachments: resolved };
  }

  /** Owner-scoped image refs for history replay; ids that are gone or not images are omitted. */
  async resolveHistoryImages(
    fileIds: readonly string[],
    userId: string,
  ): Promise<Map<string, AttachmentFileRef>> {
    if (fileIds.length === 0) return new Map();
    const rows = await this.attachments.findManyByIdsForUser(fileIds, userId);
    const refs = new Map<string, AttachmentFileRef>();
    for (const attachment of rows) {
      if (attachment.kind !== 'image' || attachment.status !== 'ready') continue;
      if (attachment.deletedAt !== null) continue;
      refs.set(attachment.id, this.resolvedFile(attachment));
    }
    return refs;
  }

  private resolvedFile(attachment: Attachment): AttachmentFileRef {
    return {
      fileId: attachment.id,
      mimeType: attachment.detectedMime,
      name: attachment.downloadName,
      sizeBytes: attachment.sizeBytes,
      ...(attachment.width !== null ? { width: attachment.width } : {}),
      ...(attachment.height !== null ? { height: attachment.height } : {}),
      ...(attachment.pageCount !== null ? { pageCount: attachment.pageCount } : {}),
      read: async () => this.readStoredBytes(attachment),
      stream: async () => (await this.storage.getStream(attachment.storageKey)).stream,
    };
  }

  /** Content stream for the owner with byte-range support. Emits start, end, and total bounds. */
  async getContent(
    attachmentId: string,
    userId: string,
    range?:
      | { readonly start: number; readonly end?: number }
      | { readonly suffixLength: number }
      | undefined,
  ): Promise<{
    readonly attachment: Attachment;
    readonly stream: ReadableStream<Uint8Array>;
    readonly start: number;
    readonly end: number;
    readonly totalBytes: number;
    readonly partial: boolean;
  }> {
    const attachment = await this.attachments.findByIdAndUser(attachmentId, userId);
    if (attachment === null || attachment.deletedAt !== null) {
      throw new AppError('not_found');
    }
    if (
      attachment.status === 'expired' ||
      attachment.status === 'deleted' ||
      attachment.status === 'rejected'
    ) {
      throw new AppError('not_found');
    }

    const total = attachment.sizeBytes;
    // An empty blob cannot satisfy a range; serve it whole rather than a malformed `Content-Range: bytes 0--1/0`.
    if (range === undefined || total === 0) {
      const result = await this.storage.getStream(attachment.storageKey);
      return {
        attachment,
        stream: result.stream,
        start: 0,
        end: total - 1,
        totalBytes: total,
        partial: false,
      };
    }

    let storageRange: { start: number; end?: number };
    if ('suffixLength' in range) {
      const start = Math.max(0, total - range.suffixLength);
      storageRange = { start };
    } else {
      storageRange = { start: range.start, ...(range.end !== undefined ? { end: range.end } : {}) };
    }

    const result = await this.storage.getStream(attachment.storageKey, storageRange);
    const start = 'suffixLength' in range ? Math.max(0, total - range.suffixLength) : range.start;
    const end = start + result.sizeBytes - 1;
    return { attachment, stream: result.stream, start, end, totalBytes: total, partial: true };
  }

  async extractFor(
    attachment: Attachment,
    kind: SupportedUploadKind,
    bytes?: Uint8Array,
  ): Promise<FileExtraction | null> {
    if (kind === 'png' || kind === 'jpeg' || kind === 'webp' || kind === 'gif') {
      return null; // images are not text-extracted
    }
    const payload = bytes ?? (await this.readStoredBytes(attachment));
    const result = await extractTextForKind({ kind, bytes: payload });
    return {
      fileId: attachment.id,
      status: result.status,
      extractor: result.extractor,
      text: result.text,
      charCount: result.text !== null ? result.text.length : null,
      tokenEstimate: result.text !== null ? Math.ceil(result.text.length / 4) : null,
      truncated: result.truncated,
      pageCount: result.pageCount,
      errorCode: result.errorCode ?? null,
    };
  }

  private async readStoredBytes(attachment: Attachment): Promise<Uint8Array> {
    const result = await this.storage.getStream(attachment.storageKey);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of result.stream) {
      size += chunk.byteLength;
      if (size > FILE_LIMITS.maxBytes) {
        throw new AppError('file_too_large');
      }
      chunks.push(chunk);
    }
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
}

function isHealthProbe(
  storage: StorageProviderPort,
): storage is StorageProviderPort & StorageHealthProbe {
  return 'health' in storage && typeof (storage as StorageHealthProbe).health === 'function';
}
