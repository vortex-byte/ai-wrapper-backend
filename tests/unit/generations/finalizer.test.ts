import { describe, expect, it } from 'vitest';
import { Finalizer } from '@/generations/application/finalizer.ts';
import type { GenerationRecord, GenerationRepository } from '@/generations/ports/generation-repository.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type { QuotaPort, Settlement } from '@/generations/ports/quota-port.ts';
import type { ErrorEventEntry, ErrorEventWriter } from '@/generations/ports/error-event-writer.ts';
import type { MessagePart, MessageWithParts } from '@/conversations/domain/conversation.ts';
import { captureLogs } from '../../helpers/capture-logs.ts';

function createDummyRecord(id: string): GenerationRecord {
  return {
    id,
    requestId: 'req-1',
    userId: 'u-1',
    conversationId: 'c-1',
    assistantMessageId: 'm-assistant',
    modelId: 'm-1',
    providerId: 'p-1',
    status: 'generating',
    runnerId: null,
    cancelReason: null,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    finishedAt: null,
    lastEventSeq: 10,
    estInputTokens: 50,
    maxOutputTokens: 2048,
    modelLock: {},
    options: {},
    contextInfo: {},
    errorCategory: null,
    errorDetail: null,
    providerRequestId: null,
    providerLatencyMs: null,
    attempt: 1,
    supersededBy: null,
    createdAt: new Date(),
  };
}

