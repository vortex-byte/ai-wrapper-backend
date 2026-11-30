import { describe, expect, it } from 'vitest';
import { AttachmentService } from '@/attachments/application/attachment-service.ts';
import type { Attachment, FileExtraction } from '@/attachments/domain/attachment.ts';
import type { AttachmentRepository } from '@/attachments/ports/attachment-repository.ts';
import type {
  ExtractionJobInput,
  ExtractionQueue,
} from '@/attachments/ports/extraction-queue.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type { Config } from '@/config/index.ts';
import type { StorageProviderPort } from '@/storage/ports/storage-provider.ts';

class RecordingRepo implements AttachmentRepository {
  inserted: Attachment | null = null;
  extraction: FileExtraction | null = null;
  statuses: string[] = [];

  async insert(attachment: Attachment, extraction?: FileExtraction | null): Promise<void> {
    this.inserted = attachment;
    this.extraction = extraction ?? null;
  }
  async findByIdAndUser(attachmentId: string, userId: string): Promise<Attachment | null> {
    if (this.inserted?.id !== attachmentId || this.inserted.ownerUserId !== userId) return null;
    return this.inserted;
  }
  async findManyByIdsForUser(): Promise<Attachment[]> {
    return [];
  }
  async attachToMessage(): Promise<void> {}
  async updateStatus(input: {
    readonly attachmentId: string;
    readonly status: Attachment['status'];
    readonly errorCode?: string | null | undefined;
  }): Promise<void> {
    this.statuses.push(input.status);
    if (this.inserted !== null) this.inserted = { ...this.inserted, status: input.status };
  }
  async upsertExtraction(extraction: FileExtraction): Promise<void> {
    this.extraction = extraction;
  }
  async findExtraction(): Promise<FileExtraction | null> {
    return this.extraction;
  }
  async findDueForExpiry(): Promise<Attachment[]> {
    return [];
  }
  async findOrphans(): Promise<Attachment[]> {
    return [];
  }
  async listStorageKeys(): Promise<{ keys: string[]; nextCursor: string | null }> {
    return { keys: [], nextCursor: null };
  }
  async markDeleted(): Promise<void> {}
}

class RecordingQueue implements ExtractionQueue {
  readonly scheduled: ExtractionJobInput[] = [];
  fail = false;

  async schedule(input: ExtractionJobInput): Promise<void> {
    if (this.fail) throw new Error('no worker');
    this.scheduled.push(input);
  }
}

function fakeStorage(): StorageProviderPort {
  const stored = new Map<string, Uint8Array>();
  return {
    kind: 'fake',
    async putStream(key, body) {
      const bytes =
        body instanceof Uint8Array
          ? body
          : new Uint8Array(await new Response(body).arrayBuffer());
      stored.set(key, bytes);
      return { key, sizeBytes: bytes.byteLength, sha256: 'a'.repeat(64) };
    },
    async getStream(key) {
      const bytes = stored.get(key) ?? new Uint8Array();
      return {
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        sizeBytes: bytes.byteLength,
      };
    },
    async exists(key) {
      return stored.has(key);
    },
    async delete(key) {
      stored.delete(key);
    },
    async listKeys() {
      return [];
    },
  };
}

const config = { STORAGE_MIN_FREE_MIB: 0 } as unknown as Config;
const conversations = {
  findByIdForUser: async () => ({ id: 'c-1', userId: 'u-1' }),
} as unknown as ConversationRepository;

let counter = 0;
function service(
  repo: RecordingRepo,
  storage: StorageProviderPort,
  queue?: ExtractionQueue,
): AttachmentService {
  return new AttachmentService(
    config,
    storage,
    repo,
    conversations,
    { now: () => new Date('2026-11-01T00:00:00Z') },
    { uuidv7: () => `id-${++counter}` },
    undefined,
    queue,
  );
}

function textUpload() {
  return {
    userId: 'u-1',
    conversationId: 'c-1',
    fileName: 'notes.txt',
    declaredMime: 'text/plain',
    bytes: new TextEncoder().encode('hello world'),
  };
}

describe('AttachmentService async extraction', () => {
  it('persists the upload immediately and schedules extraction on the queue', async () => {
    const repo = new RecordingRepo();
    const queue = new RecordingQueue();

    const result = await service(repo, fakeStorage(), queue).upload(textUpload());

    expect(result.attachment.status).toBe('processing');
    expect(result.extraction?.status).toBe('pending');
    expect(repo.inserted?.status).toBe('processing');
    expect(queue.scheduled).toHaveLength(1);
    expect(queue.scheduled[0]).toMatchObject({ userId: 'u-1', kind: 'text' });
    expect(queue.scheduled[0]?.attachmentId).toBe(result.attachment.id);
  });

  it('extractQueued flips the attachment to ready and stores the text', async () => {
    const repo = new RecordingRepo();
    const queue = new RecordingQueue();
    const svc = service(repo, fakeStorage(), queue);

    const uploaded = await svc.upload(textUpload());
    const extracted = await svc.extractQueued({
      attachmentId: uploaded.attachment.id,
      userId: 'u-1',
      kind: 'text',
    });

    expect(extracted).toBe(true);
    expect(repo.extraction?.status).toBe('done');
    expect(repo.extraction?.text).toBe('hello world');
    expect(repo.statuses).toContain('ready');
  });

  it('extractQueued is a no-op once the attachment is already ready', async () => {
    const repo = new RecordingRepo();
    const svc = service(repo, fakeStorage(), new RecordingQueue());

    const uploaded = await svc.upload(textUpload());
    await svc.extractQueued({ attachmentId: uploaded.attachment.id, userId: 'u-1', kind: 'text' });
    const before = repo.statuses.length;

    const again = await svc.extractQueued({
      attachmentId: uploaded.attachment.id,
      userId: 'u-1',
      kind: 'text',
    });

    expect(again).toBe(true);
    expect(repo.statuses).toHaveLength(before);
  });

  it('falls back to inline extraction when enqueueing fails', async () => {
    const repo = new RecordingRepo();
    const queue = new RecordingQueue();
    queue.fail = true;

    const result = await service(repo, fakeStorage(), queue).upload(textUpload());

    expect(result.attachment.status).toBe('ready');
    expect(result.extraction?.status).toBe('done');
    expect(repo.extraction?.status).toBe('done');
    expect(repo.statuses).toContain('ready');
  });

  it('keeps the inline path when no queue is configured', async () => {
    const repo = new RecordingRepo();
    const result = await service(repo, fakeStorage()).upload(textUpload());

    expect(result.attachment.status).toBe('ready');
    expect(result.extraction?.status).toBe('done');
  });
});
