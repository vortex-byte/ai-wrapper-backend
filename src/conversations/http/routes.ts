import { Hono } from 'hono';
import type { AuthService } from '@/auth/application/auth-service.ts';
import type { Config } from '@/config/index.ts';
import { AppError } from '@/errors.ts';
import { decodeTimestampCursor } from '@/cursor.ts';
import { ok, okEmpty } from '@/http/envelope.ts';
import { requireAuth } from '@/http/middleware/require-auth.ts';
import { requireCsrf } from '@/http/middleware/require-csrf.ts';
import { requirePasswordChanged } from '@/http/middleware/require-password-changed.ts';
import type { AppEnv } from '@/http/types.ts';
import { parseJsonBody } from '@/http/validate.ts';
import { rateLimit, userRateLimit } from '@/http/middleware/rate-limit.ts';
import type { RateLimiter } from '@/http/ports/rate-limiter.ts';
import type { Conversation, MessagePart, MessageWithParts } from '../domain/conversation.ts';
import type { ConversationService } from '../application/conversation-service.ts';
import type { MessageFileLookup, MessageFileSummary } from '../ports/message-file-lookup.ts';
import type { SendService } from '@/generations/application/send-service.ts';
import { toWireModel } from '@/providers/http/model-routes.ts';
import type { ModelRegistry } from '@/providers/ports/model-registry.ts';
import type { ClientMessageService } from '@/generations/application/client-message-service.ts';
import {
  CreateConversationBodySchema,
  IdempotencyKeySchema,
  ListConversationsQuerySchema,
  ListMessagesQuerySchema,
  LocalCompactionBodySchema,
  LocalReplyBodySchema,
  LocalTitleBodySchema,
  LocalUserTurnBodySchema,
  RenameConversationBodySchema,
  RetryMessageBodySchema,
  SendMessageBodySchema,
  UuidSchema,
  toGenerationOptions,
} from './schemas.ts';

export interface ConversationRoutesDeps {
  readonly conversations: ConversationService;
  readonly send: SendService;
  readonly clientMessages: ClientMessageService;
  readonly files: MessageFileLookup;
  readonly auth: AuthService;
  readonly config: Config;
  readonly rateLimiter: RateLimiter;
  readonly registry: ModelRegistry;
}

