import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { runDb } from '@/db/client.ts';
import { conversations, attachments, messageParts, messages } from '@/db/schema.ts';
import type { TransactionContext } from '@/db/tx.ts';
import type {
  Conversation,
  FinishReason,
  Message,
  MessagePart,
  MessageRole,
  MessageStatus,
  MessageWithParts,
  PartStatus,
  PartType,
} from '../domain/conversation.ts';
import type {
  ConversationRepository,
  CreateConversationInput,
  ListConversationsQuery,
  ListMessagesQuery,
  PurgeableAttachmentRef,
  SetCompactionSummaryInput,
  SetLocalCompactionInput,
} from '../ports/conversation-repository.ts';

const conversationColumns = {
  id: conversations.id,
  userId: conversations.userId,
  modelId: conversations.modelId,
  title: conversations.title,
  messageCount: conversations.messageCount,
  localSummary: conversations.localSummary,
  localSummaryThroughSeq: conversations.localSummaryThroughSeq,
  summary: conversations.summary,
  summaryThroughSeq: conversations.summaryThroughSeq,
  summaryUpdatedAt: conversations.summaryUpdatedAt,
  lastMessageAt: conversations.lastMessageAt,
  createdAt: conversations.createdAt,
  updatedAt: conversations.updatedAt,
  deletedAt: conversations.deletedAt,
} as const;

const conversationReadColumns = {
  ...conversationColumns,
  // Drizzle renders the outer id unqualified inside the subquery, where it would bind to jobs.id.
  titleGenerationPending: sql<boolean>`(${conversations.title} = 'New conversation' AND EXISTS (
    SELECT 1 FROM jobs
    WHERE dedupe_key = 'conversation-title:' || conversations.id::text
      AND status IN ('queued', 'running')
  ))`,
};

const messageColumns = {
  id: messages.id,
  conversationId: messages.conversationId,
  seq: messages.seq,
  role: messages.role,
  status: messages.status,
  finishReason: messages.finishReason,
  supersededBy: messages.supersededBy,
  metadata: messages.metadata,
  createdAt: messages.createdAt,
  completedAt: messages.completedAt,
} as const;

const partColumns = {
  id: messageParts.id,
  messageId: messageParts.messageId,
  position: messageParts.position,
  type: messageParts.type,
  status: messageParts.status,
  textContent: messageParts.textContent,
  data: messageParts.data,
  fileId: messageParts.fileId,
  createdAt: messageParts.createdAt,
  updatedAt: messageParts.updatedAt,
} as const;

const latestGenerationId = sql<string | null>`(
  SELECT gj.id FROM generation_jobs gj
  WHERE gj.assistant_message_id = messages.id
  ORDER BY gj.created_at DESC, gj.id DESC
  LIMIT 1
)`;

interface ConversationRow {
  id: string;
  userId: string;
  modelId: string;
  title: string;
  titleGenerationPending?: boolean;
  messageCount: number;
  localSummary: string | null;
  localSummaryThroughSeq: number | null;
  summary: string | null;
  summaryThroughSeq: number | null;
  summaryUpdatedAt: Date | null;
  lastMessageAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
}

interface MessageRow {
  id: string;
  conversationId: string;
  seq: number;
  role: string;
  status: string;
  finishReason: string | null;
  supersededBy: string | null;
  metadata: unknown;
  createdAt: Date;
  completedAt: Date | null;
  generationId?: string | null | undefined;
}

interface PartRow {
  id: string;
  messageId: string;
  position: number;
  type: string;
  status: string;
  textContent: string | null;
  data: unknown;
  fileId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** String field from an attachment `metadata` blob, or `null` when absent/typed otherwise. */
function metadataString(metadata: unknown, key: string): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

function toConversation(row: ConversationRow): Conversation {
  return {
    id: row.id,
    userId: row.userId,
    modelId: row.modelId,
    title: row.title,
    titleGenerationPending: row.titleGenerationPending ?? false,
    messageCount: row.messageCount,
    ...(row.localSummary !== null && row.localSummaryThroughSeq !== null
      ? { localCompaction: { summary: row.localSummary, throughSeq: Number(row.localSummaryThroughSeq) } }
      : {}),
    ...(row.summary !== null && row.summaryThroughSeq !== null && row.summaryUpdatedAt !== null
      ? {
          compaction: {
            summary: row.summary,
            throughSeq: Number(row.summaryThroughSeq),
            updatedAt: row.summaryUpdatedAt,
          },
        }
      : {}),
    lastMessageAt: row.lastMessageAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt,
  };
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    conversationId: row.conversationId,
    seq: Number(row.seq),
    role: row.role as MessageRole,
    status: row.status as MessageStatus,
    finishReason: row.finishReason as FinishReason | null,
    supersededBy: row.supersededBy,
    metadata: {
      ...((row.metadata ?? {}) as Record<string, unknown>),
      ...(row.generationId ? { generationId: row.generationId } : {}),
    },
    createdAt: row.createdAt,
    completedAt: row.completedAt,
  };
}

