import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  buildResponsesRequest,
  compactionConfig,
  responsesEnabled,
} from '@/providers/infrastructure/adapters/openai/responses/request.ts';
import { makeOpenAIRequest, openAIModel } from './fixtures.ts';

describe('responses/request — routing', () => {
  it('stays off Chat Completions for a plain text turn', () => {
    expect(responsesEnabled(makeOpenAIRequest())).toBe(false);
  });

  it('routes to Responses when a compaction block is replayed', () => {
    const req = makeOpenAIRequest({
      messages: [
        {
          role: 'assistant',
          parts: [
            {
              type: 'compaction',
              provider: 'openai',
              payload: { type: 'compaction', id: 'cmp-2', encrypted_content: 'opaque-2' },
            },
          ],
        },
        { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
      ],
    });
    expect(responsesEnabled(req)).toBe(true);
  });

  it('routes to Responses for an image request with the capability on', () => {
    const req = makeOpenAIRequest({
      model: openAIModel({
        capabilities: { ...openAIModel().capabilities, imageGeneration: { mode: 'tool' } },
      }),
      responseModalities: ['image'],
    });
    expect(responsesEnabled(req)).toBe(true);
  });
});

describe('responses/request — compatible endpoints', () => {
  const compatProvider = {
    ...makeOpenAIRequest().provider,
    key: 'compat',
    baseUrl: 'https://llm.internal.example/v1',
  };

  it('never routes a compatible endpoint to Responses', () => {
    const req = makeOpenAIRequest({
      provider: compatProvider,
      model: openAIModel({
        capabilities: {
          ...openAIModel().capabilities,
          compaction: {},
          imageGeneration: { mode: 'tool' },
        },
      }),
      responseModalities: ['image'],
    });

    expect(responsesEnabled(req)).toBe(false);
    expect(compactionConfig(req)).toBeUndefined();
  });

  it('lets an explicit dialect override opt back in', () => {
    const req = makeOpenAIRequest({
      provider: {
        ...compatProvider,
        config: { dialect: { responses: true, serverCompaction: true } },
      },
      model: openAIModel({
        capabilities: { ...openAIModel().capabilities, compaction: {} },
      }),
    });

    expect(responsesEnabled(req)).toBe(true);
    expect(compactionConfig(req)).toBeDefined();
  });
});

describe('responses/request — compaction config', () => {
  it('defaults the threshold to 80% of the context window', () => {
    const req = makeOpenAIRequest({
      model: openAIModel({
        capabilities: { ...openAIModel().capabilities, compaction: {} },
      }),
    });
    expect(compactionConfig(req)).toEqual([{ type: 'compaction', compact_threshold: 102_400 }]);
  });

  it('is absent without the capability', () => {
    expect(compactionConfig(makeOpenAIRequest())).toBeUndefined();
  });
});

describe('responses/request — payload', () => {
  it('replays a stored compaction item verbatim ahead of its message', async () => {
    const params = await buildResponsesRequest(
      makeOpenAIRequest({
        messages: [
          {
            role: 'assistant',
            parts: [
              {
                type: 'compaction',
                provider: 'openai',
                payload: { type: 'compaction', id: 'cmp-2', encrypted_content: 'opaque-2' },
              },
            ],
          },
          { role: 'user', parts: [{ type: 'text', text: 'hello' }] },
        ],
      }),
    );

    expect(params['input']).toEqual([
      { type: 'compaction', id: 'cmp-2', encrypted_content: 'opaque-2' },
      { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    ]);
  });

  it('keeps responses out of provider storage unless opted in', async () => {
    const off = await buildResponsesRequest(makeOpenAIRequest());
    expect(off['store']).toBe(false);

    const on = await buildResponsesRequest(
      makeOpenAIRequest({ model: openAIModel({ config: { storeResponses: true } }) }),
    );
    expect(on['store']).toBe(true);
  });

  it('sets truncation to auto when compaction is active and disabled otherwise', async () => {
    const plain = await buildResponsesRequest(makeOpenAIRequest());
    expect(plain['truncation']).toBe('disabled');

    const compacting = await buildResponsesRequest(
      makeOpenAIRequest({
        model: openAIModel({
          capabilities: { ...openAIModel().capabilities, compaction: {} },
        }),
      }),
    );
    expect(compacting['truncation']).toBe('auto');
  });

  it('sends safety_identifier from user metadata', async () => {
    const params = await buildResponsesRequest(makeOpenAIRequest());
    expect(params['safety_identifier']).toBe('hash-1');
  });

  it('sends a prompt_cache_key derived from the stable instructions', async () => {
    const params = await buildResponsesRequest(
      makeOpenAIRequest({ system: 'Stable instructions.' }),
    );
    const expected = createHash('sha256')
      .update('gpt-4o\nStable instructions.')
      .digest('hex')
      .slice(0, 32);

    expect(params['prompt_cache_key']).toBe(expected);
    expect(await buildResponsesRequest(makeOpenAIRequest())).not.toHaveProperty(
      'prompt_cache_key',
    );
  });
});