/** Every route is scoped to the signed-in user; another user's id yields `404 not_found`. */
export function conversationRoutes(deps: ConversationRoutesDeps): Hono<AppEnv> {
  const { conversations, send, clientMessages, files, auth, config, rateLimiter, registry } = deps;
  const routes = new Hono<AppEnv>();

  const generationLimit = rateLimit(config, rateLimiter, {
    name: 'generation',
    scope: 'user',
    limit: config.RATE_LIMIT_GENERATION_REQUESTS,
    windowSeconds: config.RATE_LIMIT_WINDOW_SECONDS,
    message: 'Too many generation requests. Try again shortly.',
  });

  routes.use('/conversations/*', requireAuth(auth, config));
  routes.use('/conversations/*', requirePasswordChanged());
  routes.use('/conversations/*', userRateLimit(config, rateLimiter));
  routes.use('/conversations/*', async (c, next) => {
    if (c.req.method === 'GET') return next();
    return requireCsrf(config)(c, next);
  });

  routes.get('/conversations', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const parsed = ListConversationsQuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw new AppError('invalid_request', 'Invalid query parameters.');
    const cursor = parsed.data.cursor ? decodeTimestampCursor(parsed.data.cursor) : null;
    if (parsed.data.cursor !== undefined && cursor === null) {
      throw new AppError('invalid_request', 'The cursor is invalid or expired.');
    }
    const page = await conversations.list({
      userId: caller.user.id,
      limit: parsed.data.limit,
      cursor,
    });
    return c.json(ok({ items: page.items.map(toWireConversation), nextCursor: page.nextCursor }));
  });

  routes.post('/conversations', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const body = await parseJsonBody(c, CreateConversationBodySchema);
    const conversation = await conversations.create({
      userId: caller.user.id,
      modelId: body.modelId,
      title: body.title ?? null,
    });
    return c.json(
      ok(await toWireConversationDetail(conversation, registry), 'Conversation created.'),
      201,
    );
  });

  routes.get('/conversations/:id', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const conversation = await conversations.get(c.req.param('id'), caller.user.id);
    return c.json(ok(await toWireConversationDetail(conversation, registry)));
  });

  routes.patch('/conversations/:id', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const body = await parseJsonBody(c, RenameConversationBodySchema);
    const conversation = await conversations.rename(c.req.param('id'), caller.user.id, body.title);
    return c.json(
      ok(await toWireConversationDetail(conversation, registry), 'Conversation updated.'),
    );
  });

  routes.delete('/conversations/:id', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    await conversations.remove(c.req.param('id'), caller.user.id);
    return c.json(okEmpty('Conversation deleted.'));
  });

  routes.get('/conversations/:id/messages', async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    const parsed = ListMessagesQuerySchema.safeParse(c.req.query());
    if (!parsed.success) throw new AppError('invalid_request', 'Invalid query parameters.');
    const page = await conversations.listMessages({
      conversationId: c.req.param('id'),
      userId: caller.user.id,
      limit: parsed.data.limit,
      before: parsed.data.before ?? null,
    });
    const fileIndex = await loadMessageFiles(page.items, files, caller.user.id);
    return c.json(
      ok({
        items: page.items.map((item) => toWireMessage(item, fileIndex)),
        nextCursor: page.nextCursor,
      }),
    );
  });

  routes.post('/conversations/:id/messages', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const idempotencyKey = readIdempotencyKey(c.req.header('idempotency-key'));
    const body = await parseJsonBody(c, SendMessageBodySchema);

    const result = await send.send({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
      idempotencyKey,
      requestId: c.get('requestId'),
      parts: body.parts,
      options: toGenerationOptions(body.options),
    });

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true');
    }
    return c.json(ok(result.payload, 'Generation queued.'), 202);
  });

  routes.post('/conversations/:id/messages/:mid/retry', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const idempotencyKey = readIdempotencyKey(c.req.header('idempotency-key'));
    const body = await parseJsonBody(c, RetryMessageBodySchema);

    const result = await send.retry({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
      userMessageId: c.req.param('mid'),
      idempotencyKey,
      requestId: c.get('requestId'),
      options: toGenerationOptions(body.options),
    });

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true');
    }
    return c.json(ok(result.payload, 'Generation retried.'), 202);
  });

  routes.post('/conversations/:id/messages/:mid/continue', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const conversationId = UuidSchema.safeParse(c.req.param('id'));
    const messageId = UuidSchema.safeParse(c.req.param('mid'));
    if (!conversationId.success || !messageId.success) {
      throw new AppError('invalid_request', 'The conversation or message id is invalid.');
    }

    const idempotencyKey = readIdempotencyKey(c.req.header('idempotency-key'));

    const result = await send.continue({
      userId: caller.user.id,
      conversationId: conversationId.data,
      assistantMessageId: messageId.data,
      idempotencyKey,
      requestId: c.get('requestId'),
    });

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true');
    }
    return c.json(ok(result.payload, 'Generation continued.'), 202);
  });

  routes.post('/conversations/:id/messages/local', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const idempotencyKey = readIdempotencyKey(c.req.header('idempotency-key'));
    const body = await parseJsonBody(c, LocalUserTurnBodySchema);

    const result = await clientMessages.saveUserTurn({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
      idempotencyKey,
      parts: body.parts,
    });

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true');
    }
    return c.json(ok(result.payload, 'Local turn saved.'), 201);
  });

  routes.post('/conversations/:id/messages/:mid/local-reply', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const idempotencyKey = readIdempotencyKey(c.req.header('idempotency-key'));
    const body = await parseJsonBody(c, LocalReplyBodySchema);

    const result = await clientMessages.saveReply({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
      userMessageId: c.req.param('mid'),
      idempotencyKey,
      parts: body.parts,
      finishReason: body.finishReason,
      ...(body.clientUsage !== undefined ? { clientUsage: body.clientUsage } : {}),
    });

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true');
    }
    return c.json(ok(result.payload, 'Local reply saved.'), 201);
  });

  routes.post('/conversations/:id/local-compaction', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const idempotencyKey = readIdempotencyKey(c.req.header('idempotency-key'));
    const body = await parseJsonBody(c, LocalCompactionBodySchema);

    const result = await clientMessages.saveLocalCompaction({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
      idempotencyKey,
      summary: body.summary,
      throughSeq: body.throughSeq,
    });

    if (result.replayed) {
      c.header('Idempotency-Replayed', 'true');
    }
    return c.json(ok(result.payload, 'Local compaction saved.'), 200);
  });

  routes.delete('/conversations/:id/local-compaction', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');
    await clientMessages.clearLocalCompaction({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
    });
    return c.json(ok(null, 'Local compaction cleared.'), 200);
  });

  routes.post('/conversations/:id/title/local', generationLimit, async (c) => {
    const caller = c.get('auth');
    if (!caller) throw new AppError('unauthenticated');

    const body = await parseJsonBody(c, LocalTitleBodySchema);
    await clientMessages.saveLocalTitle({
      userId: caller.user.id,
      conversationId: c.req.param('id'),
      title: body.title,
    });
    return c.json(okEmpty('Title saved.'), 200);
  });

  return routes;
}

