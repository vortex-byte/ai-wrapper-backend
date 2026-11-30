import { createHash } from 'node:crypto';
import type { Clock } from '@/clock/index.ts';
import type { TitleGenerationInput, TitleGenerator } from '../ports/title-generator.ts';
import { getLogger } from '@/observability/logger.ts';
import type { NormalizedChatRequest } from '../domain/capabilities.ts';
import type { ModelRegistry } from '../ports/model-registry.ts';
import type { ProviderRegistry } from '../ports/provider-registry.ts';

const TITLE_SYSTEM_PROMPT = [
  'You name a conversation from its first message.',
  'Reply with the title only: no quotes, no markdown, no explanation, no preamble.',
  'At most 8 words. Use the language of the message.',
  'Do not answer the message. Do not think step by step.',
].join(' ');
const TITLE_MAX_OUTPUT_TOKENS = 512;
const MIN_TITLE_INPUT_BUDGET = 256;
const CONTEXT_MARGIN_TOKENS = 128;
const TITLE_TIMEOUT_MS = 30_000;
const TITLE_USER_ID_HASH = createHash('sha256')
  .update('conversation-title-generation')
  .digest('hex')
  .slice(0, 32);

export interface TitleGeneratorDeps {
  readonly registry: ModelRegistry;
  readonly adapters: ProviderRegistry;
  readonly clock: Clock;
}

export function createTitleGenerator(deps: TitleGeneratorDeps): TitleGenerator {
  return {
    async generate(input: TitleGenerationInput): Promise<string | null> {
      const deadline =
        input.deadline !== undefined
          ? Math.min(input.deadline, deps.clock.now().getTime() + TITLE_TIMEOUT_MS)
          : deps.clock.now().getTime() + TITLE_TIMEOUT_MS;
      const remainingMs = deadline - deps.clock.now().getTime();
      if (remainingMs <= 0) return null;

      try {
        return await run(deps, input, deadline);
      } catch (error) {
        getLogger().warn(
          { errorName: error instanceof Error ? error.name : 'UnknownError' },
          'conversation title generation failed',
        );
        return null;
      }
    },
  };
}

async function run(
  deps: TitleGeneratorDeps,
  input: TitleGenerationInput,
  deadline: number,
): Promise<string | null> {
  const resolved = await deps.registry.getRuntimeConfig(input.modelId);
  if (resolved === null) return null;

  const adapter = deps.adapters.get(resolved.runtime.provider.adapter);
  if (adapter === null) return null;

  const maxOutputTokens = Math.min(
    TITLE_MAX_OUTPUT_TOKENS,
    Math.max(1, resolved.runtime.model.maxOutputTokens),
    Math.max(1, resolved.model.contextWindow - MIN_TITLE_INPUT_BUDGET - CONTEXT_MARGIN_TOKENS),
  );
  const inputBudget = Math.min(
    1024,
    resolved.model.contextWindow - maxOutputTokens - CONTEXT_MARGIN_TOKENS,
  );
  if (inputBudget <= 0) return null;
  let prompt = Array.from(input.prompt).slice(0, inputBudget).join('');
  let request: NormalizedChatRequest = {
    requestId: input.requestId,
    generationId: input.requestId,
    model: resolved.runtime.model,
    provider: resolved.runtime.provider,
    system: TITLE_SYSTEM_PROMPT,
    messages: [{ role: 'user', parts: [{ type: 'text', text: prompt }] }],
    maxOutputTokens,
    reasoningEffort: 'none',
    responseModalities: ['text'],
    metadata: { userIdHash: TITLE_USER_ID_HASH },
  };

  const controller = new AbortController();
  let expired = false;
  let expireStream: ((value: 'expired') => void) | undefined;
  const expiredPromise = new Promise<'expired'>((resolve) => {
    expireStream = resolve;
  });
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
    expireStream?.('expired');
  }, deadline - deps.clock.now().getTime());

  try {
    while ((await adapter.estimateInputTokens(request)).tokens > inputBudget) {
      if (prompt.length === 0) return null;
      prompt = Array.from(prompt)
        .slice(0, Math.floor(Array.from(prompt).length / 2))
        .join('');
      request = {
        ...request,
        messages: [{ role: 'user', parts: [{ type: 'text', text: prompt }] }],
      };
    }

    let text = '';
    const drained = (async () => {
      for await (const event of adapter.execute(request, {
        signal: controller.signal,
        deadline,
      })) {
        if (event.type === 'text_delta') {
          text += event.text;
          continue;
        }
        if (event.type === 'error') {
          getLogger().warn(
            { providerKey: resolved.runtime.provider.key, category: event.error.category },
            'conversation title generation failed',
          );
          return false;
        }
      }
      return true;
    })();

    const completed = await Promise.race([drained, expiredPromise]);
    if (completed !== true) return null;
    if (expired || controller.signal.aborted || deps.clock.now().getTime() >= deadline) return null;
    return text;
  } finally {
    clearTimeout(timer);
  }
}

