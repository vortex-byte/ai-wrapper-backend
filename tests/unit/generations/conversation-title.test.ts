import { describe, expect, it } from 'vitest';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import type { JobQueue } from '@/jobs/ports/job-queue.ts';
import { applyConversationTitle } from '@/generations/application/conversation-title.ts';

const CONVERSATION_ID = '0192a000-0000-7000-8000-000000000001';

interface Harness {
  readonly titles: string[];
  readonly enqueued: { type: string; payload: unknown; dedupeKey?: string }[];
  readonly run: (isFirstTurn: boolean) => Promise<void>;
}

function harness(options: { readonly enqueueFails?: boolean } = {}): Harness {
  const titles: string[] = [];
  const enqueued: { type: string; payload: unknown; dedupeKey?: string }[] = [];

  const conversations = {
    setTitleIfDefault: (_id: string, title: string) => {
      titles.push(title);
      return Promise.resolve();
    },
  } as unknown as ConversationRepository;

  const jobQueue = {
    enqueue: (input: { type: string; payload: unknown; dedupeKey?: string }) => {
      if (options.enqueueFails === true) return Promise.reject(new Error('queue down'));
      enqueued.push({
        type: input.type,
        payload: input.payload,
        ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
      });
      return Promise.resolve('job-1');
    },
  } as unknown as JobQueue;

  return {
    titles,
    enqueued,
    run: (isFirstTurn: boolean) =>
      applyConversationTitle(
        { conversations, jobQueue },
        {
          conversationId: CONVERSATION_ID,
          prompt: 'Plan the quarterly budget',
          requestId: 'req-1',
          isFirstTurn,
        },
        {
          client: {
            async query(): Promise<unknown> {
              return undefined;
            },
          },
        } as never,
      ),
  };
}

describe('applyConversationTitle', () => {
  it('queues the title job on the first turn', async () => {
    const h = harness();

    await h.run(true);

    expect(h.titles).toEqual([]);
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]?.type).toBe('conversation.title_generate');
    expect(h.enqueued[0]?.dedupeKey).toBe(`conversation-title:${CONVERSATION_ID}`);
    expect(h.enqueued[0]?.payload).toEqual({
      conversationId: CONVERSATION_ID,
      prompt: 'Plan the quarterly budget',
      requestId: 'req-1',
    });
  });

  it('does nothing on later turns', async () => {
    const h = harness();

    await h.run(false);

    expect(h.titles).toEqual([]);
    expect(h.enqueued).toEqual([]);
  });

  it('falls back to the first prompt when the queue is unavailable', async () => {
    const h = harness({ enqueueFails: true });

    await h.run(true);

    expect(h.titles).toEqual(['Plan the quarterly budget']);
    expect(h.enqueued).toEqual([]);
  });
});