function toWireConversation(conversation: Conversation) {
  return {
    id: conversation.id,
    title: conversation.title,
    titleGenerationPending: conversation.titleGenerationPending ?? false,
    modelId: conversation.modelId,
    messageCount: conversation.messageCount,
    lastMessageAt: conversation.lastMessageAt ? conversation.lastMessageAt.toISOString() : null,
    createdAt: conversation.createdAt.toISOString(),
  };
}

async function toWireConversationDetail(conversation: Conversation, registry: ModelRegistry) {
  const model = await registry.getModel(conversation.modelId);
  return {
    ...toWireConversation(conversation),
    localCompaction: conversation.localCompaction ?? null,
    compaction:
      conversation.compaction === undefined
        ? null
        : {
            summary: conversation.compaction.summary,
            throughSeq: conversation.compaction.throughSeq,
            updatedAt: conversation.compaction.updatedAt.toISOString(),
          },
    updatedAt: conversation.updatedAt.toISOString(),
    modelLocked: conversation.messageCount > 0,
    model: model === null ? null : toWireModel(model),
  };
}

function toWireMessage(item: MessageWithParts, fileIndex: MessageFileIndex) {
  const { message, parts } = item;
  return {
    id: message.id,
    seq: message.seq,
    role: message.role,
    status: message.status,
    finishReason: message.finishReason,
    error: readMessageError(message.metadata),
    createdAt: message.createdAt.toISOString(),
    generationId: (message.metadata['generationId'] as string | undefined) ?? null,
    parts: parts.map((part) => toWirePart(part, fileIndex, message.role)),
  };
}

function readMessageError(metadata: Record<string, unknown>) {
  const value = metadata['error'];
  if (typeof value !== 'object' || value === null) return null;
  const { code, message, retryable } = value as Record<string, unknown>;
  if (typeof code !== 'string' || typeof message !== 'string') return null;
  return { code, message, retryable: retryable === true };
}

const BINARY_PART_TYPES: ReadonlySet<MessagePart['type']> = new Set([
  'image',
  'document',
  'generated_file',
]);

type MessageFileIndex = ReadonlyMap<string, MessageFileSummary>;

/** One batch read per page instead of one lookup per part. */
async function loadMessageFiles(
  items: readonly MessageWithParts[],
  files: MessageFileLookup,
  userId: string,
): Promise<MessageFileIndex> {
  const ids = new Set<string>();
  for (const item of items) {
    for (const part of item.parts) {
      if (part.fileId !== null && BINARY_PART_TYPES.has(part.type)) ids.add(part.fileId);
    }
  }
  if (ids.size === 0) return new Map();
  const summaries = await files.listFiles([...ids], userId);
  return new Map(summaries.map((summary) => [summary.id, summary]));
}

function toWireFile(file: MessageFileSummary) {
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    sizeBytes: file.sizeBytes,
    ...(file.width !== null ? { width: file.width } : {}),
    ...(file.height !== null ? { height: file.height } : {}),
    status: file.status,
    ...(file.status === 'available' ? { downloadUrl: `/api/files/${file.id}/content` } : {}),
  };
}

function toWirePart(
  part: MessagePart,
  fileIndex: MessageFileIndex,
  role: MessageWithParts['message']['role'],
) {
  const base = { id: part.id, position: part.position, type: part.type };
  if (part.type === 'text') {
    return {
      ...base,
      format: (part.data['format'] as string | undefined) ?? 'markdown',
      text: part.textContent ?? '',
    };
  }
  if (BINARY_PART_TYPES.has(part.type)) {
    const summary = part.fileId === null ? undefined : fileIndex.get(part.fileId);
    return {
      ...base,
      // Generated parts carry no `origin`; fall back to the message role.
      origin: (part.data['origin'] as string | undefined) ?? role,
      file: summary === undefined ? null : toWireFile(summary),
    };
  }
  if (part.type === 'compaction') {
    // The payload is provider-owned (summary text or an encrypted blob) and is never sent to clients.
    return {
      ...base,
      provider: typeof part.data['provider'] === 'string' ? part.data['provider'] : 'unknown',
      compacted: true,
    };
  }
  return { ...base, data: part.data };
}

function readIdempotencyKey(header: string | undefined): string {
  if (header === undefined || header === '') {
    throw new AppError('invalid_request', 'The Idempotency-Key header is required.', {
      details: { fields: [{ field: 'Idempotency-Key', message: 'Required.' }] },
    });
  }
  const parsed = IdempotencyKeySchema.safeParse(header);
  if (!parsed.success) {
    throw new AppError('invalid_request', 'The Idempotency-Key header must be a UUID.', {
      details: { fields: [{ field: 'Idempotency-Key', message: 'Must be a UUID.' }] },
    });
  }
  return parsed.data;
}
