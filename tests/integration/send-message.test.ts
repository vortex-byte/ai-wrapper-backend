import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app.ts';
import { createServices, type Services } from '@/services.ts';
import { BunPasswordHasher } from '@/auth/infrastructure/bun-password-hasher.ts';
import { DrizzleUserRepository } from '@/auth/infrastructure/drizzle-user-repository.ts';
import { loadConfig, type Config } from '@/config/index.ts';
import { closePool, getPool } from '@/db/index.ts';
import type { MemoryRateLimiter } from '@/http/infrastructure/memory-rate-limiter.ts';
import { AppError } from '@/errors.ts';
import { resetDatabase } from './helpers/reset.ts';
import { DrizzleJobQueue } from '@/jobs/infrastructure/drizzle-job-queue.ts';
import { createConversationTitleHandler } from '@/jobs/application/handlers/conversation-title-handler.ts';
import { createTitleGenerator } from '@/providers/application/title-generator.ts';

const SECRET = 'integration-session-secret-0123456789abcdef';
const ORIGIN = 'https://app.corp.example';
const PASSWORD = 'correct horse battery staple';

const config: Config = loadConfig({
  DATABASE_URL: process.env.DATABASE_URL ?? '',
  NODE_ENV: 'test',
  SESSION_SECRET: SECRET,
  ALLOWED_ORIGINS: ORIGIN,
  LOG_LEVEL: 'silent',
  // Keep the node cap high so admission never masks the invariants under test.
  MAX_ACTIVE_GENERATIONS: '1000',
});

const services: Services = createServices(config);
const app = createApp(config, services);
const users = new DrizzleUserRepository();
const hasher = new BunPasswordHasher();

async function seedUser(email: string, role: 'admin' | 'user' = 'user') {
  return users.create({
    id: Bun.randomUUIDv7(),
    email,
    displayName: `${role} user`,
    passwordHash: await hasher.hash(PASSWORD),
    role,
    mustChangePassword: false,
    status: 'active',
  });
}

async function loginAs(
  email: string,
): Promise<{ cookie: string; csrfToken: string; userId: string }> {
  const res = await app.request(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { user: { id: string }; csrfToken: string } };
  const setCookie = res.headers.get('set-cookie');
  const match = setCookie === null ? null : /__Host-session=([^;]*)/.exec(setCookie);
  if (match === null) throw new Error('no session cookie issued');
  return {
    cookie: `__Host-session=${match[1]}`,
    csrfToken: body.data.csrfToken,
    userId: body.data.user.id,
  };
}