describe('Finalizer', () => {
  const clock = { now: () => new Date('2026-10-12T12:00:00Z') };

  it('finalizes completed generation and updates message and part statuses', async () => {
    let transitionCalls = 0;
    const settlements: Settlement[] = [];
    const messageUpdates: Record<string, unknown>[] = [];
    const partUpdates: Record<string, unknown>[] = [];

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => {
        transitionCalls++;
        return true;
      },
      findById: async (id: string) => createDummyRecord(id),
    };

    const dummyMessageWithParts: MessageWithParts = {
      message: {
        id: 'm-assistant',
        conversationId: 'c-1',
        seq: 2,
        role: 'assistant',
        status: 'streaming',
        finishReason: null,
        supersededBy: null,
        metadata: {},
        createdAt: new Date(),
        completedAt: null,
      },
      parts: [
        {
          id: 'part-1',
          messageId: 'm-assistant',
          position: 0,
          type: 'text',
          status: 'streaming',
          textContent: 'Incomplete',
          data: {},
          fileId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async (_id, updates) => {
        messageUpdates.push(updates);
      },
      findMessageForUser: async () => dummyMessageWithParts,
      updatePart: async (_id, updates) => {
        partUpdates.push(updates);
      },
    };

    const mockQuota: Partial<QuotaPort> = {
      settleOrRelease: async (settlement) => {
        settlements.push(settlement);
      },
    };

    const mockErrorEvents: Partial<ErrorEventWriter> = {
      record: async () => {},
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: mockQuota as QuotaPort,
      errorEvents: mockErrorEvents as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-1',
      status: 'completed',
      finishReason: 'stop',
      accumulatedText: 'Complete text output',
    });

    expect(result).toBe(true);
    expect(transitionCalls).toBe(1);
    expect(messageUpdates[0]?.status).toBe('complete');
    expect(messageUpdates[0]?.finishReason).toBe('stop');
    expect(partUpdates[0]?.status).toBe('complete');
    expect(partUpdates[0]?.textContent).toBe('Complete text output');
    expect(settlements[0]?.outcome).toBe('settled');
  });

  it('preserves existing checkpointed part text when finalized with empty text', async () => {
    const messageUpdates: Record<string, unknown>[] = [];
    const partUpdates: Record<string, unknown>[] = [];

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async (id: string) => createDummyRecord(id),
    };

    const dummyMessageWithParts: MessageWithParts = {
      message: {
        id: 'm-assistant',
        conversationId: 'c-1',
        seq: 2,
        role: 'assistant',
        status: 'streaming',
        finishReason: null,
        supersededBy: null,
        metadata: {},
        createdAt: new Date(),
        completedAt: null,
      },
      parts: [
        {
          id: 'part-1',
          messageId: 'm-assistant',
          position: 0,
          type: 'text',
          status: 'streaming',
          textContent: 'Partial checkpointed text that must not be wiped',
          data: {},
          fileId: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async (_id, updates) => {
        messageUpdates.push(updates);
      },
      findMessageForUser: async () => dummyMessageWithParts,
      updatePart: async (_id, updates) => {
        partUpdates.push(updates);
      },
    };

    const mockQuota: Partial<QuotaPort> = {
      settleOrRelease: async () => {},
    };

    const mockErrorEvents: Partial<ErrorEventWriter> = {
      record: async () => {},
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: mockQuota as QuotaPort,
      errorEvents: mockErrorEvents as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-1',
      status: 'cancelled',
      finishReason: 'user_cancel',
      accumulatedText: '', // e.g. from an external cancel call with no in-memory buffer
    });

    expect(result).toBe(true);
    expect(messageUpdates[0]?.status).toBe('incomplete');
    expect(messageUpdates[0]?.finishReason).toBe('cancelled');
    expect(partUpdates[0]?.textContent).toBe('Partial checkpointed text that must not be wiped');
  });

  it('is idempotent: second finalize returns false when already terminalized', async () => {
    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => false, // 0 rows updated -> already terminal
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: {} as ConversationRepository,
      quota: {} as QuotaPort,
      errorEvents: {} as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-already-finished',
      status: 'completed',
      finishReason: 'stop',
      accumulatedText: 'ignored',
    });

    expect(result).toBe(false);
  });

  it('records error event and settles quota for a failed generation that had started', async () => {
    const errorRecords: ErrorEventEntry[] = [];
    const settlements: Settlement[] = [];

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      // startedAt !== null indicates tokens were consumed and must be settled.
      findById: async (id: string) => createDummyRecord(id),
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async () => {},
      findMessageForUser: async () => null,
    };

    const mockQuota: Partial<QuotaPort> = {
      settleOrRelease: async (settlement) => {
        settlements.push(settlement);
      },
    };

    const mockErrorEvents: Partial<ErrorEventWriter> = {
      record: async (entry) => {
        errorRecords.push(entry);
      },
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: mockQuota as QuotaPort,
      errorEvents: mockErrorEvents as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-fail',
      status: 'failed',
      finishReason: 'error',
      error: { code: 'provider_unavailable', message: 'Provider down', retryable: true },
      accumulatedText: 'Partial output',
    });

    expect(result).toBe(true);
    expect(settlements[0]?.outcome).toBe('settled');
    expect(errorRecords.length).toBe(1);
    expect(errorRecords[0]?.category).toBe('provider_unavailable');
    expect(errorRecords[0]?.generationId).toBe('gen-fail');
  });

  it('records the provider diagnostic instead of the generic public message', async () => {
    const errorRecords: ErrorEventEntry[] = [];

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async (id: string) => createDummyRecord(id),
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: {
        updateMessage: async () => {},
        findMessageForUser: async () => null,
      } as Partial<ConversationRepository> as ConversationRepository,
      quota: { settleOrRelease: async () => {} } as Partial<QuotaPort> as QuotaPort,
      errorEvents: {
        record: async (entry) => {
          errorRecords.push(entry);
        },
      } as ErrorEventWriter,
      clock,
    });

    await finalizer.finalize({
      generationId: 'gen-billing',
      status: 'failed',
      finishReason: 'error',
      error: {
        code: 'provider_unavailable',
        message: 'The model provider rejected the request for billing reasons.',
        retryable: false,
        detail: 'Your credit balance is too low to access the Anthropic API.',
        httpStatus: 400,
        providerCode: 'invalid_request_error',
      },
      accumulatedText: '',
    });

    const entry = errorRecords[0];
    expect(entry?.message).toBe('Your credit balance is too low to access the Anthropic API.');
    expect(entry?.context).toMatchObject({
      retryable: false,
      providerStatus: 400,
      providerCode: 'invalid_request_error',
    });
  });

  it('logs an expected provider rejection as a warning, not an error', async () => {
    const logs = captureLogs();
    try {
      const finalizer = new Finalizer({
        generations: {
          transitionToTerminal: async () => true,
          findById: async (id: string) => createDummyRecord(id),
        } as Partial<GenerationRepository> as GenerationRepository,
        conversations: {
          updateMessage: async () => {},
          findMessageForUser: async () => null,
        } as Partial<ConversationRepository> as ConversationRepository,
        quota: { settleOrRelease: async () => {} } as Partial<QuotaPort> as QuotaPort,
        errorEvents: { record: async () => {} } as ErrorEventWriter,
        clock,
      });

      await finalizer.finalize({
        generationId: 'gen-declined',
        status: 'failed',
        finishReason: 'error',
        error: {
          code: 'provider_unavailable',
          message: 'The model provider rejected the request for billing reasons.',
          retryable: false,
          detail: 'Your credit balance is too low.',
          httpStatus: 400,
        },
        accumulatedText: '',
      });

      const finalized = logs.records.find((r) => r.msg === 'generation finalized');
      expect(finalized?.level).toBe('warn');
      expect(finalized?.meta['errorDetail']).toBe('Your credit balance is too low.');
    } finally {
      logs.restore();
    }
  });

  it('logs a transport-level failure as an error', async () => {
    const logs = captureLogs();
    try {
      const finalizer = new Finalizer({
        generations: {
          transitionToTerminal: async () => true,
          findById: async (id: string) => createDummyRecord(id),
        } as Partial<GenerationRepository> as GenerationRepository,
        conversations: {
          updateMessage: async () => {},
          findMessageForUser: async () => null,
        } as Partial<ConversationRepository> as ConversationRepository,
        quota: { settleOrRelease: async () => {} } as Partial<QuotaPort> as QuotaPort,
        errorEvents: { record: async () => {} } as ErrorEventWriter,
        clock,
      });

      await finalizer.finalize({
        generationId: 'gen-outage',
        status: 'failed',
        finishReason: 'error',
        error: {
          code: 'provider_unavailable',
          message: 'The model provider is temporarily unavailable.',
          retryable: true,
          detail: 'upstream connect error',
        },
        accumulatedText: '',
      });

      const finalized = logs.records.find((r) => r.msg === 'generation finalized');
      expect(finalized?.level).toBe('error');
    } finally {
      logs.restore();
    }
  });

  it('releases quota when a failed generation never reached the provider', async () => {
    const settlements: Settlement[] = [];

    const neverStarted: GenerationRecord = { ...createDummyRecord('gen-never'), startedAt: null };

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async () => neverStarted,
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async () => {},
      findMessageForUser: async () => null,
    };

    const mockQuota: Partial<QuotaPort> = {
      settleOrRelease: async (settlement) => {
        settlements.push(settlement);
      },
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: mockQuota as QuotaPort,
      errorEvents: { record: async () => {} } as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-never',
      status: 'failed',
      finishReason: 'error',
      error: { code: 'provider_unavailable', message: 'Provider down', retryable: true },
      accumulatedText: '',
    });

    expect(result).toBe(true);
    expect(settlements[0]?.outcome).toBe('released');
    expect(settlements[0]?.actualTokens).toBe(0);
  });

  it('releases quota when providerAccepted is explicitly false even if startedAt was stamped', async () => {
    const settlements: Settlement[] = [];
    const startedRecord: GenerationRecord = { ...createDummyRecord('gen-reject'), startedAt: new Date() };

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async () => startedRecord,
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async () => {},
      findMessageForUser: async () => null,
    };

    const mockQuota: Partial<QuotaPort> = {
      settleOrRelease: async (settlement) => {
        settlements.push(settlement);
      },
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: mockQuota as QuotaPort,
      errorEvents: { record: async () => {} } as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-reject',
      status: 'failed',
      finishReason: 'error',
      providerAccepted: false,
      error: { code: 'provider_auth_error', message: 'Invalid API key', retryable: false },
      accumulatedText: '',
    });

    expect(result).toBe(true);
    expect(settlements[0]?.outcome).toBe('released');
    expect(settlements[0]?.actualTokens).toBe(0);
  });

  it('charges tool tariff on settlement when a generated image part is completed', async () => {
    const settlements: Settlement[] = [];
    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async (id) => createDummyRecord(id),
    };

    const messageWithImage: MessageWithParts = {
      message: {
        id: 'm-assistant',
        conversationId: 'c-1',
        seq: 2,
        role: 'assistant',
        status: 'complete',
        finishReason: 'stop',
        supersededBy: null,
        metadata: {},
        createdAt: new Date(),
        completedAt: null,
      },
      parts: [
        {
          id: 'p-img',
          messageId: 'm-assistant',
          position: 0,
          type: 'image',
          status: 'complete',
          textContent: null,
          data: {},
          fileId: 'att-1',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ],
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async () => {},
      findMessageForUser: async () => messageWithImage,
      updatePart: async () => {},
    };

    const mockQuota: Partial<QuotaPort> = {
      settleOrRelease: async (settlement) => {
        settlements.push(settlement);
      },
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: mockQuota as QuotaPort,
      errorEvents: { record: async () => {} } as ErrorEventWriter,
      clock,
    });

    await finalizer.finalize({
      generationId: 'gen-img',
      status: 'completed',
      finishReason: 'stop',
      accumulatedText: '',
      usage: { inputTokens: 10, outputTokens: 20, source: 'provider' },
    });

    expect(settlements[0]?.outcome).toBe('settled');
    // 10 input + 20 output + 3,500 image generation tool tariff = 3,530 tokens
    expect(settlements[0]?.actualTokens).toBe(3530);
  });

  it('marks a failure with partial content as `incomplete` and keeps the finish_reason `error` (mapOutcome)', async () => {
    const messageUpdates: Array<Record<string, unknown>> = [];

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async (id: string) => createDummyRecord(id),
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async (_id, updates) => {
        messageUpdates.push(updates as Record<string, unknown>);
      },
      findMessageForUser: async () => null,
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: { settleOrRelease: async () => {} } as unknown as QuotaPort,
      errorEvents: { record: async () => {} } as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-partial',
      status: 'failed',
      finishReason: 'error',
      error: { code: 'provider_unavailable', message: 'Upstream died mid-stream', retryable: true },
      accumulatedText: 'Half an answer',
    });

    expect(result).toBe(true);
    expect(messageUpdates[0]?.['status']).toBe('incomplete');
    expect(messageUpdates[0]?.['finishReason']).toBe('error');
  });

  it('persists accumulated text by inserting a part when the message has none', async () => {
    const inserted: Array<readonly MessagePart[]> = [];

    const messageWithoutParts: MessageWithParts = {
      message: {
        id: 'm-assistant',
        conversationId: 'c-1',
        seq: 2,
        role: 'assistant',
        status: 'streaming',
        finishReason: null,
        supersededBy: null,
        metadata: {},
        createdAt: new Date(),
        completedAt: null,
      },
      parts: [],
    };

    const mockGenerations: Partial<GenerationRepository> = {
      transitionToTerminal: async () => true,
      findById: async (id: string) => createDummyRecord(id),
    };

    const mockConversations: Partial<ConversationRepository> = {
      updateMessage: async () => {},
      findMessageForUser: async () => messageWithoutParts,
      insertParts: async (parts) => {
        inserted.push(parts);
      },
    };

    const finalizer = new Finalizer({
      generations: mockGenerations as GenerationRepository,
      conversations: mockConversations as ConversationRepository,
      quota: { settleOrRelease: async () => {} } as unknown as QuotaPort,
      errorEvents: { record: async () => {} } as ErrorEventWriter,
      clock,
    });

    const result = await finalizer.finalize({
      generationId: 'gen-recover',
      status: 'completed',
      finishReason: 'stop',
      accumulatedText: 'Recovered text',
      fallbackPartId: 'fallback-part-1',
    });

    expect(result).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.[0]?.id).toBe('fallback-part-1');
    expect(inserted[0]?.[0]?.textContent).toBe('Recovered text');
    expect(inserted[0]?.[0]?.status).toBe('complete');
  });
});