function toPart(row: PartRow): MessagePart {
  return {
    id: row.id,
    messageId: row.messageId,
    position: row.position,
    type: row.type as PartType,
    status: row.status as PartStatus,
    textContent: row.textContent,
    data: (row.data ?? {}) as Record<string, unknown>,
    fileId: row.fileId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The effective sort key: last activity, falling back to creation time. */
const sortKey = sql`COALESCE(${conversations.lastMessageAt}, ${conversations.createdAt})`;

export class DrizzleConversationRepository implements ConversationRepository {
  async listByUser(
    query: ListConversationsQuery,
    tx?: TransactionContext,
  ): Promise<{ items: Conversation[]; hasMore: boolean }> {
    const conditions = [eq(conversations.userId, query.userId), isNull(conversations.deletedAt)];

    if (query.cursor !== null) {
      const keyset = or(
        lt(sortKey, query.cursor.date),
        and(eq(sortKey, query.cursor.date), lt(conversations.id, query.cursor.id)),
      );
      if (keyset) conditions.push(keyset);
    }

    const rows = await runDb(tx)
      .select(conversationReadColumns)
      .from(conversations)
      .where(and(...conditions))
      .orderBy(desc(sortKey), desc(conversations.id))
      .limit(query.limit + 1);

    const hasMore = rows.length > query.limit;
    const itemRows = hasMore ? rows.slice(0, query.limit) : rows;
    return { items: itemRows.map(toConversation), hasMore };
  }

  async findByIdForUser(
    id: string,
    userId: string,
    tx?: TransactionContext,
  ): Promise<Conversation | null> {
    const rows = await runDb(tx)
      .select(conversationReadColumns)
      .from(conversations)
      .where(
        and(
          eq(conversations.id, id),
          eq(conversations.userId, userId),
          isNull(conversations.deletedAt),
        ),
      )
      .limit(1);
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async findById(id: string, tx?: TransactionContext): Promise<Conversation | null> {
    const rows = await runDb(tx)
      .select(conversationReadColumns)
      .from(conversations)
      .where(and(eq(conversations.id, id), isNull(conversations.deletedAt)))
      .limit(1);
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async create(input: CreateConversationInput, tx?: TransactionContext): Promise<Conversation> {
    const rows = await runDb(tx)
      .insert(conversations)
      .values({
        id: input.id,
        userId: input.userId,
        modelId: input.modelId,
        title: input.title,
      })
      .returning(conversationColumns);
    const row = rows[0];
    if (!row) throw new Error('insert into conversations returned no row');
    return toConversation(row);
  }

  async rename(
    id: string,
    userId: string,
    title: string,
    tx?: TransactionContext,
  ): Promise<Conversation | null> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({ title, updatedAt: new Date() })
      .where(
        and(
          eq(conversations.id, id),
          eq(conversations.userId, userId),
          isNull(conversations.deletedAt),
        ),
      )
      .returning(conversationColumns);
    return rows[0] ? toConversation(rows[0]) : null;
  }

  async softDelete(id: string, userId: string, tx?: TransactionContext): Promise<boolean> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(conversations.id, id),
          eq(conversations.userId, userId),
          isNull(conversations.deletedAt),
        ),
      )
      .returning({ id: conversations.id });
    return rows.length > 0;
  }

  async allocateSeqPair(
    conversationId: string,
    tx?: TransactionContext,
  ): Promise<{ userSeq: number; assistantSeq: number } | null> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({
        messageCount: sql`${conversations.messageCount} + 2`,
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
      .returning({ messageCount: conversations.messageCount });
    const row = rows[0];
    if (!row) return null;
    const assistantSeq = row.messageCount;
    return { userSeq: assistantSeq - 1, assistantSeq };
  }

  async setLocalCompaction(
    input: SetLocalCompactionInput,
    tx?: TransactionContext,
  ): Promise<boolean> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({
        localSummary: input.summary,
        localSummaryThroughSeq: input.throughSeq,
        updatedAt: input.updatedAt,
      })
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.userId, input.userId),
          isNull(conversations.deletedAt),
          or(
            isNull(conversations.localSummaryThroughSeq),
            lt(conversations.localSummaryThroughSeq, input.throughSeq),
          ),
        ),
      )
      .returning({ id: conversations.id });
    return rows.length > 0;
  }

  async clearLocalCompaction(
    conversationId: string,
    userId: string,
    updatedAt: Date,
    tx?: TransactionContext,
  ): Promise<boolean> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({ localSummary: null, localSummaryThroughSeq: null, updatedAt })
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.userId, userId),
          isNull(conversations.deletedAt),
        ),
      )
      .returning({ id: conversations.id });
    return rows.length > 0;
  }

  async setCompactionSummary(
    input: SetCompactionSummaryInput,
    tx?: TransactionContext,
  ): Promise<boolean> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({
        summary: input.summary,
        summaryThroughSeq: input.throughSeq,
        summaryUpdatedAt: input.updatedAt,
        updatedAt: input.updatedAt,
      })
      .where(
        and(
          eq(conversations.id, input.conversationId),
          isNull(conversations.deletedAt),
          or(
            isNull(conversations.summaryThroughSeq),
            lt(conversations.summaryThroughSeq, input.throughSeq),
          ),
        ),
      )
      .returning({ id: conversations.id });
    return rows.length > 0;
  }

  async clearCompactionSummary(
    conversationId: string,
    tx?: TransactionContext,
  ): Promise<void> {
    await runDb(tx)
      .update(conversations)
      .set({
        summary: null,
        summaryThroughSeq: null,
        summaryUpdatedAt: null,
        updatedAt: new Date(),
      })
      .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)));
  }

  async findMessageBySeq(
    conversationId: string,
    seq: number,
    tx?: TransactionContext,
  ): Promise<Message | null> {
    const rows = await runDb(tx)
      .select({
        ...messageColumns,
        generationId: latestGenerationId,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.seq, seq),
          isNull(messages.supersededBy),
        ),
      )
      .limit(1);
    return rows[0] ? toMessage(rows[0]) : null;
  }

  async allocateSeq(
    conversationId: string,
    increment = 1,
    tx?: TransactionContext,
  ): Promise<number | null> {
    const rows = await runDb(tx)
      .update(conversations)
      .set({
        messageCount: sql`${conversations.messageCount} + ${increment}`,
        lastMessageAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(conversations.id, conversationId), isNull(conversations.deletedAt)))
      .returning({ messageCount: conversations.messageCount });
    const row = rows[0];
    return row ? row.messageCount : null;
  }

  async setTitleIfDefault(
    id: string,
    title: string,
    tx?: TransactionContext,
  ): Promise<void> {
    await runDb(tx)
      .update(conversations)
      .set({ title, updatedAt: new Date() })
      .where(
        and(
          eq(conversations.id, id),
          eq(conversations.title, 'New conversation'),
          isNull(conversations.deletedAt),
        ),
      );
  }

  async insertMessage(message: Message, tx?: TransactionContext): Promise<Message> {
    const rows = await runDb(tx)
      .insert(messages)
      .values({
        id: message.id,
        conversationId: message.conversationId,
        seq: message.seq,
        role: message.role,
        status: message.status,
        finishReason: message.finishReason,
        supersededBy: message.supersededBy,
        metadata: message.metadata as Record<string, unknown>,
        createdAt: message.createdAt,
        completedAt: message.completedAt,
      })
      .returning(messageColumns);
    const row = rows[0];
    if (!row) throw new Error('insert into messages returned no row');
    return toMessage(row);
  }

  async updateMessage(
    id: string,
    updates: {
      readonly status?: MessageStatus | undefined;
      readonly finishReason?: FinishReason | null | undefined;
      readonly supersededBy?: string | null | undefined;
      readonly completedAt?: Date | null | undefined;
      readonly metadata?: Record<string, unknown> | undefined;
    },
    tx?: TransactionContext,
  ): Promise<void> {
    const values: Record<string, unknown> = {};
    if (updates.status !== undefined) values['status'] = updates.status;
    if (updates.finishReason !== undefined) values['finishReason'] = updates.finishReason;
    if (updates.supersededBy !== undefined) values['supersededBy'] = updates.supersededBy;
    if (updates.completedAt !== undefined) values['completedAt'] = updates.completedAt;
    if (updates.metadata !== undefined) values['metadata'] = updates.metadata;

    if (Object.keys(values).length === 0) return;

    await runDb(tx)
      .update(messages)
      .set(values)
      .where(eq(messages.id, id));
  }

  async supersedeMessagesAfter(
    conversationId: string,
    seq: number,
    replacementId: string,
    tx?: TransactionContext,
  ): Promise<number> {
    const rows = await runDb(tx)
      .update(messages)
      .set({ supersededBy: replacementId })
      .where(
        and(
          eq(messages.conversationId, conversationId),
          gt(messages.seq, seq),
          ne(messages.id, replacementId),
          isNull(messages.supersededBy),
        ),
      )
      .returning({ id: messages.id });
    return rows.length;
  }

  async insertParts(parts: readonly MessagePart[], tx?: TransactionContext): Promise<void> {
    if (parts.length === 0) return;
    await runDb(tx)
      .insert(messageParts)
      .values(
        parts.map((part) => ({
          id: part.id,
          messageId: part.messageId,
          position: part.position,
          type: part.type,
          status: part.status,
          textContent: part.textContent,
          data: part.data as Record<string, unknown>,
          fileId: part.fileId,
          createdAt: part.createdAt,
          updatedAt: part.updatedAt,
        })),
      );
  }

  async updatePart(
    id: string,
    updates: {
      readonly status?: PartStatus | undefined;
      readonly textContent?: string | undefined;
    },
    tx?: TransactionContext,
  ): Promise<void> {
    const values: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.status !== undefined) values['status'] = updates.status;
    if (updates.textContent !== undefined) values['textContent'] = updates.textContent;

    await runDb(tx)
      .update(messageParts)
      .set(values)
      .where(eq(messageParts.id, id));
  }

  async attachPartFile(
    partId: string,
    fileId: string,
    name?: string,
    tx?: TransactionContext,
  ): Promise<void> {
    await runDb(tx)
      .update(messageParts)
      .set({
        fileId,
        status: 'complete',
        updatedAt: new Date(),
        ...(name !== undefined
          ? { data: sql`${messageParts.data} || jsonb_build_object('name', ${name}::text)` }
          : {}),
      })
      .where(eq(messageParts.id, partId));
  }

  async appendPartText(
    partId: string,
    chunk: string,
    tx?: TransactionContext,
  ): Promise<void> {
    if (chunk.length === 0) return;
    await runDb(tx)
      .update(messageParts)
      .set({
        textContent: sql`COALESCE(${messageParts.textContent}, '') || ${chunk}`,
        updatedAt: new Date(),
      })
      .where(eq(messageParts.id, partId));
  }

  async listMessagesWithParts(
    query: ListMessagesQuery,
    tx?: TransactionContext,
  ): Promise<{ items: MessageWithParts[]; hasMore: boolean }> {
    const conditions = [
      eq(messages.conversationId, query.conversationId),
      isNull(messages.supersededBy),
    ];
    if (query.before !== null) {
      conditions.push(lt(messages.seq, query.before.seq));
    }

    const messageRows = await runDb(tx)
      .select({
        ...messageColumns,
        generationId: latestGenerationId,
      })
      .from(messages)
      .where(and(...conditions))
      .orderBy(desc(messages.seq))
      .limit(query.limit + 1);

    const hasMore = messageRows.length > query.limit;
    const pageRows = hasMore ? messageRows.slice(0, query.limit) : messageRows;
    if (pageRows.length === 0) return { items: [], hasMore: false };

    const ids = pageRows.map((row) => row.id);
    const partRows = await runDb(tx)
      .select(partColumns)
      .from(messageParts)
      .where(inArray(messageParts.messageId, ids))
      .orderBy(messageParts.messageId, messageParts.position);

    const partsByMessage = new Map<string, MessagePart[]>();
    for (const row of partRows) {
      const list = partsByMessage.get(row.messageId) ?? [];
      list.push(toPart(row));
      partsByMessage.set(row.messageId, list);
    }

    const items = pageRows
      .slice()
      .reverse()
      .map((row) => ({
        message: toMessage(row),
        parts: partsByMessage.get(row.id) ?? [],
      }));

    return { items, hasMore };
  }

  async findMessageForUser(
    messageId: string,
    userId: string,
    tx?: TransactionContext,
  ): Promise<MessageWithParts | null> {
    const rows = await runDb(tx)
      .select({
        ...messageColumns,
        generationId: latestGenerationId,
      })
      .from(messages)
      .innerJoin(conversations, eq(messages.conversationId, conversations.id))
      .where(
        and(
          eq(messages.id, messageId),
          eq(conversations.userId, userId),
          isNull(conversations.deletedAt),
        ),
      )
      .limit(1);
    const messageRow = rows[0];
    if (!messageRow) return null;

    const partRows = await runDb(tx)
      .select(partColumns)
      .from(messageParts)
      .where(eq(messageParts.messageId, messageId))
      .orderBy(messageParts.position);

    return { message: toMessage(messageRow), parts: partRows.map(toPart) };
  }

  async findPairedAssistantMessage(
    userMessageSeq: number,
    conversationId: string,
    tx?: TransactionContext,
  ): Promise<MessageWithParts | null> {
    const rows = await runDb(tx)
      .select({
        ...messageColumns,
        supersededBy: messages.supersededBy,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.role, 'assistant'),
          eq(messages.seq, userMessageSeq + 1),
        ),
      );

    let current: (typeof rows)[number] | undefined = rows[0];
    if (current === undefined) return null;

    const byId = new Map<string, (typeof rows)[number]>();
    const chainRows = await runDb(tx)
      .select({
        ...messageColumns,
        supersededBy: messages.supersededBy,
      })
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.role, 'assistant')))
      .orderBy(messages.seq);

    for (const row of chainRows) {
      byId.set(row.id, row);
    }

    const guard = new Set<string>();
    while (current.supersededBy !== null && !guard.has(current.supersededBy)) {
      guard.add(current.supersededBy);
      const next = byId.get(current.supersededBy);
      if (next === undefined) break;
      current = next;
    }

    const messageRow = current;

    const detailRows = await runDb(tx)
      .select({
        ...messageColumns,
        generationId: latestGenerationId,
      })
      .from(messages)
      .where(eq(messages.id, messageRow.id))
      .limit(1);

    const resolved = detailRows[0] ?? messageRow;

    const partRows = await runDb(tx)
      .select(partColumns)
      .from(messageParts)
      .where(eq(messageParts.messageId, resolved.id))
      .orderBy(messageParts.position);

    return { message: toMessage(resolved), parts: partRows.map(toPart) };
  }

  async countMessages(conversationId: string, tx?: TransactionContext): Promise<number> {
    const rows = await runDb(tx)
      .select({ count: sql<number>`count(*)::int` })
      .from(messages)
      .where(eq(messages.conversationId, conversationId));
    return rows[0]?.count ?? 0;
  }

  async findPurgeableIds(
    cutoff: Date,
    limit: number,
    tx?: TransactionContext,
  ): Promise<readonly string[]> {
    const purgeable = await runDb(tx)
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          lt(conversations.deletedAt, cutoff),
          sql`${conversations.deletedAt} IS NOT NULL`,
          sql`NOT EXISTS (
            SELECT 1 FROM generation_jobs
            WHERE generation_jobs.conversation_id = ${conversations.id}
              AND generation_jobs.status IN ('pending', 'generating')
          )`,
        ),
      )
      .orderBy(conversations.deletedAt)
      .limit(limit);
    return purgeable.map((row) => row.id);
  }

  async attachmentStorageKeysFor(
    conversationIds: readonly string[],
    tx?: TransactionContext,
  ): Promise<readonly PurgeableAttachmentRef[]> {
    if (conversationIds.length === 0) return [];
    const rows = await runDb(tx)
      .select({
        conversationId: attachments.conversationId,
        storageKey: attachments.storageKey,
        metadata: attachments.metadata,
      })
      .from(attachments)
      .where(inArray(attachments.conversationId, [...conversationIds]));
    return rows.map((row) => ({
      conversationId: row.conversationId,
      storageKey: row.storageKey,
      providerFileId: metadataString(row.metadata, 'providerFileId'),
      providerKey: metadataString(row.metadata, 'providerKey'),
    }));
  }

  async hardDelete(ids: readonly string[], tx?: TransactionContext): Promise<number> {
    if (ids.length === 0) return 0;
    const deleted = await runDb(tx)
      .delete(conversations)
      .where(inArray(conversations.id, [...ids]))
      .returning({ id: conversations.id });
    return deleted.length;
  }
}
