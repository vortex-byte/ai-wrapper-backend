import { afterEach, describe, expect, it, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import {
  AnthropicAdapter,
  isModernEffortModel,
  type AnthropicClientLike,
} from '@/providers/infrastructure/adapters/anthropic/adapter.ts';
import { makeChatRequest } from '@/providers/infrastructure/fake/fake-provider.ts';
import type {
  NormalizedChatRequest,
  ProviderRuntimeConfig,
} from '@/providers/domain/capabilities.ts';
import type { GenerationEvent } from '@/providers/domain/pal.ts';
import { jsonResponse, stubFetch } from './fetch-stub.ts';

function createMockAnthropicClient(events: unknown[]): AnthropicClientLike {
  return {
    models: {
      async list() {
        return { data: [{ id: 'claude-3-5-sonnet-20241022' }] };
      },
    },
    messages: {
      async create() {
        return (async function* () {
          for (const ev of events) {
            yield ev;
          }
        })();
      },
    },
  };
}

function makeAnthropicRequest(
  overrides: Partial<NormalizedChatRequest> = {},
): NormalizedChatRequest {
  return makeChatRequest({
    model: {
      modelId: 'm-anthropic',
      providerId: 'p-anthropic',
      apiModelId: 'claude-3-5-sonnet-20241022',
      displayName: 'Claude 3.5 Sonnet',
      capabilities: {
        streaming: true,
        vision: true,
        documents: { pdf: true },
        imageGeneration: null,
        documentGeneration: false,
        systemPrompt: true,
        tools: false,
        contextWindow: 200000,
        maxOutputTokens: 8192,
      },
      maxOutputTokens: 8192,
      defaultMaxOutputTokens: 4096,
      quotaWeight: 1,
      config: {},
    },
    provider: {
      providerId: 'p-anthropic',
      key: 'anthropic',
      adapter: 'anthropic',
      config: {},
      secrets: { apiKey: 'sk-ant-test-key-01234567890123456789' },
    },
    ...overrides,
  });
}

describe('AnthropicAdapter (Unit)', () => {
  it('translates Anthropic streaming messages and tracks usage', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: {
          id: 'msg-claude-1',
          usage: { input_tokens: 25 },
        },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Bonjour' },
      },
      {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: ' le monde' },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 12 },
      },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));

    const req = makeChatRequest({
      model: {
        modelId: 'm-anthropic',
        providerId: 'p-anthropic',
        apiModelId: 'claude-3-5-sonnet-20241022',
        displayName: 'Claude 3.5 Sonnet',
        capabilities: {
          streaming: true,
          vision: true,
          documents: { pdf: true },
          imageGeneration: null,
          documentGeneration: false,
          systemPrompt: true,
          tools: false,
          contextWindow: 200000,
          maxOutputTokens: 8192,
        },
        maxOutputTokens: 8192,
        defaultMaxOutputTokens: 4096,
        quotaWeight: 1,
        config: {},
      },
      provider: {
        providerId: 'p-anthropic',
        key: 'anthropic',
        adapter: 'anthropic',
        config: {},
        secrets: { apiKey: 'sk-ant-test-key-01234567890123456789' },
      },
    });

    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    expect(events[0]).toEqual({ type: 'started', providerRequestId: 'msg-claude-1' });
    expect(events[1]).toEqual({ type: 'part_started', index: 0, partType: 'text' });
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text)).toEqual([
      'Bonjour',
      ' le monde',
    ]);
    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 25,
        outputTokens: 12,
        source: 'provider',
      },
      final: true,
    });
    expect(events.at(-1)).toEqual({ type: 'finished', reason: 'stop' });
  });

  it('captures prompt caching tokens from message_start usage', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: {
          id: 'msg-claude-cache',
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 20,
          },
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Cached answer' },
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 5 },
      },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const req = makeChatRequest({
      model: {
        modelId: 'm-anthropic',
        providerId: 'p-anthropic',
        apiModelId: 'claude-3-5-sonnet-20241022',
        displayName: 'Claude 3.5 Sonnet',
        capabilities: {
          streaming: true,
          vision: true,
          documents: { pdf: true },
          imageGeneration: null,
          documentGeneration: false,
          systemPrompt: true,
          tools: false,
          contextWindow: 200000,
          maxOutputTokens: 8192,
        },
        maxOutputTokens: 8192,
        defaultMaxOutputTokens: 4096,
        quotaWeight: 1,
        config: {},
      },
      provider: {
        providerId: 'p-anthropic',
        key: 'anthropic',
        adapter: 'anthropic',
        config: {},
        secrets: { apiKey: 'sk-ant-test-key-01234567890123456789' },
      },
    });
    const events: GenerationEvent[] = [];

    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 200,
        outputTokens: 5,
        cachedInputTokens: 80,
        source: 'provider',
      },
      final: true,
    });
  });

  it('handles content_block_start, multiple blocks, and content_block_stop', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: { id: 'msg-multi-block', usage: { input_tokens: 10 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'First block' },
      },
      {
        type: 'content_block_stop',
        index: 0,
      },
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'Second block' },
      },
      {
        type: 'content_block_stop',
        index: 1,
      },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 6 },
      },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const req = makeAnthropicRequest();
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: 'started', providerRequestId: 'msg-multi-block' },
      { type: 'part_started', index: 0, partType: 'text' },
      { type: 'text_delta', index: 0, text: 'First block' },
      { type: 'part_done', index: 0 },
      { type: 'part_started', index: 1, partType: 'text' },
      { type: 'text_delta', index: 1, text: 'Second block' },
      { type: 'part_done', index: 1 },
      {
        type: 'usage',
        usage: { inputTokens: 10, outputTokens: 6, source: 'provider' },
        final: true,
      },
      { type: 'finished', reason: 'stop' },
    ]);
  });

  it('handles mid-stream error events and aborts without emitting finished', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: { id: 'msg-err', usage: { input_tokens: 15 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Partial text' },
      },
      {
        type: 'error',
        error: { type: 'overloaded_error', message: 'Anthropic is overloaded' },
      },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const req = makeAnthropicRequest();
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    const lastEvent = events.at(-1);
    expect(lastEvent?.type).toBe('error');
    if (lastEvent?.type === 'error') {
      expect(lastEvent.error.category).toBe('service_busy');
      expect(lastEvent.error.retryable).toBe(true);
    }
    expect(events.some((e) => e.type === 'finished')).toBe(false);
  });

  it('maps stop reasons refusal to content_filter and model_context_window_exceeded to length', async () => {
    const testReason = async (stopReason: string) => {
      const mockEvents = [
        {
          type: 'message_start',
          message: { id: 'msg-stop-test', usage: { input_tokens: 5 } },
        },
        {
          type: 'message_delta',
          delta: { stop_reason: stopReason },
          usage: { output_tokens: 2 },
        },
      ];
      const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
      const req = makeAnthropicRequest();
      const events: GenerationEvent[] = [];
      for await (const event of adapter.execute(req, {
        signal: new AbortController().signal,
        deadline: Date.now() + 5000,
      })) {
        events.push(event);
      }
      return (events.find((e) => e.type === 'finished') as { reason: string } | undefined)?.reason;
    };

    expect(await testReason('refusal')).toBe('content_filter');
    expect(await testReason('model_context_window_exceeded')).toBe('length');
    expect(await testReason('pause_turn_exceeded')).toBe('pause_turn_exceeded');
  });

  it('translates Anthropic 413 request_too_large to context_too_large', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.APIError(
      413,
      { type: 'error', error: { type: 'request_too_large', message: 'Request exceeds max tokens' } },
      'Request exceeds max tokens',
      new Headers(),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('context_too_large');
    expect(translated.retryable).toBe(false);
  });

  it('translates 529 overloaded_error with retry-after header', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.APIError(
      529,
      { type: 'error', error: { type: 'overloaded_error', message: 'Service overloaded' } },
      'Service overloaded',
      new Headers({ 'retry-after': '12' }),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('service_busy');
    expect(translated.retryable).toBe(true);
    expect(translated.retryAfterMs).toBe(12000);
  });

  it('formats requests with non-empty content and ensures first message is user', () => {
    const adapter = new AnthropicAdapter();

    const req = makeChatRequest({
      messages: [
        {
          role: 'assistant',
          parts: [],
        },
        {
          role: 'user',
          parts: [{ type: 'text', text: 'Hello' }],
        },
      ],
    });

    const providerReq = adapter.toProviderRequest(req) as {
      messages: Array<{ role: string; content: string }>;
    };

    expect(providerReq.messages.length).toBeGreaterThanOrEqual(2);
    expect(providerReq.messages[0]?.role).toBe('user');
    for (const msg of providerReq.messages) {
      expect(msg.content.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('maps the requested reasoning effort to an extended-thinking budget', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      reasoningEffort: 'high',
      maxOutputTokens: 8192,
      temperature: 0.3,
      topP: 0.8,
    });
    const params = adapter.toProviderRequest(req) as {
      thinking?: { type: string; budget_tokens: number };
      temperature?: number;
      top_p?: number;
    };

    expect(params.thinking).toEqual({ type: 'enabled', budget_tokens: 4096 });
    // Extended thinking rejects sampling overrides.
    expect(params.temperature).toBeUndefined();
    expect(params.top_p).toBeUndefined();
  });

  it('maps reasoning effort to output_config.effort and suppresses sampling parameters for modern models', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      model: {
        ...makeAnthropicRequest().model,
        apiModelId: 'claude-opus-4-7',
      },
      reasoningEffort: 'high',
      temperature: 0.7,
      topP: 0.9,
    });
    const params = adapter.toProviderRequest(req) as {
      output_config?: { effort: string };
      thinking?: unknown;
      temperature?: number;
      top_p?: number;
    };

    expect(params.output_config).toEqual({ effort: 'high' });
    expect(params.thinking).toEqual({ type: 'adaptive' });
    expect(params.temperature).toBeUndefined();
    expect(params.top_p).toBeUndefined();
  });

  it('suppresses sampling parameters for modern models even when reasoning effort is not requested', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      model: {
        ...makeAnthropicRequest().model,
        apiModelId: 'claude-opus-4-7',
      },
      temperature: 0.7,
      topP: 0.9,
    });
    const params = adapter.toProviderRequest(req) as {
      output_config?: { effort: string };
      thinking?: unknown;
      temperature?: number;
      top_p?: number;
    };

    expect(params.output_config).toBeUndefined();
    expect(params.thinking).toBeUndefined();
    expect(params.temperature).toBeUndefined();
    expect(params.top_p).toBeUndefined();
  });

  it('skips thinking when the output budget leaves no room', () => {
    const adapter = new AnthropicAdapter();
    const params = adapter.toProviderRequest(
      makeAnthropicRequest({ reasoningEffort: 'max', maxOutputTokens: 1024 }),
    ) as { thinking?: unknown };

    expect(params.thinking).toBeUndefined();
  });

  it('translates Anthropic 429 rate limit errors with retry-after header', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.RateLimitError(
      429,
      { type: 'error', error: { type: 'rate_limit_error', message: 'Rate limit hit' } },
      'Rate limit hit',
      new Headers({ 'retry-after': '5' }),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('provider_rate_limited');
    expect(translated.retryable).toBe(true);
    expect(translated.retryAfterMs).toBe(5000);
  });

  it('maps a 409 conflict_error to a non-retryable invalid_request', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.APIError(
      409,
      {
        type: 'error',
        error: { type: 'conflict_error', message: 'Resource was modified concurrently' },
      },
      'Conflict',
      new Headers(),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('invalid_request');
    expect(translated.retryable).toBe(false);
    expect(translated.providerStatus).toBe(409);
    expect(translated.providerCode).toBe('conflict_error');
  });

  it('translates prompt too long error to context_too_large', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.BadRequestError(
      400,
      { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long' } },
      'prompt is too long',
      new Headers(),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('context_too_large');
    expect(translated.retryable).toBe(false);
  });

  it('keeps the provider message from the wrapped SDK error body', () => {
    const adapter = new AnthropicAdapter();
    // The SDK stores the whole response envelope on `.error`, so the actionable text is nested.
    const error = new Anthropic.BadRequestError(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Your credit balance is too low to access the Anthropic API.',
        },
      },
      '400 {"type":"error","error":{"type":"invalid_request_error","message":"bad"}}',
      new Headers(),
    );

    const translated = adapter.translateError(error);
    expect(translated.internalMessage).toBe(
      'Your credit balance is too low to access the Anthropic API.',
    );
    expect(translated.providerCode).toBe('invalid_request_error');
    expect(translated.providerStatus).toBe(400);
  });

  it('classifies a 400 billing rejection as provider_unavailable, not invalid_request', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.BadRequestError(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message:
            'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
        },
      },
      'Bad Request',
      new Headers(),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('provider_unavailable');
    expect(translated.retryable).toBe(false);
    expect(translated.internalMessage).toContain('credit balance is too low');
  });

  it('falls back to the SDK message when the error body has no message', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.BadRequestError(400, undefined, 'Body missing', new Headers());

    const translated = adapter.translateError(error);
    expect(translated.internalMessage).toContain('Body missing');
  });

  it('keeps the sanitized message for bare mid-stream error events', () => {
    const adapter = new AnthropicAdapter();
    const translated = adapter.translateError({
      type: 'invalid_request_error',
      message: 'max_tokens: 200000 > 64000, which is the maximum allowed',
    });

    expect(translated.category).toBe('invalid_request');
    expect(translated.internalMessage).toContain('max_tokens');
  });

  it('translates 500 internal error with retry-after header', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.InternalServerError(
      500,
      { type: 'error', error: { type: 'api_error', message: 'Internal error' } },
      'Internal error',
      new Headers({ 'retry-after': '3' }),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('provider_unavailable');
    expect(translated.retryable).toBe(true);
    expect(translated.retryAfterMs).toBe(3000);
  });

  it('translates plain object mid-stream error events', () => {
    const adapter = new AnthropicAdapter();

    const overloaded = adapter.translateError({
      type: 'overloaded_error',
      message: 'Capacity full',
    });
    expect(overloaded.category).toBe('service_busy');
    expect(overloaded.retryable).toBe(true);

    const rateLimit = adapter.translateError({
      type: 'rate_limit_error',
      message: 'Rate limit',
    });
    expect(rateLimit.category).toBe('provider_rate_limited');
    expect(rateLimit.retryable).toBe(true);
  });

  it('maps SDK timeout and abort errors to timeout/cancelled', () => {
    const adapter = new AnthropicAdapter();

    const timedOut = adapter.translateError(new Anthropic.APIConnectionTimeoutError());
    expect(timedOut.category).toBe('generation_timeout');
    expect(timedOut.retryable).toBe(true);

    const aborted = adapter.translateError(new Anthropic.APIUserAbortError());
    expect(aborted.category).toBe('generation_cancelled');
    expect(aborted.retryable).toBe(false);
  });

  it('maps HTTP 408 to generation_timeout', () => {
    const adapter = new AnthropicAdapter();
    const error = new Anthropic.APIError(
      408,
      { type: 'error', error: { type: 'timeout_error', message: 'Request timed out' } },
      'Request timed out',
      new Headers(),
    );

    const translated = adapter.translateError(error);
    expect(translated.category).toBe('generation_timeout');
    expect(translated.retryable).toBe(true);
  });

  it('handles empty messages array and combines adjacent turns of same role', () => {
    const adapter = new AnthropicAdapter();

    const emptyReq = makeChatRequest({ messages: [] });
    const emptyProviderReq = adapter.toProviderRequest(emptyReq) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(emptyProviderReq.messages).toEqual([{ role: 'user', content: ' ' }]);

    const adjacentReq = makeChatRequest({
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'Part 1' }] },
        { role: 'user', parts: [{ type: 'text', text: 'Part 2' }] },
      ],
    });
    const adjacentProviderReq = adapter.toProviderRequest(adjacentReq) as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(adjacentProviderReq.messages).toEqual([
      { role: 'user', content: 'Part 1\n\nPart 2' },
    ]);
  });

  it('replays a stored compaction block as the first assistant block', () => {
    const adapter = new AnthropicAdapter();
    const req = makeChatRequest({
      messages: [
        {
          role: 'assistant',
          parts: [
            {
              type: 'compaction',
              provider: 'anthropic',
              payload: { type: 'compaction', content: 'summary' },
            },
            { type: 'text', text: 'answer after compaction' },
          ],
        },
        { role: 'user', parts: [{ type: 'text', text: 'next question' }] },
      ],
    });

    const providerReq = adapter.toProviderRequest(req) as {
      messages: Array<{ role: string; content: unknown }>;
      context_management?: unknown;
    };

    expect(providerReq.messages[0]).toEqual({
      role: 'assistant',
      content: [
        { type: 'compaction', content: 'summary' },
        { type: 'text', text: 'answer after compaction' },
      ],
    });
    // The default test model declares no compaction capability, so no edit is requested.
    expect(providerReq.context_management).toBeUndefined();
  });

  it('requests compaction with the beta header when the model supports it', async () => {
    let capturedParams: Record<string, unknown> | undefined;
    let capturedHeaders: Record<string, string> | undefined;

    const adapter = new AnthropicAdapter(() => ({
      models: {
        async list() {
          return { data: [] };
        },
      },
      messages: {
        async create(params: unknown, options?: { headers?: Record<string, string> }) {
          capturedParams = params as Record<string, unknown>;
          capturedHeaders = options?.headers;
          return (async function* () {
            yield {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 1 },
            };
          })();
        },
      },
    }));

    const req = makeAnthropicRequest({
      model: {
        ...makeAnthropicRequest().model,
        capabilities: {
          ...makeAnthropicRequest().model.capabilities,
          compaction: {},
        },
      },
    });

    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      void event;
    }

    expect(capturedParams?.['context_management']).toEqual({
      edits: [{ type: 'compact_20260112', trigger: { type: 'input_tokens', value: 160_000 } }],
    });
    expect(capturedHeaders?.['anthropic-beta']).toContain('compact-2026-01-12');
    expect(capturedHeaders?.['anthropic-beta']).toContain('compact-2026-09-04');
  });

  it('attaches the compaction beta headers from the capability when the window is too small for an edit', async () => {
    let capturedParams: Record<string, unknown> | undefined;
    let capturedHeaders: Record<string, string> | undefined;

    const adapter = new AnthropicAdapter(() => ({
      models: {
        async list() {
          return { data: [] };
        },
      },
      messages: {
        async create(params: unknown, options?: { headers?: Record<string, string> }) {
          capturedParams = params as Record<string, unknown>;
          capturedHeaders = options?.headers;
          return (async function* () {
            yield {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 1 },
            };
          })();
        },
      },
    }));

    const base = makeAnthropicRequest();
    const req = makeAnthropicRequest({
      model: {
        ...base.model,
        capabilities: { ...base.model.capabilities, contextWindow: 60_000, compaction: {} },
      },
    });

    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      void event;
    }

    expect(capturedParams?.['context_management']).toBeUndefined();
    expect(capturedHeaders?.['anthropic-beta']).toContain('compact-2026-01-12');
    expect(capturedHeaders?.['anthropic-beta']).toContain('compact-2026-09-04');
  });

  it('emits a compaction event and keeps generating after it', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: { id: 'msg-compaction', usage: { input_tokens: 100 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'compaction', content: null },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'compaction_delta', content: 'summary' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'After' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(makeAnthropicRequest(), {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    expect(events.find((e) => e.type === 'compaction')).toEqual({
      type: 'compaction',
      provider: 'anthropic',
      payload: { type: 'compaction', content: 'summary' },
    });
    expect(
      events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text),
    ).toEqual(['After']);
  });

  it('ignores a compaction block whose summary was not generated', async () => {
    const mockEvents = [
      { type: 'message_start', message: { id: 'msg-null', usage: { input_tokens: 10 } } },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'compaction', content: null },
      },
      { type: 'content_block_delta', index: 0, delta: { type: 'compaction_delta', content: null } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(makeAnthropicRequest(), {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    expect(events.find((e) => e.type === 'compaction')).toBeUndefined();
  });

  it('attaches the beta header when replaying a historical compaction block even without model compaction capability', async () => {
    let capturedHeaders: Record<string, string> | undefined;

    const adapter = new AnthropicAdapter(() => ({
      models: {
        async list() {
          return { data: [] };
        },
      },
      messages: {
        async create(_params: unknown, options?: { headers?: Record<string, string> }) {
          capturedHeaders = options?.headers;
          return (async function* () {
            yield {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 1 },
            };
          })();
        },
      },
    }));

    const req = makeAnthropicRequest({
      messages: [
        {
          role: 'assistant',
          parts: [
            {
              type: 'compaction',
              provider: 'anthropic',
              payload: { type: 'compaction', content: 'prior summary' },
            },
          ],
        },
        { role: 'user', parts: [{ type: 'text', text: 'follow up' }] },
      ],
    });

    for await (const event of adapter.execute(req, {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      void event;
    }

    expect(capturedHeaders?.['anthropic-beta']).toContain('compact-2026-09-04');
    expect(capturedHeaders?.['anthropic-beta']).toContain('compact-2026-01-12');
  });

  it('emits on-demand whole compaction block with signature from content_block_start', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: { id: 'msg-ondemand', usage: { input_tokens: 100 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'compaction',
          content: 'complete on-demand summary',
          signature: 'sig_demand_xyz',
        },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(makeAnthropicRequest(), {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    expect(events.find((e) => e.type === 'compaction')).toEqual({
      type: 'compaction',
      provider: 'anthropic',
      payload: {
        type: 'compaction',
        content: 'complete on-demand summary',
        signature: 'sig_demand_xyz',
      },
    });
  });

  it('aggregates compaction usage across iterations', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: {
          id: 'msg-iter',
          usage: {
            input_tokens: 50,
            cache_read_input_tokens: 10,
            iterations: [
              {
                type: 'compaction',
                input_tokens: 100,
                output_tokens: 20,
                cache_read_input_tokens: 5,
              },
            ],
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: {
          output_tokens: 15,
          iterations: [
            {
              type: 'compaction',
              output_tokens: 10,
            },
          ],
        },
      },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(makeAnthropicRequest(), {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent).toMatchObject({
      type: 'usage',
      usage: {
        inputTokens: 50 + 10 + 100 + 5,
        outputTokens: 15 + 20,
        cachedInputTokens: 10 + 5,
        source: 'provider',
      },
      final: true,
    });
  });

  it('resets iteration output tokens across pause_turn turns', async () => {
    let call = 0;
    const adapter = new AnthropicAdapter(() => ({
      models: { list: async () => ({ data: [] }) },
      messages: {
        async create() {
          call += 1;
          if (call === 1) {
            return (async function* () {
              yield {
                type: 'message_start',
                message: {
                  id: 'msg-turn-1',
                  usage: {
                    input_tokens: 30,
                    iterations: [{ type: 'compaction', input_tokens: 40, output_tokens: 25 }],
                  },
                },
              };
              yield {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'Turn 1 text' },
              };
              yield { type: 'content_block_stop', index: 0 };
              yield {
                type: 'message_delta',
                delta: { stop_reason: 'pause_turn' },
                usage: { output_tokens: 10 },
              };
            })();
          }
          return (async function* () {
            yield {
              type: 'message_start',
              message: { id: 'msg-turn-2', usage: { input_tokens: 10 } },
            };
            yield {
              type: 'content_block_start',
              index: 0,
              content_block: { type: 'text', text: '' },
            };
            yield {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'Turn 2 text' },
            };
            yield { type: 'content_block_stop', index: 0 };
            yield {
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 8 },
            };
          })();
        },
      },
    }));

    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(makeAnthropicRequest(), {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    const usageEvent = events.find((e) => e.type === 'usage');
    expect(usageEvent).toMatchObject({
      type: 'usage',
      usage: {
        inputTokens: 30 + 40 + 10,
        outputTokens: 25 + 10 + 8,
        source: 'provider',
      },
      final: true,
    });
  });

  it('omits sampling parameters under anthropic-version 2026-10-21 across all models', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      temperature: 0.7,
      topP: 0.9,
    });
    const params = adapter.toProviderRequest(req) as {
      temperature?: number;
      top_p?: number;
    };

    expect(params.temperature).toBeUndefined();
    expect(params.top_p).toBeUndefined();
  });

  it('permits sampling parameters for non-modern models when legacy anthropic-version is explicitly configured', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      provider: {
        ...makeAnthropicRequest().provider,
        config: { anthropicVersion: '2023-06-01' },
      },
      temperature: 0.7,
      topP: 0.9,
    });
    const params = adapter.toProviderRequest(req) as {
      temperature?: number;
      top_p?: number;
    };

    expect(params.temperature).toBe(0.7);
    expect(params.top_p).toBe(0.9);
  });

  it('configures adaptive thinking and effort for dot-notated modern model IDs', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      model: {
        ...makeAnthropicRequest().model,
        apiModelId: 'claude-opus-4.7',
      },
      reasoningEffort: 'high',
    });
    const params = adapter.toProviderRequest(req) as {
      output_config?: { effort: string };
      thinking?: { type: string };
    };

    expect(params.output_config).toEqual({ effort: 'high' });
    expect(params.thinking).toEqual({ type: 'adaptive' });
  });

  it('correctly classifies model versions with dot notation in isModernEffortModel', () => {
    expect(isModernEffortModel('claude-opus-4.7')).toBe(true);
    expect(isModernEffortModel('claude-sonnet-4.8')).toBe(true);
    expect(isModernEffortModel('claude-haiku-5.5')).toBe(true);
    expect(isModernEffortModel('claude-sonnet-4-6')).toBe(true);
    expect(isModernEffortModel('claude-3-5-sonnet-20241022')).toBe(false);
  });

  it('uses adaptive thinking instead of the deprecated enabled budget on Claude 4.6', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      model: { ...makeAnthropicRequest().model, apiModelId: 'claude-opus-4-6' },
      reasoningEffort: 'medium',
    });
    const params = adapter.toProviderRequest(req) as {
      output_config?: { effort: string };
      thinking?: { type: string };
    };

    expect(params.thinking).toEqual({ type: 'adaptive' });
    expect(params.output_config).toEqual({ effort: 'medium' });
  });

  it('omits thinking when no reasoningEffort is set on Claude 4.6', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      model: { ...makeAnthropicRequest().model, apiModelId: 'claude-opus-4-6' },
    });
    const params = adapter.toProviderRequest(req) as {
      thinking?: unknown;
      output_config?: unknown;
    };

    expect(params.thinking).toBeUndefined();
    expect(params.output_config).toBeUndefined();
  });

  it('defers compaction event emission until signature_delta has arrived at content_block_stop', async () => {
    const mockEvents = [
      {
        type: 'message_start',
        message: { id: 'msg-race', usage: { input_tokens: 100 } },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'compaction', content: null },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'compaction_delta', content: 'threshold summary' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'sig_crypto_123' },
      },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    ];

    const adapter = new AnthropicAdapter(() => createMockAnthropicClient(mockEvents));
    const events: GenerationEvent[] = [];
    for await (const event of adapter.execute(makeAnthropicRequest(), {
      signal: new AbortController().signal,
      deadline: Date.now() + 5000,
    })) {
      events.push(event);
    }

    const compactionEvents = events.filter((e) => e.type === 'compaction');
    expect(compactionEvents).toHaveLength(1);
    expect(compactionEvents[0]).toEqual({
      type: 'compaction',
      provider: 'anthropic',
      payload: {
        type: 'compaction',
        content: 'threshold summary',
        signature: 'sig_crypto_123',
      },
    });
  });

  it('enables automatic caching when the model declares promptCaching', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      system: 'You are a test assistant.',
      model: {
        ...makeAnthropicRequest().model,
        capabilities: {
          ...makeAnthropicRequest().model.capabilities,
          promptCaching: { supported: true },
        },
      },
    });
    const params = adapter.toProviderRequest(req) as {
      system?: unknown;
      cache_control?: { type: string };
    };

    expect(params.cache_control).toEqual({ type: 'ephemeral' });
    expect(params.system).toBe('You are a test assistant.');
  });

  it('inherits dialect support when the model omits the promptCaching capability', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({ system: 'You are a test assistant.' });
    const params = adapter.toProviderRequest(req) as {
      cache_control?: { type: string };
    };

    expect(params.cache_control).toEqual({ type: 'ephemeral' });
  });

  it('omits automatic caching when the capability declares supported: false', () => {
    const adapter = new AnthropicAdapter();
    const req = makeAnthropicRequest({
      system: 'You are a test assistant.',
      model: {
        ...makeAnthropicRequest().model,
        capabilities: {
          ...makeAnthropicRequest().model.capabilities,
          promptCaching: { supported: false },
        },
      },
    });
    const params = adapter.toProviderRequest(req) as {
      cache_control?: { type: string };
    };

    expect(params.cache_control).toBeUndefined();
  });

  it('omits the cache breakpoint when model config or provider config disables promptCaching', () => {
    const adapter = new AnthropicAdapter();

    const modelDisabledReq = makeAnthropicRequest({
      system: 'You are a test assistant.',
      model: {
        ...makeAnthropicRequest().model,
        config: { promptCaching: false },
        capabilities: {
          ...makeAnthropicRequest().model.capabilities,
          promptCaching: { supported: true },
        },
      },
    });
    const modelParams = adapter.toProviderRequest(modelDisabledReq) as {
      cache_control?: unknown;
    };
    expect(modelParams.cache_control).toBeUndefined();

    const providerDisabledReq = makeAnthropicRequest({
      system: 'You are a test assistant.',
      provider: {
        ...makeAnthropicRequest().provider,
        config: { promptCaching: false },
      },
      model: {
        ...makeAnthropicRequest().model,
        capabilities: {
          ...makeAnthropicRequest().model.capabilities,
          promptCaching: { supported: true },
        },
      },
    });
    const providerParams = adapter.toProviderRequest(providerDisabledReq) as {
      cache_control?: unknown;
    };
    expect(providerParams.cache_control).toBeUndefined();
  });
});

