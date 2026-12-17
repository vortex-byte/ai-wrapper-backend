import { createHash } from 'node:crypto';
import type { Clock } from '@/clock/index.ts';
import type { NormalizedChatRequest } from '../domain/capabilities.ts';
import type { ModelRegistry } from '../ports/model-registry.ts';
import type { ProviderRegistry } from '../ports/provider-registry.ts';
import type {
  CompactionSummarizer,
  CompactionSummarizerInput,
} from '../ports/compaction-summarizer.ts';
import { getLogger } from '@/observability/logger.ts';

const COMPACTION_TIMEOUT_MS = 60_000;
const CONTEXT_MARGIN_TOKENS = 128;
const MIN_INPUT_BUDGET = 256;
const COMPACTION_USER_ID_HASH = createHash('sha256')
  .update('conversation-history-compaction')
  .digest('hex')
  .slice(0, 32);

export interface CompactionSummarizerDeps {
  readonly registry: ModelRegistry;
  readonly adapters: ProviderRegistry;
  readonly clock: Clock;
}

export function createCompactionSummarizer(deps: CompactionSummarizerDeps): CompactionSummarizer {
  return {
    async summarize(input: CompactionSummarizerInput): Promise<string | null> {
      const deadline =
        input.deadline !== undefined
          ? Math.min(input.deadline, deps.clock.now().getTime() + COMPACTION_TIMEOUT_MS)
          : deps.clock.now().getTime() + COMPACTION_TIMEOUT_MS;
      if (deadline - deps.clock.now().getTime() <= 0) return null;
      try {
        return await run(deps, input, deadline);
      } catch (error) {
        getLogger().warn(
          { errorName: error instanceof Error ? error.name : 'UnknownError' },
          'conversation compaction summarization failed',
        );
        return null;
      }
    },
  };
}

async function run(
  deps: CompactionSummarizerDeps,
  input: CompactionSummarizerInput,
  deadline: number,
): Promise<string | null> {
  const resolved = await deps.registry.getRuntimeConfig(input.modelId);
  if (resolved === null) return null;
  const adapter = deps.adapters.get(resolved.runtime.provider.adapter);
  if (adapter === null) return null;

  const maxOutputTokens = Math.min(
    input.maxOutputTokens,
    Math.max(1, resolved.runtime.model.maxOutputTokens),
  );
  const inputBudget =
    resolved.model.contextWindow - maxOutputTokens - CONTEXT_MARGIN_TOKENS;
  if (inputBudget < MIN_INPUT_BUDGET) return null;

  let messages = [...input.messages];
  if (messages.length === 0) return null;

  const buildRequest = (history: readonly typeof messages[number][]): NormalizedChatRequest => ({
    requestId: input.requestId,
    generationId: input.requestId,
    model: resolved.runtime.model,
    provider: resolved.runtime.provider,
    system: input.system,
    messages: history,
    maxOutputTokens,
    reasoningEffort: 'none',
    responseModalities: ['text'],
    metadata: { userIdHash: COMPACTION_USER_ID_HASH },
  });

  let request = buildRequest(messages);
  const originalMessageCount = messages.length;
  while (messages.length > 1) {
    const estimate = await adapter.estimateInputTokens(request);
    if (estimate.tokens <= inputBudget) break;
    messages = messages.slice(1);
    request = buildRequest(messages);
  }
  if (originalMessageCount > 1 && messages.length <= 1) return null;
  if ((await adapter.estimateInputTokens(request)).tokens > inputBudget) return null;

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
            'conversation compaction summarization failed',
          );
          return false;
        }
      }
      return true;
    })();

    const completed = await Promise.race([drained, expiredPromise]);
    if (completed !== true) return null;
    if (expired || controller.signal.aborted || deps.clock.now().getTime() >= deadline) return null;
    const trimmed = text.trim();
    return trimmed.length > 0 ? trimmed : null;
  } finally {
    clearTimeout(timer);
  }
}