describe('Finalizer — non-text part reconciliation', () => {
  function part(overrides: Partial<MessagePart>): MessagePart {
    return {
      id: 'part',
      messageId: 'm-assistant',
      position: 0,
      type: 'text',
      status: 'streaming',
      textContent: null,
      data: {},
      fileId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...overrides,
    };
  }

  async function run(
    status: 'completed' | 'cancelled' | 'failed',
    parts: MessagePart[],
  ): Promise<Map<string, Record<string, unknown>>> {
    const updates = new Map<string, Record<string, unknown>>();
    const finalizer = new Finalizer({
      generations: {
        transitionToTerminal: async () => true,
        findById: async (id: string) => createDummyRecord(id),
      } as unknown as GenerationRepository,
      conversations: {
        updateMessage: async () => {},
        findMessageForUser: async () => ({
          message: {
            id: 'm-assistant',
            conversationId: 'c-1',
            seq: 2,
            role: 'assistant',
            status: 'streaming',
            finishReason: null,
            supersededBy: null,
            metadata: {},
            createdAt: new Date(),
            completedAt: null,
          },
          parts,
        }),
        updatePart: async (id: string, update: Record<string, unknown>) => {
          updates.set(id, update as Record<string, unknown>);
        },
      } as unknown as ConversationRepository,
      quota: { settleOrRelease: async () => {} } as unknown as QuotaPort,
      errorEvents: { record: async () => {} } as unknown as ErrorEventWriter,
      clock: { now: () => new Date('2026-10-12T12:00:00Z') },
    });

    await finalizer.finalize({
      generationId: 'gen-1',
      status,
      finishReason: status === 'completed' ? 'stop' : 'error',
      accumulatedText: 'text',
    });
    return updates;
  }

  it('completes a file part that got its bytes and fails one that never did', async () => {
    const updates = await run('completed', [
      part({ id: 'text-1' }),
      part({ id: 'image-1', type: 'image', position: 1, fileId: 'att-1' }),
      part({ id: 'file-1', type: 'generated_file', position: 2, fileId: null }),
    ]);

    expect(updates.get('text-1')?.['status']).toBe('complete');
    expect(updates.get('image-1')?.['status']).toBe('complete');
    expect(updates.get('file-1')?.['status']).toBe('failed');
  });

  it('reconciles streaming non-text parts on cancel as well', async () => {
    const updates = await run('cancelled', [
      part({ id: 'text-1' }),
      part({ id: 'file-1', type: 'generated_file', position: 1, fileId: null }),
    ]);

    expect(updates.get('file-1')?.['status']).toBe('failed');
  });

  it('marks compaction part failed if generation fails or is cancelled', async () => {
    const updatesFailed = await run('failed', [
      part({ id: 'text-1' }),
      part({ id: 'comp-1', type: 'compaction', position: 1, status: 'complete' }),
    ]);
    expect(updatesFailed.get('comp-1')?.['status']).toBe('failed');

    const updatesCancelled = await run('cancelled', [
      part({ id: 'text-1' }),
      part({ id: 'comp-2', type: 'compaction', position: 1, status: 'complete' }),
    ]);
    expect(updatesCancelled.get('comp-2')?.['status']).toBe('failed');
  });

  it('preserves compaction part status when generation completes successfully', async () => {
    const updatesCompleted = await run('completed', [
      part({ id: 'text-1' }),
      part({ id: 'comp-1', type: 'compaction', position: 1, status: 'complete' }),
    ]);
    // Compaction was complete and generation completed; no failure update on comp-1
    expect(updatesCompleted.get('comp-1')).toBeUndefined();
  });
});