const DEFAULT_CAPABILITIES = {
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

async function seedActiveModel(
  providerAdapter = 'openai',
  capabilities: Record<string, unknown> = DEFAULT_CAPABILITIES,
  config: Record<string, unknown> = {},
): Promise<string> {
  const pool = getPool();
  const providerId = Bun.randomUUIDv7();
  const modelId = Bun.randomUUIDv7();

  await pool.query(
    `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status)
     VALUES ($1, $2, 'TestProvider', $3, 'OPENAI_API_KEY', 'active')`,
    [providerId, `p-${providerId}`, providerAdapter],
  );
  await pool.query(
    `INSERT INTO ai_models (id, provider_id, api_model_id, display_name, status,
                            capabilities, context_window, max_output_tokens, default_max_output_tokens, config)
     VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active', $3, 128000, 4096, 2048, $4)`,
    [modelId, providerId, JSON.stringify(capabilities), JSON.stringify(config)],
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

interface SendOptions {
  key?: string;
  text?: string;
  body?: unknown;
}

async function send(
  conversationId: string,
  cookie: string,
  csrfToken: string,
  options: SendOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Origin: ORIGIN,
    Cookie: cookie,
    'X-CSRF-Token': csrfToken,
  };
  if (options.key !== undefined) headers['Idempotency-Key'] = options.key;
  return app.request(
    new Request(`http://localhost/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify(
        options.body ?? { parts: [{ type: 'text', text: options.text ?? 'Hello' }] },
      ),
    }),
  );
}

describe('Send message — transactional & idempotent (real PostgreSQL)', () => {
  beforeEach(async () => {
    await resetDatabase();
    (services.rateLimiter as MemoryRateLimiter).clear();
    services.registry.invalidate();
  });

  afterAll(async () => {
    await closePool();
  });

  it('creates the user message, assistant placeholder and generation row atomically', async () => {
    const modelId = await seedActiveModel();
    await seedUser('sender@corp.example');
    const auth = await loginAs('sender@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: 'Summarize the contract',
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      data: {
        userMessage: { id: string; seq: number; role: string; status: string };
        assistantMessage: { id: string; seq: number; role: string; status: string };
        generation: { id: string; status: string; streamUrl: string };
        quota: { reservedTokens: number; remainingTokens: number } | null;
      };
    };
    expect(body.data.userMessage.role).toBe('user');
    expect(body.data.userMessage.status).toBe('complete');
    expect(body.data.userMessage.seq).toBe(1);
    expect(body.data.assistantMessage.role).toBe('assistant');
    expect(body.data.assistantMessage.status).toBe('streaming');
    expect(body.data.assistantMessage.seq).toBe(2);
    expect(body.data.generation.status).toBe('pending');
    expect(body.data.generation.streamUrl).toBe(
      `/api/generations/${body.data.generation.id}/stream`,
    );
    expect(body.data.quota).not.toBeNull();
    expect(body.data.quota?.reservedTokens).toBeGreaterThan(0);
    expect(body.data.quota?.remainingTokens).toBeGreaterThanOrEqual(0);

    const pool = getPool();
    const { rows } = await pool.query<{ count: string }>(
      'SELECT count(*) FROM generation_jobs WHERE conversation_id = $1',
      [convId],
    );
    expect(rows[0]?.count).toBe('1');
  });

  it('auto-titles the conversation from the first user message', async () => {
    const modelId = await seedActiveModel('fake');
    (services.providers.get('fake') as unknown as { scenario: string; chunkDelayMs: number }).scenario =
      'error_before_output';
    (services.providers.get('fake') as unknown as { chunkDelayMs: number }).chunkDelayMs = 0;
    await seedUser('title@corp.example');
    const auth = await loginAs('title@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: '  Plan a trip to Kyoto ',
    });

    const enqueued = await getPool().query<{ id: string }>(
      "SELECT id FROM jobs WHERE type = 'conversation.title_generate' AND dedupe_key = $1",
      [`conversation-title:${convId}`],
    );
    expect(enqueued.rows).toHaveLength(1);

    const titleQueue = new DrizzleJobQueue(services.clock, services.idGen, true);
    const claimed = await titleQueue.claim('titles');
    expect(claimed).toHaveLength(1);
    const titleGenerator = createTitleGenerator({
      registry: services.registry,
      adapters: services.providers,
      clock: services.clock,
    });
    const handler = createConversationTitleHandler({
      conversations: services.conversationRepository,
      settings: services.settings,
      registry: services.registry,
      titleGenerator,
      clock: services.clock,
    });
    const outcome = await handler(
      claimed[0]?.payload as { conversationId: string; prompt: string; requestId: string },
    );
    expect(outcome).toEqual({ source: 'prompt', reason: 'provider-error' });

    const { rows } = await getPool().query<{ title: string }>(
      'SELECT title FROM conversations WHERE id = $1',
      [convId],
    );
    expect(rows[0]?.title).toBe('Plan a trip to Kyoto');
  });

  it('replays the original response for a repeated Idempotency-Key (no second generation)', async () => {
    const modelId = await seedActiveModel();
    await seedUser('replay@corp.example');
    const auth = await loginAs('replay@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const key = Bun.randomUUIDv7();

    const first = await send(convId, auth.cookie, auth.csrfToken, { key, text: 'Double click' });
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { data: { generation: { id: string } } };
    expect(first.headers.get('Idempotency-Replayed')).toBeNull();

    const second = await send(convId, auth.cookie, auth.csrfToken, { key, text: 'Double click' });
    expect(second.status).toBe(202);
    const secondBody = (await second.json()) as { data: { generation: { id: string } } };
    expect(second.headers.get('Idempotency-Replayed')).toBe('true');
    expect(secondBody.data.generation.id).toBe(firstBody.data.generation.id);

    const { rows } = await getPool().query<{ count: string }>(
      'SELECT count(*) FROM messages WHERE conversation_id = $1',
      [convId],
    );
    expect(rows[0]?.count).toBe('2');
  });

  it('rejects the same key with a different payload (422 idempotency_key_reuse)', async () => {
    const modelId = await seedActiveModel();
    await seedUser('reuse@corp.example');
    const auth = await loginAs('reuse@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const key = Bun.randomUUIDv7();

    const first = await send(convId, auth.cookie, auth.csrfToken, { key, text: 'First payload' });
    expect(first.status).toBe(202);

    const second = await send(convId, auth.cookie, auth.csrfToken, {
      key,
      text: 'Different payload',
    });
    expect(second.status).toBe(422);
    expect(((await second.json()) as { code: string }).code).toBe('idempotency_key_reuse');
  });

  it('serializes 20 parallel sends with the same key into exactly one generation', async () => {
    const modelId = await seedActiveModel();
    await seedUser('parallel@corp.example');
    const auth = await loginAs('parallel@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const key = Bun.randomUUIDv7();

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        send(convId, auth.cookie, auth.csrfToken, { key, text: 'Concurrent' }),
      ),
    );

    for (const res of responses) {
      expect(res.status).toBe(202);
    }
    const ids = new Set(
      await Promise.all(
        responses.map(async (res) => {
          const body = (await res.json()) as { data: { generation: { id: string } } };
          return body.data.generation.id;
        }),
      ),
    );
    expect(ids.size).toBe(1);

    const { rows } = await getPool().query<{ count: string }>(
      'SELECT count(*) FROM generation_jobs WHERE conversation_id = $1',
      [convId],
    );
    expect(rows[0]?.count).toBe('1');
  });

  it('rejects a second send while a generation is live (409 generation_in_progress)', async () => {
    const modelId = await seedActiveModel('fake');
    (services.providers.get('fake') as unknown as { scenario: string }).scenario = 'timeout';

    await seedUser('busy@corp.example');
    const auth = await loginAs('busy@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const first = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: 'First',
    });
    expect(first.status).toBe(202);

    const second = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: 'Second',
    });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { code: string }).code).toBe('generation_in_progress');
  });

  it('allows a new send once the previous generation is terminal', async () => {
    const modelId = await seedActiveModel();
    await seedUser('again@corp.example');
    const auth = await loginAs('again@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    await send(convId, auth.cookie, auth.csrfToken, { key: Bun.randomUUIDv7(), text: 'First' });
    await getPool().query(
      `UPDATE generation_jobs SET status = 'completed', finished_at = now() WHERE conversation_id = $1`,
      [convId],
    );

    const second = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: 'Second',
    });
    expect(second.status).toBe(202);
  });

  it('stores the selected reasoning effort on the generation job', async () => {
    const modelId = await seedActiveModel('openai', {
      ...DEFAULT_CAPABILITIES,
      reasoning: { availableEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    });
    await seedUser('reasoning@corp.example');
    const auth = await loginAs('reasoning@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: {
        parts: [{ type: 'text', text: 'Think about it' }],
        options: { reasoningEffort: 'high' },
      },
    });
    expect(res.status).toBe(202);

    const { rows } = await getPool().query<{ options: { reasoningEffort?: string } }>(
      'SELECT options FROM generation_jobs WHERE conversation_id = $1',
      [convId],
    );
    expect(rows[0]?.options.reasoningEffort).toBe('high');
  });

  it('rejects a reasoning effort the model does not offer', async () => {
    const modelId = await seedActiveModel('openai', {
      ...DEFAULT_CAPABILITIES,
      reasoning: { availableEfforts: ['low'], defaultEffort: 'low' },
    });
    await seedUser('reasoning-bad@corp.example');
    const auth = await loginAs('reasoning-bad@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: {
        parts: [{ type: 'text', text: 'Think harder' }],
        options: { reasoningEffort: 'max' },
      },
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('unsupported_for_model');
  });

  it('rejects a reasoning effort for a model without reasoning support', async () => {
    const modelId = await seedActiveModel();
    await seedUser('reasoning-none@corp.example');
    const auth = await loginAs('reasoning-none@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: {
        parts: [{ type: 'text', text: 'Think' }],
        options: { reasoningEffort: 'low' },
      },
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('unsupported_for_model');
  });

  it('rejects the image tool on a model that cannot generate images', async () => {
    const modelId = await seedActiveModel();
    await seedUser('image-none@corp.example');
    const auth = await loginAs('image-none@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: {
        parts: [{ type: 'text', text: 'Draw a cat' }],
        options: { tools: { imageGeneration: true } },
      },
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('unsupported_for_model');
  });

  it('rejects the image tool on an image endpoint, which is not a chat model', async () => {
    const modelId = await seedActiveModel('openai', {
      ...DEFAULT_CAPABILITIES,
      imageGeneration: { mode: 'provider' },
    });
    await seedUser('image-endpoint@corp.example');
    const auth = await loginAs('image-endpoint@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: {
        parts: [{ type: 'text', text: 'Draw a cat' }],
        options: { tools: { imageGeneration: true } },
      },
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('unsupported_for_model');
  });

  it('rejects the image tool when model.config.imageGeneration is false', async () => {
    const modelId = await seedActiveModel(
      'openai',
      {
        ...DEFAULT_CAPABILITIES,
        imageGeneration: { mode: 'tool' },
      },
      { imageGeneration: false },
    );
    await seedUser('image-optout@corp.example');
    const auth = await loginAs('image-optout@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: {
        parts: [{ type: 'text', text: 'Draw a cat' }],
        options: { tools: { imageGeneration: true } },
      },
    });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe('unsupported_for_model');
  });

  it('requires a UUID Idempotency-Key (400 when missing or malformed)', async () => {
    const modelId = await seedActiveModel();
    await seedUser('header@corp.example');
    const auth = await loginAs('header@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const missing = await send(convId, auth.cookie, auth.csrfToken, { text: 'No key' });
    expect(missing.status).toBe(400);

    const bad = await send(convId, auth.cookie, auth.csrfToken, { key: 'not-a-uuid', text: 'Bad' });
    expect(bad.status).toBe(400);
  });

  it('rejects an empty message (400) and an unknown attachment (404)', async () => {
    const modelId = await seedActiveModel();
    await seedUser('invalid@corp.example');
    const auth = await loginAs('invalid@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    const empty = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: { parts: [] },
    });
    expect(empty.status).toBe(400);

    // A file id that is not the caller's (or does not exist) resolves to `not_found` — never 403, never a silent drop.
    const file = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      body: { parts: [{ type: 'file', fileId: Bun.randomUUIDv7() }] },
    });
    expect(file.status).toBe(404);
    expect(((await file.json()) as { code: string }).code).toBe('not_found');
  });

  it("returns 404 for another user's conversation (IDOR) with no rows written", async () => {
    const modelId = await seedActiveModel();
    await seedUser('owner2@corp.example');
    await seedUser('intruder@corp.example');
    const owner = await loginAs('owner2@corp.example');
    const intruder = await loginAs('intruder@corp.example');
    const convId = await createConversation(owner.cookie, owner.csrfToken, modelId);

    const res = await send(convId, intruder.cookie, intruder.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: 'Intrude',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe('not_found');

    const { rows } = await getPool().query<{ count: string }>(
      'SELECT count(*) FROM generation_jobs WHERE conversation_id = $1',
      [convId],
    );
    expect(rows[0]?.count).toBe('0');
  });

  it('rejects an in-flight unfinalized idempotency key (status=0) with 409 conflict', async () => {
    const modelId = await seedActiveModel();
    await seedUser('inflight@corp.example');
    const auth = await loginAs('inflight@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);
    const key = Bun.randomUUIDv7();

    const { canonicalRequestHash } = await import('@/generations/application/send-service.ts');
    const requestHash = canonicalRequestHash(
      convId,
      [{ type: 'text', text: 'In flight' }],
      undefined,
    );
    await getPool().query(
      `INSERT INTO idempotency_keys (user_id, key, endpoint, request_hash, response_status, response_body, expires_at)
       VALUES ($1, $2, 'POST /api/conversations/:id/messages', $3, 0, '{}', now() + interval '1 day')`,
      [auth.userId, key, requestHash],
    );

    const res = await send(convId, auth.cookie, auth.csrfToken, { key, text: 'In flight' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('conflict');
  });

  it('emits 503 service_busy and Retry-After header when node capacity is saturated', async () => {
    const modelId = await seedActiveModel('fake');
    await seedUser('cap1@corp.example');
    await seedUser('cap2@corp.example');
    const auth1 = await loginAs('cap1@corp.example');
    const auth2 = await loginAs('cap2@corp.example');
    const convId1 = await createConversation(auth1.cookie, auth1.csrfToken, modelId);
    const convId2 = await createConversation(auth2.cookie, auth2.csrfToken, modelId);

    const lowCapConfig = loadConfig({
      DATABASE_URL: process.env.DATABASE_URL ?? '',
      NODE_ENV: 'test',
      SESSION_SECRET: SECRET,
      ALLOWED_ORIGINS: ORIGIN,
      LOG_LEVEL: 'silent',
      MAX_ACTIVE_GENERATIONS: '1',
    });
    const lowCapServices = createServices(lowCapConfig);
    (lowCapServices.providers.get('fake') as unknown as { scenario: string }).scenario = 'timeout';
    const lowCapApp = createApp(lowCapConfig, lowCapServices);

    const res1 = await lowCapApp.request(
      new Request(`http://localhost/api/conversations/${convId1}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Cookie: auth1.cookie,
          'X-CSRF-Token': auth1.csrfToken,
          'Idempotency-Key': Bun.randomUUIDv7(),
        },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'First active' }] }),
      }),
    );
    expect(res1.status).toBe(202);

    const res2 = await lowCapApp.request(
      new Request(`http://localhost/api/conversations/${convId2}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Cookie: auth2.cookie,
          'X-CSRF-Token': auth2.csrfToken,
          'Idempotency-Key': Bun.randomUUIDv7(),
        },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'Second should be 503' }] }),
      }),
    );
    expect(res2.status).toBe(503);
    expect(res2.headers.get('Retry-After')).toBe('5');
    const body2 = (await res2.json()) as { code: string };
    expect(body2.code).toBe('service_busy');

    // The refusal came from the pre-transaction DB count gate: nothing was committed, so no generation row exists.
    const { rows: genRows } = await getPool().query(
      'SELECT id FROM generation_jobs WHERE conversation_id = $1',
      [convId2],
    );
    expect(genRows).toHaveLength(0);
  });

  it('summarizes older history automatically before a large request', async () => {
    const modelId = await seedActiveModel('fake');
    const pool = getPool();
    await pool.query(
      `UPDATE ai_models
          SET context_window = 20000,
              capabilities = capabilities || jsonb_build_object('contextWindow', 20000)
        WHERE id = $1`,
      [modelId],
    );
    services.registry.invalidate();
    const fake = services.providers.get('fake') as unknown as {
      scenario: string;
      chunkDelayMs: number;
    };
    fake.scenario = 'success';
    fake.chunkDelayMs = 0;
    await seedUser('compact@corp.example');
    const auth = await loginAs('compact@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    for (let seq = 1; seq <= 24; seq += 1) {
      const messageId = Bun.randomUUIDv7();
      await pool.query(
        `INSERT INTO messages (id, conversation_id, seq, role, status, finish_reason, metadata, created_at, completed_at)
         VALUES ($1, $2, $3, $4, 'complete', 'stop', '{}'::jsonb, now(), now())`,
        [messageId, convId, seq, seq % 2 === 1 ? 'user' : 'assistant'],
      );
      await pool.query(
        `INSERT INTO message_parts (id, message_id, position, type, status, text_content, data)
         VALUES ($1, $2, 0, 'text', 'complete', $3, '{}'::jsonb)`,
        [Bun.randomUUIDv7(), messageId, 'x'.repeat(2000)],
      );
    }
    await pool.query(`UPDATE conversations SET message_count = 24 WHERE id = $1`, [convId]);

    const res = await send(convId, auth.cookie, auth.csrfToken, {
      key: Bun.randomUUIDv7(),
      text: 'Latest question',
    });
    expect(res.status).toBe(202);

    const conversation = await services.conversationRepository.findByIdForUser(
      convId,
      auth.userId,
    );
    expect(conversation?.compaction).toBeDefined();
    expect(conversation?.compaction?.summary).toContain('fake provider');
    expect(conversation?.compaction?.throughSeq).toBeGreaterThan(0);
    expect(conversation?.compaction?.throughSeq).toBeLessThan(24);

    const { rows } = await pool.query<{ context_info: { compactedMessageCount?: number } }>(
      'SELECT context_info FROM generation_jobs WHERE conversation_id = $1',
      [convId],
    );
    expect(rows[0]?.context_info.compactedMessageCount).toBeGreaterThan(0);
  });

  it('fully finalizes the committed generation when the in-memory enqueue is refused', async () => {
    const modelId = await seedActiveModel('fake');
    await seedUser('ghost1@corp.example');
    const auth = await loginAs('ghost1@corp.example');
    const convId = await createConversation(auth.cookie, auth.csrfToken, modelId);

    // The DB capacity gate passes but the in-memory orchestrator refuses after the send
    // transaction committed. The recovery path must run the full finalizer (terminal row,
    // failed message, released reservation) instead of leaving a ghost `streaming` message.
    const originalEnqueue = services.orchestrator.enqueue;
    services.orchestrator.enqueue = () => {
      throw new AppError('service_busy', 'in-memory capacity refused');
    };
    try {
      const res = await app.request(
        new Request(`http://localhost/api/conversations/${convId}/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: ORIGIN,
            Cookie: auth.cookie,
            'X-CSRF-Token': auth.csrfToken,
            'Idempotency-Key': Bun.randomUUIDv7(),
          },
          body: JSON.stringify({ parts: [{ type: 'text', text: 'hello' }] }),
        }),
      );
      expect(res.status).toBe(503);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe('service_busy');
    } finally {
      services.orchestrator.enqueue = originalEnqueue;
    }

    const pool = getPool();
    const { rows: genRows } = await pool.query<{ status: string; error_category: string }>(
      'SELECT status, error_category FROM generation_jobs WHERE conversation_id = $1',
      [convId],
    );
    expect(genRows).toHaveLength(1);
    expect(genRows[0]?.status).toBe('failed');
    expect(genRows[0]?.error_category).toBe('service_busy');

    const { rows: msgRows } = await pool.query<{ status: string }>(
      `SELECT m.status FROM messages m
         JOIN generation_jobs g ON g.assistant_message_id = m.id
        WHERE g.conversation_id = $1 AND m.role = 'assistant'`,
      [convId],
    );
    expect(msgRows).toHaveLength(1);
    expect(msgRows[0]?.status).toBe('failed');

    const { rows: resRows } = await pool.query<{ status: string }>(
      `SELECT r.status FROM quota_reservations r
         JOIN generation_jobs g ON g.id = r.generation_id
        WHERE g.conversation_id = $1`,
      [convId],
    );
    expect(resRows).toHaveLength(1);
    expect(resRows[0]?.status).toBe('released');
  });
});
