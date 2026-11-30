import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app.ts';
import { createServices, type Services } from '@/services.ts';
import { BunPasswordHasher } from '@/auth/infrastructure/bun-password-hasher.ts';
import { DrizzleUserRepository } from '@/auth/infrastructure/drizzle-user-repository.ts';
import { loadConfig, type Config } from '@/config/index.ts';
import { closePool, getPool } from '@/db/index.ts';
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
});

const services: Services = createServices(config);
const app = createApp(config, services);
const users = new DrizzleUserRepository();
const hasher = new BunPasswordHasher();

const CHAT_CAPABILITIES = {
  schemaVersion: 1,
  streaming: true,
  vision: false,
  documents: { pdf: false },
  imageGeneration: null,
  documentGeneration: false,
  systemPrompt: true,
  tools: false,
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
};

interface Auth {
  readonly cookie: string;
  readonly csrfToken: string;
  readonly userId: string;
}

async function seedUser(email: string): Promise<void> {
  await users.create({
    id: Bun.randomUUIDv7(),
    email,
    displayName: 'Test User',
    passwordHash: await hasher.hash(PASSWORD),
    role: 'user',
    status: 'active',
    divisionId: null,
    mustChangePassword: false,
  });
}

async function loginAs(email: string): Promise<Auth> {
  const res = await app.request(
    new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      body: JSON.stringify({ email, password: PASSWORD }),
    }),
  );
  expect(res.status).toBe(200);
  const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  const body = (await res.json()) as { data: { user: { id: string }; csrfToken: string } };
  return { cookie, csrfToken: body.data.csrfToken, userId: body.data.user.id };
}

async function seedModel(visible: boolean): Promise<string> {
  const pool = getPool();
  const providerId = Bun.randomUUIDv7();
  const modelId = Bun.randomUUIDv7();
  await pool.query(
    `INSERT INTO ai_providers (id, key, display_name, adapter, secret_ref, status)
     VALUES ($1, $2, 'OpenAI', 'openai', 'OPENAI_API_KEY', 'active')`,
    [providerId, `p-${providerId}`],
  );
  await pool.query(
    `INSERT INTO ai_models (id, provider_id, api_model_id, display_name, status, visible,
                            capabilities, context_window, max_output_tokens, default_max_output_tokens)
     VALUES ($1, $2, 'gpt-4o', 'GPT-4o', 'active', $3, $4, 128000, 4096, 2048)`,
    [modelId, providerId, visible, JSON.stringify(CHAT_CAPABILITIES)],
  );
  services.registry.invalidate();
  return modelId;
}

async function createConversation(auth: Auth, modelId: string): Promise<Response> {
  return app.request(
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
}

describe('hidden models', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await closePool();
  });

  it('refuses to start a conversation on a hidden model', async () => {
    const modelId = await seedModel(false);
    await seedUser('hidden-model@corp.example');
    const auth = await loginAs('hidden-model@corp.example');

    const res = await createConversation(auth, modelId);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('model_unavailable');
  });

  it('starts a conversation on a visible model', async () => {
    const modelId = await seedModel(true);
    await seedUser('visible-model@corp.example');
    const auth = await loginAs('visible-model@corp.example');

    const res = await createConversation(auth, modelId);

    expect(res.status).toBe(201);
  });

  it('keeps an existing conversation working after its model is hidden', async () => {
    const modelId = await seedModel(true);
    await seedUser('hide-after@corp.example');
    const auth = await loginAs('hide-after@corp.example');
    const created = await createConversation(auth, modelId);
    const conversationId = ((await created.json()) as { data: { id: string } }).data.id;

    await getPool().query('UPDATE ai_models SET visible = false WHERE id = $1', [modelId]);
    services.registry.invalidate();

    const detail = await app.request(
      new Request(`http://localhost/api/conversations/${conversationId}`, {
        headers: { Cookie: auth.cookie },
      }),
    );

    expect(detail.status).toBe(200);
    const body = (await detail.json()) as {
      data: { modelId: string; model: { displayName: string; execution: string } | null };
    };
    expect(body.data.modelId).toBe(modelId);
    expect(body.data.model?.displayName).toBe('GPT-4o');
    expect(body.data.model?.execution).toBe('server');

    const picker = await app.request(
      new Request('http://localhost/api/models', { headers: { Cookie: auth.cookie } }),
    );
    const pickerBody = (await picker.json()) as { data: { items: { id: string }[] } };
    expect(pickerBody.data.items.map((item) => item.id)).not.toContain(modelId);
  });
});