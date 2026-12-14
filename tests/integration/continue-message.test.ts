import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app.ts';
import { createServices, type Services } from '@/services.ts';
import { BunPasswordHasher } from '@/auth/infrastructure/bun-password-hasher.ts';
import { DrizzleUserRepository } from '@/auth/infrastructure/drizzle-user-repository.ts';
import { loadConfig, type Config } from '@/config/index.ts';
import { closePool, getPool } from '@/db/index.ts';
import type { MemoryRateLimiter } from '@/http/infrastructure/memory-rate-limiter.ts';
import { resetDatabase } from './helpers/reset.ts';

const SECRET = 'integration-session-secret-0123456789abcdef';
const ORIGIN = 'https://app.corp.example';
const PASSWORD = 'correct horse battery staple';

const config: Config = loadConfig({
  DATABASE_URL: process.env.DATABASE_URL ?? '',
  NODE_ENV: 'test',
  SESSION_SECRET: SECRET,
  ALLOWED_ORIGINS: ORIGIN,
  LOG_LEVEL: 'silent',
  MAX_ACTIVE_GENERATIONS: '1000',
});

const services: Services = createServices(config);
const app = createApp(config, services);
const users = new DrizzleUserRepository();
const hasher = new BunPasswordHasher();

const CAPABILITIES = {
  schemaVersion: 1,
  streaming: true,
  vision: true,
  documents: { pdf: true },
  imageGeneration: false,
  documentGeneration: false,
  systemPrompt: true,
  tools: false,
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
};

async function seedUser(email: string) {
  return users.create({
    id: Bun.randomUUIDv7(),
    email,
    displayName: 'user',
    passwordHash: await hasher.hash(PASSWORD),
    role: 'user',
    mustChangePassword: false,
    status: 'active',
  });
}

async function loginAs(email: string): Promise<{ cookie: string; csrfToken: string }> {
  const res = await app.request(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { csrfToken: string } };
  const setCookie = res.headers.get('set-cookie');
  const match = setCookie === null ? null : /__Host-session=([^;]*)/.exec(setCookie);
  if (match === null) throw new Error('no session cookie issued');
  return { cookie: `__Host-session=${match[1]}`, csrfToken: body.data.csrfToken };
}

async function seedActiveModel(): Promise<string> {
  const pool = getPool();
  const providerId = Bun.randomUUIDv7();
  const modelId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status)
     VALUES ($1, $2, 'TestProvider', 'fake', 'OPENAI_API_KEY', 'active')`,
    [providerId, `p-${providerId}`],
  );
  await pool.query(
    `INSERT INTO ai_models (id, provider_id, api_model_id, display_name, status,
                            capabilities, context_window, max_output_tokens, default_max_output_tokens, config)
     VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active', $3, 128000, 4096, 2048, '{}')`,
    [modelId, providerId, JSON.stringify(CAPABILITIES)],
  );
  services.registry.invalidate();
  return modelId;
}

async function createConversation(
  cookie: string,
  csrfToken: string,
  modelId: string,
): Promise<string> {
  const res = await app.request(
    new Request('http://localhost/api/conversations', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({ modelId }),
    }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { data: { id: string } }).data.id;
}

