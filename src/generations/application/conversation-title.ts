import { deriveTitleFromText } from '@/conversations/domain/conversation.ts';
import type { ConversationRepository } from '@/conversations/ports/conversation-repository.ts';
import { withSavepoint, type TransactionContext } from '@/db/tx.ts';
import { CONVERSATION_TITLE_JOB_TYPE } from '@/jobs/application/handlers/conversation-title-handler.ts';
import type { JobQueue } from '@/jobs/ports/job-queue.ts';

export interface ConversationTitleDeps {
  readonly conversations: ConversationRepository;
  readonly jobQueue?: JobQueue | undefined;
}

export interface ConversationTitleRequest {
  readonly conversationId: string;
  readonly prompt: string;
  readonly requestId: string;
  readonly isFirstTurn: boolean;
  readonly runAt?: Date | undefined;
}

export async function applyConversationTitle(
  deps: ConversationTitleDeps,
  request: ConversationTitleRequest,
  tx: TransactionContext,
): Promise<void> {
  if (!request.isFirstTurn) return;

  const jobQueue = deps.jobQueue;
  if (jobQueue === undefined) {
    await deps.conversations.setTitleIfDefault(
      request.conversationId,
      deriveTitleFromText(request.prompt),
      tx,
    );
    return;
  }

  try {
    await withSavepoint(tx.client, () =>
      jobQueue.enqueue(
        {
          type: CONVERSATION_TITLE_JOB_TYPE,
          payload: {
            conversationId: request.conversationId,
            prompt: request.prompt,
            requestId: request.requestId,
          },
          dedupeKey: `conversation-title:${request.conversationId}`,
          maxAttempts: 3,
          ...(request.runAt !== undefined ? { runAt: request.runAt } : {}),
        },
        tx,
      ),
    );
  } catch {
    await deps.conversations.setTitleIfDefault(
      request.conversationId,
      deriveTitleFromText(request.prompt),
      tx,
    );
  }
}