describe('AnthropicAdapter — model catalogue', () => {
  const COMPAT_BASE_URL = 'https://anthropic.internal.example';

  const compatProvider = (config: Record<string, unknown> = {}): ProviderRuntimeConfig => ({
    providerId: 'p-compat',
    key: 'compat',
    adapter: 'anthropic',
    baseUrl: COMPAT_BASE_URL,
    config,
    secrets: { apiKey: 'sk-ant-compat-key-01234567890123456789' },
  });

  const firstPartyProvider = (): ProviderRuntimeConfig => ({
    providerId: 'p-anthropic',
    key: 'anthropic',
    adapter: 'anthropic',
    config: {},
    secrets: { apiKey: 'sk-ant-test-key-01234567890123456789' },
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks a compatible endpoint for the same /v1/models catalogue as first-party', async () => {
    const requested: string[] = [];
    stubFetch((url) => {
      requested.push(url);
      return jsonResponse({ data: [{ id: 'claude-3-5-sonnet-20241022' }] });
    });

    const adapter = new AnthropicAdapter();
    await adapter.listModels({
      provider: firstPartyProvider(),
      signal: new AbortController().signal,
    });
    await adapter.listModels({
      provider: compatProvider(),
      signal: new AbortController().signal,
    });

    expect(requested).toHaveLength(2);
    expect(new URL(requested[0] ?? '').pathname).toBe('/v1/models');
    expect(new URL(requested[1] ?? '').pathname).toBe('/v1/models');
    expect(new URL(requested[0] ?? '').host).toBe('api.anthropic.com');
    expect(new URL(requested[1] ?? '').host).toBe('anthropic.internal.example');
  });

  it('maps a missing models endpoint to the catalogue sentinel', async () => {
    stubFetch(() => jsonResponse({ error: { message: 'not found' } }, 404));

    const adapter = new AnthropicAdapter();
    await expect(
      adapter.listModels({
        provider: compatProvider(),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('model_catalogue_unavailable');
  });

  it('maps a non-listable models endpoint to the catalogue sentinel', async () => {
    stubFetch(() => jsonResponse({ error: { message: 'method not allowed' } }, 405));

    const adapter = new AnthropicAdapter();
    await expect(
      adapter.listModels({
        provider: compatProvider(),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('model_catalogue_unavailable');
  });

  it('propagates other catalogue failures unchanged', async () => {
    stubFetch(() => jsonResponse({ error: { message: 'upstream boom' } }, 500));

    const adapter = new AnthropicAdapter();
    await expect(
      adapter.listModels({
        provider: compatProvider({ maxRetries: 0 }),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow(/500/);
  });

  it('reports a missing models endpoint as healthy with a manual-add hint', async () => {
    stubFetch(() => jsonResponse({ error: { message: 'not found' } }, 404));

    const adapter = new AnthropicAdapter();
    const result = await adapter.healthCheck({
      provider: compatProvider(),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(true);
    expect(result.detail).toBe('models endpoint unavailable; add models manually');
  });

  it('reports a non-listable models endpoint as healthy with a manual-add hint', async () => {
    stubFetch(() => jsonResponse({ error: { message: 'method not allowed' } }, 405));

    const adapter = new AnthropicAdapter();
    const result = await adapter.healthCheck({
      provider: compatProvider(),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(true);
    expect(result.detail).toBe('models endpoint unavailable; add models manually');
  });

  it('keeps other catalogue failures unhealthy', async () => {
    stubFetch(() => jsonResponse({ error: { message: 'upstream boom' } }, 500));

    const adapter = new AnthropicAdapter();
    const result = await adapter.healthCheck({
      provider: compatProvider({ maxRetries: 0 }),
      signal: new AbortController().signal,
    });

    expect(result.ok).toBe(false);
  });

  it('skips the catalogue entirely when an admin disabled it', async () => {
    let requests = 0;
    stubFetch(() => {
      requests += 1;
      return jsonResponse({ data: [] });
    });

    const adapter = new AnthropicAdapter();
    await expect(
      adapter.listModels({
        provider: compatProvider({ dialect: { modelCatalogue: false } }),
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('model_catalogue_unavailable');

    expect(requests).toBe(0);
  });
});

describe('anthropic reasoning off', () => {
  it('sends no thinking block when reasoning is disabled', () => {
    const adapter = new AnthropicAdapter();
    const params = adapter.toProviderRequest(
      makeAnthropicRequest({ reasoningEffort: 'none', maxOutputTokens: 8192 }),
    ) as { thinking?: unknown; output_config?: { effort?: string } };

    expect(params.thinking).toBeUndefined();
    expect(params.output_config?.effort).toBeUndefined();
  });
});