async function sendTruncatedTurn(
  conversationId: string,
  cookie: string,
  csrfToken: string,
): Promise<{ assistantMessageId: string; generationId: string }> {
  const res = await app.request(
    new Request(`http://localhost/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: ORIGIN,
        Cookie: cookie,
        'X-CSRF-Token': csrfToken,
        'Idempotency-Key': Bun.randomUUIDv7(),
      },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'Write a long answer' }] }),
    }),
  );
  expect(res.status).toBe(202);
  const body = (await res.json()) as {
    data: { assistantMessage: { id: string }; generation: { id: string } };
  };

  services.orchestrator.cancel(body.data.generation.id, 'user_cancel');
  await waitForTerminal(body.data.generation.id);

  await getPool().query(
    `UPDATE messages SET status = 'complete', finish_reason = 'length' WHERE id = $1`,
    [body.data.assistantMessage.id],
  );
  await getPool().query(
    `INSERT INTO message_parts (id, message_id, position, type, status, text_content, data, file_id)
     VALUES ($1, $2, 0, 'text', 'complete', 'Partial answer', '{}', NULL)
     ON CONFLICT (message_id, position)
     DO UPDATE SET status = 'complete', text_content = 'Partial answer'`,
    [Bun.randomUUIDv7(), body.data.assistantMessage.id],
  );

  return { assistantMessageId: body.data.assistantMessage.id, generationId: body.data.generation.id };
}

async function waitForTerminal(generationId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rows } = await getPool().query<{ status: string }>(
      'SELECT status FROM generation_jobs WHERE id = $1',
      [generationId],
    );
    const status = rows[0]?.status;
    if (status === 'completed' || status === 'cancelled' || status === 'failed') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`generation ${generationId} never reached a terminal status`);
}

async function continueMessage(
  conversationId: string,
  assistantMessageId: string,
  cookie: string,
  csrfToken: string,
  idempotencyKey: string = Bun.randomUUIDv7(),
): Promise<Response> {
  return app.request(
    new Request(
      `http://localhost/api/conversations/${conversationId}/messages/${assistantMessageId}/continue`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({}),
      },
    ),
  );
}

async function settleContinue(response: Response, messageId: string): Promise<string> {
  const body = (await response.json()) as { data: { generation: { id: string } } };
  services.orchestrator.cancel(body.data.generation.id, 'user_cancel');
  await waitForTerminal(body.data.generation.id);
  await getPool().query(
    `UPDATE messages SET status = 'complete', finish_reason = 'length' WHERE id = $1`,
    [messageId],
  );
  return body.data.generation.id;
}

