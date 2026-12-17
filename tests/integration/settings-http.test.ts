import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app.ts';
import { createServices } from '@/services.ts';
import { BunPasswordHasher } from '@/auth/infrastructure/bun-password-hasher.ts';
import { DrizzleUserRepository } from '@/auth/infrastructure/drizzle-user-repository.ts';
import { loadConfig, type Config } from '@/config/index.ts';
import { closePool, getPool } from '@/db/index.ts';
import type { MemoryRateLimiter } from '@/http/infrastructure/memory-rate-limiter.ts';
import { resetDatabase } from './helpers/reset.ts';
import { withTransaction } from '@/db/tx.ts';
import { DrizzleJobQueue } from '@/jobs/infrastructure/drizzle-job-queue.ts';
import { createConversationTitleHandler } from '@/jobs/application/handlers/conversation-title-handler.ts';
import { createTitleGenerator } from '@/providers/application/title-generator.ts';

const SECRET = 'integration-session-secret-0123456789abcdef';
const ORIGIN = 'https://app.corp.example';

const config: Config = loadConfig({
  DATABASE_URL: process.env.DATABASE_URL ?? '',
  NODE_ENV: 'test',
  SESSION_SECRET: SECRET,
  ALLOWED_ORIGINS: ORIGIN,
  LOG_LEVEL: 'silent',
});

const services = createServices(config);
const app = createApp(config, services);
const users = new DrizzleUserRepository();
const hasher = new BunPasswordHasher();
const PASSWORD = 'correct horse battery staple';

async function seedUser(role: 'user' | 'admin' | 'super_admin', email: string): Promise<string> {
  let divisionId: string | undefined;
  if (role === 'admin') {
    const result = await getPool().query<{ id: string }>(
      `INSERT INTO divisions (id, name) VALUES ($1, $2) RETURNING id`,
      [Bun.randomUUIDv7(), `Division ${email}`],
    );
    divisionId = result.rows[0]?.id;
  }

  const user = await users.create({
    id: Bun.randomUUIDv7(),
    email,
    displayName: `User ${email}`,
    passwordHash: await hasher.hash(PASSWORD),
    role,
    ...(divisionId !== undefined ? { divisionId } : {}),
    mustChangePassword: false,
    status: 'active',
  });
  return user.id;
}

function extractSessionCookie(res: Response): string | null {
  const setCookie = res.headers.get('set-cookie');
  if (setCookie === null) return null;
  const match = /__Host-session=([^;]*)/.exec(setCookie);
  return match === null ? null : `__Host-session=${match[1]}`;
}