describe('Finalizer — abnormal stop notices', () => {
  const clock = { now: () => new Date('2026-10-12T12:00:00Z') };

  async function finalizeUpdate(
    input: {
      readonly status: 'completed' | 'cancelled' | 'failed';
      readonly finishReason: string;
      readonly text: string;
      readonly error?: { code: string; message: string; retryable: boolean };
      readonly parts?: readonly MessagePart[];
      readonly continuation?: boolean;
    },
  ): Promise<Record<string, unknown> | undefined> {
    const updates: Record<string, unknown>[] = [];
    const parts =
      input.parts ??
      (input.text.length > 0
        ? [
            {
              id: 'text-1',
              messageId: 'm-assistant',
              position: 0,
              type: 'text' as const,
              status: 'streaming' as const,
              textContent: input.text,
              data: {},
              fileId: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ]
        : []);

    const finalizer = new Finalizer({
      generations: {
        transitionToTerminal: async () => true,
        findById: async (id: string) => createDummyRecord(id),
      } as Partial<GenerationRepository> as GenerationRepository,
      conversations: {
        updateMessage: async (_id, value) => {
          updates.push(value as Record<string, unknown>);
        },
        findMessageForUser: async () => ({
          message: {
            id: 'm-assistant',
            conversationId: 'c-1',
            seq: 2,
            role: 'assistant',
            status: 'streaming',
            finishReason: null,
            supersededBy: null,
            metadata: {},
            createdAt: new Date(),
            completedAt: null,
          },
          parts: [...parts],
        }),
        updatePart: async () => {},
      } as Partial<ConversationRepository> as ConversationRepository,
      quota: { settleOrRelease: async () => {} } as Partial<QuotaPort> as QuotaPort,
      errorEvents: { record: async () => {} } as ErrorEventWriter,
      clock,
    });

    await finalizer.finalize({
      generationId: 'gen-1',
      status: input.status,
      finishReason: input.finishReason,
      accumulatedText: input.text,
      ...(input.continuation === true ? { continuation: true } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
    });

    return updates[0];
  }

  async function finalizeAndRead(input: {
    readonly status: 'completed' | 'cancelled' | 'failed';
    readonly finishReason: string;
    readonly text: string;
    readonly error?: { code: string; message: string; retryable: boolean };
    readonly parts?: readonly MessagePart[];
    readonly continuation?: boolean;
  }): Promise<Record<string, unknown> | undefined> {
    const update = await finalizeUpdate(input);
    return update?.['metadata'] as Record<string, unknown> | undefined;
  }

  it('records a filtered answer as an error notice', async () => {
    const metadata = await finalizeAndRead({
      status: 'completed',
      finishReason: 'content_filter',
      text: 'partial',
    });
    expect(metadata?.['error']).toMatchObject({
      code: 'content_filtered',
      retryable: false,
    });
  });

  it('records the failure code and message for a failed generation', async () => {
    const metadata = await finalizeAndRead({
      status: 'failed',
      finishReason: 'error',
      text: 'partial',
      error: { code: 'provider_unavailable', message: 'Provider down', retryable: true },
    });
    expect(metadata?.['error']).toMatchObject({
      code: 'provider_unavailable',
      message: 'Provider down',
      retryable: true,
    });
  });

  it('records an empty completion as an error notice', async () => {
    const metadata = await finalizeAndRead({
      status: 'completed',
      finishReason: 'stop',
      text: '',
    });
    expect(metadata?.['error']).toMatchObject({ code: 'empty_response' });
  });

  it('records a paused-turn overflow as an error notice', async () => {
    const metadata = await finalizeAndRead({
      status: 'completed',
      finishReason: 'pause_turn_exceeded',
      text: 'partial',
    });
    expect(metadata?.['error']).toMatchObject({ code: 'stopped_early' });
  });

  it('keeps normal completions and user cancels silent', async () => {
    const completed = await finalizeAndRead({
      status: 'completed',
      finishReason: 'stop',
      text: 'complete answer',
    });
    expect(completed?.['error']).toBeNull();

    const cancelled = await finalizeAndRead({
      status: 'cancelled',
      finishReason: 'user_cancel',
      text: 'partial',
    });
    expect(cancelled?.['error']).toBeNull();
  });

  it('keeps a failed continuation continuable', async () => {
    const update = await finalizeUpdate({
      status: 'failed',
      finishReason: 'error',
      text: 'partial',
      continuation: true,
      error: { code: 'provider_unavailable', message: 'Provider down', retryable: true },
    });
    expect(update?.['status']).toBe('incomplete');
    expect(update?.['finishReason']).toBe('length');
    expect((update?.['metadata'] as Record<string, unknown> | undefined)?.['error']).toMatchObject({
      code: 'provider_unavailable',
    });
  });
});