describe('Continue message — prefill without regenerating (real PostgreSQL)', () => {
  beforeEach(async () => {
    await resetDatabase();
    (services.rateLimiter as MemoryRateLimiter).clear();
    services.registry.invalidate();
  });

  afterAll(async () => {
    await closePool();
  });

  it('appends a generation to the same assistant message without adding a row', async () => {
    const modelId = await seedActiveModel();
    await seedUser('continue@corp.example');
    const auth = await loginAs('continue@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const { assistantMessageId, generationId } = await sendTruncatedTurn(
      convId,
      auth.cookie,
      auth.csrfToken,
    );

    const res = await continueMessage(convId, assistantMessageId, auth.cookie, auth.csrfToken);
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      data: { assistantMessage: { id: string }; generation: { id: string } };
    };
    expect(body.data.assistantMessage.id).toBe(assistantMessageId);
    expect(body.data.generation.id).not.toBe(generationId);

    const jobs = await getPool().query<{ count: string }>(
      'SELECT count(*) FROM generation_jobs WHERE assistant_message_id = $1',
      [assistantMessageId],
    );
    expect(jobs.rows[0]?.count).toBe('2');

    const messages = await getPool().query<{ count: string }>(
      'SELECT count(*) FROM messages WHERE conversation_id = $1',
      [convId],
    );
    expect(messages.rows[0]?.count).toBe('2');

    const list = await app.request(
      new Request(`http://localhost/api/conversations/${convId}/messages`, {
        headers: { Cookie: auth.cookie },
      }),
    );
    expect(list.status).toBe(200);
    const listed = (await list.json()) as {
      data: { items: Array<{ id: string; role: string; generationId: string | null }> };
    };
    expect(listed.data.items).toHaveLength(2);
    const assistant = listed.data.items.find((item) => item.role === 'assistant');
    expect(assistant?.id).toBe(assistantMessageId);
    expect(assistant?.generationId).toBe(body.data.generation.id);

    services.orchestrator.cancel(body.data.generation.id, 'user_cancel');
    await waitForTerminal(body.data.generation.id);
  });

  it('replays the same idempotency key without starting a second generation', async () => {
    const modelId = await seedActiveModel();
    await seedUser('replay@corp.example');
    const auth = await loginAs('replay@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const { assistantMessageId } = await sendTruncatedTurn(convId, auth.cookie, auth.csrfToken);
    const key = Bun.randomUUIDv7();

    const first = await continueMessage(
      convId,
      assistantMessageId,
      auth.cookie,
      auth.csrfToken,
      key,
    );
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { data: { generation: { id: string } } };

    const second = await continueMessage(
      convId,
      assistantMessageId,
      auth.cookie,
      auth.csrfToken,
      key,
    );
    expect(second.status).toBe(202);
    expect(second.headers.get('Idempotency-Replayed')).toBe('true');
    const secondBody = (await second.json()) as { data: { generation: { id: string } } };
    expect(secondBody.data.generation.id).toBe(firstBody.data.generation.id);

    const jobs = await getPool().query<{ count: string }>(
      'SELECT count(*) FROM generation_jobs WHERE assistant_message_id = $1',
      [assistantMessageId],
    );
    expect(jobs.rows[0]?.count).toBe('2');

    services.orchestrator.cancel(firstBody.data.generation.id, 'user_cancel');
    await waitForTerminal(firstBody.data.generation.id);
  });

  it('rejects continuing a message that is no longer the latest', async () => {
    const modelId = await seedActiveModel();
    await seedUser('notlatest@corp.example');
    const auth = await loginAs('notlatest@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const { assistantMessageId } = await sendTruncatedTurn(convId, auth.cookie, auth.csrfToken);
    await getPool().query(
      `INSERT INTO messages (id, conversation_id, seq, role, status, finish_reason)
       VALUES ($1, $2, 3, 'user', 'complete', NULL)`,
      [Bun.randomUUIDv7(), convId],
    );

    const res = await continueMessage(convId, assistantMessageId, auth.cookie, auth.csrfToken);
    expect(res.status).toBe(409);
  });

  it('stops after three continuations', async () => {
    const modelId = await seedActiveModel();
    await seedUser('limit@corp.example');
    const auth = await loginAs('limit@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const { assistantMessageId } = await sendTruncatedTurn(convId, auth.cookie, auth.csrfToken);

    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await continueMessage(convId, assistantMessageId, auth.cookie, auth.csrfToken);
      expect(res.status).toBe(202);
      await settleContinue(res, assistantMessageId);
    }

    const blocked = await continueMessage(
      convId,
      assistantMessageId,
      auth.cookie,
      auth.csrfToken,
    );
    expect(blocked.status).toBe(409);
    expect(((await blocked.json()) as { code: string }).code).toBe('conflict');
  });

  it('rejects continuing an answer that was not truncated', async () => {
    const modelId = await seedActiveModel();
    await seedUser('notrunc@corp.example');
    const auth = await loginAs('notrunc@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const { assistantMessageId, generationId } = await sendTruncatedTurn(
      convId,
      auth.cookie,
      auth.csrfToken,
    );
    await getPool().query(`UPDATE messages SET finish_reason = 'stop' WHERE id = $1`, [
      assistantMessageId,
    ]);
    expect(generationId).toBeDefined();

    const res = await continueMessage(convId, assistantMessageId, auth.cookie, auth.csrfToken);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
  });

  it("returns 404 when another user tries to continue the message (IDOR)", async () => {
    const modelId = await seedActiveModel();
    await seedUser('owner@corp.example');
    await seedUser('intruder@corp.example');
    const owner = await loginAs('owner@corp.example');
    const intruder = await loginAs('intruder@corp.example');
    const convId = await createConversation(owner.cookie, owner.csrfToken, modelId);
    const { assistantMessageId } = await sendTruncatedTurn(
      convId,
      owner.cookie,
      owner.csrfToken,
    );

    const res = await continueMessage(
      convId,
      assistantMessageId,
      intruder.cookie,
      intruder.csrfToken,
    );
    expect(res.status).toBe(404);
  });
});
