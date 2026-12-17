import { describe, expect, it } from 'vitest';
import type { MessagePart, MessageWithParts } from '@/conversations/domain/conversation.ts';
import {
  appendInstruction,
  buildCompactionInstruction,
  buildTranscript,
  compactionBufferTokens,
  compactionTriggerTokens,
  estimateHistoryTokens,
  historyToNormalizedMessages,
  selectCompactionRange,
  truncateSummary,
} from '@/generations/application/compaction.ts';

function message(
  seq: number,
  role: 'user' | 'assistant',
  text: string,
  extraParts: Partial<MessagePart>[] = [],
): MessageWithParts {
  const parts: MessagePart[] = [
    {
      id: `p-${seq}`,
      messageId: `m-${seq}`,
      position: 0,
      type: 'text',
      status: 'complete',
      textContent: text,
      data: {},
      fileId: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
    ...extraParts.map((part, index) => ({
      id: `p-${seq}-${index}`,
      messageId: `m-${seq}`,
      position: index + 1,
      type: 'text' as const,
      status: 'complete' as const,
      textContent: null,
      data: {},
      fileId: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...part,
    })),
  ];
  return {
    message: {
      id: `m-${seq}`,
      conversationId: 'c-1',
      seq,
      role,
      status: 'complete',
      finishReason: 'stop',
      supersededBy: null,
      metadata: {},
      createdAt: new Date(0),
      completedAt: new Date(0),
    },
    parts,
  };
}

describe('compaction budget helpers', () => {
  it('keeps at least 16k free but never more than half the window', () => {
    expect(compactionBufferTokens(128_000, 15)).toBe(19_200);
    expect(compactionBufferTokens(32_000, 15)).toBe(16_000);
    expect(compactionBufferTokens(8_000, 15)).toBe(4_000);
    expect(compactionTriggerTokens(128_000, 15)).toBe(108_800);
  });
});

describe('selectCompactionRange', () => {
  it('keeps the newest tokens and anchors on the last excluded assistant turn', () => {
    const history = Array.from({ length: 10 }, (_, index) => {
      const seq = index + 1;
      return message(seq, seq % 2 === 1 ? 'user' : 'assistant', 'x'.repeat(1000));
    });
    const selected = selectCompactionRange(history, 0, 1500);
    expect(selected).not.toBeNull();
    expect(selected?.throughSeq).toBe(4);
    expect(selected?.range.map((item) => item.message.seq)).toEqual([1, 2, 3, 4]);
  });

  it('only considers messages after the previous checkpoint', () => {
    const history = Array.from({ length: 10 }, (_, index) => {
      const seq = index + 1;
      return message(seq, seq % 2 === 1 ? 'user' : 'assistant', 'x'.repeat(1000));
    });
    const selected = selectCompactionRange(history, 6, 500);
    expect(selected?.range.map((item) => item.message.seq)).toEqual([7, 8]);
    expect(selected?.throughSeq).toBe(8);
  });

  it('returns null when the whole conversation can be kept', () => {
    const history = [message(1, 'user', 'hello'), message(2, 'assistant', 'hi')];
    expect(selectCompactionRange(history, 0, 15_000)).toBeNull();
  });

  it('returns null when there is no older assistant turn to summarize', () => {
    const history = [
      message(1, 'user', 'a'.repeat(5_000)),
      message(2, 'user', 'b'.repeat(5_000)),
      message(3, 'user', 'c'.repeat(5_000)),
    ];
    expect(selectCompactionRange(history, 0, 0)).toBeNull();
  });

  it('keeps at least the last two messages when keepTokens is zero', () => {
    const history = Array.from({ length: 6 }, (_, index) => {
      const seq = index + 1;
      return message(seq, seq % 2 === 1 ? 'user' : 'assistant', 'x'.repeat(2000));
    });
    const selected = selectCompactionRange(history, 0, 0);
    expect(selected?.range.map((item) => item.message.seq)).toEqual([1, 2, 3, 4]);
    expect(selected?.throughSeq).toBe(4);
  });
});

describe('history conversion', () => {
  it('renders attachments as placeholders and joins adjacent roles', () => {
    const range = [
      message(1, 'user', 'look', [
        { type: 'image', data: { name: 'photo.png' } },
        { type: 'document', data: { name: 'spec.pdf', extractedText: 'hello pdf' } },
      ]),
      message(2, 'user', 'also this'),
      message(3, 'assistant', 'got it'),
    ];
    const normalized = historyToNormalizedMessages(range);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]?.role).toBe('user');
    expect(JSON.stringify(normalized[0])).toContain('[Image: photo.png]');
    expect(JSON.stringify(normalized[0])).toContain('[Document: spec.pdf]');
    expect(JSON.stringify(normalized[0])).toContain('also this');
    expect(buildTranscript(range)).toContain('Assistant: got it');
  });

  it('appends the instruction as its own user turn', () => {
    const messages = appendInstruction(
      [{ role: 'assistant', parts: [{ type: 'text', text: 'answer' }] }],
      'summarize',
    );
    expect(messages).toHaveLength(2);
    expect(messages[1]).toEqual({ role: 'user', parts: [{ type: 'text', text: 'summarize' }] });
  });
});

describe('instruction and limits', () => {
  it('includes the previous summary and language directive', () => {
    const instruction = buildCompactionInstruction('Prompt', 'Old summary');
    expect(instruction).toContain('Prompt');
    expect(instruction).toContain('Existing summary to update');
    expect(instruction).toContain('Old summary');
    expect(instruction).toContain('same language');
  });

  it('truncates oversized summaries', () => {
    expect(truncateSummary('x'.repeat(30_000))).toHaveLength(20_000);
  });

  it('counts only history after the checkpoint', () => {
    const history = [message(1, 'user', 'a'.repeat(400)), message(2, 'assistant', 'b'.repeat(400))];
    expect(estimateHistoryTokens(history, 1)).toBeLessThan(estimateHistoryTokens(history, 0));
  });
});
