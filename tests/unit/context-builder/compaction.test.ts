import { describe, expect, it } from 'vitest';
import type { MessagePart, MessageWithParts } from '@/conversations/domain/conversation.ts';
import { buildContext } from '@/context-builder/context-builder.ts';
import type { ModelRuntimeConfig, ProviderRuntimeConfig } from '@/providers/domain/capabilities.ts';

const NOW = new Date('2026-11-01T10:00:00.000Z');

function model(overrides: Partial<ModelRuntimeConfig> = {}): ModelRuntimeConfig {
  return {
    modelId: 'model-1',
    providerId: 'provider-1',
    apiModelId: 'fake-model',
    displayName: 'Fake Model',
    capabilities: {
      streaming: true,
      vision: false,
      documents: { pdf: false },
      imageGeneration: null,
      documentGeneration: false,
      systemPrompt: true,
      tools: false,
      contextWindow: 100_000,
      maxOutputTokens: 4096,
    },
    maxOutputTokens: 4096,
    defaultMaxOutputTokens: 4096,
    quotaWeight: 1,
    config: {},
    ...overrides,
  };
}

function provider(): ProviderRuntimeConfig {
  return {
    providerId: 'provider-1',
    key: 'fake',
    adapter: 'fake',
    config: {},
    secrets: {},
  };
}

function part(seq: number, overrides: Partial<MessagePart> = {}): MessagePart {
  return {
    id: `p-${seq}`,
    messageId: `m-${seq}`,
    position: 0,
    type: 'text',
    status: 'complete',
    textContent: `message ${seq}`,
    data: {},
    fileId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function message(seq: number, role: 'user' | 'assistant', parts?: MessagePart[]): MessageWithParts {
  return {
    message: {
      id: `m-${seq}`,
      conversationId: 'conv-1',
      seq,
      role,
      status: 'complete',
      finishReason: 'stop',
      supersededBy: null,
      metadata: {},
      createdAt: NOW,
      completedAt: NOW,
    },
    parts: parts ?? [part(seq)],
  };
}

function history(): MessageWithParts[] {
  return [
    message(1, 'user'),
    message(2, 'assistant'),
    message(3, 'user'),
    message(4, 'assistant'),
  ];
}

describe('context builder compaction summaries', () => {
  it('replaces messages at or below the checkpoint with a summary', () => {
    const built = buildContext({
      requestId: 'req-1',
      generationId: 'gen-1',
      model: model(),
      provider: provider(),
      newParts: [{ type: 'text', text: 'new question' }],
      history: history(),
      userIdHash: 'hash',
      compaction: { summary: 'older summary', throughSeq: 2 },
    });

    const messages = built.request.messages;
    expect(messages).toHaveLength(3);
    expect(messages[0]?.role).toBe('user');
    const summaryText = messages[0]?.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n');
    expect(summaryText).toContain('[Previous conversation summary]:');
    expect(summaryText).toContain('older summary');
    expect(summaryText).toContain('message 3');
    expect(JSON.stringify(messages)).not.toContain('message 1');
    expect(built.truncation.compactedMessageCount).toBe(2);
    expect(built.truncation.truncated).toBe(false);
  });

  it('omits a summary that cannot fit and falls back to the sliding window', () => {
    const built = buildContext({
      requestId: 'req-1',
      generationId: 'gen-1',
      model: model({
        capabilities: { ...model().capabilities, contextWindow: 5000 },
        maxOutputTokens: 100,
        defaultMaxOutputTokens: 100,
      }),
      provider: provider(),
      newParts: [{ type: 'text', text: 'hi' }],
      history: history(),
      maxOutputTokensOverride: 100,
      minOutputTokens: 100,
      userIdHash: 'hash',
      compaction: { summary: 'x'.repeat(20_000), throughSeq: 2 },
    });

    expect(JSON.stringify(built.request.messages)).not.toContain('[Previous conversation summary]');
    expect(built.request.messages).toHaveLength(5);
    expect(JSON.stringify(built.request.messages)).toContain('message 1');
  });

  it('keeps supporting provider-native compaction anchors', () => {
    const native = [
      message(1, 'user'),
      message(2, 'assistant', [
        part(2, {
          type: 'compaction',
          textContent: null,
          data: { provider: 'fake', payload: { content: 'native summary' } },
        }),
      ]),
      message(3, 'user'),
      message(4, 'assistant'),
    ];
    const built = buildContext({
      requestId: 'req-1',
      generationId: 'gen-1',
      model: model({
        capabilities: {
          ...model().capabilities,
          compaction: { triggerTokens: 50_000 },
        },
      }),
      provider: provider(),
      newParts: [{ type: 'text', text: 'next' }],
      history: native,
      userIdHash: 'hash',
    });
    expect(JSON.stringify(built.request.messages)).toContain('native summary');
  });
});
