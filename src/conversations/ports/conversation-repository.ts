import type { TransactionContext } from '@/db/tx.ts';
import type {
  Conversation,
  FinishReason,
  Message,
  MessagePart,
  MessageStatus,
  MessageWithParts,
  PartStatus,
} from '../domain/conversation.ts';

export interface ListConversationsQuery {
  readonly userId: string;
  readonly limit: number;
  readonly cursor: { readonly date: Date; readonly id: string } | null;
}

export interface CreateConversationInput {
  readonly id: string;
  readonly userId: string;
  readonly modelId: string;
  readonly title: string;
}

export interface SetLocalCompactionInput {
  readonly conversationId: string;
  readonly userId: string;
  readonly summary: string;
  readonly throughSeq: number;
  readonly updatedAt: Date;
}

export interface SetCompactionSummaryInput {
  readonly conversationId: string;
  readonly summary: string;
  readonly throughSeq: number;
  readonly updatedAt: Date;
}

export interface ListMessagesQuery {
  readonly conversationId: string;
  readonly limit: number;
  /** Exclusive upper bound (`seq < before`); `null` means the newest page. */
  readonly before: { readonly seq: number } | null;
}

/** One attachment blob owned by a purged conversation, with its provider copy. */
export interface PurgeableAttachmentRef {
  readonly conversationId: string;
  readonly storageKey: string;
  readonly providerFileId: string | null;
  readonly providerKey: string | null;
}

export interface ConversationRepository {
  listByUser(
    query: ListConversationsQuery,
    tx?: TransactionContext,
  ): Promise<{ items: Conversation[]; hasMore: boolean }>;

  /** Scoped to the owner; another user's id returns `null` (mapped to 404). */
  findByIdForUser(
    id: string,
    userId: string,
    tx?: TransactionContext,
  ): Promise<Conversation | null>;

  /** Unscoped lookup for the orchestrator (it has already authorized the caller). */
  findById(id: string, tx?: TransactionContext): Promise<Conversation | null>;

  create(input: CreateConversationInput, tx?: TransactionContext): Promise<Conversation>;

  rename(
    id: string,
    userId: string,
    title: string,
    tx?: TransactionContext,
  ): Promise<Conversation | null>;

  softDelete(id: string, userId: string, tx?: TransactionContext): Promise<boolean>;

  /** Allocates sequential pair (user then assistant) and increments message count. */
  allocateSeqPair(
    conversationId: string,
    tx?: TransactionContext,
  ): Promise<{ userSeq: number; assistantSeq: number } | null>;

  /** Bump the title only when it is still the default (first-message auto-title). */
  setTitleIfDefault(id: string, title: string, tx?: TransactionContext): Promise<void>;

  /** Moves the anchor forward; `false` when the stored one is at or past it. */
  setLocalCompaction(input: SetLocalCompactionInput, tx?: TransactionContext): Promise<boolean>;

  clearLocalCompaction(conversationId: string, userId: string, updatedAt: Date, tx?: TransactionContext): Promise<boolean>;

  /** Moves the server summary checkpoint forward; `false` when the stored one is at or past it. */
  setCompactionSummary(input: SetCompactionSummaryInput, tx?: TransactionContext): Promise<boolean>;

  clearCompactionSummary(conversationId: string, tx?: TransactionContext): Promise<void>;

  findMessageBySeq(
    conversationId: string,
    seq: number,
    tx?: TransactionContext,
  ): Promise<Message | null>;

  /** Single-turn sequence allocator (e.g. for retrying an assistant message). */
  allocateSeq(
    conversationId: string,
    increment?: number,
    tx?: TransactionContext,
  ): Promise<number | null>;

  insertMessage(message: Message, tx?: TransactionContext): Promise<Message>;

  updateMessage(
    id: string,
    updates: {
      readonly status?: MessageStatus | undefined;
      readonly finishReason?: FinishReason | null | undefined;
      readonly supersededBy?: string | null | undefined;
      readonly completedAt?: Date | null | undefined;
      readonly metadata?: Record<string, unknown> | undefined;
    },
    tx?: TransactionContext,
  ): Promise<void>;

  insertParts(parts: readonly MessagePart[], tx?: TransactionContext): Promise<void>;

  updatePart(
    id: string,
    updates: {
      readonly status?: PartStatus | undefined;
      readonly textContent?: string | undefined;
    },
    tx?: TransactionContext,
  ): Promise<void>;

  /** Attaches stored file id to a part and marks it complete. */
  attachPartFile(
    partId: string,
    fileId: string,
    name?: string,
    tx?: TransactionContext,
  ): Promise<void>;

  /** Marks every message after `seq` as superseded by `replacementId`. */
  supersedeMessagesAfter(
    conversationId: string,
    seq: number,
    replacementId: string,
    tx?: TransactionContext,
  ): Promise<number>;

  appendPartText(partId: string, chunk: string, tx?: TransactionContext): Promise<void>;

  listMessagesWithParts(
    query: ListMessagesQuery,
    tx?: TransactionContext,
  ): Promise<{ items: MessageWithParts[]; hasMore: boolean }>;

  findMessageForUser(
    messageId: string,
    userId: string,
    tx?: TransactionContext,
  ): Promise<MessageWithParts | null>;

  findPairedAssistantMessage(
    userMessageSeq: number,
    conversationId: string,
    tx?: TransactionContext,
  ): Promise<MessageWithParts | null>;

  countMessages(conversationId: string, tx?: TransactionContext): Promise<number>;

  findPurgeableIds(
    cutoff: Date,
    limit: number,
    tx?: TransactionContext,
  ): Promise<readonly string[]>;

  attachmentStorageKeysFor(
    conversationIds: readonly string[],
    tx?: TransactionContext,
  ): Promise<readonly PurgeableAttachmentRef[]>;

  hardDelete(ids: readonly string[], tx?: TransactionContext): Promise<number>;
}