async function loginAs(email: string): Promise<{ cookie: string; csrfToken: string; userId: string }> {
  const res = await app.request(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  const cookie = extractSessionCookie(res);
  expect(cookie).not.toBeNull();
  const body = (await res.json()) as { data: { csrfToken: string; user: { id: string } } };
  return { cookie: cookie ?? '', csrfToken: body.data.csrfToken, userId: body.data.user.id };
}

describe('admin settings HTTP surface (real PostgreSQL)', () => {
  it('isolates title work from maintenance job claims', async () => {
    await services.jobQueue.enqueue({ type: 'conversation.title_generate', payload: {} });
    await services.jobQueue.enqueue({ type: 'sessions.purge', payload: {} });
    const titles = new DrizzleJobQueue(services.clock, services.idGen, true);
    expect((await services.jobQueue.claim('maintenance')).map((job) => job.type)).toEqual(['sessions.purge']);
    expect((await titles.claim('titles')).map((job) => job.type)).toEqual(['conversation.title_generate']);
  });

  it('revalidates title selections after waiting for a concurrent registry mutation', async () => {
    const actorUserId = await seedUser('super_admin', 'root@corp.example');
    const providerId = Bun.randomUUIDv7();
    const modelId = Bun.randomUUIDv7();
    await getPool().query(`INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status)
      VALUES ($1, 'title-fake', 'Title fake', 'fake', 'KEY', 'active')`, [providerId]);
    await getPool().query(`INSERT INTO ai_models
      (id, provider_id, api_model_id, display_name, status, capabilities, context_window, max_output_tokens, default_max_output_tokens)
      VALUES ($1, $2, 'title-model', 'Title model', 'active', '{}'::jsonb, 8192, 1024, 1024)`, [modelId, providerId]);
    const conversationId = Bun.randomUUIDv7();
    await getPool().query(`INSERT INTO conversations (id, user_id, model_id) VALUES ($1, $2, $3)`, [conversationId, actorUserId, modelId]);
    const jobId = await services.jobQueue.enqueue({
      type: 'conversation.title_generate', payload: { conversationId }, dedupeKey: `conversation-title:${conversationId}`,
    });
    expect((await services.conversationRepository.findByIdForUser(conversationId, actorUserId))?.titleGenerationPending).toBe(true);
    await services.jobQueue.complete(jobId);
    expect((await services.conversationRepository.findByIdForUser(conversationId, actorUserId))?.titleGenerationPending).toBe(false);
    let pending: Promise<unknown> | undefined;
    await withTransaction(async (tx) => {
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['titleGeneration.config']);
      pending = services.settings.set({
        key: 'titleGeneration.config',
        value: { schemaVersion: 1, providerId, modelId },
        actorUserId,
        meta: { requestId: 'title-race', ip: null, userAgentHash: null },
      });
      await tx.client.query(`UPDATE ai_models SET status = 'disabled' WHERE id = $1`, [modelId]);
    });
    await expect(pending).rejects.toMatchObject({ code: 'invalid_request' });
    expect(await services.settings.get('titleGeneration.config')).toBeNull();
  });
  beforeEach(async () => {
    await resetDatabase();
    (services.rateLimiter as MemoryRateLimiter).clear();
  });

  afterAll(async () => {
    await closePool();
  });

  async function seedFakeModel(): Promise<string> {
    const providerId = Bun.randomUUIDv7();
    const modelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status)
       VALUES ($1, $2, 'FakeProvider', 'fake', 'FAKE_KEY', 'active')`,
      [providerId, `p-${providerId}`],
    );
    await getPool().query(
      `INSERT INTO ai_models (id, provider_id, api_model_id, display_name, status,
                              capabilities, context_window, max_output_tokens, default_max_output_tokens)
       VALUES ($1, $2, 'fake-model', 'Fake Model', 'active',
               '{"schemaVersion":1,"streaming":true,"vision":false,"documents":{"pdf":false},"imageGeneration":false,"documentGeneration":false,"systemPrompt":true,"tools":false,"contextWindow":128000,"maxOutputTokens":4096}',
               128000, 4096, 2048)`,
      [modelId, providerId],
    );
    services.registry.invalidate();
    return modelId;
  }

  async function createConversation(auth: { cookie: string; csrfToken: string }, modelId: string): Promise<string> {    const res = await app.request(
      new Request('http://localhost/api/conversations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Cookie: auth.cookie,
          'X-CSRF-Token': auth.csrfToken,
        },
        body: JSON.stringify({ modelId }),
      }),
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as { data: { id: string } }).data.id;
  }

  async function sendFirstTurn(
    conversationId: string,
    auth: { cookie: string; csrfToken: string },
    text: string,
  ): Promise<Response> {
    return app.request(
      new Request(`http://localhost/api/conversations/${conversationId}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Cookie: auth.cookie,
          'X-CSRF-Token': auth.csrfToken,
          'Idempotency-Key': Bun.randomUUIDv7(),
        },
        body: JSON.stringify({ parts: [{ type: 'text', text }] }),
      }),
    );
  }

  function runTitleHandler() {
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
    const titleQueue = new DrizzleJobQueue(services.clock, services.idGen, true);
    return async () => {
      const claimed = await titleQueue.claim('titles');
      expect(claimed).toHaveLength(1);
      return handler(claimed[0]?.payload as { conversationId: string; prompt: string; requestId: string });
    };
  }

  it('resolves the title from the chat model when no title model is configured', async () => {
    await seedUser('user', 'title-fallback@corp.example');
    const auth = await loginAs('title-fallback@corp.example');
    const modelId = await seedFakeModel();
    const fake = services.providers.get('fake') as unknown as {
      scenario: string;
      chunkDelayMs: number;
      chunks: string[];
    };
    fake.scenario = 'success';
    fake.chunkDelayMs = 0;
    fake.chunks = ['Chat ', 'model ', 'title'];

    const conversationId = await createConversation(auth, modelId);
    const sendRes = await sendFirstTurn(conversationId, auth, 'Plan the quarterly budget');
    expect(sendRes.status).toBe(202);
    expect(
      (await services.conversationRepository.findByIdForUser(conversationId, auth.userId ?? ''))
        ?.titleGenerationPending,
    ).toBe(true);

    const outcome = await runTitleHandler()();
    expect(outcome).toEqual({ source: 'model', reason: 'model' });

    const conversation = await services.conversationRepository.findByIdForUser(conversationId, auth.userId ?? '');
    expect(conversation?.title).toBe('Chat model title');
    expect(conversation?.titleGenerationPending).toBe(false);
  });

  it('falls back to the first prompt when the chat model fails and none is configured', async () => {
    await seedUser('user', 'title-prompt@corp.example');
    const auth = await loginAs('title-prompt@corp.example');
    const modelId = await seedFakeModel();
    const fake = services.providers.get('fake') as unknown as { scenario: string; chunkDelayMs: number };
    fake.scenario = 'error_before_output';
    fake.chunkDelayMs = 0;

    const conversationId = await createConversation(auth, modelId);
    const sendRes = await sendFirstTurn(conversationId, auth, 'Plan the quarterly budget');
    expect(sendRes.status).toBe(202);

    const outcome = await runTitleHandler()();
    expect(outcome).toEqual({ source: 'prompt', reason: 'provider-error' });
    expect(
      (await services.conversationRepository.findByIdForUser(conversationId, auth.userId ?? ''))?.title,
    ).toBe('Plan the quarterly budget');
  });

  it('restricts GET and PATCH to super_admin (user and admin get 403)', async () => {
    await seedUser('user', 'user@corp.example');
    await seedUser('admin', 'admin@corp.example');

    const userAuth = await loginAs('user@corp.example');
    const adminAuth = await loginAs('admin@corp.example');

    for (const auth of [userAuth, adminAuth]) {
      const getRes = await app.request(
        new Request('http://localhost/api/admin/settings', {
          method: 'GET',
          headers: { Cookie: auth.cookie, Origin: ORIGIN },
        }),
      );
      expect(getRes.status).toBe(403);

      const patchRes = await app.request(
        new Request('http://localhost/api/admin/settings', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: auth.cookie,
            'X-CSRF-Token': auth.csrfToken,
            Origin: ORIGIN,
          },
          body: JSON.stringify({ quotaTimezone: 'Asia/Makassar' }),
        }),
      );
      expect(patchRes.status).toBe(403);
    }
  });

  it('reads default settings when none have been customized', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie } = await loginAs('root@corp.example');

    const res = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'GET',
        headers: { Cookie: cookie, Origin: ORIGIN },
      }),
    );
    expect(res.status).toBe(200);

    const body = (await res.json()) as {
      data: {
        systemPrompt: { value: string; version: number };
        quotaTimezone: { value: string };
        attachments: { value: { maxBytesPerFile: number; maxFilesPerRequest: number } };
        security: { value: { sessionIdleMinutes: number } };
      };
    };

    expect(body.data.quotaTimezone.value).toBe('Asia/Jakarta');
    expect(body.data.systemPrompt.value).toBe('');
    expect(body.data.attachments.value.maxFilesPerRequest).toBe(5);
    expect(body.data.security.value.sessionIdleMinutes).toBe(480);
  });

  it('validates invalid settings with 400', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    const res = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
          Origin: ORIGIN,
        },
        body: JSON.stringify({ quotaTimezone: 'Invalid/Non_Existent_TZ' }),
      }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('invalid_request');
  });

  it('stores only the rendering model and materializes it for each provider', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    for (const [key, adapter] of [
      ['openai', 'openai'],
      ['gemini', 'gemini'],
    ]) {
      await getPool().query(
        `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
         VALUES ($1, $2, $2, $3, 'KEY', 'active', '{}'::jsonb)`,
        [Bun.randomUUIDv7(), key, adapter],
      );
    }
    services.registry.invalidate();

    const accepted = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          imageGeneration: {
            schemaVersion: 1,
            gemini: { modelKey: 'gemini-nano-banana-2.1' },
            openai: { modelKey: 'gpt-image-2.5-flare' },
          },
        }),
      }),
    );
    expect(accepted.status).toBe(200);
    const acceptedBody = (await accepted.json()) as {
      data: { imageGeneration: { value: { openai?: { modelKey?: string } } } };
    };
    expect(acceptedBody.data.imageGeneration.value.openai).toEqual({
      modelKey: 'gpt-image-2.5-flare',
    });

    const { rows } = await getPool().query<{
      api_model_id: string;
      internal: boolean;
      provider_key: string;
    }>(
      `SELECT m.api_model_id, m.config->>'kind' AS kind, p.key AS provider_key
         FROM ai_models m JOIN ai_providers p ON p.id = m.provider_id
        ORDER BY m.api_model_id`,
    );
    expect(rows).toEqual([
      { api_model_id: 'gemini-nano-banana-2.1', kind: 'image', provider_key: 'gemini' },
      { api_model_id: 'gpt-image-2.5-flare', kind: 'image', provider_key: 'openai' },
    ]);

    const saved = await app.request(
      new Request('http://localhost/api/admin/models', {
        method: 'GET',
        headers: { Cookie: cookie, Origin: ORIGIN },
      }),
    );
    const savedBody = (await saved.json()) as {
      data: { items: { apiModelId: string; kind: string }[] };
    };
    expect(savedBody.data.items.map((item) => [item.apiModelId, item.kind])).toEqual([
      ['gemini-nano-banana-2.1', 'image'],
      ['gpt-image-2.5-flare', 'image'],
    ]);

    const again = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          imageGeneration: { schemaVersion: 1, gemini: { modelKey: 'gemini-nano-banana-2.1' } },
        }),
      }),
    );
    expect(again.status).toBe(200);
    const count = await getPool().query<{ n: string }>('SELECT count(*) AS n FROM ai_models');
    expect(count.rows[0]?.n).toBe('2');

    for (const rejected of [
      { schemaVersion: 1, openai: { modelKey: 'gpt-image-2.5-flare', quality: 'high' } },
      { schemaVersion: 1, gemini: { modelKey: 'gemini-nano-banana-2.1', aspectRatio: '16:9' } },
      { schemaVersion: 1, gemini: { enabled: true, modelKey: 'gemini-nano-banana-2.1' } },
      { schemaVersion: 1, gemini: { modelKey: 'gemini-3-flash' } },
      { schemaVersion: 1, openai: { modelKey: 'gemini-nano-banana-2.1' } },
    ]) {
      const res = await app.request(
        new Request('http://localhost/api/admin/settings', {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookie,
            'X-CSRF-Token': csrfToken,
            Origin: ORIGIN,
          },
          body: JSON.stringify({ imageGeneration: rejected }),
        }),
      );
      expect(res.status).toBe(400);
    }
  });

  it('refuses to disable or delete the model currently configured for image generation', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
       VALUES ($1, 'gemini', 'Gemini', 'gemini', 'KEY', 'active', '{}'::jsonb)`,
      [Bun.randomUUIDv7()],
    );
    services.registry.invalidate();

    const headers = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
      Origin: ORIGIN,
    };

    const patch = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          imageGeneration: { schemaVersion: 1, gemini: { modelKey: 'gemini-nano-banana-2.1' } },
        }),
      }),
    );
    expect(patch.status).toBe(200);

    const created = await getPool().query<{ id: string }>(
      `SELECT id FROM ai_models WHERE api_model_id = 'gemini-nano-banana-2.1'`,
    );
    const modelId = created.rows[0]?.id;
    expect(modelId).toBeDefined();

    const disable = await app.request(
      new Request(`http://localhost/api/admin/models/${modelId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ status: 'disabled' }),
      }),
    );
    expect(disable.status).toBe(409);
    expect(((await disable.json()) as { message: string }).message).toContain(
      'Gemini image generation setting',
    );

    const remove = await app.request(
      new Request(`http://localhost/api/admin/models/${modelId}`, {
        method: 'DELETE',
        headers,
      }),
    );
    expect(remove.status).toBe(409);

    const still = await getPool().query<{ status: string }>(
      `SELECT status FROM ai_models WHERE id = $1`,
      [modelId],
    );
    expect(still.rows[0]?.status).toBe('active');

    const edit = await app.request(
      new Request(`http://localhost/api/admin/models/${modelId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ displayName: 'Nano Banana 2.1 (custom)', contextWindow: 2_097_152 }),
      }),
    );
    expect(edit.status).toBe(200);
    const edited = await getPool().query<{ display_name: string; context_window: number }>(
      `SELECT display_name, context_window FROM ai_models WHERE id = $1`,
      [modelId],
    );
    expect(edited.rows[0]).toEqual({
      display_name: 'Nano Banana 2.1 (custom)',
      context_window: 2_097_152,
    });

    const untick = await app.request(
      new Request(`http://localhost/api/admin/models/${modelId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ capabilities: { imageGeneration: null } }),
      }),
    );
    expect(untick.status).toBe(400);
    expect(((await untick.json()) as { message: string }).message).toContain(
      'must keep image generation enabled',
    );

    const retick = await app.request(
      new Request(`http://localhost/api/admin/models/${modelId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ capabilities: { imageGeneration: { mode: 'tool' } } }),
      }),
    );
    expect(retick.status).toBe(200);

    const resave = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          imageGeneration: { schemaVersion: 1, gemini: { modelKey: 'gemini-nano-banana-2.1' } },
        }),
      }),
    );
    expect(resave.status).toBe(200);
    const afterResave = await getPool().query<{ display_name: string; context_window: number }>(
      `SELECT display_name, context_window FROM ai_models WHERE id = $1`,
      [modelId],
    );
    expect(afterResave.rows[0]).toEqual({
      display_name: 'Nano Banana 2.1 (custom)',
      context_window: 2_097_152,
    });
  });

  it('rejects a title model whose provider secret variable is not set', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    const providerId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
       VALUES ($1, 'title-nosecret', 'No secret', 'openai', 'MISSING_TITLE_KEY', 'active', '{}'::jsonb)`,
      [providerId],
    );
    const modelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_models
         (id, provider_id, api_model_id, display_name, status, capabilities,
          context_window, max_output_tokens, default_max_output_tokens, config)
       VALUES ($1, $2, 'gpt-4o-mini', 'GPT-4o mini', 'active', '{}'::jsonb, 8192, 1024, 1024, '{}'::jsonb)`,
      [modelId, providerId],
    );
    services.registry.invalidate();
    delete process.env['MISSING_TITLE_KEY'];

    const res = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
          Origin: ORIGIN,
        },
        body: JSON.stringify({ titleGeneration: { schemaVersion: 1, providerId, modelId } }),
      }),
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain('MISSING_TITLE_KEY');
    const stored = await getPool().query(
      `SELECT 1 FROM system_settings WHERE key = 'titleGeneration.config'`,
    );
    expect(stored.rows).toHaveLength(0);
  });

  it('stores the title generation provider and model and lists the eligible options', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    const providerId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
       VALUES ($1, 'openai', 'OpenAI', 'openai', 'KEY', 'active', '{}'::jsonb)`,
      [providerId],
    );
    const modelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_models
         (id, provider_id, api_model_id, display_name, status, capabilities,
          context_window, max_output_tokens, default_max_output_tokens, config)
       VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active', '{}'::jsonb, 8192, 1024, 1024, '{}'::jsonb)`,
      [modelId, providerId],
    );
    services.registry.invalidate();
    process.env['KEY'] = 'test-secret';

    const headers = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
      Origin: ORIGIN,
    };

    const before = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'GET',
        headers: { Cookie: cookie, Origin: ORIGIN },
      }),
    );
    expect(before.status).toBe(200);
    const beforeBody = (await before.json()) as {
      data: {
        titleGeneration: {
          value: { providerId: string | null; modelId: string | null };
          providers: { id: string; displayName: string }[];
          models: { id: string; providerId: string; displayName: string }[];
        };
      };
    };
    expect(beforeBody.data.titleGeneration.value).toEqual({
      schemaVersion: 1,
      providerId: null,
      modelId: null,
    });
    expect(beforeBody.data.titleGeneration.providers.map((p) => p.id)).toEqual([providerId]);
    expect(beforeBody.data.titleGeneration.models.map((m) => m.id)).toEqual([modelId]);

    const patched = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          titleGeneration: { schemaVersion: 1, providerId, modelId },
        }),
      }),
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as {
      data: {
        titleGeneration: {
          value: { providerId: string | null; modelId: string | null };
          version: number;
        };
      };
    };
    expect(patchedBody.data.titleGeneration.value).toEqual({
      schemaVersion: 1,
      providerId,
      modelId,
    });
    expect(patchedBody.data.titleGeneration.version).toBe(1);

    const stored = await getPool().query<{ value: { providerId: string; modelId: string } }>(
      `SELECT value FROM system_settings WHERE key = 'titleGeneration.config'`,
    );
    expect(stored.rows[0]?.value).toEqual({ schemaVersion: 1, providerId, modelId });

    const audit = await getPool().query<{ action: string; target_id: string }>(
      `SELECT action, target_id FROM audit_logs WHERE action = 'settings.update'`,
    );
    expect(audit.rows.map((row) => row.target_id)).toContain('titleGeneration.config');

    const cleared = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          titleGeneration: { schemaVersion: 1, providerId: null, modelId: null },
        }),
      }),
    );
    expect(cleared.status).toBe(200);
    const clearedBody = (await cleared.json()) as {
      data: { titleGeneration: { value: { providerId: string | null; modelId: string | null } } };
    };
    expect(clearedBody.data.titleGeneration.value).toEqual({
      schemaVersion: 1,
      providerId: null,
      modelId: null,
    });
  });

  it('stores compaction settings, validates the summary model, and exposes the policy on /models', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    const providerId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
       VALUES ($1, 'openai', 'OpenAI', 'openai', 'KEY', 'active', '{}'::jsonb)`,
      [providerId],
    );
    const modelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_models
         (id, provider_id, api_model_id, display_name, status, capabilities,
          context_window, max_output_tokens, default_max_output_tokens, config)
       VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active', '{}'::jsonb, 8192, 1024, 1024, '{}'::jsonb)`,
      [modelId, providerId],
    );
    services.registry.invalidate();

    const headers = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
      Origin: ORIGIN,
    };
    const config = {
      schemaVersion: 1,
      bufferPercent: 20,
      keepTokens: 12_000,
      providerId,
      modelId,
      summaryPrompt: 'Summarize carefully.',
      summaryMaxOutputTokens: 1024,
    };

    const patched = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ compaction: config }),
      }),
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as {
      data: { compaction: { value: typeof config; providers: { id: string }[]; models: { id: string }[] } };
    };
    expect(patchedBody.data.compaction.value).toEqual(config);
    expect(patchedBody.data.compaction.providers.map((p) => p.id)).toEqual([providerId]);
    expect(patchedBody.data.compaction.models.map((m) => m.id)).toEqual([modelId]);

    const models = await app.request(
      new Request('http://localhost/api/models', {
        method: 'GET',
        headers: { Cookie: cookie, Origin: ORIGIN },
      }),
    );
    expect(models.status).toBe(200);
    const modelsBody = (await models.json()) as {
      data: { compaction: { bufferPercent: number; keepTokens: number } };
    };
    expect(modelsBody.data.compaction).toEqual({ bufferPercent: 20, keepTokens: 12_000 });

    const invalid = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ compaction: { ...config, modelId: null } }),
      }),
    );
    expect(invalid.status).toBe(400);

    const timezoneBefore = await getPool().query<{ value: unknown }>(
      `SELECT value FROM system_settings WHERE key = 'quota.timezone'`,
    );
    const invalidModel = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          quotaTimezone: 'Asia/Makassar',
          compaction: { ...config, modelId: Bun.randomUUIDv7() },
        }),
      }),
    );
    expect(invalidModel.status).toBe(400);
    const timezoneAfter = await getPool().query<{ value: unknown }>(
      `SELECT value FROM system_settings WHERE key = 'quota.timezone'`,
    );
    expect(timezoneAfter.rows[0]?.value).toEqual(timezoneBefore.rows[0]?.value);
  });

  it('rejects a title generation selection that cannot run', async () => {
    await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    const providerId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
       VALUES ($1, 'openai', 'OpenAI', 'openai', 'KEY', 'active', '{}'::jsonb)`,
      [providerId],
    );
    const otherProviderId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status, config)
       VALUES ($1, 'anthropic', 'Anthropic', 'anthropic', 'KEY', 'active', '{}'::jsonb)`,
      [otherProviderId],
    );
    const modelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_models
         (id, provider_id, api_model_id, display_name, status, capabilities,
          context_window, max_output_tokens, default_max_output_tokens, config)
       VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active', '{}'::jsonb, 8192, 1024, 1024, '{}'::jsonb)`,
      [modelId, otherProviderId],
    );
    const disabledModelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_models
         (id, provider_id, api_model_id, display_name, status, capabilities,
          context_window, max_output_tokens, default_max_output_tokens, config)
       VALUES ($1, $2, 'gpt-4o-mini', 'GPT-4o mini', 'disabled', '{}'::jsonb, 8192, 1024, 1024, '{}'::jsonb)`,
      [disabledModelId, providerId],
    );
    const imageModelId = Bun.randomUUIDv7();
    await getPool().query(
      `INSERT INTO ai_models
         (id, provider_id, api_model_id, display_name, status, capabilities,
          context_window, max_output_tokens, default_max_output_tokens, config)
       VALUES ($1, $2, 'dall-e-3', 'DALL-E 3', 'active', '{}'::jsonb, 8192, 1024, 1024, '{"kind":"image"}'::jsonb)`,
      [imageModelId, providerId],
    );
    services.registry.invalidate();

    const headers = {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'X-CSRF-Token': csrfToken,
      Origin: ORIGIN,
    };

    for (const body of [
      { titleGeneration: { schemaVersion: 1, providerId, modelId } },
      { titleGeneration: { schemaVersion: 1, providerId, modelId: disabledModelId } },
      { titleGeneration: { schemaVersion: 1, providerId, modelId: imageModelId } },
      { titleGeneration: { schemaVersion: 1, providerId, modelId: null } },
    ]) {
      const res = await app.request(
        new Request('http://localhost/api/admin/settings', {
          method: 'PATCH',
          headers,
          body: JSON.stringify(body),
        }),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('invalid_request');
    }

    const stored = await getPool().query<{ n: string }>(
      `SELECT count(*) AS n FROM system_settings WHERE key = 'titleGeneration.config'`,
    );
    expect(stored.rows[0]?.n).toBe('0');
  });

  it('updates settings, records audit rows, and returns enriched updater info', async () => {
    const rootId = await seedUser('super_admin', 'root@corp.example');
    const { cookie, csrfToken } = await loginAs('root@corp.example');

    const patchRes = await app.request(
      new Request('http://localhost/api/admin/settings', {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
          'X-CSRF-Token': csrfToken,
          Origin: ORIGIN,
        },
        body: JSON.stringify({
          systemPrompt: 'You are Asta, an enterprise AI assistant.',
          quotaTimezone: 'Asia/Makassar',
          attachments: {
            maxBytesPerFile: 20 * 1024 * 1024,
            maxFilesPerRequest: 4,
            retentionHours: 48,
            providerFileRetentionDays: 14,
          },
          security: {
            sessionIdleMinutes: 240,
            loginMaxFailures: 5,
            loginLockoutMinutes: 30,
          },
        }),
      }),
    );
    expect(patchRes.status).toBe(200);

    const patchBody = (await patchRes.json()) as {
      data: {
        systemPrompt: {
          value: string;
          version: number;
          updatedBy: { id: string; displayName: string; email: string };
        };
        quotaTimezone: { value: string; version: number };
        attachments: {
          value: { maxFilesPerRequest: number; providerFileRetentionDays: number };
          version: number;
        };
        security: { value: { sessionIdleMinutes: number }; version: number };
      };
    };

    expect(patchBody.data.systemPrompt.value).toBe('You are Asta, an enterprise AI assistant.');
    expect(patchBody.data.systemPrompt.version).toBe(1);
    expect(patchBody.data.systemPrompt.updatedBy).toEqual({
      id: rootId,
      displayName: 'User root@corp.example',
      email: 'root@corp.example',
    });
    expect(patchBody.data.quotaTimezone.value).toBe('Asia/Makassar');
    expect(patchBody.data.attachments.value.maxFilesPerRequest).toBe(4);
    expect(patchBody.data.attachments.value.providerFileRetentionDays).toBe(14);
    expect(patchBody.data.security.value.sessionIdleMinutes).toBe(240);

    const auditRes = await app.request(
      new Request('http://localhost/api/admin/audit-logs?action=settings.update', {
        method: 'GET',
        headers: { Cookie: cookie, Origin: ORIGIN },
      }),
    );
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as {
      data: {
        items: Array<{
          action: string;
          targetType: string;
          targetId: string;
          actor: { id: string; email: string } | null;
        }>;
      };
    };
    expect(auditBody.data.items.length).toBeGreaterThanOrEqual(4);
    expect(auditBody.data.items[0]?.actor?.email).toBe('root@corp.example');
  });
});
